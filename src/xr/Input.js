// @ts-check
/**
 * Controller input, read once per XR frame into preallocated state
 * (allocation-free after construction).
 *
 * Per hand: grip pose and target-ray pose as column-major Float32Array(16)
 * in the reference space, analog trigger and squeeze, A/B (X/Y on the left),
 * thumbstick (click + axes), and press/release edges with hysteresis.
 *
 * xr-standard mapping (Quest Touch): buttons 0 trigger, 1 squeeze, 3 stick
 * click, 4 A/X, 5 B/Y; axes 2/3 = stick x/y.
 *
 * The fist (b0.5): `fist` is the boxing glove's pose, the same frame for a
 * controller and a tracked hand: origin the fist's centre, -Z the knuckles'
 * direction (the punching face), +Y the back of the hand. A controller: the
 * grip's position (the fist's centroid) with the target ray's rotation (a
 * fist punching forward points the controller forward). A tracked hand
 * (`hand-tracking`, no controller held): from the wrist, middle knuckle and
 * index / pinky metacarpal joints (`fillPoses`, one call, no allocation).
 */

/**
 * @typedef {{ present: boolean, source: XRInputSource|null,
 *   hasGrip: boolean, grip: Float32Array, hasRay: boolean, ray: Float32Array,
 *   trigger: number, squeeze: number, a: boolean, b: boolean, stick: boolean, sx: number, sy: number,
 *   triggerDown: boolean, triggerUp: boolean, squeezeDown: boolean, squeezeUp: boolean,
 *   aDown: boolean, aUp: boolean, bDown: boolean, bUp: boolean, stickDown: boolean,
 *   triggerHeld: boolean, squeezeHeld: boolean, aHeldS: number, bHeldS: number,
 *   _a: boolean, _b: boolean, _stick: boolean }} HandState
 */

/** Trigger break / reset (CQC's tested values) and grip grab / release. */
export const TRIGGER_BREAK = 0.72;
export const TRIGGER_RESET = 0.4;
export const SQUEEZE_GRAB = 0.55;
export const SQUEEZE_RELEASE = 0.35;

