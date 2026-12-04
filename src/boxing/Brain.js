// @ts-check
/**
 * The boxer's fight decisions. Pure; allocation-free per frame. Boxer feeds it what he can perceive (the player's
 * gloves and head in his own frame, the room around him) and plays what it asks for.
 *
 * Defence is anticipation, not magic: he reads each glove's path (where it will pass his head, and when). After his
 * reaction time (0.14-0.24 s, slower dazed or tired) he may slip, duck, roll under, lean back, step out or cover,
 * picked by the punch (a straight: slip outside it; a hook: duck or roll under, or cover on its side; an uppercut:
 * lean back or step out) and by where the glove will pass, never the same move three times running. If there is no
 * time left for the move to take his head away, he covers or eats it. The move is the mocap: his hitboxes move with
 * it, so a slipped punch really misses and a late slip is still hit. Fast punches beat him because he sees them late.
 *
 * Offence: he presses. Out of range he steps in; in range he throws what reaches from there (jabs and crosses long,
 * hooks and uppercuts close, combos, body shots), more when you are hurt or backing off, less when he is hurt or
 * tired (stamina). After a slip or a block he often counters at once. Footwork: back off only when crowded and only
 * where the room allows; circle off a wall; turn to face you.
 */

/** Attacks (clip: lead/rear/both, kind, stamina cost, weight). Reach comes from the clip meta (hand's forward travel). */
export const ATTACKS = Object.freeze({
  Lead_Jab: { kind: 'jab', cost: 0.05, w: 3 },
  Lead_Jab_3: { kind: 'jab', cost: 0.05, w: 2 },
  Lead_Jab_2: { kind: 'jab', cost: 0.06, w: 1.5 },
  Jab_Cross: { kind: 'combo', cost: 0.1, w: 2.5 },
  Gen_Cross: { kind: 'cross', cost: 0.07, w: 1.5 },
  Hook: { kind: 'hook', cost: 0.08, w: 1.5 },
  Gen_Hook_Rear: { kind: 'hook', cost: 0.08, w: 1.5 },
  Hook_2: { kind: 'hook', cost: 0.1, w: 1 },
  Gen_Hook_2_Rear: { kind: 'hook', cost: 0.1, w: 1 },
  Gen_Uppercut: { kind: 'upper', cost: 0.08, w: 1 },
  Gen_Uppercut_Rear: { kind: 'upper', cost: 0.08, w: 1 },
  Combo_Punch: { kind: 'combo', cost: 0.18, w: 1 },
  Boxing_2: { kind: 'combo', cost: 0.12, w: 1 },
  Boxing_4: { kind: 'combo', cost: 0.12, w: 1 },
  Gen_Body_Jab_Cross: { kind: 'body', cost: 0.1, w: 1 },
});

const ATK = Object.entries(ATTACKS);

/** Defensive moves by punch kind. */
const EVADE = Object.freeze({
  straight: ['Gen_Slip_Left', 'Gen_Slip_Right', 'Gen_Bob_Weave', 'Gen_Duck', 'Left_Block', 'Right_Block'],
  hook: ['Gen_Duck', 'Gen_Bob_Weave', 'Left_Block', 'Right_Block', 'Left_Block_2'],
  upper: ['Center_Block', 'Left_Block', 'Right_Block'],
});
const COVERS = new Set(['Left_Block', 'Right_Block', 'Left_Block_2', 'Center_Block']);
export const FOOT = Object.freeze({ fwd: 'Short_Step_Forward', back: 'Step_Backward', left: 'Medium_Left_Side_Step', right: 'Medium_Right_Side_Step' });

/** Every clip the brain may ask for. */
export function brainClips() {
  return [...Object.keys(ATTACKS), ...new Set(Object.values(EVADE).flat()), ...Object.values(FOOT)];
}

/** Where the guard puts his fist in front of his head (m): reach is this plus the clip's hand travel. */
const GUARD_REACH = 0.3;

/**
 * What Boxer gives each frame (reused). Positions are in his frame: origin his head centre, +X his left, +Y up,
 * +Z his front (toward you). Velocities m/s.
 */
export class Senses {
  constructor() {
    this.state = 'guard';
    this.stateT = 0; // seconds in this state (clip time)
    this.dist = 1; // horizontal, his head to yours
    this.youY = 0; // your head's height relative to his
    /** Your gloves: p (xyz), v (xyz), tracked. */
    this.gp = new Float64Array(6); this.gv = new Float64Array(6); this.gHas = [false, false];
    this.canFwd = true; this.canBack = true; this.canLeft = true; this.canRight = true;
    this.dazed = 0; this.bodyLoad = 0;
    this.youHurt = 0; // 0..1 (recent damage to you)
    this.youBack = 0; // your speed away from him (m/s)
  }
}

