// @ts-check
/**
 * The boxer's body response to blows: which mocap clip plays, from where, how fast, and how it hands back to his
 * guard. Pure; the animator (Boxer.js) follows `seq`/`clip`/`offset`/`fade`/`loop` and sets `timeScale` each frame.
 *
 * - Clip choice matches physics: among the clips of the blow's severity tier, the one whose baked head displacement
 *   (`GoreData` clip meta, boxer frame: +X his left, +Y up, +Z his front) best follows the glove's direction wins,
 *   with a little randomness and no immediate repeats. A hook from his left snaps his head to his right, an uppercut
 *   lifts it, a straight drives it back.
 * - Timing: a struck head peaks ~0.1-0.15 s after impact, so the clip starts that far before its own head peak, with
 *   a crossfade short enough to read as a snap (60-90 ms). Every clip ends in the guard, so the hand-back is seamless.
 * - Knockdowns go to one knee (the mocap's own fall): fast down, a held count (5-8 s, longer when hurt worse), then
 *   the rise. A liver shot lands, he takes a beat (the delay), then folds. Three knockdowns: he stays down.
 * - Dazed: past half his concussive load the guard idle becomes the loose, swaying guard.
 */

const POOLS = {
  head_light: ['Light_Hit_To_Head', 'Light_Hit_To_Head_2', 'Light_Hit_To_Head_3', 'Head_Hit_2', 'Head_Hit_3', 'Medium_Hit_To_Head_2'],
  head_medium: ['Head_Hit', 'Medium_Hit_To_Head', 'Medium_Hit_To_Head_3', 'Side_Hit', 'Receive_Uppercut_To_The_Face', 'Medium_Hit_To_Head_2'],
  head_heavy: ['Big_Hit_To_Head', 'Big_Side_Hit', 'Big_Hit_To_Head_2', 'Receiving_An_Uppercut', 'Head_Hit_4', 'Center_Block'],
  body_light: ['Hit_To_Body', 'Receive_Stomach_Uppercut'],
  body_heavy: ['Big_Kidney_Hit', 'Receive_Stomach_Uppercut', 'Hit_To_Body'],
  block: ['Left_Block', 'Left_Block_2', 'Right_Block'],
};
export const GUARD = ['Boxing_3', 'Idle'];
export const DAZED = 'Gen_Dazed';
/** Knockdown clips: [name, playback speed going down, clip time on the knee (held), speed of the rise]. */
const KD_HEAD = { clip: 'Gen_Get_Up', down: 2.6, knee: 2.6, rise: 1 };
const KD_BODY = { clip: 'Livershot_Knockdown', down: 1.15, knee: 0.95, rise: 1 };
/** How long before the clip's head peak the clip starts (s): the head peaks this long after impact. */
const LEAD = 0.13;

/** @typedef {import('./GoreData.js').ClipMeta} ClipMeta */
/** @typedef {'guard'|'react'|'attack'|'evade'|'step'|'pending'|'falling'|'down'|'rising'|'out'} RState */

/** Every clip name Reaction can ask for (for warm-up and asserting the bake). */
export function reactionClips() {
  return [...new Set([...Object.values(POOLS).flat(), ...GUARD, DAZED, KD_HEAD.clip, KD_BODY.clip])];
}

export class Reaction {
  /**
   * @param {Record<string, ClipMeta>} meta
   * @param {() => number} [rand]
   */
  constructor(meta, rand = Math.random) {
    for (const n of reactionClips()) if (!meta[n]) throw new Error(`Reaction: clip ${n} missing from the bake`);
    this.meta = meta;
    this.rand = rand;
    /** @type {RState} */ this.state = 'guard';
    this.seq = 0; // bumps on every clip change
    this.clip = GUARD[0]; this.offset = 0; this.fade = 0.3; this.loop = true; this.timeScale = 1;
    this.t = 0; // clip time
    this.last = '';
    this.pendingT = 0; // liver shot delay left
    this.hold = 0; // count left on the knee
    /** @type {typeof KD_HEAD|null} */ this.kd = null;
    this.dazed = 0;
    this.knockdowns = 0;
    /** Set when he is back up after a knockdown (the caller clears some damage), once. */
    this.gotUp = false;
  }

