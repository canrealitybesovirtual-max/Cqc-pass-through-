// Offline bake: assets/src/character/MikeAlger.fbx + assets/src/mixamo/*.fbx -> assets/models/boxer.glb
//  1. In Chromium (three r187 FBXLoader): keep the skinned body and its skeleton (the 50 face blendshapes stay
//     as morph targets), rename bones to the Mixamo clip names, convert every clip (hips translation scaled to
//     this character's leg length), export one GLB.
//  2. In Node (glTF Transform + meshoptimizer): weld; front-biased simplification (vertices facing the front
//     are locked at full source detail, the back is reduced); UASTC KTX2 base colour; resample, quantize and
//     meshopt-compress geometry and animation.
// Usage: cd tools/assets && npm install && npm i --no-save three@0.187.0 && NODE_PATH=$(npm root -g) node boxer/bake.mjs
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../../serve.mjs';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { weld, compactPrimitive, resample, prune, dedup, quantize, meshopt } from '@gltf-transform/functions';
import { MeshoptSimplifier, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { encodeToKTX2 } from 'ktx2-encoder';
import { encodeKTX2 } from '../lib/textures.mjs';
import { MeshBVH } from '../../../src/world/MeshBVH.js';
import { mat4Invert } from '../lib/geom.mjs';
const mulPoint = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]];

