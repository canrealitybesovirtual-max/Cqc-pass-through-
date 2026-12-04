// @ts-check
/**
 * The fight's sounds, synthesised at load (no files, no decode): each is built from what makes the real sound, with
 * seeded variation so no two blows sound the same. Pure; returns Float32Array PCM (mono) per variant.
 *
 * - face: a glove on the face is a short broadband crack (leather meeting skin), a mid "smack" (the skin and the
 *   glove's face, 1-2 kHz noise, ~20 ms), the dull thud of the head as a mass (110-150 Hz falling as it moves), and a
 *   knock of bone (a narrow 650-950 Hz ring) when it lands on bone.
 * - body: a deep pitch-falling thump of the trunk (65-90 Hz), muffled flesh (low-passed noise), the hoodie's cloth
 *   rustle and the glove's leather tick.
 * - guard: leather on leather: a hollow pop (500-800 Hz) with a hard click; little low end (the arms take it).
 * - whoosh: air past a fast fist: band-passed noise whose centre rises and falls with the hand's speed.
 * - exhale: the sharp nasal "tss" boxers make with every punch (band-passed breath, fast attack).
 * - step: a shoe's scuff on the floor and the weight landing.
 * - grunt: a voiced "uh" (a glottal pulse train through the formants of the vowel) with breath, on hard blows.
 * - fall: a body dropping to a knee: knee knock, the trunk's thump, cloth.
 * - hit_me: his blow on the player's head, heard through the skull: a deep, muffled thump.
 */

/** @param {number} seed */
export function rng(seed) {
  let x = (seed >>> 0) || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}

/** RBJ biquad, in place. @param {Float32Array} x @param {'lp'|'hp'|'bp'} type @param {number} f @param {number} q @param {number} sr */
export function biquad(x, type, f, q, sr) {
  const w = (2 * Math.PI * Math.min(f, sr * 0.45)) / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2;
  if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; } else if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; } else { b0 = al; b1 = 0; b2 = -al; }
  const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = y;
  }
  return x;
}

/** A band-pass whose centre follows f(t), coefficients per 32 samples, state continuous. */
function sweepBP(x, f, q, sr) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0, b0 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  for (let i = 0; i < x.length; i++) {
    if ((i & 31) === 0) { const w = (2 * Math.PI * Math.min(f(i / sr), sr * 0.45)) / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q); b0 = al; b2 = -al; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    const y = (b0 * x[i] + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = y;
  }
  return x;
}

/** @param {number} n @param {() => number} R */
const noise = (n, R) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = R() * 2 - 1; return a; };
/** exp decay with a short attack. @param {number} t @param {number} att @param {number} tau */
const env = (t, att, tau) => (t < att ? t / att : Math.exp(-(t - att) / tau));

/** Add src·gain into dst from sample `at`. */
function add(dst, src, gain, at = 0) { for (let i = 0; i < src.length && i + at < dst.length; i++) dst[i + at] += src[i] * gain; }
/** Shape a buffer with an envelope fn. */
function shape(x, sr, f) { for (let i = 0; i < x.length; i++) x[i] *= f(i / sr); return x; }
/** Pitch-falling sine thump. */
function thump(n, sr, f0, drop, tdrop, tau, att = 0.0015) {
  const a = new Float32Array(n); let ph = 0;
  for (let i = 0; i < n; i++) { const t = i / sr, f = f0 * (1 - drop * (1 - Math.exp(-t / tdrop))); ph += (2 * Math.PI * f) / sr; a[i] = Math.sin(ph) * env(t, att, tau); }
  return a;
}
/** Peak-normalise and soft-clip, with a 3 ms fade at the end. */
function finish(x, sr, peak = 0.9) {
  let m = 0; for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]));
  const k = m > 0 ? 1 / m : 0, f = Math.round(0.003 * sr);
  for (let i = 0; i < x.length; i++) { x[i] = Math.tanh(1.4 * x[i] * k) / Math.tanh(1.4) * peak; if (i > x.length - f) x[i] *= (x.length - i) / f; }
  return x;
}

