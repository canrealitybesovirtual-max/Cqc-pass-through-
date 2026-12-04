// @ts-check
/**
 * The boxer's face: blinks, the flinch and grimace of a blow, a dazed slackness, and eyes closing as they swell.
 * Writes morph-target weights by name (the 16 the bake kept). Pure; no allocation per frame.
 *
 * - Blinks every 2-6 s (150 ms: fast close, slower open); a dazed man blinks slowly and his lids droop.
 * - A blow: the eyes shut by reflex for ~120 ms, then the grimace (squint, brows down, nose wrinkled, upper lip
 *   raised) fades over ~0.6 s; a hard blow drops the jaw.
 * - Swelling around an eye closes it in proportion (a closed eye stays closed).
 * - Winded (solar plexus) or tired: the mouth opens to breathe.
 */

const NAMES = ['Blink_L', 'Blink_R', 'BrowsDown_L', 'BrowsDown_R', 'BrowsUp_L', 'BrowsUp_R', 'Squint_L', 'Squint_R', 'Jaw_Down', 'MouthOpen',
  'Frown_L', 'Frown_R', 'NoseScrunch_L', 'NoseScrunch_R', 'UpperLipUp_L', 'UpperLipUp_R'];

export class Face {
  /**
   * @param {Record<string, number>} dict morph name → index (three's morphTargetDictionary)
   * @param {() => number} [rand]
   */
  constructor(dict, rand = Math.random) {
    this.rand = rand;
    /** Index of each known morph in the mesh's influences (-1 when the mesh lacks it). */
    this.idx = Int16Array.from(NAMES.map((n) => (n in dict ? dict[n] : -1)));
    this.w = new Float32Array(NAMES.length);
    this.blinkIn = 1 + rand() * 3;
    this.blinkT = -1;
    this.flinch = 0;
    this.pain = 0;
    this.winded = 0;
    this.t = 0;
  }

  /** A blow landed. @param {number} effect 0..1+ @param {boolean} winded */
  hit(effect, winded = false) {
    this.flinch = 0.12;
    this.pain = Math.min(1, Math.max(this.pain, 0.35 + effect));
    if (winded) this.winded = 1;
  }

  /**
   * @param {number} dt
   * @param {{ dazed: number, swellL: number, swellR: number, down: boolean }} s
   * @param {Float32Array|number[]} influences the mesh's morphTargetInfluences (written)
   */
  update(dt, s, influences) {
    this.t += dt;
    const w = this.w;
    // blink
    if (this.blinkT < 0 && (this.blinkIn -= dt) <= 0) { this.blinkT = 0; this.blinkIn = (2 + this.rand() * 4) * (1 + s.dazed); }
    let blink = 0;
    if (this.blinkT >= 0) {
      const T = this.blinkT += dt / (1 + s.dazed);
      blink = T < 0.05 ? T / 0.05 : T < 0.08 ? 1 : T < 0.16 ? 1 - (T - 0.08) / 0.08 : 0;
      if (T >= 0.16) this.blinkT = -1;
    }
    if (this.flinch > 0) { this.flinch -= dt; blink = 1; }
    this.pain *= Math.exp(-dt / 0.6);
    this.winded *= Math.exp(-dt / 4);
    const p = this.pain, d = s.dazed, droop = d * (0.35 + 0.1 * Math.sin(this.t * 1.3)) + (s.down ? 0.25 : 0);
    const shutL = Math.min(1, Math.max(0, (s.swellL - 0.25) * 1.1)), shutR = Math.min(1, Math.max(0, (s.swellR - 0.25) * 1.1));
    w[0] = Math.min(1, Math.max(blink, droop, shutL, p * 0.35));
    w[1] = Math.min(1, Math.max(blink, droop, shutR, p * 0.35));
    w[2] = w[3] = Math.min(1, p * 0.7);
    w[4] = w[5] = Math.min(1, d * 0.3);
    w[6] = Math.min(1, p * 0.8 + s.swellL * 0.4); w[7] = Math.min(1, p * 0.8 + s.swellR * 0.4);
    const breath = 0.5 + 0.5 * Math.sin(this.t * (2.2 + 3 * this.winded));
    w[8] = Math.min(1, p * p * 0.5 + d * 0.25 + this.winded * 0.25 * breath);
    w[9] = Math.min(1, this.winded * (0.35 + 0.35 * breath) + d * 0.15);
    w[10] = w[11] = Math.min(1, p * 0.45);
    w[12] = w[13] = Math.min(1, p * 0.6);
    w[14] = w[15] = Math.min(1, p * 0.5);
    for (let i = 0; i < w.length; i++) if (this.idx[i] >= 0) influences[this.idx[i]] = w[i];
  }
}

export { NAMES as FACE_MORPHS };