const { chromium } = createRequire(import.meta.url)('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const OUT = join(repo, 'assets/models/boxer.glb');
const SKIP = new Set(['Illegal_Elbow_Punch']); // a foul, not boxing
const BACK_KEEP = 0.4;   // fraction of back-facing triangles kept
const FRONT_NZ = -0.2;   // bind-pose normal.z above this = front/side: locked at full detail

// ---- 1. browser stage ----
const clips = readdirSync(join(repo, 'assets/src/mixamo')).filter((f) => f.endsWith('.fbx')).map((f) => f.slice(0, -4)).filter((n) => !SKIP.has(n)).sort();
const srv = await serve(8094);
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('page error:', e.message));
await page.goto('http://localhost:8094/tools/assets/boxer/page.html');
await page.waitForFunction('window.ready');
const res = await page.evaluate(async (clipNames) => {
  const L = new FBXLoader();
  const ch = await L.loadAsync('/assets/src/character/MikeAlger.fbx');
  ch.updateMatrixWorld(true);
  // FBXLoader gives each skinned mesh its own copy of shared bones (zero-offset children with the same name).
  // Rebind every mesh to one canonical skeleton and merge the clothing into one mesh (one draw call);
  // the body keeps its 50 face blendshapes as morph targets.
  const canon = (b) => { while (b.parent && b.parent.isBone && b.parent.name === b.name) b = b.parent; return b; };
  const skinned = []; ch.traverse((o) => { if (o.isSkinnedMesh) skinned.push(o); });
  const U = []; const uIdx = new Map();
  ch.traverse((o) => { if (o.isBone && canon(o) === o) { uIdx.set(o, U.length); U.push(o); } });
  const { mergeGeometries, mergeVertices } = await import('three/addons/utils/BufferGeometryUtils.js');
  const report = { meshes: [], maxBindErr: 0 };
  const parts = { body: null, clothes: [] };
  const bindInv = new Map();
  const mats = new Set();
  for (const m of skinned) {
    [].concat(m.material).forEach((x) => mats.add(x.name + ':' + (x.map ? x.map.name || 'map' : '-') + (x.transparent ? ':T' : '')));
    const g = m.geometry.clone();
    for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv', 'skinIndex', 'skinWeight'].includes(k)) g.deleteAttribute(k);
    if (!g.attributes.uv) throw new Error(m.name + ' has no UVs');
    if (!g.attributes.normal) g.computeVertexNormals();
    { const uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i)); } // FBX UV origin bottom-left -> glTF top-left
    const isBody = Object.keys(g.morphAttributes).length > 0;
    if (isBody) {
      const e = m.bindMatrix.elements; const idErr = e.reduce((s, x, i) => s + Math.abs(x - (i % 5 === 0 ? 1 : 0)), 0);
      if (idErr > 1e-4) throw new Error('body is not at identity; morph deltas would need transforming');
    } else { g.morphAttributes = {}; }
    g.applyMatrix4(m.bindMatrix); // bind-pose world space (the file's current pose is not its bind pose for every bone)
    const si = g.attributes.skinIndex;
    for (let i = 0; i < si.count; i++) for (let k = 0; k < 4; k++) si.setComponent(i, k, uIdx.get(canon(m.skeleton.bones[si.getComponent(i, k)])));
    m.skeleton.bones.forEach((bn, i) => { const c = canon(bn), inv = m.skeleton.boneInverses[i];
      if (!bindInv.has(c)) bindInv.set(c, inv.clone()); else report.maxBindErr = Math.max(report.maxBindErr, bindInv.get(c).elements.reduce((s2, x, j) => s2 + Math.abs(x - inv.elements[j]), 0)); });
    report.meshes.push(m.name + ' ' + g.attributes.position.count / 3 + ' tris' + (isBody ? ' +' + g.morphAttributes.position.length + ' morphs' : ''));
    if (isBody) {
      // keep the 16 face shapes the fight uses (each kept target costs a texture fetch per vertex per eye)
      const KEEP = ['Blink_Left', 'Blink_Right', 'BrowsDown_Left', 'BrowsDown_Right', 'BrowsUp_Left', 'BrowsUp_Right', 'Squint_Left', 'Squint_Right',
        'Jaw_Down', 'MouthOpen', 'Frown_Left', 'Frown_Right', 'NoseScrunch_Left', 'NoseScrunch_Right', 'UpperLipUp_Left', 'UpperLipUp_Right'];
      const dict = m.morphTargetDictionary;
      for (const k of Object.keys(g.morphAttributes)) g.morphAttributes[k] = KEEP.map((n) => { const a = g.morphAttributes[k][dict[n]]; if (!a) throw new Error('missing morph ' + n); a.name = n; return a; });
      report.keptMorphs = KEEP.length;
    }
    if (isBody) parts.body = g; else parts.clothes.push(g);
  }
  report.mats = [...mats];
  const inv = U.map((b) => bindInv.get(b) || b.matrixWorld.clone().invert());
  // ---- shoulder weights: linear blend skinning with the auto-rig's sharp shoulder weights bulges the deltoid into a
  // lump when the arm comes up to guard and creases it flat when raised. (1) The skin: within ~18 cm of each shoulder
  // joint every body vertex takes the gaussian average (σ 3 cm, same-facing neighbours only: never across the armpit)
  // of the weights around it, blended in from 18 cm to 10 cm. (2) The hoodie there takes the weights of the nearest
  // skin point (cloth weight transfer), so its layers (shell, lining, hood) move together with the skin under them.
  {
    const body = parts.body;
    const joints = ['LeftArm', 'RightArm'].map((n) => { const b = U.find((x) => x.name.replace(/^.*mixamorig[_:]?/, '') === n); return new THREE.Vector3().setFromMatrixPosition(inv[U.indexOf(b)].clone().invert()); });
    const CELL = 4, SIG = 3, RAD = 7.5, R0 = 10, R1 = 18;
    const grid = new Map(), key = (x, y, z) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)},${Math.floor(z / CELL)}`;
    const P = new THREE.Vector3(), Q = new THREE.Vector3(), N = new THREE.Vector3(), M = new THREE.Vector3();
    const bp = body.attributes.position, bn = body.attributes.normal, bsi = body.attributes.skinIndex, bsw = body.attributes.skinWeight;
    for (let i = 0; i < bp.count; i++) { P.fromBufferAttribute(bp, i); if (joints.every((j) => j.distanceTo(P) > R1 + 2 * RAD)) continue; const k = key(P.x, P.y, P.z); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); }
    const near = (cb) => { const cx = Math.floor(P.x / CELL), cy = Math.floor(P.y / CELL), cz = Math.floor(P.z / CELL);
      for (let a = -2; a <= 2; a++) for (let b2 = -2; b2 <= 2; b2++) for (let c = -2; c <= 2; c++) { const L = grid.get(`${cx + a},${cy + b2},${cz + c}`); if (L) for (const j of L) cb(j); } };
    const fall = () => { const dj = Math.min(...joints.map((j) => j.distanceTo(P))); return dj > R1 ? 0 : dj <= R0 ? 1 : 1 - (dj - R0) / (R1 - R0); };
    const write = (si, sw, i, mix) => { const top = [...mix].sort((x, y) => y[1] - x[1]).slice(0, 4), sum = top.reduce((s2, x) => s2 + x[1], 0);
      for (let q = 0; q < 4; q++) { si.setComponent(i, q, top[q] ? top[q][0] : 0); sw.setComponent(i, q, top[q] ? top[q][1] / sum : 0); } };
    // (1) the skin, from the original weights (computed first, written after)
    const newW = new Map();
    for (let i = 0; i < bp.count; i++) {
      P.fromBufferAttribute(bp, i); const blend = fall(); if (!blend) continue;
      N.fromBufferAttribute(bn, i);
      const acc = new Map(); let tot = 0;
      near((j) => { Q.fromBufferAttribute(bp, j); const d = Q.distanceTo(P); if (d > RAD) return; M.fromBufferAttribute(bn, j); if (M.dot(N) < 0.3) return;
        const w = Math.exp(-(d * d) / (2 * SIG * SIG)); tot += w;
        for (let q = 0; q < 4; q++) { const bw = bsw.getComponent(j, q); if (bw > 0) { const bi = bsi.getComponent(j, q); acc.set(bi, (acc.get(bi) || 0) + w * bw); } } });
      if (tot <= 0) continue;
      const mix = new Map(); for (const [bi, w] of acc) mix.set(bi, (w / tot) * blend);
      for (let q = 0; q < 4; q++) { const bw = bsw.getComponent(i, q); if (bw > 0) { const bi = bsi.getComponent(i, q); mix.set(bi, (mix.get(bi) || 0) + bw * (1 - blend)); } }
      newW.set(i, mix);
    }
    for (const [i, mix] of newW) write(bsi, bsw, i, mix);
    // (2) the hoodie: the nearest skin point's weights
    let cloth = 0;
    for (const g of parts.clothes) {
      const pa = g.attributes.position, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
      for (let i = 0; i < pa.count; i++) {
        P.fromBufferAttribute(pa, i); const blend = fall(); if (!blend) continue;
        let bj = -1, bd = Infinity; near((j) => { Q.fromBufferAttribute(bp, j); const d = Q.distanceToSquared(P); if (d < bd) { bd = d; bj = j; } });
        if (bj < 0 || bd > 12 * 12) continue;
        const mix = new Map();
        for (let q = 0; q < 4; q++) { const bw = bsw.getComponent(bj, q); if (bw > 0) mix.set(bsi.getComponent(bj, q), bw * blend); }
        for (let q = 0; q < 4; q++) { const bw = sw.getComponent(i, q); if (bw > 0) { const bi = si.getComponent(i, q); mix.set(bi, (mix.get(bi) || 0) + bw * (1 - blend)); } }
        write(si, sw, i, mix); cloth++;
      }
    }
    report.shoulderSmoothed = { skin: newW.size, cloth };
  }
  const skel = new THREE.Skeleton(U, inv);
  const mat = new THREE.MeshStandardMaterial({ name: 'Boxer', roughness: 0.8 });
  const ph = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); ph.needsUpdate = true; mat.map = ph; // UVs are exported only with a map; replaced by the KTX2 in Node
  const oldMeshes = []; ch.traverse((o) => { if (o.isMesh) oldMeshes.push(o); }); oldMeshes.forEach((o) => o.removeFromParent());
  ch.children.slice().forEach((c) => { if (!c.isBone) c.removeFromParent(); });
  const mk = (name, g) => { const sm = new THREE.SkinnedMesh(g, mat); sm.name = name; ch.add(sm); sm.updateMatrixWorld(true); sm.bind(skel, new THREE.Matrix4()); return sm; };
  const body = mk('BoxerBody', parts.body);
  const cm = mergeGeometries(parts.clothes, false); cm.deleteAttribute('normal');
  const cl = mergeVertices(cm, 1e-3); cl.computeVertexNormals(); // FBX clothing comes with per-corner normals: weld by position/UV/skin, smooth normals
  report.meshes.push('clothes welded to ' + cl.attributes.position.count + ' verts');
  mk('BoxerClothes', cl);
  const dups = []; ch.traverse((o) => { if (o.isBone && canon(o) !== o) dups.push(o); }); dups.forEach((o) => o.removeFromParent());
  const allBones = []; ch.traverse((o) => { if (o.isBone) { o.name = o.name.replace(/^.*mixamorig[_:]?/, 'mixamorig'); allBones.push(o); } });
  const names = new Set(allBones.map((b) => b.name));
  if (names.size !== allBones.length) throw new Error('duplicate bone names after cleanup');
  const hips = allBones.find((b) => b.name === 'mixamorigHips');
  report.bones = allBones.length; report.morphs = 50; report.hipsY = hips.position.y; report.clips = [];
  ch.name = 'BoxerRoot';
  { const bb = new THREE.Box3(); ch.updateMatrixWorld(true); ch.traverse((o) => { if (o.isSkinnedMesh) bb.union(new THREE.Box3().setFromBufferAttribute(o.geometry.attributes.position)); }); report.srcHeight = bb.max.y - bb.min.y; } // bind-pose geometry (cm)
  const S = 1.75 / (report.srcHeight / 100); // the player's height (1.75 m), shoes and hair included
  ch.scale.setScalar(0.01 * S); ch.updateMatrixWorld(true); // centimetres -> metres, scaled to 1.75 m
  const anims = [];
  for (const n of clipNames) {
    const a = await L.loadAsync(`/assets/src/mixamo/${n}.fbx`);
    let aHips = null; a.traverse((o) => { if (o.isBone && /Hips$/.test(o.name)) aHips = o; });
    const c = a.animations[0]; c.name = n;
    const k = hips.position.y / aHips.position.y;
    const bad = [];
    for (const t of c.tracks) {
      const bone = t.name.split('.')[0];
      if (!names.has(bone)) bad.push(t.name);
      if (t.name === 'mixamorigHips.position') for (let i = 0; i < t.values.length; i++) t.values[i] *= k;
    }
    c.tracks = c.tracks.filter((t) => !bad.includes(t.name) && !/\.scale$/.test(t.name));
    report.clips.push({ n, dur: +c.duration.toFixed(2), tracks: c.tracks.length, unmatched: bad.length, k: +k.toFixed(3) });
    anims.push(c);
  }

  // ---- generated clips: built from the mocap (pose a source frame, adjust, keep feet planted with leg IK) ----
  const rest = allBones.map((b) => [b.position.clone(), b.quaternion.clone(), b.scale.clone()]);
  const B = new Map(allBones.map((b) => [b.name, b]));
  const bn = (n) => B.get('mixamorig' + n);
  const clipBy = (n) => anims.find((c) => c.name === n);
  const mixer = new THREE.AnimationMixer(ch);
  const pose = (clip, t) => { mixer.stopAllAction(); const a = mixer.clipAction(clip); a.play(); a.time = Math.max(0, Math.min(t, clip.duration - 1e-4)); mixer.update(0); ch.updateMatrixWorld(true); };
  const V = () => new THREE.Vector3(), Q = () => new THREE.Quaternion();
  const _p = Q(), _d = Q();
  const rotW = (b, axis, ang) => { if (!ang) return; b.parent.getWorldQuaternion(_p); _d.setFromAxisAngle(axis, ang); const inv = _p.clone().invert(); b.quaternion.premultiply(inv.multiply(_d).multiply(_p)); b.updateMatrixWorld(true); };
  const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
  const D = Math.PI / 180;
  const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const legs = [['LeftUpLeg', 'LeftLeg', 'LeftFoot'], ['RightUpLeg', 'RightLeg', 'RightFoot']].map((l) => l.map(bn));
  const plant = () => legs.map(([, , f]) => ({ p: f.getWorldPosition(V()), q: f.getWorldQuaternion(Q()) }));
  const legIK = (saved) => legs.forEach(([up, lo, ft], i) => {
    const tgt = saved[i].p;
    for (let it = 0; it < 2; it++) {
      const a = up.getWorldPosition(V()), b = lo.getWorldPosition(V()), c = ft.getWorldPosition(V());
      const lab = a.distanceTo(b), lbc = b.distanceTo(c);
      const lat = Math.min(lab + lbc - 1e-4, Math.max(Math.abs(lab - lbc) + 1e-4, a.distanceTo(tgt)));
      const ba = a.clone().sub(b), bc = c.clone().sub(b);
      const n = ba.clone().cross(bc); if (n.lengthSq() < 1e-12) n.set(1, 0, 0); n.normalize();
      rotW(lo, n, Math.acos(Math.min(1, Math.max(-1, (lab * lab + lbc * lbc - lat * lat) / (2 * lab * lbc)))) - ba.angleTo(bc));
      const c2 = ft.getWorldPosition(V()), v1 = c2.sub(a), v2 = tgt.clone().sub(a);
      const ax = v1.clone().cross(v2); if (ax.lengthSq() > 1e-12) rotW(up, ax.normalize(), v1.angleTo(v2));
    }
    ft.parent.getWorldQuaternion(_p); ft.quaternion.copy(_p.invert().multiply(saved[i].q)); ft.updateMatrixWorld(true);
  });
  const k = 1 / (0.01 * S); // metres -> hips-local units
  const moveHips = (dx, dy, dz) => { hips.position.x += dx * k; hips.position.y += dy * k; hips.position.z += dz * k; hips.updateMatrixWorld(true); };
  // mirror the upper body (spine up + both arms) of the current pose: rear-hand versions of lead-hand punches, same stance
  const upperC = ['Spine', 'Spine1', 'Spine2', 'Neck', 'Head'].map(bn);
  const sideNames = allBones.map((b) => b.name).filter((n) => /mixamorigLeft(Shoulder|Arm|ForeArm|Hand)/.test(n));
  const mq = (q) => q.set(q.x, -q.y, -q.z, q.w);
  const mirrorUpper = () => {
    for (const b of upperC) mq(b.quaternion);
    for (const ln of sideNames) { const l = B.get(ln), r = B.get(ln.replace('Left', 'Right')); if (!r) continue; const t = l.quaternion.clone(); l.quaternion.copy(mq(r.quaternion.clone())); r.quaternion.copy(mq(t)); }
    ch.updateMatrixWorld(true);
  };
  const FPS = 30;
  const record = (name, dur, fn) => {
    const n = Math.round(dur * FPS) + 1, times = new Float32Array(n), qv = allBones.map(() => new Float32Array(n * 4)), hp = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { const t = i / FPS; fn(t); times[i] = t; allBones.forEach((b, j) => b.quaternion.toArray(qv[j], i * 4)); hips.position.toArray(hp, i * 3); }
    const tracks = allBones.map((b, j) => new THREE.QuaternionKeyframeTrack(b.name + '.quaternion', times, qv[j]));
    tracks.push(new THREE.VectorKeyframeTrack('mixamorigHips.position', times, hp));
    const c = new THREE.AnimationClip(name, dur, tracks); anims.push(c); report.generated.push(name + ' ' + dur.toFixed(2) + 's'); return c;
  };
  report.generated = [];
  const idle = clipBy('Idle'), loopT = (t) => t % idle.duration;
  const withPlant = (clip, t, adjust) => { pose(clip, t); const sv = plant(); adjust(); legIK(sv); };
  // Duck: drop ~16 cm and fold forward, back up (0.8 s)
  record('Gen_Duck', 0.8, (t) => withPlant(idle, loopT(t), () => { const e = Math.sin(Math.PI * t / 0.8); moveHips(0, -0.16 * e, -0.03 * e); rotW(bn('Spine'), X, 14 * D * e); rotW(bn('Spine1'), X, 8 * D * e); }));
  // Slips: lean the head off the centre line (0.5 s)
  for (const [nm, sgn] of [['Gen_Slip_Left', 1], ['Gen_Slip_Right', -1]]) record(nm, 0.5, (t) => withPlant(idle, loopT(t), () => {
    const e = Math.sin(Math.PI * t / 0.5); moveHips(0.05 * sgn * e, -0.05 * e, 0);
    rotW(bn('Spine'), Z, -sgn * 9 * D * e); rotW(bn('Spine1'), Z, -sgn * 9 * D * e); rotW(bn('Spine2'), X, 6 * D * e); rotW(bn('Head'), Z, sgn * 6 * D * e); }));
  // Bob and weave: dip under a hook in a U, right to left (1.0 s)
  record('Gen_Bob_Weave', 1.0, (t) => withPlant(idle, loopT(t), () => {
    const d = Math.sin(Math.PI * t), lat = Math.sin(2 * Math.PI * t); moveHips(-0.1 * lat, -0.18 * d, 0);
    rotW(bn('Spine'), X, 12 * D * d); rotW(bn('Spine'), Z, 10 * D * lat); rotW(bn('Spine1'), Z, 8 * D * lat); }));
  // Body shots: the jab-cross thrown from a level change (knees bent ~14 cm, chest over the lead knee)
  { const jc = clipBy('Jab_Cross'); record('Gen_Body_Jab_Cross', jc.duration, (t) => withPlant(jc, t, () => {
    const e = sstep(0, 0.2, t) * (1 - sstep(jc.duration - 0.3, jc.duration, t)); moveHips(0, -0.14 * e, 0); rotW(bn('Spine'), X, 12 * D * e); rotW(bn('Spine1'), X, 6 * D * e); })); }
  // Rear-hand versions (cross from the lead jab, rear hook from the lead hook) by mirroring the upper body only
  for (const [src, nm] of [['Lead_Jab', 'Gen_Cross'], ['Hook', 'Gen_Hook_Rear'], ['Hook_2', 'Gen_Hook_2_Rear']]) { const c = clipBy(src); if (c) record(nm, c.duration, (t) => { pose(c, t); mirrorUpper(); }); }
  // Uppercuts: the hook's arc turned from horizontal to vertical at the shoulder, with a dip before the drive
  const handPath = (clip, side) => { let mx = 0; const h = bn(side + 'Hand'); pose(clip, 0); const p0 = h.getWorldPosition(V()); for (let t = 0; t < clip.duration; t += 0.05) { pose(clip, t); mx = Math.max(mx, h.getWorldPosition(V()).distanceTo(p0)); } return mx; };
  for (const [src, nm, mir] of [['Hook', 'Gen_Uppercut', false], ['Hook', 'Gen_Uppercut_Rear', true]]) { const c = clipBy(src); if (!c) continue;
    const side = handPath(c, 'Left') > handPath(c, 'Right') ? (mir ? 'Right' : 'Left') : (mir ? 'Left' : 'Right');
    record(nm, c.duration, (t) => withPlant(c, t, () => { if (mir) mirrorUpper();
      const e = Math.sin(Math.PI * Math.min(1, t / c.duration)); const sg = side === 'Left' ? 1 : -1;
      rotW(bn(side + 'Arm'), Z, sg * 70 * D * e); rotW(bn(side + 'ForeArm'), X, -15 * D * e);
      const dip = Math.sin(Math.PI * Math.min(1, t / (0.45 * c.duration))); moveHips(0, -0.07 * dip, 0); rotW(bn('Spine'), Z, -sg * 6 * D * dip); })); }
  // Dazed: loose sway on the idle (3 s loop)
  record('Gen_Dazed', 3.0, (t) => withPlant(idle, loopT(t), () => { const w = 2 * Math.PI * t / 3;
    moveHips(0.04 * Math.sin(w), -0.03 + 0.02 * Math.sin(2 * w), 0.02 * Math.cos(w)); rotW(bn('Spine'), Z, 5 * D * Math.sin(w + 0.6)); rotW(bn('Spine1'), X, 4 * D * Math.cos(w)); rotW(bn('Head'), Z, 9 * D * Math.sin(w + 1.2)); rotW(bn('Head'), X, 6 * D * (0.5 + 0.5 * Math.sin(2 * w))); }));
  // Getting up: the liver-shot knockdown played back from the floor, 40% slower
  { const kd = clipBy('Livershot_Knockdown'); if (kd) record('Gen_Get_Up', kd.duration * 1.4, (t) => pose(kd, kd.duration - t / 1.4)); }
  mixer.stopAllAction();
  // ---- floor: nothing may go below the floor in any frame; the lowest point of each clip touches it ----
  const meshes = []; ch.traverse((o) => { if (o.isSkinnedMesh) meshes.push(o); });
  const vv = V(); report.floor = [];
  const minY = () => { let m = Infinity; for (const sm of meshes) { const pa = sm.geometry.attributes.position; for (let i = 0; i < pa.count; i += 5) { sm.getVertexPosition(i, vv); vv.applyMatrix4(sm.matrixWorld); if (vv.y < m) m = vv.y; } } return m; };
  for (const c of anims) {
    let lo = Infinity; for (let t = 0; t <= c.duration; t += Math.max(0.05, c.duration / 24)) { pose(c, t); lo = Math.min(lo, minY()); }
    const tr = c.tracks.find((x) => x.name === 'mixamorigHips.position');
    for (let i = 1; i < tr.values.length; i += 3) tr.values[i] -= lo * k;
    report.floor.push(c.name + ' ' + (lo * 100).toFixed(1) + 'cm');
  }
  // ---- clip metadata for the runtime: where the head goes (reactions) and when/how far each fist reaches (punches) ----
  report.clipMeta = {};
  const head = bn('Head'), fistL = bn('LeftHand'), fistR = bn('RightHand');
  for (const c of anims) {
    pose(c, 0); const h0 = head.getWorldPosition(V()), l0 = fistL.getWorldPosition(V()), r0 = fistR.getWorldPosition(V());
    let hm = 0, hp = h0.clone(), ht = 0, lr = -1e9, lt = 0, rr = -1e9, rt = 0;
    for (let t = 0; t <= c.duration + 1e-6; t += 1 / 30) {
      pose(c, t); const h = head.getWorldPosition(V()), d = h.distanceTo(h0);
      if (t <= 0.8 && d > hm) { hm = d; hp = h; ht = t; }
      const l = fistL.getWorldPosition(V()), r = fistR.getWorldPosition(V());
      if (l.z > lr) { lr = l.z; lt = t; } if (r.z > rr) { rr = r.z; rt = t; }
    }
    const f = (x) => +x.toFixed(3);
    report.clipMeta[c.name] = { dur: f(c.duration), head: [f(hp.x - h0.x), f(hp.y - h0.y), f(hp.z - h0.z)], headPeakT: f(ht),
      reachL: f(lr - l0.z), reachLT: f(lt), reachR: f(rr - r0.z), reachRT: f(rt) };
  }
  mixer.stopAllAction(); mixer.uncacheRoot(ch);
  allBones.forEach((b, i) => { b.position.copy(rest[i][0]); b.quaternion.copy(rest[i][1]); b.scale.copy(rest[i][2]); }); ch.updateMatrixWorld(true);
  const glb = await new GLTFExporter().parseAsync(ch, { binary: true, animations: anims, onlyVisible: false });
  const u8 = new Uint8Array(glb); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return { report, b64: btoa(s) };
}, clips);
await browser.close(); srv.close();
console.log(`${res.report.bones} bones, ${res.report.keptMorphs} of ${res.report.morphs} morphs kept, ${res.report.clips.length} clips, bind error ${res.report.maxBindErr.toExponential(1)}`);
console.log('meshes:', res.report.meshes.join(' | '));
console.log(`source height ${res.report.srcHeight.toFixed(1)} cm -> 175 cm`);
console.log('generated:', res.report.generated.join(', '));
console.log('lowest point per clip before the floor fix:', res.report.floor.join(', '));
console.log('materials:', res.report.mats.join(' | '));
for (const c of res.report.clips) if (c.unmatched) console.log('  unmatched tracks in', c.n, c.unmatched);

// ---- 2. node stage ----
await MeshoptSimplifier.ready; await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
const doc = await io.readBinary(new Uint8Array(Buffer.from(res.b64, 'base64')));
await doc.transform(weld());
let T0 = 0, T1 = 0, B0 = 0, maxErr = 0;
for (const mesh of doc.getRoot().listMeshes()) for (const prim of mesh.listPrimitives()) {
  const pos = prim.getAttribute('POSITION').getArray(), nrm = prim.getAttribute('NORMAL').getArray(), uv = prim.getAttribute('TEXCOORD_0').getArray();
  const idx = Uint32Array.from(prim.getIndices().getArray());
  const nv = pos.length / 3;
  const lock = new Uint8Array(nv);
  for (let i = 0; i < nv; i++) lock[i] = nrm[i * 3 + 2] > FRONT_NZ ? 1 : 0;
  let back = 0;
  for (let t = 0; t < idx.length; t += 3) if (!lock[idx[t]] && !lock[idx[t + 1]] && !lock[idx[t + 2]]) back++;
  const tris = idx.length / 3;
  const target = Math.floor(tris - back * (1 - BACK_KEEP)) * 3;
  const attr = new Float32Array(nv * 5);
  for (let i = 0; i < nv; i++) { attr[i * 5] = nrm[i * 3]; attr[i * 5 + 1] = nrm[i * 3 + 1]; attr[i * 5 + 2] = nrm[i * 3 + 2]; attr[i * 5 + 3] = uv[i * 2]; attr[i * 5 + 4] = uv[i * 2 + 1]; }
  const [sIdx, err] = MeshoptSimplifier.simplifyWithAttributes(idx, pos, 3, attr, 5, [0.5, 0.5, 0.5, 1, 1], lock, target, 0.02, []);
  prim.getIndices().setArray(Uint32Array.from(sIdx));
  compactPrimitive(prim);
  T0 += tris; T1 += sIdx.length / 3; B0 += back; maxErr = Math.max(maxErr, err);
  console.log(`  ${mesh.getName() || doc.getRoot().listNodes().find((n) => n.getMesh() === mesh)?.getName()}: ${tris} -> ${sIdx.length / 3} tris (back ${back}), ${nv} -> ${prim.getAttribute('POSITION').getCount()} verts, ${prim.listTargets().length} morphs`);
}
// ---- cheap realism, baked (no runtime cost beyond one ORM and one normal map) ----
// 1. Vertex ambient occlusion (COLOR_0, multiplies base colour): creases, eye sockets, under the chin, between
//    clothing layers. Ray-traced in the bind pose against both meshes.
{
  const prims = doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives());
  const P = [], I = []; let base = 0;
  for (const pr of prims) { const pa = pr.getAttribute('POSITION').getArray(); P.push(pa); const ia = pr.getIndices().getArray(); I.push(Uint32Array.from(ia, (x) => x + base)); base += pa.length / 3; }
  const allP = new Float32Array(base * 3); let o = 0; for (const pa of P) { allP.set(pa, o); o += pa.length; }
  const allI = new Uint32Array(I.reduce((n, a) => n + a.length, 0)); o = 0; for (const ia of I) { allI.set(ia, o); o += ia.length; }
  const bvh = new MeshBVH().build(allP, allI); const hit = {};
  const RAYS = 48, MAX = 12; // cm
  const dirs = []; for (let k = 0; k < RAYS; k++) { const u = (k + 0.5) / RAYS, phi = k * 2.399963; const r = Math.sqrt(u); dirs.push([r * Math.cos(phi), r * Math.sin(phi), Math.sqrt(1 - u)]); } // cosine-weighted
  let sum = 0, cnt = 0;
  for (const pr of prims) {
    const pa = pr.getAttribute('POSITION').getArray(), na = pr.getAttribute('NORMAL').getArray(), nv = pa.length / 3;
    const col = new Uint8Array(nv * 4);
    for (let i = 0; i < nv; i++) {
      const nx = na[i * 3], ny = na[i * 3 + 1], nz = na[i * 3 + 2];
      const tx0 = Math.abs(nx) < 0.9 ? [0, -nz, ny] : [nz, 0, -nx]; const tl = Math.hypot(...tx0); const t = tx0.map((x) => x / tl);
      const b = [ny * t[2] - nz * t[1], nz * t[0] - nx * t[2], nx * t[1] - ny * t[0]];
      const ox = pa[i * 3] + nx * 0.08, oy = pa[i * 3 + 1] + ny * 0.08, oz = pa[i * 3 + 2] + nz * 0.08;
      let occ = 0;
      for (const [x, y, z] of dirs) {
        const dx = t[0] * x + b[0] * y + nx * z, dy = t[1] * x + b[1] * y + ny * z, dz = t[2] * x + b[2] * y + nz * z;
        if (bvh.raycast(ox, oy, oz, dx, dy, dz, MAX, hit)) occ += 1 - hit.dist / MAX;
      }
      const ao = Math.max(0.3, 1 - 1.1 * occ / RAYS);
      const v = Math.round(255 * Math.pow(ao, 1.2)); col[i * 4] = col[i * 4 + 1] = col[i * 4 + 2] = v; col[i * 4 + 3] = 255;
      sum += ao; cnt++;
    }
    pr.setAttribute('COLOR_0', doc.createAccessor().setType('VEC4').setArray(col).setNormalized(true).setBuffer(doc.getRoot().listBuffers()[0]));
  }
  console.log(`vertex AO: mean ${(sum / cnt).toFixed(2)} over ${cnt} verts`);
}
// 2. Roughness (skin vs fabric vs eyes/lips) and 3. fine detail normals (fabric weave, skin pores) from the albedo.
const SRC = join(repo, 'assets/src/character/MikeAlger_Texture.jpeg');
{
  const N = 1024;
  const { data: px } = await sharp(readFileSync(SRC)).resize(N, N, { kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const lum = new Float32Array(N * N), skin = new Float32Array(N * N), rough = new Uint8Array(N * N * 4), nrmTex = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    const r = px[i * 4] / 255, g = px[i * 4 + 1] / 255, b = px[i * 4 + 2] / 255;
    lum[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx > 0 ? (mx - mn) / mx : 0;
    let h = 0; if (mx > mn) { h = mx === r ? ((g - b) / (mx - mn)) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4; h *= 60; if (h < 0) h += 360; }
    skin[i] = (h < 45 || h > 345) && sat > 0.18 && sat < 0.75 && mx > 0.25 && r > g && g >= b * 0.85 ? 1 : 0;
  }
  // soften the skin mask (3x3 box twice)
  for (let pass = 0; pass < 2; pass++) { const t = skin.slice(); for (let y = 1; y < N - 1; y++) for (let x = 1; x < N - 1; x++) { let s2 = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s2 += t[(y + dy) * N + x + dx]; skin[y * N + x] = s2 / 9; } }
  // high-pass height: luminance minus a 9x9 box blur (separable)
  const blur = (src, R) => { const a = new Float32Array(N * N), out = new Float32Array(N * N);
    for (let y = 0; y < N; y++) { let acc = 0; for (let x = -R; x <= R; x++) acc += src[y * N + Math.min(N - 1, Math.max(0, x))]; for (let x = 0; x < N; x++) { a[y * N + x] = acc / (2 * R + 1); acc += src[y * N + Math.min(N - 1, x + R + 1)] - src[y * N + Math.max(0, x - R)]; } }
    for (let x = 0; x < N; x++) { let acc = 0; for (let y = -R; y <= R; y++) acc += a[Math.min(N - 1, Math.max(0, y)) * N + x]; for (let y = 0; y < N; y++) { out[y * N + x] = acc / (2 * R + 1); acc += a[Math.min(N - 1, y + R + 1) * N + x] - a[Math.max(0, y - R) * N + x]; } }
    return out; };
  const lo = blur(lum, 4); const hgt = new Float32Array(N * N); for (let i = 0; i < N * N; i++) hgt[i] = lum[i] - lo[i];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = y * N + x, sk = skin[i];
    const r = px[i * 4] / 255, g = px[i * 4 + 1] / 255, b = px[i * 4 + 2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const glossyWhite = mx > 0.8 && (mx - mn) < 0.08 ? 1 : 0;           // eye whites, teeth: wet
    const lip = sk > 0.5 && r > 0.45 && r - g > 0.18 ? 1 : 0;           // lips: slightly wet
    let ro = 0.9 * (1 - sk) + 0.52 * sk;                                 // fabric ~0.9, skin ~0.52 (oily sheen in key light)
    ro = ro * (1 - lip) + 0.4 * lip; ro = Math.min(ro, glossyWhite ? 0.3 : 1);
    ro += hgt[i] * 0.6;                                                  // micro variation
    rough[i * 4] = 255; rough[i * 4 + 1] = Math.round(255 * Math.min(1, Math.max(0.2, ro))); rough[i * 4 + 2] = 0; rough[i * 4 + 3] = 255;
    const strength = 6 * (1 - sk) + 2.5 * sk;                            // weave reads stronger than pores
    const hx = hgt[y * N + Math.min(N - 1, x + 1)] - hgt[y * N + Math.max(0, x - 1)];
    const hy = hgt[Math.min(N - 1, y + 1) * N + x] - hgt[Math.max(0, y - 1) * N + x];
    let nx = -hx * strength, ny = hy * strength, nz = 1; const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
    nrmTex[i * 4] = Math.round((nx * 0.5 + 0.5) * 255); nrmTex[i * 4 + 1] = Math.round((ny * 0.5 + 0.5) * 255); nrmTex[i * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255); nrmTex[i * 4 + 3] = 255;
  }
  const cache = join(here, '.cache');
  const ormK = await encodeKTX2({ data: rough, w: N, h: N }, 'data', cache);
  const nrmK = await encodeKTX2({ data: nrmTex, w: N, h: N }, 'normal', cache);
  const mat = doc.getRoot().listMaterials()[0];
  mat.setRoughnessFactor(1).setMetallicFactor(0)
    .setMetallicRoughnessTexture(doc.createTexture('Boxer_ORM').setImage(ormK).setMimeType('image/ktx2'))
    .setNormalTexture(doc.createTexture('Boxer_Normal').setImage(nrmK).setMimeType('image/ktx2')).setNormalScale(1);
  console.log(`roughness + detail normal maps ${N}x${N}: ${((ormK.length + nrmK.length) / 1e6).toFixed(2)} MB`);
}
// ---- gore data (assets/models/boxer_gore.bin): the blood flow map and the hit-point surface samples ----
//  flow map (FLOW x FLOW RGBA8, glTF UV space): RG = the direction "down" runs in UV space (bind pose, ×0.5+0.5),
//  B = how steep the surface is (1 vertical .. 0 level), A = 255 skin / 128 fabric / 0 no surface.
//  samples: every 3rd vertex of both meshes in its dominant joint's local space (joint index, local position and
//  normal, UV): the runtime finds the UV under a punch by the nearest sample of the struck bone.
{
  const FLOW = 512;
  const flow = new Uint8Array(FLOW * FLOW * 4);
  const root = doc.getRoot();
  const skinOf = (mesh) => root.listNodes().find((n) => n.getMesh() === mesh).getSkin();
  const joints = skinOf(root.listMeshes()[0]).listJoints();
  const ibmAll = skinOf(root.listMeshes()[0]).getInverseBindMatrices().getArray();
  const jointNames = joints.map((j) => j.getName());
  const samples = [];
  for (const mesh of root.listMeshes()) {
    const isSkin = mesh.listPrimitives()[0].listTargets().length > 0; // the body (face morphs) vs the clothing
    const skin = skinOf(mesh); const ibm = skin.getInverseBindMatrices().getArray(); const jmap = skin.listJoints().map((j) => jointNames.indexOf(j.getName()));
    for (const pr of mesh.listPrimitives()) {
      const P = pr.getAttribute('POSITION').getArray(), Nn = pr.getAttribute('NORMAL').getArray(), UV = pr.getAttribute('TEXCOORD_0').getArray();
      const J = pr.getAttribute('JOINTS_0').getArray(), W = pr.getAttribute('WEIGHTS_0').getArray(), I = pr.getIndices().getArray();
      for (let t = 0; t < I.length; t += 3) {
        const a = I[t], b = I[t + 1], c = I[t + 2];
        const e1 = [P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]], e2 = [P[c * 3] - P[a * 3], P[c * 3 + 1] - P[a * 3 + 1], P[c * 3 + 2] - P[a * 3 + 2]];
        const d1 = [UV[b * 2] - UV[a * 2], UV[b * 2 + 1] - UV[a * 2 + 1]], d2 = [UV[c * 2] - UV[a * 2], UV[c * 2 + 1] - UV[a * 2 + 1]];
        const det = d1[0] * d2[1] - d2[0] * d1[1]; if (Math.abs(det) < 1e-12) continue;
        const T = [0, 1, 2].map((k) => (e1[k] * d2[1] - e2[k] * d1[1]) / det), Bv = [0, 1, 2].map((k) => (e2[k] * d1[0] - e1[k] * d2[0]) / det);
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]; const nl = Math.hypot(...n) || 1;
        const gt = [-(n[1] / nl) * -(n[0] / nl), -1 + (n[1] / nl) * (n[1] / nl), -(n[1] / nl) * -(n[2] / nl)]; // gravity minus its normal part
        const steep = Math.hypot(...gt);
        const tt = T[0] * T[0] + T[1] * T[1] + T[2] * T[2], tb = T[0] * Bv[0] + T[1] * Bv[1] + T[2] * Bv[2], bb = Bv[0] * Bv[0] + Bv[1] * Bv[1] + Bv[2] * Bv[2];
        const tg = T[0] * gt[0] + T[1] * gt[1] + T[2] * gt[2], bg = Bv[0] * gt[0] + Bv[1] * gt[1] + Bv[2] * gt[2], dd = tt * bb - tb * tb;
        let du = 0, dv = 0; if (Math.abs(dd) > 1e-12 && steep > 1e-3) { du = (bb * tg - tb * bg) / dd; dv = (tt * bg - tb * tg) / dd; const l = Math.hypot(du, dv) || 1; du /= l; dv /= l; }
        // rasterise the triangle in UV space (with a 1.5 texel margin to close seams)
        const ux = [UV[a * 2] * FLOW, UV[b * 2] * FLOW, UV[c * 2] * FLOW], vy = [UV[a * 2 + 1] * FLOW, UV[b * 2 + 1] * FLOW, UV[c * 2 + 1] * FLOW];
        const x0 = Math.max(0, Math.floor(Math.min(...ux) - 1.5)), x1 = Math.min(FLOW - 1, Math.ceil(Math.max(...ux) + 1.5));
        const y0 = Math.max(0, Math.floor(Math.min(...vy) - 1.5)), y1 = Math.min(FLOW - 1, Math.ceil(Math.max(...vy) + 1.5));
        const area = (ux[1] - ux[0]) * (vy[2] - vy[0]) - (ux[2] - ux[0]) * (vy[1] - vy[0]); if (Math.abs(area) < 1e-9) continue;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const px = x + 0.5, py = y + 0.5;
          const w0 = ((ux[1] - px) * (vy[2] - py) - (ux[2] - px) * (vy[1] - py)) / area, w1 = ((ux[2] - px) * (vy[0] - py) - (ux[0] - px) * (vy[2] - py)) / area, w2 = 1 - w0 - w1;
          const inside = w0 >= 0 && w1 >= 0 && w2 >= 0; const o = (y * FLOW + x) * 4;
          if (!inside) { const m = Math.min(w0, w1, w2) * Math.sqrt(Math.abs(area)); if (m < -1.5 || flow[o + 3]) continue; } // margin texels only fill empty ones
          flow[o] = Math.round((du * 0.5 + 0.5) * 255); flow[o + 1] = Math.round((dv * 0.5 + 0.5) * 255); flow[o + 2] = Math.round(steep * 255); flow[o + 3] = isSkin ? 255 : 128;
        }
      }
      for (let v = 0; v < P.length / 3; v += 3) {
        let bj = 0, bw = -1; for (let k = 0; k < 4; k++) if (W[v * 4 + k] > bw) { bw = W[v * 4 + k]; bj = J[v * 4 + k]; }
        const M = ibm.subarray(bj * 16, bj * 16 + 16), x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2], nx = Nn[v * 3], ny = Nn[v * 3 + 1], nz = Nn[v * 3 + 2];
        const lx = M[0] * x + M[4] * y + M[8] * z + M[12], ly = M[1] * x + M[5] * y + M[9] * z + M[13], lz = M[2] * x + M[6] * y + M[10] * z + M[14];
        let ox = M[0] * nx + M[4] * ny + M[8] * nz, oy = M[1] * nx + M[5] * ny + M[9] * nz, oz = M[2] * nx + M[6] * ny + M[10] * nz; const ol = Math.hypot(ox, oy, oz) || 1;
        samples.push([jmap[bj], lx, ly, lz, ox / ol, oy / ol, oz / ol, UV[v * 2], UV[v * 2 + 1], isSkin ? 1 : 0]);
      }
    }
  }
  samples.sort((p, q) => p[0] - q[0]); // grouped by joint (the runtime scans one joint's range)
  const ns = samples.length, sBuf = new Float32Array(ns * 8), sJ = new Uint16Array(ns), sSkin = new Uint8Array(ns);
  samples.forEach((sm, i) => { sJ[i] = sm[0]; sBuf.set(sm.slice(1, 9), i * 8); sSkin[i] = sm[9]; });
  const range = jointNames.map(() => [0, 0]); for (let i = 0; i < ns; i++) { const r = range[sJ[i]]; if (r[1] === 0) r[0] = i; r[1] = i + 1; }
  // hitboxes fitted to this body: per region a capsule (or, for the torso's flat cross-section, two side by side) in
  // the joint's local frame, sized from the surface samples so the surface, not the air around it, is what a glove meets
  const jn = (n) => jointNames.indexOf('mixamorig' + n);
  const worldBind = (j) => { const M = ibmAll.subarray(j * 16, j * 16 + 16); return mat4Invert(Array.from(M)); };
  const toLocal = (j, p) => { const M = ibmAll.subarray(j * 16, j * 16 + 16); return [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]]; };
  const originOf = (j) => { const W = worldBind(j); return [W[12], W[13], W[14]]; };
  const pct = (arr, q) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(q * a.length))] || 0; };
  const REG = [['head', 'Head', 'HeadTop_End', 0.9, 1], ['neck', 'Neck', 'Head', 0.7, 0], ['chest', 'Spine2', 'Neck', 0.9, 1], ['abdomen', 'Spine1', 'Spine2', 0.9, 1],
    ['belly', 'Spine', 'Spine1', 0.9, 1], ['pelvis', 'Hips', 'Spine', 0.85, 1],
    ['upperarm_l', 'LeftArm', 'LeftForeArm', 0.85, 0], ['forearm_l', 'LeftForeArm', 'LeftHand', 0.85, 0], ['fist_l', 'LeftHand', 'LeftHandMiddle2', 0.9, 0],
    ['upperarm_r', 'RightArm', 'RightForeArm', 0.85, 0], ['forearm_r', 'RightForeArm', 'RightHand', 0.85, 0], ['fist_r', 'RightHand', 'RightHandMiddle2', 0.9, 0],
    ['thigh_l', 'LeftUpLeg', 'LeftLeg', 0.85, 0], ['shin_l', 'LeftLeg', 'LeftFoot', 0.85, 0], ['thigh_r', 'RightUpLeg', 'RightLeg', 0.85, 0], ['shin_r', 'RightLeg', 'RightFoot', 0.85, 0]];
  const capsules = [];
  for (const [name, jA, jB, q, twin] of REG) {
    const j = jn(jA), k = jn(jB); if (j < 0 || k < 0) throw new Error('hitbox joints ' + jA + '/' + jB);
    const b = toLocal(j, originOf(k)); const L = Math.hypot(...b); const ax = b.map((x) => x / L);
    // this joint's samples (fists: the fingers' too, in the hand's frame)
    const pts = [];
    const take = (jj) => { const [s0, s1] = range[jj]; for (let i = s0; i < s1; i++) { const lp = [sBuf[i * 8], sBuf[i * 8 + 1], sBuf[i * 8 + 2]]; pts.push(jj === j ? lp : toLocal(j, mulPoint(worldBind(jj), lp))); } };
    take(j); if (name.startsWith('fist')) jointNames.forEach((nm, jj) => { if (nm.startsWith('mixamorig' + jA) && jj !== j) take(jj); });
    if (pts.length < 8) throw new Error('too few samples for ' + name);
    // along-axis extent, and the cross-section in the joint's frame (perpendicular to the axis)
    const along = pts.map((p) => p[0] * ax[0] + p[1] * ax[1] + p[2] * ax[2]);
    const t0 = Math.min(0, pct(along, 0.03)), t1 = Math.max(L * 0.6, pct(along, 0.97));
    const perp = pts.map((p, i) => [p[0] - ax[0] * along[i], p[1] - ax[1] * along[i], p[2] - ax[2] * along[i]]);
    if (!twin) {
      const r = pct(perp.map((v) => Math.hypot(...v)), q);
      capsules.push({ name, joint: j, a: ax.map((x) => +(x * (t0 + r * 0.5)).toFixed(2)), b: ax.map((x) => +(x * (t1 - r * 0.5)).toFixed(2)), r: +r.toFixed(2) });
    } else {
      // the torso: wide side to side, shallow front to back -> two capsules side by side, radius = half the depth
      const side = [1, 0, 0].map((x, i) => x - ax[i] * ax[0]); const sl = Math.hypot(...side); const sd = side.map((x) => x / sl);
      const fwd = [ax[1] * sd[2] - ax[2] * sd[1], ax[2] * sd[0] - ax[0] * sd[2], ax[0] * sd[1] - ax[1] * sd[0]];
      const xs = perp.map((v) => v[0] * sd[0] + v[1] * sd[1] + v[2] * sd[2]), zs = perp.map((v) => v[0] * fwd[0] + v[1] * fwd[1] + v[2] * fwd[2]);
      // split along the longer cross axis (torso: side to side; head: front to back), radius = half the shorter one
      // extents of the surface (2nd-98th percentile: the outline, robust to stray samples), not of the sample cloud's bulk
      const E = 0.98, xw = (pct(xs, E) - pct(xs, 1 - E)) / 2 * q / 0.9, zw = (pct(zs, E) - pct(zs, 1 - E)) / 2 * q / 0.9, xc = (pct(xs, E) + pct(xs, 1 - E)) / 2, zc = (pct(zs, E) + pct(zs, 1 - E)) / 2;
      const r = Math.min(xw, zw), half = Math.max(0, Math.max(xw, zw) - r), alongX = xw >= zw;
      for (const sgn of [-1, 1]) {
        const off = sd.map((x, i) => x * (xc + (alongX ? sgn * half : 0)) + fwd[i] * (zc + (alongX ? 0 : sgn * half)));
        capsules.push({ name: name + (sgn < 0 ? '_a' : '_b'), joint: j, a: ax.map((x, i) => +(x * t0 + off[i]).toFixed(2)), b: ax.map((x, i) => +(x * t1 + off[i]).toFixed(2)), r: +r.toFixed(2) });
      }
    }
  }
  const hj = jn('Head');
  const eyes = ['LeftEye', 'RightEye'].map((e) => toLocal(hj, originOf(jn(e))).map((x) => +x.toFixed(2)));
  console.log('hitboxes:', capsules.map((c) => `${c.name} r${c.r}`).join(', '));
  const head = JSON.stringify({ version: 1, flowSize: FLOW, samples: ns, joints: jointNames, ranges: range, capsules, eyes, clips: res.report.clipMeta,
    units: 'joint-local (bind) centimetres, before the root scale' });
  const hb = Buffer.from(head + ' '.repeat((4 - (head.length + 4) % 4) % 4));
  const out = Buffer.concat([Buffer.from(new Uint32Array([hb.length]).buffer), hb, Buffer.from(flow.buffer), Buffer.from(sBuf.buffer), Buffer.from(sJ.buffer), Buffer.from(sSkin.buffer)]);
  writeFileSync(join(repo, 'assets/models/boxer_gore.bin'), out);
  let cov = 0; for (let i = 3; i < flow.length; i += 4) if (flow[i]) cov++;
  console.log(`gore data: flow ${FLOW}² (${(100 * cov / (FLOW * FLOW)).toFixed(0)}% covered), ${ns} surface samples, ${(out.length / 1e6).toFixed(2)} MB`);
  await sharp(Buffer.from(flow), { raw: { width: FLOW, height: FLOW, channels: 4 } }).removeAlpha().png().toFile(join(here, '.cache', 'flow-preview.png'));
}
// texture: full 2048 source in UASTC (sharpest Quest-compressible format) for the face and front.
const { data, info } = await sharp(readFileSync(SRC)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const ktx = await encodeToKTX2(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), {
  isUASTC: true, uastcLDRQualityLevel: 2, enableRDO: true, rdoQualityLevel: 1.0, needSupercompression: true, isPerceptual: true,
  isSetKTX2SRGBTransferFunc: true, generateMipmap: true, isKTX2File: true,
  imageDecoder: async () => ({ width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }) });
doc.createExtension(ALL_EXTENSIONS.find((E) => E.EXTENSION_NAME === 'KHR_texture_basisu')).setRequired(true);
const tex = doc.getRoot().listMaterials()[0].getBaseColorTexture();
tex.setImage(ktx).setMimeType('image/ktx2').setName('Boxer_BaseColor');
await doc.transform(resample({ tolerance: 1e-4 }), dedup(), prune(), quantize(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
mkdirSync(dirname(OUT), { recursive: true });
const out = await io.writeBinary(doc);
writeFileSync(OUT, out);
console.log(`tris ${T0} -> ${T1} (back ${B0} -> ~${Math.round(B0 * BACK_KEEP)}; front locked at full detail), simplify error ${maxErr.toFixed(4)}; clips ${doc.getRoot().listAnimations().length}`);
console.log(`texture ${info.width}x${info.height} UASTC ${(ktx.length / 1e6).toFixed(2)} MB; boxer.glb ${(out.length / 1e6).toFixed(2)} MB`);