  /** @private */
  play(clip, offset, fade, loop, timeScale = 1) {
    this.clip = clip; this.offset = offset; this.fade = fade; this.loop = loop; this.timeScale = timeScale;
    this.t = offset; this.last = clip; this.seq++;
  }

  /** @private best clip of a pool for a head/body movement direction */
  pick(pool, dx, dy, dz) {
    let best = POOLS[pool][0], bs = -Infinity;
    const dl = Math.hypot(dx, dy, dz) || 1;
    for (const n of POOLS[pool]) {
      const h = this.meta[n].head, hl = Math.hypot(h[0], h[1], h[2]) || 1;
      const s = (h[0] * dx + h[1] * dy + h[2] * dz) / (hl * dl) + this.rand() * 0.5 - (n === this.last ? 0.8 : 0);
      if (s > bs) { bs = s; best = n; }
    }
    return best;
  }

  /** @private start a clip so its head peak lands LEAD seconds from now */
  react(clip, fade) {
    const m = this.meta[clip];
    this.play(clip, Math.max(0, Math.min(m.headPeakT - LEAD, m.dur - 0.3)), fade, false);
    this.state = 'react';
  }

  /**
   * A blow landed.
   * @param {import('./Damage.js').DamageResult} d
   * @param {number} dx @param {number} dy @param {number} dz the glove's direction in his frame (+X his left, +Z his front)
   */
  onBlow(d, dx, dy, dz) {
    if (this.state === 'falling' || this.state === 'down' || this.state === 'rising' || this.state === 'out') return;
    if (d.react === 'knockdown') return this.knockdown(d.head ? KD_HEAD : KD_BODY, d.head ? 'Big_Hit_To_Head' : 'Receive_Stomach_Uppercut');
    if (d.react === 'liver') {
      // the blow still jolts him; he goes down when the delay is up
      this.react(this.pick('body_light', dx, dy, dz), 0.08);
      this.state = 'pending'; this.pendingT = d.delay;
      return;
    }
    if (this.state === 'pending') return; // already going down
    // b0.4: the flinch springs carry light blows and most blows on the guard (no canned clip: the size and direction
    // follow the punch); a hard shot on the guard rocks him into a cover; light blows do not stop his own punches
    if (d.react === 'block') { if (d.severity > 0.55 && this.state !== 'attack') this.react(this.pick('block', dx, dy, dz), 0.1); return; }
    if (d.react === 'light') return;
    if (d.react === 'medium' && this.state === 'attack' && this.t > 0.25 && this.rand() < 0.5) return; // he trades through it
    const tier = d.react === 'medium' ? 'medium' : 'heavy';
    if (d.head) this.react(this.pick(`head_${tier}`, dx, dy, dz), tier === 'light' ? 0.09 : 0.07);
    else this.react(this.pick(tier === 'heavy' || d.react === 'winded' ? 'body_heavy' : 'body_light', dx, dy, dz), 0.08);
  }

  /** @private */
  knockdown(kd, snap) {
    this.knockdowns++;
    this.kd = kd;
    // the snap of the blow, then the fall (`update` hands over to the knockdown clip)
    this.react(snap, 0.06);
    this.state = 'falling';
    this.hold = 0.28; // snap time before the legs go
  }

  /**
   * Footwork from the guard (a step clip; its root travel moves him). Ignored unless he is in his guard.
   * @param {string} clip
   */
  step(clip) {
    if (this.state !== 'guard' || !this.meta[clip]) return;
    this.play(clip, 0, 0.25, false);
    this.state = 'step';
  }

