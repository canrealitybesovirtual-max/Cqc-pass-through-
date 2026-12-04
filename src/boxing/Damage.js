// @ts-check
/**
 * What a blow does to the boxer: where it landed (zone), how hard (severity from the glove's impact energy), his
 * accumulated concussive and body load, and the tissue response (bruise, swelling, cuts, nosebleed). Pure; no
 * allocation per blow (the result object is reused).
 *
 * The model, in brief:
 * - Severity s = (v / 7 m/s)²: kinetic energy of the glove-and-forearm at impact relative to a hard, committed punch.
 * - Head blows add concussive load weighted by how much head rotation they cause: hooks and uppercuts and the chin,
 *   jaw and temple (long lever, rotational acceleration) far more than the forehead. Load recovers slowly. A single
 *   blow past ~0.9 or a total past 1 drops him; past 0.6 he is dazed.
 * - Body blows add body load; a hard shot to the liver drops him after a delay (the vagal response: he takes a step
 *   and then folds), the solar plexus winds him.
 * - Tissue over bone splits (brow, cheekbone, bridge of the nose, lips on teeth): a cut's chance rises with severity
 *   and with the swelling already there. A blow to the nose often starts a nosebleed without a cut.
 * - Gloves and forearms are the guard: a block, no gore.
 */

/** Zones the head is divided into (head-local frame: +X his left, +Y up, +Z forward; cm, from the bake). */
export const HEAD_ZONES = ['chin', 'jaw_l', 'jaw_r', 'mouth', 'nose', 'cheek_l', 'cheek_r', 'eye_l', 'eye_r', 'brow_l', 'brow_r',
  'forehead', 'temple_l', 'temple_r', 'crown', 'back'];
export const BODY_ZONES = ['throat', 'neck', 'chest', 'ribs_l', 'ribs_r', 'solar', 'liver', 'spleen', 'stomach', 'kidney_l', 'kidney_r',
  'back_body', 'low', 'guard', 'leg'];

/**
 * Head zone of a contact point in the head's local frame (cm), given the eyes' height and depth there.
 * @param {number} x @param {number} y @param {number} z @param {number} eyeY @param {number} eyeZ
 */
export function headZone(x, y, z, eyeY, eyeZ) {
  const dy = y - eyeY, ax = Math.abs(x), s = x >= 0 ? 'l' : 'r';
  if (z < eyeZ - 11) return 'back';
  if (dy > 3.5) return z > eyeZ - 4 ? 'forehead' : ax > 5 ? `temple_${s}` : 'crown';
  if (ax > 5.5 && z < eyeZ - 2) return dy > -3 ? `temple_${s}` : `jaw_${s}`;
  if (dy > 0.9) return `brow_${s}`;
  if (dy > -1.5) return ax > 1.6 ? `eye_${s}` : 'nose';
  if (dy > -5.5) return ax < 2 ? 'nose' : `cheek_${s}`;
  if (dy > -9) return ax < 3 ? 'mouth' : `jaw_${s}`;
  return ax < 3.5 ? 'chin' : `jaw_${s}`;
}

/**
 * Body zone of a blow from its region and the surface normal in the boxer's frame (+X his left, +Z his front).
 * @param {string} region @param {number} nx @param {number} nz
 */
export function bodyZone(region, nx, nz) {
  const front = nz > 0.45, back = nz < -0.45, s = nx >= 0 ? 'l' : 'r';
  switch (region) {
    case 'neck': return front ? 'throat' : 'neck';
    case 'chest': return back ? 'back_body' : front ? 'chest' : `ribs_${s}`;
    case 'abdomen': return back ? `kidney_${s}` : front && Math.abs(nx) < 0.35 ? 'solar' : s === 'r' ? 'liver' : 'spleen';
    case 'belly': return back ? `kidney_${s}` : front && Math.abs(nx) < 0.5 ? 'stomach' : s === 'r' ? 'liver' : `ribs_${s}`;
    case 'pelvis': return back ? 'back_body' : 'low';
    case 'upperarm_l': case 'upperarm_r': case 'forearm_l': case 'forearm_r': case 'fist_l': case 'fist_r': return 'guard';
    default: return 'leg';
  }
}

/** Concussive weight of a head zone (rotation it causes per unit energy). */
const CONC = { chin: 1.8, jaw_l: 1.5, jaw_r: 1.5, mouth: 1.1, nose: 0.9, cheek_l: 0.8, cheek_r: 0.8, eye_l: 0.7, eye_r: 0.7, brow_l: 0.7, brow_r: 0.7,
  forehead: 0.5, temple_l: 1.6, temple_r: 1.6, crown: 0.4, back: 1.2, throat: 0.6, neck: 0.5 };
/** Body-load weight of a body zone. */
const BODY = { liver: 2.0, solar: 1.6, kidney_l: 1.4, kidney_r: 1.4, spleen: 1.2, stomach: 1.0, ribs_l: 1.0, ribs_r: 1.0, low: 1.0,
  chest: 0.6, back_body: 0.5, throat: 0.8, neck: 0.3, leg: 0.15, guard: 0 };
/** How readily the skin over a zone splits (bone close beneath). */
const CUT = { brow_l: 1.0, brow_r: 1.0, cheek_l: 0.6, cheek_r: 0.6, nose: 0.5, mouth: 0.7, eye_l: 0.35, eye_r: 0.35, chin: 0.3, forehead: 0.4,
  jaw_l: 0.15, jaw_r: 0.15, temple_l: 0.2, temple_r: 0.2 };