/** Hand joints read for the fist (WebXR Hand Input names). */
export const JOINTS = Object.freeze(['wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  ...['index', 'middle', 'ring', 'pinky'].flatMap((f) => ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map((b) => `${f}-finger-${b}`))]);
/** Indices into JOINTS used for the fist. */
const WRIST = 0, MID_PROX = 11, INDEX_META = 5, PINKY_META = 20;

/** @returns {HandState} */
function hand() {
  return {
    present: false, source: null,
    hasGrip: false, grip: new Float32Array(16), hasRay: false, ray: new Float32Array(16),
    trigger: 0, squeeze: 0, a: false, b: false, stick: false, sx: 0, sy: 0,
    triggerDown: false, triggerUp: false, squeezeDown: false, squeezeUp: false,
    aDown: false, aUp: false, bDown: false, bUp: false, stickDown: false,
    triggerHeld: false, squeezeHeld: false, aHeldS: 0, bHeldS: 0,
    _a: false, _b: false, _stick: false,
    hasFist: false, fist: new Float32Array(16), /** 'controller' | 'hand' | '' */ fistFrom: '',
    /** @type {any} */ _hand: null, /** @type {any[]|null} */ _spaces: null,     /** A tracked hand's joints this frame (JOINTS order, 16 floats each) and radii (m). */
    hasJoints: false, joints: new Float32Array(JOINTS.length * 16), radii: new Float32Array(JOINTS.length),
  };
}

export class Input {
  constructor() {
    this.left = hand();
    this.right = hand();
    /** Number of hand-tracking sources seen this frame. */
    this.hands = 0;
  }

  /**
   * @param {XRSession} session
   * @param {XRFrame} [frame] when given (with `space`), grip and ray poses are read
   * @param {XRReferenceSpace|null} [space]
   * @param {number} [dt] seconds, for held-button timers
   */
  update(session, frame, space, dt = 0) {
    const L = this.left, R = this.right;
    L.present = R.present = false;
    L.hasGrip = R.hasGrip = L.hasRay = R.hasRay = L.hasFist = R.hasFist = L.hasJoints = R.hasJoints = false;
    L.fistFrom = R.fistFrom = '';
    this.hands = 0;
    const srcs = session.inputSources;
    for (let i = 0; i < srcs.length; i++) {
      const s = srcs[i];
      const h = s.handedness === 'left' ? L : s.handedness === 'right' ? R : null;
      if (s.hand) {
        this.hands++;
        if (h && frame && space && !h.hasFist) handFist(h, s.hand, frame, space, h === L);
        continue;
      }
      const gp = s.gamepad;
      if (!gp || !h) continue;
      const b = gp.buttons, ax = gp.axes;
      h.present = true;
      h.source = s;
      h.trigger = b.length > 0 ? b[0].value : 0;
      h.squeeze = b.length > 1 ? b[1].value : 0;
      h.stick = b.length > 3 ? b[3].pressed : false;
      h.a = b.length > 4 ? b[4].pressed : false;
      h.b = b.length > 5 ? b[5].pressed : false;
      h.sx = ax.length > 2 ? ax[2] : 0;
      h.sy = ax.length > 3 ? ax[3] : 0;
      if (frame && space) {
        if (s.gripSpace) {
          const p = frame.getPose(s.gripSpace, space);
          if (p) { h.grip.set(p.transform.matrix); h.hasGrip = true; }
        }
        const r = frame.getPose(s.targetRaySpace, space);
        if (r) { h.ray.set(r.transform.matrix); h.hasRay = true; }
        if (h.hasGrip) { // the glove: grip position, ray rotation (grip rotation without a ray)
          h.fist.set(h.hasRay ? h.ray : h.grip);
          h.fist[12] = h.grip[12]; h.fist[13] = h.grip[13]; h.fist[14] = h.grip[14];
          h.hasFist = true; h.fistFrom = 'controller';
        }
      }
    }
    edges(L, dt);
    edges(R, dt);
  }
}

/**
 * @param {HandState} h
 * @param {number} dt
 */
function edges(h, dt) {
  if (!h.present) { h.trigger = h.squeeze = 0; h.a = h.b = h.stick = false; h.sx = h.sy = 0; h.source = null; }
  const tWas = h.triggerHeld, sWas = h.squeezeHeld;
  h.triggerHeld = h.trigger > TRIGGER_BREAK ? true : h.trigger < TRIGGER_RESET ? false : tWas;
  h.squeezeHeld = h.squeeze > SQUEEZE_GRAB ? true : h.squeeze < SQUEEZE_RELEASE ? false : sWas;
  h.triggerDown = h.triggerHeld && !tWas;
  h.triggerUp = !h.triggerHeld && tWas;
  h.squeezeDown = h.squeezeHeld && !sWas;
  h.squeezeUp = !h.squeezeHeld && sWas;
  h.aDown = h.a && !h._a;
  h.aUp = !h.a && h._a;
  h.bDown = h.b && !h._b;
  h.bUp = !h.b && h._b;
  h.stickDown = h.stick && !h._stick;
  h.aHeldS = h.a ? h.aHeldS + dt : 0;
  h.bHeldS = h.b ? h.bHeldS + dt : 0;
  h._a = h.a;
  h._b = h.b;
  h._stick = h.stick;
}

/**
 * A tracked hand's fist pose into h.fist (see the header). The joint spaces are looked up once per XRHand.
 * @param {HandState} h @param {any} hand XRHand @param {any} frame XRFrame @param {any} space @param {boolean} left
 */
export function handFist(h, hand, frame, space, left) {
  if (h._hand !== hand) { h._hand = hand; h._spaces = JOINTS.map((n) => hand.get(n)); }
  const S = /** @type {any[]} */ (h._spaces), J = h.joints;
  for (let k = 0; k < S.length; k++) if (!S[k]) return;
  let ok = false;
  if (typeof frame.fillPoses === 'function') { try { ok = frame.fillPoses(S, space, J); } catch { ok = false; } }
  else {
    ok = true;
    for (let k = 0; k < S.length && ok; k++) { const p = frame.getJointPose(S[k], space); if (p) { J.set(p.transform.matrix, k * 16); h.radii[k] = p.radius || 0.01; } else ok = false; }
  }
  if (!ok) return;
  if (typeof frame.fillJointRadii === 'function') { try { if (!frame.fillJointRadii(S, h.radii)) h.radii.fill(0.01); } catch { h.radii.fill(0.01); } }
  h.hasJoints = true;
  fistFromJoints(J, left, h.fist);
  h.hasFist = true; h.fistFrom = 'hand';
}

/**
 * The fist frame from the hand's joint matrices (JOINTS order, 16 floats each, column-major; only translations are used).
 * Pure; exported for tests.
 * @param {ArrayLike<number>} J @param {boolean} left @param {Float32Array} out
 */
export function fistFromJoints(J, left, out) {
  const w = WRIST * 16 + 12, m = MID_PROX * 16 + 12, ix = INDEX_META * 16 + 12, px = PINKY_META * 16 + 12;
  const wx = J[w], wy = J[w + 1], wz = J[w + 2], mx = J[m], my = J[m + 1], mz = J[m + 2];
  // forward: wrist → middle knuckle; across: pinky → index (the thumb side)
  let fx = mx - wx, fy = my - wy, fz = mz - wz;
  const fl = Math.hypot(fx, fy, fz) || 1; fx /= fl; fy /= fl; fz /= fl;
  const lx = J[ix] - J[px], ly = J[ix + 1] - J[px + 1], lz = J[ix + 2] - J[px + 2];
  // back of the hand: f × l (right hand), l × f (left)
  let ux = fy * lz - fz * ly, uy = fz * lx - fx * lz, uz = fx * ly - fy * lx;
  if (left) { ux = -ux; uy = -uy; uz = -uz; }
  const ul = Math.hypot(ux, uy, uz) || 1; ux /= ul; uy /= ul; uz /= ul;
  // Z = -forward, Y = up, X = Y × Z
  const zx = -fx, zy = -fy, zz = -fz;
  const xx = uy * zz - uz * zy, xy = uz * zx - ux * zz, xz = ux * zy - uy * zx;
  out[0] = xx; out[1] = xy; out[2] = xz; out[3] = 0;
  out[4] = ux; out[5] = uy; out[6] = uz; out[7] = 0;
  out[8] = zx; out[9] = zy; out[10] = zz; out[11] = 0;
  // the fist's centre: 60% of the way from the wrist to the middle knuckle, 1.5 cm toward the palm
  out[12] = wx + (mx - wx) * 0.6 - ux * 0.015; out[13] = wy + (my - wy) * 0.6 - uy * 0.015; out[14] = wz + (mz - wz) * 0.6 - uz * 0.015; out[15] = 1;
  return out;
}

