// @ts-check
import * as THREE from 'three';
import { Hitboxes } from './Hitboxes.js';
import { Strike } from './Strike.js';
import { Damage, headZone, bodyZone } from './Damage.js';
import { Reaction, reactionClips, GUARD } from './Reaction.js';
import { Face } from './Face.js';
import { Spray } from './Spray.js';
import { Gore } from './Gore.js';

/**
 * The sparring partner in the room (b0.2: he takes punches; his own attacks come next).
 *
 * Each frame (`update`): the reaction state machine picks clips; the mixer plays them with root motion (each clip's
 * hips travel is taken off the hips and moves the whole boxer, weighted through crossfades, so a big shot drives him
 * back across the floor with his feet planted); the hitboxes follow his joints; both gloves are swept against them;
 * a blow is classified (zone, severity) and becomes a reaction, a facial grimace, bruising/swelling/cuts on the body
 * and, where blood is already on the skin, flung drops. Between blows he turns to keep facing you and steps in or
 * back to keep his distance.
 *
 * Zero allocations per frame (temps are fields; the mixer's own interpolant pools are primed in the warm-up).
 */

/** Distance he keeps from the player's head (horizontal, m): steps in past FAR, back inside NEAR. */
const NEAR = 0.75, FAR = 1.55;
/** His ring: he moves (footwork, knock-backs) only within this radius (m) of the spot he was placed on, on its floor. */
export const RING_R = 0.5;
/** Turn rate toward the player (rad/s). */
const TURN = 2.4;

export class Boxer {
  /**
   * @param {{ renderer: THREE.WebGLRenderer, scene: THREE.Scene, model: { scene: THREE.Group, animations: THREE.AnimationClip[] },
   *   gore: import('./GoreData.js').GoreData, rand?: () => number }} o
   */
  constructor({ renderer, scene, model, gore, rand = Math.random }) {
    this.root = model.scene;
    this.root.visible = false;
    scene.add(this.root);
    /** @type {THREE.SkinnedMesh[]} */ const meshes = [];
    this.root.traverse((o) => { if (/** @type {any} */ (o).isSkinnedMesh) meshes.push(/** @type {THREE.SkinnedMesh} */ (o)); });
    if (!meshes.length) throw new Error('Boxer: no skinned mesh');
    for (const m of meshes) m.frustumCulled = false; // the bind-pose bounds do not follow the animation
    this.meshes = meshes;
    this.body = meshes.find((m) => m.morphTargetInfluences && m.morphTargetInfluences.length) || meshes[0];
    const H = gore.header;
    /** Bones in the bake's joint order. */
    const byName = new Map();
    this.root.traverse((o) => { if (/** @type {any} */ (o).isBone) byName.set(o.name, o); });
    this.bones = H.joints.map((n) => { const b = byName.get(n); if (!b) throw new Error(`Boxer: bone ${n} missing`); return /** @type {THREE.Bone} */ (b); });
    this.jointWorld = this.bones.map((b) => b.matrixWorld.elements);
    this.hips = this.bones[0];
    this.head = this.bones[H.joints.indexOf('mixamorigHead')];
    this.eyeY = (H.eyes[0][1] + H.eyes[1][1]) / 2;
    this.eyeZ = (H.eyes[0][2] + H.eyes[1][2]) / 2;
    this.skin = this.body.skeleton;

    // the rest pose: each joint's matrix in root space, and every vertex skinned in it (the position map's source:
    // one space for both meshes, whatever their quantisation or bind matrices)
    this.root.updateMatrixWorld(true);
    const rootInv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    /** @type {THREE.Matrix4[]} */ this.rest = this.bones.map((b) => new THREE.Matrix4().multiplyMatrices(rootInv, b.matrixWorld));
    /** @type {THREE.BufferGeometry[]} */ const restGeos = [];
    const v = new THREE.Vector3();
    for (const m of meshes) {
      m.skeleton.update();
      const n = m.geometry.attributes.position.count, P = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { m.getVertexPosition(i, v); v.applyMatrix4(m.matrixWorld).applyMatrix4(rootInv); P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z; }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(P, 3));
      g.setAttribute('uv', m.geometry.attributes.uv);
      if (m.geometry.index) g.setIndex(m.geometry.index);
      restGeos.push(g);
    }
    this.hb = new Hitboxes(H.capsules, { samples: gore.samples, ranges: H.ranges });
    this.strike = new Strike(this.hb);
    this.damage = new Damage(rand);
    this.reaction = new Reaction(H.clips, rand);
    this.face = new Face(this.body.morphTargetDictionary || {}, rand);
    this.spray = new Spray(96, rand);
    this.gore = new Gore(renderer, gore, meshes, restGeos, scene);
    this.rand = rand;

