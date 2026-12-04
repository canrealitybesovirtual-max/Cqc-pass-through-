// @ts-check
import * as THREE from 'three';
import { Hitboxes } from './Hitboxes.js';
import { Strike } from './Strike.js';
import { Damage, headZone, bodyZone } from './Damage.js';
import { Reaction, reactionClips, GUARD } from './Reaction.js';
import { Face } from './Face.js';
import { Spray } from './Spray.js';
import { Gore } from './Gore.js';
import { Flinch, JOINTS as FL_JOINTS, chainFor, impulseOf } from './Flinch.js';
import { Brain, Senses, brainClips } from './Brain.js';

/**
 * The sparring partner in the room: he takes punches, reads yours, slips and covers, presses and punches back.
 *
 * Each frame (`update`): the reaction state machine picks clips; the mixer plays them with root motion (each clip's
 * hips travel is taken off the hips and moves the whole boxer, weighted through crossfades, so a big shot drives him
 * back across the floor with his feet planted); the hitboxes follow his joints; both gloves are swept against them;
 * a blow is classified (zone, severity) and becomes a reaction, a facial grimace, bruising/swelling/cuts on the body
 * and, where blood is already on the skin, flung drops. On top of the mocap, every blow drives spring-damped joints
 * (Flinch: the head snaps and the trunk gives by the glove's momentum) and shoves his body. The fight decisions are
 * Brain's (anticipation-based defence, pressing offence, footwork); his fists are swept against your gloves, head and
 * torso. He collides with the room (the scan's mesh) and keeps out of your body.
 *
 * Zero allocations per frame (temps are fields; the mixer's own interpolant pools are primed in the warm-up).
 */

/** Clear floor checked around the spot he is placed on (m; Play's placement). */
export const RING_R = 0.5;
/** He moves (footwork, knock-backs) only within this radius (m) of that spot; the room's walls stop him first. */
export const ARENA_R = 1.5;
/** Body radius against walls and furniture (m), and the closest his body comes to yours (horizontal, head to head). */
const BODY_R = 0.26, SEP = 0.42;
/** Turn rate toward the player (rad/s). */
const TURN = 2.6;
/** His fist: a sphere (m) 70% of the way from the wrist to the middle knuckle. Faster than SWING (m/s) it whooshes;
 * slower than LAND it is a push, not a punch. */