export class Brain {
  /**
   * @param {Record<string, { dur: number, head: number[], headPeakT: number, reachL: number, reachR: number }>} meta
   * @param {() => number} [rand]
   */
  constructor(meta, rand = Math.random) {
    this.meta = meta;
    this.rand = rand;
    this.skill = 0.6; // chance of reading a punch in time (fresh, rested)
    this.aggression = 0.65;
    this.stamina = 1;
    this.attackT = 1.2; // seconds to the next attack
    this.counterT = -1; // a counter is due (s), or -1
    this.footT = 0.6;
    /** Per glove: time seen coming, the reaction time drawn, decided. */
    this.seenT = new Float64Array(2); this.rt = new Float64Array(2); this.decided = [false, false];
    /** Last defensive moves (names), for variety. */
    this.lastEv = ['', '']; this.lastAtk = '';
    /** The command for this frame (reused): type '', 'attack', 'evade', 'step'. */
    this.cmd = { type: '', clip: '', offset: 0, ts: 1 };
    /** For the record. */
    this.stats = { attacks: 0, evades: 0, covers: 0, late: 0, counters: 0, steps: 0 };
    this._c = new Float64Array(4);
    /** Tests: a sparring dummy (he decides nothing). */
    this.off = false;
  }

  /** @private where and when a glove passes nearest his head: out = [t, cx, cy, cz] (closest point), or t = -1 */
  closest(s, h, tx, ty, tz) {
    const o = h * 3, px = s.gp[o] - tx, py = s.gp[o + 1] - ty, pz = s.gp[o + 2] - tz;
    const vx = s.gv[o], vy = s.gv[o + 1], vz = s.gv[o + 2], v2 = vx * vx + vy * vy + vz * vz, C = this._c;
    C[0] = -1;
    if (v2 < 2.2 * 2.2) return C;
    const t = -(px * vx + py * vy + pz * vz) / v2;
    if (t <= 0 || t > 0.45) return C;
    C[0] = t; C[1] = px + vx * t; C[2] = py + vy * t; C[3] = pz + vz * t;
    return C;
  }

  /**
   * One frame: returns the command (reused; type '' for none).
   * @param {number} dt @param {Senses} s
   */
  think(dt, s) {
    const c = this.cmd, R = this.rand;
    c.type = ''; c.offset = 0; c.ts = 1;
    this.stamina = Math.min(1, this.stamina + dt * (s.state === 'guard' ? 0.07 : 0.03));
    if (this.off) return c;
    const free = s.state === 'guard', canDefend = free || (s.state === 'attack' && s.stateT < 0.2) || (s.state === 'step' && s.stateT < 0.25);

    // ── defence: read each glove ──
    for (let h = 0; h < 2; h++) {
      if (!s.gHas[h]) { this.seenT[h] = 0; this.decided[h] = false; continue; }
      let C = this.closest(s, h, 0, 0, 0), target = 'head';
      let miss = C[0] > 0 ? Math.hypot(C[1], C[2], C[3]) : 9;
      if (miss > 0.24) { // not at the head: the body?
        C = this.closest(s, h, 0, -0.42, 0.04); target = 'body';
        miss = C[0] > 0 ? Math.hypot(C[1], C[2], C[3]) : 9;
      }
      if (miss > 0.24) { this.seenT[h] = 0; this.decided[h] = false; continue; }
      if (this.seenT[h] === 0) this.rt[h] = 0.14 + 0.1 * R() + 0.16 * s.dazed + 0.08 * (1 - this.stamina);
      this.seenT[h] += dt;
      if (this.decided[h] || this.seenT[h] < this.rt[h]) continue;
      this.decided[h] = true;
      if (!canDefend) continue;
      const p = this.skill * (1 - 0.75 * s.dazed) * (0.55 + 0.45 * this.stamina) * (1 - 0.3 * Math.min(1, s.bodyLoad)) * (s.state === 'attack' ? 0.4 : 1);
      if (R() > p) continue;
      const left = C[0]; // seconds until it arrives
      const o = h * 3, vx = s.gv[o], vy = s.gv[o + 1], sp = Math.hypot(vx, vy, s.gv[o + 2]);
      const kind = target === 'body' ? 'body' : vy / sp > 0.55 ? 'upper' : Math.abs(vx) / sp > 0.6 ? 'hook' : 'straight';
      if (kind === 'body') {
        if (s.canBack && left > 0.22) { this.order(c, 'evade', FOOT.back, 0, 1.2); this.stats.evades++; }
        continue;
      }
      if (left < 0.07) { this.stats.late++; continue; } // too late to move: he takes it
      // away from where the glove passes (a dead-centre punch: either side)
      const ux = vx / sp, uy = vy / sp, uz = s.gv[o + 2] / sp;
      let ax = -C[1], ay = -C[2], az = -C[3];
      const al = Math.hypot(ax, ay, az);
      if (al < 0.04) { ax = R() < 0.5 ? 1 : -1; ay = 0; az = 0; } else { ax /= al; ay /= al; az /= al; }
      const side = 0.4 * Math.min(1, al / 0.12); // a punch dead at his face: either way off it will do
      let best = '', bs = -Infinity;
      const list = EVADE[kind];
      for (let e = 0; e < list.length; e++) {
        const n = list[e];
        const m = this.meta[n]; if (!m) continue;
        const cover = COVERS.has(n);
        // a move whose head peak comes too late for this punch only helps as a cover
        const fast = m.headPeakT * 0.75 < left + 0.1;
        if (!cover && !fast) continue;
        // how far the move takes his head off the punch's line (the part across it), and toward the open side
        const hd = m.head, on = hd[0] * ux + hd[1] * uy + hd[2] * uz, px = hd[0] - on * ux, py = hd[1] - on * uy, pz = hd[2] - on * uz;
        const pl = Math.hypot(px, py, pz) || 1;
        let sc = cover ? 0.12 : Math.min(0.3, pl) * 2.5 + side * (px * ax + py * ay + pz * az) / pl;
        if (kind === 'hook' && (n === 'Gen_Duck' || n === 'Gen_Bob_Weave')) sc += 0.4;
        if (cover && kind === 'hook' && ((n.startsWith('Left') && C[1] > 0) || (n.startsWith('Right') && C[1] < 0))) sc += 0.35; // cover the side it comes from
        if (n === this.lastEv[0]) sc -= 0.6;
        if (n === this.lastEv[1]) sc -= 0.3;
        sc += 0.45 * R();
        if (sc > bs) { bs = sc; best = n; }
      }
      if (!best) continue;
      const m = this.meta[best];
      // start the move so its head peak lands as the glove arrives
      const off = Math.max(0, Math.min(m.headPeakT - left, m.headPeakT * 0.6));
      this.order(c, 'evade', best, off, 1.15);
      this.lastEv[1] = this.lastEv[0]; this.lastEv[0] = best;
      if (COVERS.has(best)) this.stats.covers++; else this.stats.evades++;
      if (R() < 0.6 * this.stamina) this.counterT = 0.12 + 0.2 * R();
    }
    if (c.type) return c;

    // ── offence ──
    if (this.counterT >= 0 && (this.counterT -= dt) < 0 && (free || (s.state === 'evade' && s.stateT > 0.25))) {
      if (this.attack(c, s)) { this.stats.counters++; return c; }
    }
    if (free) {
      const hurry = (1 + s.youHurt * 0.8 + Math.max(0, s.youBack) * 0.5) * (0.5 + this.aggression) * (0.35 + 0.65 * this.stamina) / (1 + s.dazed);
      this.attackT -= dt * hurry;
      if (this.attackT <= 0) {
        this.attackT = 0.7 + 1.5 * R();
        if (this.attack(c, s)) return c;
      }
      // ── footwork ──
      this.footT -= dt;
      if (s.dist > 1.12 && s.canFwd && this.footT < 0.2) return this.foot(c, FOOT.fwd);
      if (s.dist < 0.55) {
        if (s.canBack) return this.foot(c, FOOT.back);
        if (s.canLeft || s.canRight) return this.foot(c, s.canLeft && (!s.canRight || R() < 0.5) ? FOOT.left : FOOT.right);
      }
      if (this.footT <= 0) {
        this.footT = 1.2 + 2 * R();
        // off the wall, or circle now and then
        if ((!s.canBack && R() < 0.7) || R() < 0.25) {
          const l = s.canLeft && (!s.canRight || R() < 0.5);
          if (l || s.canRight) return this.foot(c, l ? FOOT.left : FOOT.right);
        }
      }
    }
    return c;
  }