    // ── animation: one action per clip used, root motion taken off the hips ──
    this.mixer = new THREE.AnimationMixer(this.root);
    const want = new Set([...reactionClips(), 'Short_Step_Forward', 'Step_Backward']);
    /** @type {Record<string, THREE.AnimationAction>} */ this.actions = {};
    /** Per action: root travel samples (hips-parent units, relative to the clip's start), its times, last sample time. */
    this.rm = new Map();
    /** His ring's centre and floor height (world). */
    this.ring = new Float64Array(3);
    const hipsTrack = `${this.hips.name}.position`;
    for (const clip of model.animations) {
      if (!want.has(clip.name)) continue;
      const a = this.mixer.clipAction(clip);
      this.actions[clip.name] = a;
      const tr = clip.tracks.find((t) => t.name === hipsTrack);
      const loops = GUARD.includes(clip.name) || clip.name === 'Gen_Dazed';
      if (tr) {
        const v = tr.values, n = tr.times.length, x0 = v[0], z0 = v[2];
        const dx = new Float32Array(n), dz = new Float32Array(n);
        for (let k = 0; k < n; k++) { dx[k] = v[k * 3] - x0; dz[k] = v[k * 3 + 2] - z0; v[k * 3] = x0; v[k * 3 + 2] = z0; }
        // looping guards: no travel (they sway in place)
        this.rm.set(a, { times: tr.times, dx: loops ? null : dx, dz: loops ? null : dz, last: 0, k: 0 });
      }
    }
    for (const n of want) if (!this.actions[n]) throw new Error(`Boxer: clip ${n} missing`);
    this.actionList = Object.values(this.actions);
    this.faceIn = { dazed: 0, swellL: 0, swellR: 0, down: false };
    /** @type {THREE.AnimationAction|null} */ this.cur = null;
    this.seq = -1;