const FIST_R = 0.05, SWING = 4.5, LAND = 2.2;
/** Probe heights (m above his floor) for walls and furniture. */
const PROBE_LO = 0.45, PROBE_HI = 1.15;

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
    { const fi = H.joints.indexOf('mixamorigLeftFoot'); this._ankle0 = fi >= 0 ? this.rest[fi].elements[13] : 0.08; }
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
    const want = new Set([...reactionClips(), ...brainClips()]);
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
    // ── b0.4: physics flinch, the fight brain, his fists, his feet ──
    this.flinch = new Flinch();
    /** @type {THREE.Bone[]} */ this.flBones = FL_JOINTS.map((j) => { const b = byName.get('mixamorig' + j.name); if (!b) throw new Error(`Boxer: bone ${j.name} missing`); return b; });
    this.flIndex = Object.fromEntries(FL_JOINTS.map((j, i) => [j.name, i]));
    this.brain = new Brain(H.clips, rand);
    this.senses = new Senses();
    const jb = (/** @type {string} */ n) => { const b = byName.get('mixamorig' + n); if (!b) throw new Error(`Boxer: bone ${n} missing`); return /** @type {THREE.Bone} */ (b); };
    this.wrist = [jb('LeftHand'), jb('RightHand')];
    this.knuckle = [jb('LeftHandMiddle1'), jb('RightHandMiddle1')];
    this.spine1 = jb('Spine1'); this.spine2 = jb('Spine2');
    this.feet = [jb('LeftFoot'), jb('RightFoot')];
    /** Fists: position now and last frame (world), landed/whooshed this attack. */
    this.fist = new Float64Array(6); this.fistPrev = new Float64Array(6); this.fistInit = false;
    this.fistDone = [false, false]; this.whooshed = [false, false];
    /** Feet: ankle height in his rest pose (m above his floor), lifted flags, last step time, last height. */
    this.ankleRest = 0.08; this.footUp = [false, false]; this.footT = new Float64Array(2); this.footY = new Float64Array(2);
    /** Room probes (his frame): forward, back, his left, his right are clear for a step. */
    this.probeT = 0; this.clear = [true, true, true, true];
    this.youHurt = 0; this.hitsOnYou = 0; this.blocksByYou = 0; this.prevState = 'guard'; this.atkSeq = -1;
    /** Sound, haptics and the hit flash, set by Play: { sound(key,x,y,z,gain,rate), ui(key,gain), haptic(hand,i,ms), hurt(sev) }. */
    /** @type {{ sound: Function, ui: Function, haptic: Function, hurt: Function }|null} */ this.fx = null;
    this._q = new THREE.Quaternion(); this._ax = new THREE.Vector3(); this._mv = new Float64Array(2);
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
    this.fistInit = false; this.probeT = 0; this.ankleRest = this._ankle0;
    if (keep && was) return; // moved with his damage, blood and state
    this.reaction = new Reaction(this.reaction.meta, this.rand);
    this.damage = new Damage(this.rand);
    this.seq = -1;
    this.nWet = 0;
    this.gore.reset();
    this.flinch.reset(); this.brain.reset(); this.youHurt = 0; this.hitsOnYou = 0; this.blocksByYou = 0;
    this.prevState = 'guard'; this.atkSeq = -1; this.probeT = 0;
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
    const R = this.reaction, D = this.damage, F = this.flinch, root = this.root;
    D.update(dt);
    R.update(dt, D.dazed);
    if (R.gotUp) D.getUp();
    const c = Math.cos(this.yaw), sn = Math.sin(this.yaw);
    // your gloves (tracked before he decides: he reads them)
    if (input) {
      this.strike.gloves[0].track(input.left.hasFist ? input.left.fist : null, dt);
      this.strike.gloves[1].track(input.right.hasFist ? input.right.fist : null, dt);
    }
    // ── what he perceives, and what he does ──
    if (player.valid) {
      this.sense(dt, player, c, sn);
      const cmd = this.brain.think(dt, this.senses);
      if (cmd.type === 'attack') R.attack(cmd.clip, cmd.offset, cmd.ts);
      else if (cmd.type === 'evade') R.evade(cmd.clip, cmd.offset, cmd.ts);
      else if (cmd.type === 'step') R.step(cmd.clip);
      // he turns to face you: fully in his guard and footwork, while a punch is loading, not mid-slip or reeling
      const st = R.state, rate = st === 'guard' || st === 'step' ? TURN : st === 'attack' && R.t < 0.35 ? TURN * 0.8 : 0;
      if (rate > 0) {
        let d = Math.atan2(player.head.x - root.position.x, player.head.z - root.position.z) - this.yaw; d = Math.atan2(Math.sin(d), Math.cos(d));
        const step = rate * dt;
        this.yaw += d > step ? step : d < -step ? -step : d;
      }
    }
    if (R.seq !== this.seq) {
      this.seq = R.seq; this.play(R.clip, R.offset, R.fade, R.loop, R.timeScale);
      if (R.state === 'attack') { // a new punch: his breath goes out with it
        this.fistDone[0] = this.fistDone[1] = false; this.whooshed[0] = this.whooshed[1] = false;
        this.sfxHead('box_exhale', 0.55 + 0.3 * this.rand(), 0.94 + 0.12 * this.rand());
      }
    }
    if (this.cur) this.cur.timeScale = R.timeScale;
    if (R.state === 'down' && this.prevState !== 'down') this.sfx('box_fall', root.position.x, root.position.y + 0.3, root.position.z, 1, 0.95 + 0.1 * this.rand());
    this.prevState = R.state;
    // animate; then the flinch on top (its springs, then each joint's rotation in its parent's frame)
    F.tone = (1 - 0.45 * D.dazed) * (R.state === 'evade' ? 1.3 : 1);
    this.mixer.update(dt);
    F.step(dt);
    for (let j = 0; j < this.flBones.length; j++) {
      const o = j * 3, x = F.th[o], y = F.th[o + 1], z = F.th[o + 2], a = Math.hypot(x, y, z);
      if (a < 1e-5) continue;
      this.flBones[j].quaternion.premultiply(this._q.setFromAxisAngle(this._ax.set(x / a, y / a, z / a), a));
    }
    // his punches find your height: the trunk bends toward your head over the punch
    if (R.state === 'attack' && player.valid) {
      const m = this.reaction.meta[R.clip], tp = Math.max(m.reachLT ?? 0.4, m.reachRT ?? 0.4), env = Math.max(0, 1 - Math.abs(R.t - tp) / (tp + 0.1));
      const S = this.senses, pitch = Math.max(-0.18, Math.min(0.32, -Math.atan2(S.youY, Math.max(0.3, S.dist)))) * env * 0.5;
      if (pitch !== 0) { this.bend(this.spine1, c, -sn, pitch); this.bend(this.spine2, c, -sn, pitch); }
    }
    const sc = root.scale.x * this.rmScale;
    if (F.dip < -1e-4) this.hips.position.y += F.dip / sc; // his knees give on a hard shot
    // root travel (every weighted action) and the flinch's shove, out of your body, inside his arena, off the walls
    this._v.set(0, 0, 0);
    for (let i = 0; i < this.actionList.length; i++) this.travel(this.actionList[i]);
    let mx = (this._v.x * c + this._v.z * sn) * sc, mz = (-this._v.x * sn + this._v.z * c) * sc;
    F.rootStep(dt, this._mv); mx += this._mv[0]; mz += this._mv[1];
    if (player.valid) {
      const dx = root.position.x + mx - player.head.x, dz = root.position.z + mz - player.head.z, d = Math.hypot(dx, dz);
      if (d < SEP && d > 1e-4) { mx += dx / d * (SEP - d); mz += dz / d * (SEP - d); }
    }
    this.move(mx, mz);
    root.position.y = this.ring[1];
    root.rotation.y = this.yaw;
    root.updateMatrixWorld(true);
    this.hb.update(this.jointWorld, dt);
    // the face
    const sw = D.swell;
    const fi = this.faceIn;
    fi.dazed = D.dazed; fi.swellL = sw.eye_l + sw.brow_l * 0.5; fi.swellR = sw.eye_r + sw.brow_r * 0.5; fi.down = R.state === 'down' || R.state === 'out';
    this.face.update(dt, fi, /** @type {any} */ (this.body.morphTargetInfluences));
    // your gloves on him
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    if (input) for (let h = 0; h < 2; h++) {
      const b = this.strike.test(/** @type {0|1} */ (h), fx, fz);
      if (b) this.onBlow(b);
    }
    // his fists on you; his feet on the floor
    this.fists(dt, player);
    this.footfalls(t, dt);
    this.youHurt = Math.max(0, this.youHurt - dt * 0.08);
    // bleeding sources accumulate blood on the skin (CPU estimate, for the drops)
    for (let i = 0; i < this.nWet; i++) { const o = i * 4 + 3; this.wet[o] = Math.min(3, this.wet[o] * Math.exp(-dt / 90) + dt * 0.08); }
    this.spray.step(dt, root.position.y, this._ray);
    this.gore.draw(this.spray, t);
    this.gore.update(dt);
  }

  /** @private rotate a bone by `a` rad about a world axis (x, 0, z), in its parent's frame */
  bend(bone, x, z, a) {
    const e = /** @type {THREE.Object3D} */ (bone.parent).matrixWorld.elements;
    const sx = Math.hypot(e[0], e[1], e[2]) || 1, sy = Math.hypot(e[4], e[5], e[6]) || 1, sz = Math.hypot(e[8], e[9], e[10]) || 1;
    const ax = (e[0] * x + e[2] * z) / sx, ay = (e[4] * x + e[6] * z) / sy, az = (e[8] * x + e[10] * z) / sz, l = Math.hypot(ax, ay, az) || 1;
    bone.quaternion.premultiply(this._q.setFromAxisAngle(this._ax.set(ax / l, ay / l, az / l), a));
  }

  /** @private move his root by (mx, mz) (world, m): kept in his arena, stopped and slid along walls and furniture */
  move(mx, mz) {
    const p = this.root.position, W = this.world;
    const ax = p.x + mx - this.ring[0], az = p.z + mz - this.ring[2], ad = Math.hypot(ax, az);
    if (ad > ARENA_R) { mx = this.ring[0] + ax * ARENA_R / ad - p.x; mz = this.ring[2] + az * ARENA_R / ad - p.z; }
    const l = Math.hypot(mx, mz);
    if (l < 1e-6) return;
    if (W && W.built && !this.free(p.x, p.z, mx, mz, l)) {
      this.flinch.vx = this.flinch.vz = 0; // he hits the wall: the shove stops there
      if (Math.abs(mx) > 1e-6 && this.free(p.x, p.z, mx, 0, Math.abs(mx))) mz = 0;
      else if (Math.abs(mz) > 1e-6 && this.free(p.x, p.z, 0, mz, Math.abs(mz))) mx = 0;
      else return;
    }
    p.x += mx; p.z += mz;
  }

  /** @private is the room clear for his body from (x, z) along (mx, mz) (length l), at knee and chest height? */
  free(x, z, mx, mz, l) {
    const W = this.world, k = (l + BODY_R) / l, ex = x + mx * k, ez = z + mz * k, y = this.ring[1];
    return W.segmentClear(x, y + PROBE_LO, z, ex, y + PROBE_LO, ez) && W.segmentClear(x, y + PROBE_HI, z, ex, y + PROBE_HI, ez);
  }

  /** @private fill the brain's senses (his frame: origin his head, +X his left, +Z his front) */
  sense(dt, P, c, sn) {
    const S = this.senses, R = this.reaction, he = this.head.matrixWorld.elements, hx = he[12], hy = he[13], hz = he[14];
    S.state = R.state; S.stateT = R.t;
    S.dist = Math.hypot(P.head.x - hx, P.head.z - hz);
    S.youY = P.head.y - hy;
    for (let h = 0; h < 2; h++) {
      const g = this.strike.gloves[h], o = h * 3;
      S.gHas[h] = g.has;
      if (!g.has) continue;
      const wx = g.p[0] - hx, wz = g.p[2] - hz, k = g.hi * 3, vx = g.hv[k], vz = g.hv[k + 2];
      S.gp[o] = wx * c - wz * sn; S.gp[o + 1] = g.p[1] - hy; S.gp[o + 2] = wx * sn + wz * c;
      S.gv[o] = vx * c - vz * sn; S.gv[o + 1] = g.hv[k + 1]; S.gv[o + 2] = vx * sn + vz * c;
    }
    S.dazed = this.damage.dazed; S.bodyLoad = this.damage.bodyLoad;
    S.youHurt = Math.min(1, this.youHurt);
    const ux = (P.head.x - hx) / (S.dist || 1), uz = (P.head.z - hz) / (S.dist || 1);
    S.youBack = P.vel ? P.vel.x * ux + P.vel.z * uz : 0;
    // the room around him, 4 times a second: is there floor for a step (forward, back, his left, his right)?
    if ((this.probeT -= dt) <= 0) {
      this.probeT = 0.25;
      const W = this.world, p = this.root.position;
      for (let i = 0; i < 4; i++) {
        // his frame → world: forward (sn, c), back, left (c, -sn), right
        const dx = i === 0 ? sn : i === 1 ? -sn : i === 2 ? c : -c, dz = i === 0 ? c : i === 1 ? -c : i === 2 ? -sn : sn;
        const ex = p.x + dx * 0.45 - this.ring[0], ez = p.z + dz * 0.45 - this.ring[2];
        this.clear[i] = Math.hypot(ex, ez) <= ARENA_R && (!W || !W.built || this.free(p.x, p.z, dx * 0.45, dz * 0.45, 0.45));
      }
      S.canFwd = this.clear[0]; S.canBack = this.clear[1]; S.canLeft = this.clear[2]; S.canRight = this.clear[3];
    }
  }

  /** @private his fists, swept against your gloves (a block), head and torso; and the swing's whoosh */
  fists(dt, P) {
    const F = this.fist, Q = this.fistPrev, R = this.reaction;
    for (let h = 0; h < 2; h++) {
      const w = this.wrist[h].matrixWorld.elements, k = this.knuckle[h].matrixWorld.elements, o = h * 3;
      Q[o] = F[o]; Q[o + 1] = F[o + 1]; Q[o + 2] = F[o + 2];
      F[o] = w[12] + (k[12] - w[12]) * 0.7; F[o + 1] = w[13] + (k[13] - w[13]) * 0.7; F[o + 2] = w[14] + (k[14] - w[14]) * 0.7;
    }
    if (!this.fistInit) { Q.set(F); this.fistInit = true; return; }
    if (R.state !== 'attack' || dt <= 0) return;
    for (let h = 0; h < 2; h++) {
      const o = h * 3, dx = F[o] - Q[o], dy = F[o + 1] - Q[o + 1], dz = F[o + 2] - Q[o + 2], speed = Math.hypot(dx, dy, dz) / dt;
      if (speed > SWING && !this.whooshed[h]) { this.whooshed[h] = true; this.sfx('box_whoosh', F[o], F[o + 1], F[o + 2], Math.min(1, (speed - SWING) / 4 + 0.4), 0.9 + speed * 0.025); }
      if (this.fistDone[h] || speed < LAND || !P.valid) continue;
      for (let s = 1; s <= 8; s++) {
        const f = s / 8, x = Q[o] + dx * f, y = Q[o + 1] + dy * f, z = Q[o + 2] + dz * f;
        // your gloves first: a block
        let hit = 0, gi = -1;
        for (let g = 0; g < 2; g++) {
          const G = this.strike.gloves[g];
          if (G.has && Math.hypot(x - G.p[0], y - G.p[1], z - G.p[2]) < 0.065 + FIST_R) { hit = 3; gi = g; break; }
        }
        if (!hit && Math.hypot(x - P.head.x, y - P.head.y, z - P.head.z) < P.headRadius + FIST_R) hit = 1;
        if (!hit && segDist(x, y, z, P.torsoTop, P.torsoBottom) < P.torsoRadius + FIST_R) hit = 2;
        if (!hit) continue;
        this.fistDone[h] = true;
        const sev = Math.min(1.5, (speed / 7) ** 2);
        if (hit === 3) {
          this.blocksByYou++;
          this.sfx('box_guard', x, y, z, 0.5 + 0.5 * Math.min(1, sev), 0.95 + 0.1 * this.rand());
          this.haptic(gi, 0.35 + 0.5 * Math.min(1, sev), 45);
        } else {
          this.hitsOnYou++;
          this.youHurt += sev * (hit === 1 ? 0.5 : 0.3);
          if (this.fx) { this.fx.ui('box_hit_me', 0.6 + 0.4 * Math.min(1, sev), hit === 1 ? 1 : 0.85); this.fx.hurt(hit === 1 ? sev : sev * 0.5); }
          this.haptic(0, 0.6 + 0.4 * Math.min(1, sev), hit === 1 ? 90 : 60); this.haptic(1, 0.6 + 0.4 * Math.min(1, sev), hit === 1 ? 90 : 60);
        }
        break;
      }
    }
  }

  /** @private a foot lifting and planting again: a step on the floor (soft for a shuffle, firm for a step) */
  footfalls(t, dt) {
    const y0 = this.ring[1] + this.ankleRest;
    for (let f = 0; f < 2; f++) {
      const e = this.feet[f].matrixWorld.elements, y = e[13] - y0, vy = dt > 0 ? (y - this.footY[f]) / dt : 0;
      this.footY[f] = y;
      if (!this.footUp[f]) { if (y > 0.035) this.footUp[f] = true; continue; }
      if (y < 0.012) {
        this.footUp[f] = false;
        if (t - this.footT[f] < 0.18) continue;
        this.footT[f] = t;
        this.sfx('box_step', e[12], this.ring[1] + 0.02, e[14], Math.min(1, 0.3 + Math.max(0, -vy) * 0.8), 0.92 + 0.16 * this.rand());
      }
    }
  }

  /** @private a sound at a point (Play's audio) */
  sfx(key, x, y, z, gain, rate) { if (this.fx) this.fx.sound(key, x, y, z, gain, rate); }

  /** @private a sound at his mouth */
  sfxHead(key, gain, rate) { const e = this.head.matrixWorld.elements; this.sfx(key, e[12], e[13], e[14], gain, rate); }

  /** @private a haptic pulse on your hand (0 left, 1 right) */
  haptic(h, i, ms) { if (this.fx) this.fx.haptic(h, i, ms); }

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
    const seq0 = R.seq;
    R.onBlow(d, dX, dY, dZ);
    this.knock(b, d, R.seq !== seq0);
    // the sound of it: glove on face, on the body, on his guard; a grunt when it hurts
    const g = Math.min(1, 0.25 + 0.75 * Math.min(1, d.severity)), rt = 0.92 + 0.16 * this.rand();
    this.sfx(d.react === 'block' ? 'box_guard' : d.head ? 'box_face' : 'box_body', b.x, b.y, b.z, g, rt);
    if (d.react !== 'block' && d.react !== 'light' && this.rand() < 0.75) this.sfxHead('box_grunt', 0.5 + 0.4 * Math.min(1, d.effect), 0.9 + 0.2 * this.rand());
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

  /**
   * @private the blow's momentum into his body: angular impulses down the struck chain (r × J about each joint) and a
   * shove of the whole body; less where a mocap reaction already carries the hit
   */
  knock(b, d, clip) {
    const ch = chainFor(b.region), F = this.flinch;
    if (!ch.joints.length) return;
    const vl = Math.hypot(b.vx, b.vy, b.vz) || 1, J = impulseOf(b.speed, ch.m) * (clip ? 0.55 : 1);
    const jx = b.vx / vl * J, jy = b.vy / vl * J, jz = b.vz / vl * J;
    for (let k = 0; k < ch.joints.length; k++) {
      const j = this.flIndex[ch.joints[k]], bone = this.flBones[j], e = bone.matrixWorld.elements;
      const rx = b.x - e[12], ry = b.y - e[13], rz = b.z - e[14];
      F.impulse(j, ry * jz - rz * jy, rz * jx - rx * jz, rx * jy - ry * jx, /** @type {THREE.Object3D} */ (bone.parent).matrixWorld.elements, ch.share[k]);
    }
    // the trunk takes the linear momentum (a guard blow mostly stays in the arms); hard shots buckle the knees
    const share = d.react === 'block' ? 0.35 : 1;
    F.push(jx * share, jz * share, d.react === 'block' ? 0 : Math.min(1, Math.max(0, d.effect - 0.35) * 1.5 + 0.5 * this.damage.dazed * Math.min(1, d.severity)));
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
      last: { ...this.lastBlow }, brain: { ...this.brain.stats, stamina: +this.brain.stamina.toFixed(2) }, onYou: { hits: this.hitsOnYou, blocked: this.blocksByYou } };
  }
}

/** Distance from a point to a segment (THREE.Vector3 ends). */
function segDist(x, y, z, A, B) {
  const ux = B.x - A.x, uy = B.y - A.y, uz = B.z - A.z, l2 = ux * ux + uy * uy + uz * uz;
  let f = l2 > 1e-9 ? ((x - A.x) * ux + (y - A.y) * uy + (z - A.z) * uz) / l2 : 0;
  f = f < 0 ? 0 : f > 1 ? 1 : f;
  return Math.hypot(x - A.x - ux * f, y - A.y - uy * f, z - A.z - uz * f);
}