/** @typedef {(sr: number, R: () => number) => Float32Array} Gen */

/** @type {Record<string, Gen>} */
const GEN = {
  face(sr, R) {
    const n = Math.round(0.34 * sr), o = new Float32Array(n);
    add(o, shape(noise(n, R), sr, (t) => Math.exp(-t / 0.0005)), 0.5);
    add(o, shape(biquad(noise(n, R), 'bp', 1100 + 900 * R(), 0.9, sr), sr, (t) => env(t, 0.0008, 0.016 + 0.01 * R())), 1.6);
    add(o, thump(n, sr, 115 + 40 * R(), 0.35, 0.05, 0.045 + 0.02 * R()), 0.9);
    add(o, shape(biquad(noise(n, R), 'lp', 420, 0.7, sr), sr, (t) => env(t, 0.001, 0.03)), 0.9);
    if (R() < 0.6) add(o, shape(biquad(noise(n, R), 'bp', 650 + 300 * R(), 9, sr), sr, (t) => env(t, 0.0005, 0.025)), 2.2); // bone
    return finish(o, sr);
  },
  body(sr, R) {
    const n = Math.round(0.45 * sr), o = new Float32Array(n);
    add(o, thump(n, sr, 68 + 22 * R(), 0.45, 0.07, 0.07 + 0.03 * R(), 0.003), 1.1);
    add(o, shape(biquad(noise(n, R), 'lp', 600 + 250 * R(), 0.7, sr), sr, (t) => env(t, 0.002, 0.045)), 1.2);
    add(o, shape(biquad(noise(n, R), 'hp', 3000, 0.7, sr), sr, (t) => env(t, 0.004, 0.04)), 0.18); // cloth
    add(o, shape(biquad(noise(n, R), 'bp', 2400, 1.5, sr), sr, (t) => env(t, 0.0005, 0.004)), 0.5); // leather tick
    return finish(o, sr);
  },
  guard(sr, R) {
    const n = Math.round(0.2 * sr), o = new Float32Array(n);
    add(o, shape(biquad(noise(n, R), 'bp', 520 + 300 * R(), 2.2, sr), sr, (t) => env(t, 0.0006, 0.011 + 0.006 * R())), 2.2);
    add(o, shape(biquad(noise(n, R), 'bp', 3000 + 800 * R(), 1.2, sr), sr, (t) => env(t, 0.0003, 0.003)), 0.9);
    add(o, thump(n, sr, 150 + 40 * R(), 0.2, 0.03, 0.02), 0.45);
    return finish(o, sr, 0.85);
  },
  whoosh(sr, R) {
    const d = 0.18 + 0.1 * R(), n = Math.round(d * sr), pk = 0.35 + 0.2 * R();
    const o = sweepBP(noise(n, R), (t) => 450 + 1100 * Math.exp(-((t / d - pk) ** 2) / 0.03), 1.1, sr);
    shape(o, sr, (t) => Math.exp(-((t / d - pk) ** 2) / 0.04));
    return finish(o, sr, 0.8);
  },
  exhale(sr, R) {
    const n = Math.round((0.13 + 0.06 * R()) * sr), o = new Float32Array(n);
    add(o, shape(biquad(noise(n, R), 'bp', 3200 + 1200 * R(), 0.8, sr), sr, (t) => env(t, 0.006, 0.05)), 1);
    add(o, shape(biquad(noise(n, R), 'bp', 1100 + 300 * R(), 1.6, sr), sr, (t) => env(t, 0.008, 0.04)), 0.45);
    return finish(o, sr, 0.8);
  },
  step(sr, R) {
    const n = Math.round(0.2 * sr), o = new Float32Array(n);
    add(o, shape(biquad(noise(n, R), 'lp', 1300 + 700 * R(), 0.7, sr), sr, (t) => env(t, 0.012, 0.045)), 1);
    add(o, shape(biquad(noise(n, R), 'bp', 280 + 120 * R(), 1.4, sr), sr, (t) => env(t, 0.004, 0.03)), 0.8);
    add(o, thump(n, sr, 55 + 15 * R(), 0.2, 0.03, 0.03), 0.4);
    return finish(o, sr, 0.75);
  },
  grunt(sr, R) {
    const d = 0.22 + 0.12 * R(), n = Math.round(d * sr), src = new Float32Array(n);
    // glottal pulses (a skewed raised cosine per period) with jitter, falling pitch
    const f0 = 95 + 30 * R();
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr, f = f0 * (1 - 0.18 * t / d) * (1 + 0.02 * (R() - 0.5));
      ph += f / sr; if (ph >= 1) ph -= 1;
      src[i] = ph < 0.6 ? 0.5 - 0.5 * Math.cos(Math.PI * ph / 0.6) : Math.cos(Math.PI * (ph - 0.6) / 0.8);
      src[i] += (R() - 0.5) * 0.25; // breathiness
    }
    const o = new Float32Array(n);
    for (const [f, q, g] of [[520 + 80 * R(), 5, 1], [1050 + 150 * R(), 7, 0.6], [2450, 9, 0.25]]) add(o, biquad(src.slice(), 'bp', f, q, sr), g);
    shape(o, sr, (t) => (t < 0.015 ? t / 0.015 : 1) * Math.exp(-Math.max(0, t - d * 0.45) / (d * 0.25)));
    add(o, shape(biquad(noise(n, R), 'bp', 1500, 0.9, sr), sr, (t) => env(t, 0.01, d * 0.4)), 0.25);
    return finish(o, sr, 0.8);
  },
  fall(sr, R) {
    const n = Math.round(0.6 * sr), o = new Float32Array(n), k = Math.round(0.11 * sr);
    add(o, thump(n, sr, 95 + 20 * R(), 0.3, 0.03, 0.04), 0.7); // the knee
    add(o, thump(n - k, sr, 52 + 10 * R(), 0.35, 0.08, 0.12, 0.004), 1.2, k); // the trunk
    add(o, shape(biquad(noise(n, R), 'lp', 380, 0.7, sr), sr, (t) => env(t, 0.003, 0.09)), 0.9);
    add(o, shape(biquad(noise(n, R), 'hp', 2500, 0.7, sr), sr, (t) => env(t, 0.01, 0.08)), 0.15);
    return finish(o, sr);
  },
  hit_me(sr, R) {
    const n = Math.round(0.5 * sr), o = new Float32Array(n);
    add(o, thump(n, sr, 70 + 25 * R(), 0.4, 0.06, 0.1), 1.2);
    add(o, shape(biquad(noise(n, R), 'lp', 300, 0.7, sr), sr, (t) => env(t, 0.001, 0.06)), 1);
    add(o, shape(biquad(noise(n, R), 'bp', 900, 1, sr), sr, (t) => env(t, 0.0005, 0.012)), 0.5);
    return finish(o, sr);
  },
};

/** Variants per sound. */
export const VARIANTS = Object.freeze({ face: 6, body: 5, guard: 4, whoosh: 5, exhale: 4, step: 6, grunt: 3, fall: 2, hit_me: 3 });

/**
 * Every sound's variants as PCM.
 * @param {number} sr sample rate
 * @param {number} [seed]
 * @returns {Record<string, Float32Array[]>} keyed `box_<name>`
 */
export function synthAll(sr, seed = 0xb0c5) {
  /** @type {Record<string, Float32Array[]>} */ const out = {};
  for (const [name, nv] of Object.entries(VARIANTS)) {
    const list = [];
    for (let v = 0; v < nv; v++) list.push(GEN[name](sr, rng(seed + v * 7919 + name.length * 104729)));
    out[`box_${name}`] = list;
  }
  return out;
}