  /** @private */
  order(c, type, clip, offset, ts) { c.type = type; c.clip = clip; c.offset = offset; c.ts = ts; }

  /** @private */
  foot(c, clip) { this.order(c, 'step', clip, 0, 1); this.footT = 0.9 + this.rand(); this.stats.steps++; return c; }

  /**
   * @private an attack that reaches from here (true), or a step in when nothing does
   * @param {{ type: string, clip: string, offset: number, ts: number }} c @param {Senses} s
   */
  attack(c, s) {
    let tot = 0;
    const R = this.rand;
    /** @type {string|null} */ let pick = null;
    for (let i = 0; i < ATK.length; i++) {
      const n = ATK[i][0], a = ATK[i][1];
      const m = this.meta[n]; if (!m || a.cost > this.stamina + 0.05) continue;
      const reach = GUARD_REACH + Math.max(m.reachL, m.reachR);
      if (s.dist > reach + 0.1 || s.dist < reach - 0.5) continue;
      let w = a.w * (n === this.lastAtk ? 0.3 : 1);
      if (s.dist < 0.7 && (a.kind === 'hook' || a.kind === 'upper')) w *= 2;
      if (a.kind === 'body' && s.youY > 0.1) w *= 1.5;
      tot += w;
      if (R() * tot < w) pick = n; // reservoir pick, weighted
    }
    if (!pick) {
      if (s.dist > 0.9 && s.canFwd) { this.foot(c, FOOT.fwd); return true; }
      return false;
    }
    this.order(c, 'attack', pick, 0, 1);
    this.stamina = Math.max(0, this.stamina - ATTACKS[pick].cost);
    this.lastAtk = pick;
    this.stats.attacks++;
    return true;
  }

  reset() {
    this.stamina = 1; this.attackT = 1.2; this.counterT = -1; this.footT = 0.6;
    this.seenT.fill(0); this.decided[0] = this.decided[1] = false; this.lastEv[0] = this.lastEv[1] = ''; this.lastAtk = '';
  }
}