    this.yaw = 0;
    this.has = false;
    this.time = 0;
    this.blows = 0;
    this.lastBlow = { zone: '', speed: 0, type: '', react: '', cut: 0 };
    // temps
    this._m = new THREE.Matrix4(); this._m2 = new THREE.Matrix4(); this._v = new THREE.Vector3(); this._v2 = new THREE.Vector3();
    this._rayOut = { dist: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, kind: '', surface: '', enemy: -1, part: '' };
    /** @type {any} */ this.world = null;
    this._ray = (/** @type {number} */ ox, /** @type {number} */ oy, /** @type {number} */ oz, /** @type {number} */ dx, /** @type {number} */ dy,
      /** @type {number} */ dz, /** @type {number} */ max, /** @type {Float64Array} */ out) => {
      const w = this.world;
      if (!w || !w.built || !w.raycast(ox, oy, oz, dx, dy, dz, max, this._rayOut)) return false;
      out[0] = this._rayOut.dist; out[1] = this._rayOut.nx; out[2] = this._rayOut.ny; out[3] = this._rayOut.nz;
      return true;
    };
    // the swelling's reach (≈ 1.2 cm at full) in the meshes' local units
    this.root.updateMatrixWorld(true);
    /** Root travel is in the hips' parent's units (the rig's cm): its scale within the root, to metres. */
    this.rmScale = /** @type {THREE.Object3D} */ (this.hips.parent).matrixWorld.getMaxScaleOnAxis() / this.root.matrixWorld.getMaxScaleOnAxis();
    this.gore.setSwellScale(0.012 / this.body.matrixWorld.getMaxScaleOnAxis());
    // bind-pose sizes: units per metre for stamps
    this.bindPerM = 1;
    /** Bleeding sources the drops can come from (bind space xyz, blood on the skin there). */
    this.wet = new Float32Array(8 * 4);
    this.nWet = 0;
  }

  /** Everything to draw in the warm-up (all programs: both meshes, drops, splats). */
  warmObjects() { return [this.root, ...this.gore.warmObjects()]; }

  /** @param {boolean} on */
  setWarm(on) {
    this.root.visible = on || this.has;
    this.gore.setWarm(on);
    if (on) { // prime the mixer's pools: a crossfade and the face morphs
      this.play(GUARD[0], 0, 0.3, true, 1);
      this.play(GUARD[1], 0, 0.3, true, 1);
      this.mixer.update(1 / 72);
    }
  }

  /** At load (after construction, before the warm-up baseline). */
  warmUp() {
    this.gore.warmUp();
  }

  /**
   * Put him in the room, facing a direction.
   * @param {number} x @param {number} y floor height @param {number} z @param {number} yaw
   */
  place(x, y, z, yaw, keep = false) {
    this.root.position.set(x, y, z);
    this.ring[0] = x; this.ring[1] = y; this.ring[2] = z;
    this.yaw = yaw;
    this.root.rotation.set(0, yaw, 0);
    this.root.visible = true;
    const was = this.has;
    this.has = true;
    this.hb.has = false; // no sweep across the move
    if (keep && was) return; // moved with his damage, blood and state
    this.reaction = new Reaction(this.reaction.meta, this.rand);
    this.damage = new Damage(this.rand);
    this.seq = -1;
    this.nWet = 0;
    this.gore.reset();
  }

  hide() { this.has = false; this.root.visible = false; this.gore.drops.count = 0; }

  /** @private start a clip (crossfade from the current one) */
  play(name, offset, fade, loop, timeScale) {
    const a = this.actions[name];
    if (!a) return;
    const prev = this.cur;
    a.reset();
    a.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    a.clampWhenFinished = true;
    a.time = offset;
    a.timeScale = timeScale;
    a.setEffectiveWeight(1);
    a.play();
    if (prev && prev !== a) prev.crossFadeTo(a, fade, false);
    else a.fadeIn(fade);
    const r = this.rm.get(a);
    if (r) { r.last = offset; r.k = 0; }
    this.cur = a;
  }

  /** @private root travel of one action this frame, added into _v (hips-parent units, weighted) */
  travel(a) {
    const r = this.rm.get(a);
    if (!r || !r.dx || !a.enabled) return;
    const w = a.getEffectiveWeight();
    const t = a.time;
    if (w <= 0 || t === r.last) { r.last = t; return; }
    if (t < r.last) { r.last = t; return; } // restarted
    const sx = this.sampleRM(r, r.last, r.dx), sz = this.sampleRM(r, r.last, r.dz);
    const ex = this.sampleRM(r, t, r.dx), ez = this.sampleRM(r, t, r.dz);
    r.last = t;
    this._v.x += (ex - sx) * w; this._v.z += (ez - sz) * w;
  }

  /** @private linear sample of a root-travel curve */
  sampleRM(r, t, arr) {
    const T = r.times, n = T.length;
    if (t <= T[0]) return arr[0];
    if (t >= T[n - 1]) return arr[n - 1];
    let k = r.k;
    if (T[k] > t) k = 0;
    while (k < n - 2 && T[k + 1] < t) k++;
    r.k = k;
    const f = (t - T[k]) / (T[k + 1] - T[k]);
    return arr[k] + (arr[k + 1] - arr[k]) * f;
  }

  /**
   * @param {number} dt @param {number} t seconds
   * @param {{ left: { hasGrip: boolean, grip: Float32Array }, right: { hasGrip: boolean, grip: Float32Array } }|null} input
   * @param {{ head: THREE.Vector3, valid: boolean }} player
   * @param {any} world
   */
  update(dt, t, input, player, world) {
    if (!this.has) return;
    this.world = world;
    this.time = t;
    const R = this.reaction, D = this.damage;
    D.update(dt);
    R.update(dt, D.dazed);
    if (R.gotUp) D.getUp();
    // footwork and facing in his guard
    const root = this.root;
    if (player.valid) {
      const dx = player.head.x - root.position.x, dz = player.head.z - root.position.z, dist = Math.hypot(dx, dz);
      if (R.state === 'guard') {
        const want = Math.atan2(dx, dz);
        let d = want - this.yaw; d = Math.atan2(Math.sin(d), Math.cos(d));
        const step = TURN * dt;
        this.yaw += d > step ? step : d < -step ? -step : d;
        // a step only where his ring has room for it (~0.3 m), else he holds his ground
        const ux = dx / (dist || 1), uz = dz / (dist || 1), px = root.position.x - this.ring[0], pz = root.position.z - this.ring[2];
        if (dist > FAR && Math.abs(d) < 0.5 && Math.hypot(px + ux * 0.3, pz + uz * 0.3) <= RING_R) R.step('Short_Step_Forward');
        else if (dist < NEAR && Math.hypot(px - ux * 0.3, pz - uz * 0.3) <= RING_R) R.step('Step_Backward');
      }
    }
    if (R.seq !== this.seq) { this.seq = R.seq; this.play(R.clip, R.offset, R.fade, R.loop, R.timeScale); }
    if (this.cur) this.cur.timeScale = R.timeScale;
    // animate; root travel from every weighted action
    this.mixer.update(dt);
    this._v.set(0, 0, 0);
    for (let i = 0; i < this.actionList.length; i++) this.travel(this.actionList[i]);
    const s = root.scale.x * this.rmScale, c = Math.cos(this.yaw), sn = Math.sin(this.yaw);
    root.position.x += (this._v.x * c + this._v.z * sn) * s;
    root.position.z += (-this._v.x * sn + this._v.z * c) * s;
    // he stays in his ring, on its floor (the house's floor height under him can be a rug edge or a scan error)
    const rx = root.position.x - this.ring[0], rz = root.position.z - this.ring[2], rd = Math.hypot(rx, rz);
    if (rd > RING_R) { root.position.x = this.ring[0] + rx * RING_R / rd; root.position.z = this.ring[2] + rz * RING_R / rd; }
    root.position.y = this.ring[1];
    root.rotation.y = this.yaw;
    root.updateMatrixWorld(true);
    this.hb.update(this.jointWorld, dt);
    // the face
    const sw = D.swell;
    const fi = this.faceIn;
    fi.dazed = D.dazed; fi.swellL = sw.eye_l + sw.brow_l * 0.5; fi.swellR = sw.eye_r + sw.brow_r * 0.5; fi.down = R.state === 'down' || R.state === 'out';
    this.face.update(dt, fi, /** @type {any} */ (this.body.morphTargetInfluences));
    // the gloves
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    if (input) {
      this.strike.gloves[0].track(input.left.hasGrip ? input.left.grip : null, dt);
      this.strike.gloves[1].track(input.right.hasGrip ? input.right.grip : null, dt);
      for (let h = 0; h < 2; h++) {
        const b = this.strike.test(/** @type {0|1} */ (h), fx, fz);
        if (b) this.onBlow(b);
      }
    }
    // bleeding sources accumulate blood on the skin (CPU estimate, for the drops)
    for (let i = 0; i < this.nWet; i++) { const o = i * 4 + 3; this.wet[o] = Math.min(3, this.wet[o] * Math.exp(-dt / 90) + dt * 0.08); }
    this.spray.step(dt, root.position.y, this._ray);
    this.gore.draw(this.spray, t);
    this.gore.update(dt);
  }

  /**
   * World point → his rest-pose body space (root-local, where the position map lives), through the struck joint.
   * @param {number} joint @param {THREE.Vector3} p (world) @param {THREE.Vector3} out
   * @returns {number} rest-space units per metre
   */
  toBind(joint, p, out) {
    const M = this._m.copy(this.bones[joint].matrixWorld).invert().premultiply(this.rest[joint]);
    out.copy(p).applyMatrix4(M);
    const e = M.elements;
    return Math.hypot(e[0], e[1], e[2]);
  }

  /** @private one blow landed: damage, reaction, face, gore, drops */
  onBlow(b) {
    const D = this.damage, R = this.reaction;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    // into his frame (+X his left, +Z his front)
    const lnx = b.nx * c - b.nz * s, lnz = b.nx * s + b.nz * c;
    const vl = Math.hypot(b.vx, b.vy, b.vz) || 1;
    const dX = (b.vx * c - b.vz * s) / vl, dY = b.vy / vl, dZ = (b.vx * s + b.vz * c) / vl;
    let zone;
    const P = this._v2.set(b.x, b.y, b.z);
    if (b.region === 'head') {
      const L = this._v.copy(P).applyMatrix4(this._m.copy(this.head.matrixWorld).invert());
      zone = headZone(L.x, L.y, L.z, this.eyeY, this.eyeZ); // the head's local frame: the bake's units
    } else zone = bodyZone(b.region, lnx, lnz);
    const d = D.hit(zone, b.speed, b.type);
    R.onBlow(d, dX, dY, dZ);
    this.face.hit(d.effect, d.react === 'winded');
    this.blows++;
    const lb = this.lastBlow; lb.zone = zone; lb.speed = b.speed; lb.type = b.type; lb.react = d.react; lb.cut = d.cut;
    if (d.react === 'block') return;
    // the body: a bruise/swelling stamp around the bind-pose contact, smearing along the glove's slide
    const per = this.toBind(this.hb.joint[b.capsule], P, this._v);
    const bx = this._v.x, by = this._v.y, bz = this._v.z;
    const rad = (0.022 + 0.02 * Math.min(1, d.severity)) * per;
    const vn = b.vx * b.nx + b.vy * b.ny + b.vz * b.nz;
    const tx = (b.vx - vn * b.nx) * 0.03 * per, ty = (b.vy - vn * b.ny) * 0.03 * per, tz = (b.vz - vn * b.nz) * 0.03 * per;
    // the tangential slide in bind space (the struck bone's rotation; translation cancels in a direction)
    this._v.set(b.x + tx / per, b.y + ty / per, b.z + tz / per);
    this.toBind(this.hb.joint[b.capsule], this._v, this._v);
    this.gore.stamp(bx, by, bz, rad, d.bruise, d.swell, 0, 0.5, this._v.x - bx, this._v.y - by, this._v.z - bz, 0.8);
    if (d.cut > 0) {
      // a split: the skin tears along the bone ridge under it (brow, cheekbone: across the face), ~2 cm long
      const hx = this.head.matrixWorld.elements, hl = Math.hypot(hx[0], hx[1], hx[2]) || 1;
      for (let k = -1; k <= 1; k++) {
        this._v.set(b.x + hx[0] / hl * 0.008 * k, b.y + hx[1] / hl * 0.008 * k, b.z + hx[2] / hl * 0.008 * k);
        this.toBind(this.hb.joint[b.capsule], this._v, this._v);
        this.gore.stamp(this._v.x, this._v.y, this._v.z, 0.005 * per, 0, 0, d.cut * (k === 0 ? 1 : 0.6), 0);
      }
      this.addWet(bx, by, bz, per);
    }
    if (d.nosebleed > 0) {
      // the nostrils: just under and behind the nose tip, in the head's frame (bake cm)
      this._v.set(0, this.eyeY - 5.6, this.eyeZ + 2.2).applyMatrix4(this.head.matrixWorld);
      const pn = this.toBind(this.hb.joint[b.capsule], this._v, this._v);
      this.gore.stamp(this._v.x, this._v.y, this._v.z, 0.008 * pn, 0, 0, d.nosebleed, 0);
      this.addWet(this._v.x, this._v.y, this._v.z, pn);
    }
    // drops: only blood already on the skin near the blow is flung
    let wet = 0;
    for (let i = 0; i < this.nWet; i++) {
      const o = i * 4, dd = Math.hypot(this.wet[o] - bx, this.wet[o + 1] - by, this.wet[o + 2] - bz) / per;
      if (dd < 0.08) wet = Math.max(wet, this.wet[o + 3] * (1 - dd / 0.08));
    }
    const n = Math.round(Math.min(40, wet * d.spray * 30));
    if (n > 0) this.spray.emit(b.x, b.y, b.z, b.nx, b.ny, b.nz, b.vx, b.vy, b.vz, n, d.spray);
  }

  /** @private a bleeding place (bind space), for the drops */
  addWet(x, y, z, per) {
    for (let i = 0; i < this.nWet; i++) {
      const o = i * 4;
      if (Math.hypot(this.wet[o] - x, this.wet[o + 1] - y, this.wet[o + 2] - z) / per < 0.03) { this.wet[o + 3] += 0.3; return; }
    }
    const i = this.nWet < 8 ? this.nWet++ : (this.blows % 8), o = i * 4;
    this.wet[o] = x; this.wet[o + 1] = y; this.wet[o + 2] = z; this.wet[o + 3] = 0.3;
  }

  /** For the session record. */
  report() {
    const D = this.damage;
    return { blows: this.blows, headLoad: +D.headLoad.toFixed(3), bodyLoad: +D.bodyLoad.toFixed(3), knockdowns: this.reaction.knockdowns,
      state: this.reaction.state, gore: { ok: this.gore.ok, why: this.gore.why || undefined, ticks: this.gore.ticks, simMaxMs: +this.gore.simMaxMs.toFixed(2) },
      last: { ...this.lastBlow } };
  }
}
