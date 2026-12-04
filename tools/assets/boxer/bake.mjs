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
    if (isBody) parts.body = g; else parts.clothes.push(g);
  }
  report.mats = [...mats];
  const inv = U.map((b) => bindInv.get(b) || b.matrixWorld.clone().invert());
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
  report.bones = allBones.length; report.morphs = Object.keys(body.morphTargetDictionary || {}).length; report.hipsY = hips.position.y; report.clips = [];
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
  mixer.stopAllAction(); mixer.uncacheRoot(ch);
  allBones.forEach((b, i) => { b.position.copy(rest[i][0]); b.quaternion.copy(rest[i][1]); b.scale.copy(rest[i][2]); }); ch.updateMatrixWorld(true);
  const glb = await new GLTFExporter().parseAsync(ch, { binary: true, animations: anims, onlyVisible: false });
  const u8 = new Uint8Array(glb); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return { report, b64: btoa(s) };
}, clips);
await browser.close(); srv.close();
console.log(`${res.report.bones} bones, ${res.report.morphs} morphs, ${res.report.clips.length} clips, bind error ${res.report.maxBindErr.toExponential(1)}`);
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