  /**
   * His punch (from his guard, or a counter out of a slip).
   * @param {string} clip @param {number} [offset] @param {number} [ts]
   */
  attack(clip, offset = 0, ts = 1) {
    if (!this.meta[clip] || !(this.state === 'guard' || this.state === 'evade' || this.state === 'step')) return false;
    this.play(clip, offset, 0.12, false, ts);
    this.state = 'attack';
    return true;
  }

  /**
   * A defensive move (slip, duck, roll, lean, cover, step out), started at `offset` into the clip.
   * @param {string} clip @param {number} [offset] @param {number} [ts]
   */
  evade(clip, offset = 0, ts = 1) {
    if (!this.meta[clip] || !(this.state === 'guard' || this.state === 'attack' || this.state === 'step')) return false;
    this.play(clip, offset, 0.08, false, ts);
    this.state = 'evade';
    return true;
  }

  /**
   * @param {number} dt
   * @param {number} dazed 0..1 (Damage.dazed)
   */
  update(dt, dazed) {
    this.dazed = dazed;
    this.gotUp = false;
    this.t += dt * this.timeScale;
    switch (this.state) {
      case 'guard': {
        const want = dazed > 0.5 ? DAZED : this.clip === GUARD[1] ? GUARD[1] : GUARD[0];
        if (this.clip !== want) this.play(want, 0, 0.5, true);
        else if (this.clip !== DAZED && this.t >= this.meta[this.clip].dur * 2 && this.rand() < dt * 0.3) // vary his stance now and then
          this.play(this.clip === GUARD[0] ? GUARD[1] : GUARD[0], 0, 0.6, true);
        this.timeScale = this.clip === DAZED ? 0.7 + 0.3 * dazed : 1;
        break;
      }
      case 'react': case 'attack': case 'evade': case 'step':
      {
        // back to the guard: a slip once the head has come back, a punch once its last hand is home (the mocap's
        // long wind-downs would leave him standing), the rest at their end
        const m = this.meta[this.clip];
        const end = this.state === 'evade' ? Math.min(m.dur - 0.15, m.headPeakT + 0.45)
          : this.state === 'attack' ? Math.min(m.dur - 0.25, Math.max(m.reachLT ?? 0, m.reachRT ?? 0) + 0.45) : m.dur - 0.25;
        if (this.t >= end) { this.state = 'guard'; this.play(dazed > 0.5 ? DAZED : GUARD[0], 0, 0.35, true); }
      }
        break;
      case 'pending':
        if ((this.pendingT -= dt) <= 0) { this.knockdowns++; this.kd = KD_BODY; this.goDown(); }
        else if (this.t >= this.meta[this.clip].dur - 0.25) this.play(GUARD[0], 0, 0.3, true);
        break;
      case 'falling':
        if (this.clip !== this.kd.clip) { if ((this.hold -= dt) <= 0) this.goDown(); } // the snap, then the legs go
        else if (this.t >= this.kd.knee) this.toKnee();
        break;
      case 'down':
        if (this.knockdowns >= 3) { this.state = 'out'; break; }
        if ((this.hold -= dt) <= 0) { this.state = 'rising'; this.timeScale = this.kd.rise; }
        break;
      case 'rising':
        if (this.t >= this.meta[this.clip].dur - 0.3) { this.state = 'guard'; this.gotUp = true; this.play(dazed > 0.5 ? DAZED : GUARD[0], 0, 0.3, true); }
        break;
      case 'out':
        this.timeScale = 0;
        break;
    }
  }

  /** @private */
  goDown() {
    const kd = /** @type {typeof KD_HEAD} */ (this.kd);
    this.play(kd.clip, kd === KD_HEAD ? 0.9 : 0.25, 0.3, false, kd.down);
    this.state = 'falling';
  }

  /** @private on the knee: hold for the count (a breath of motion left so he is not a statue) */
  toKnee() {
    this.state = 'down';
    this.timeScale = 0.04;
    this.hold = 4.5 + 3 * Math.min(1, this.dazed + 0.3 * this.knockdowns) + this.rand();
  }
}