/** How much a zone swells (loose tissue around the eye socket swells most). */
const SWELL = { eye_l: 1.0, eye_r: 1.0, brow_l: 0.9, brow_r: 0.9, cheek_l: 0.8, cheek_r: 0.8, mouth: 0.7, nose: 0.6, forehead: 0.4, jaw_l: 0.3, jaw_r: 0.3, chin: 0.2 };
const TYPE = { straight: 1.0, hook: 1.35, uppercut: 1.3 };

/** @typedef {'block'|'light'|'medium'|'heavy'|'knockdown'|'liver'|'winded'} React */

export class DamageResult {
  constructor() {
    this.zone = ''; this.head = false;
    this.severity = 0; // energy relative to a hard punch
    this.effect = 0; // severity weighted by zone and punch type
    /** @type {React} */ this.react = 'light';
    this.delay = 0; // seconds before the reaction (liver shot)
    this.bruise = 0; this.swell = 0; // 0..1 stamp strengths
    this.cut = 0; // new bleed rate (0 = no cut), mL/s-ish units for the blood sim
    this.nosebleed = 0; // nostril bleed rate (0 = none)
    this.spray = 0; // 0..1 how hard the blow flings blood already on the skin
  }
}

export class Damage {
  /** @param {() => number} [rand] */
  constructor(rand = Math.random) {
    this.rand = rand;
    this.headLoad = 0;
    this.bodyLoad = 0;
    /** Swelling per zone (0..1+), grows with blows, never heals within a fight. */
    this.swell = Object.fromEntries(HEAD_ZONES.map((z) => [z, 0]));
    this.cuts = Object.fromEntries(HEAD_ZONES.map((z) => [z, 0]));
    this.knockdowns = 0;
    this.out = new DamageResult();
  }

  /** Dazed 0..1 (wobbly legs, unfocused eyes). */
  get dazed() {
    const d = (this.headLoad - 0.45) / 0.4;
    return d < 0 ? 0 : d > 1 ? 1 : d;
  }

  /**
   * @param {string} zone @param {number} speed approach speed (m/s) @param {'straight'|'hook'|'uppercut'} type
   * @returns {DamageResult} (reused)
   */
  hit(zone, speed, type) {
    const o = this.out, s = (speed / 7) ** 2;
    o.zone = zone; o.severity = s; o.delay = 0; o.bruise = 0; o.swell = 0; o.cut = 0; o.nosebleed = 0; o.spray = 0;
    o.head = zone in this.swell;
    if (zone === 'guard') {
      o.effect = s * 0.1; o.react = 'block';
      if (s > 1.2) this.headLoad += (s - 1.2) * 0.05; // driven through the guard into his own face
      return o;
    }
    let eff;
    if (o.head) {
      eff = s * (CONC[zone] ?? 1) * TYPE[type];
      this.headLoad += eff * 0.3;
      o.bruise = Math.min(1, 0.25 + s * 0.7);
      const sw = (SWELL[zone] ?? 0) * s * 0.35;
      this.swell[zone] += sw; o.swell = Math.min(1, sw * 2);
      const cm = CUT[zone] ?? 0;
      const pCut = cm * ((s - 0.3) * 1.3 + this.swell[zone] * 0.5 + this.cuts[zone] * 0.4);
      if (cm > 0 && this.rand() < pCut) { this.cuts[zone] += 1; o.cut = (0.4 + 0.8 * Math.min(1.5, s)) * (0.6 + 0.4 * cm); }
      if (zone === 'nose' && s > 0.15 && this.rand() < (s - 0.15) * 2 + 0.2) o.nosebleed = 0.3 + 0.7 * Math.min(1.5, s);
      if ((zone === 'mouth' || zone === 'chin') && s > 0.35 && this.rand() < s * 0.6) o.cut = Math.max(o.cut, 0.3 + 0.4 * s); // lip split on the teeth
      o.spray = Math.min(1, s * 1.2);
    } else {
      eff = s * (BODY[zone] ?? 0.5) * (type === 'hook' || type === 'uppercut' ? 1.2 : 1);
      this.bodyLoad += eff * 0.3;
      if (zone === 'throat' || zone === 'neck') this.headLoad += s * CONC[zone] * 0.15;
      o.bruise = Math.min(1, 0.15 + s * 0.5);
    }
    o.effect = eff;
    // the reaction
    const kdHead = o.head && (eff > 0.9 ? this.rand() < (eff - 0.7) / 0.5 + this.headLoad * 0.4 : this.headLoad >= 1);
    if (kdHead || this.bodyLoad >= 1.2) {
      o.react = 'knockdown'; this.knockdowns++;
    } else if (zone === 'liver' && eff > 0.6 && this.rand() < (eff - 0.4) * 1.2) {
      o.react = 'liver'; o.delay = 0.5 + this.rand() * 0.9; this.knockdowns++;
    } else if (zone === 'solar' && eff > 0.5) {
      o.react = 'winded';
    } else o.react = eff < 0.2 ? 'light' : eff < 0.5 ? 'medium' : 'heavy';
    return o;
  }

  /** Recovery between blows. @param {number} dt */
  update(dt) {
    this.headLoad = Math.max(0, this.headLoad - dt * 0.006);
    this.bodyLoad = Math.max(0, this.bodyLoad - dt * 0.01);
  }

  /** Back on his feet after a count: some of the load clears, the swelling and cuts stay. */
  getUp() {
    this.headLoad *= 0.55;
    this.bodyLoad *= 0.4;
  }
}
