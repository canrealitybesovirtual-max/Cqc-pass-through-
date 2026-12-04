// @ts-check
/**
 * Asset loader (docs/CONTRACTS.md "Assets"): the GLB models (KTX2 textures,
 * meshopt geometry) and the sound files listed in assets/manifest.json, all
 * fetched before Enter with one progress bar.
 *
 * b0.1 (the boxing pivot): the manifest is empty (`models: {}`, `sounds: {}`);
 * the boxing build adds its own assets. Any model id and any sound key are
 * accepted; a model is kept as `{ scene, animations }`. b0.2: optional `data` = id → path of a raw binary file
 * (kept as an ArrayBuffer in `assets.data[id]`, e.g. the boxer's gore/hitbox data).
 *
 * three.js and its add-ons are imported lazily inside load(), so the pure
 * helpers below (manifest checks, load plan, progress, sound buffers) import
 * in Node for the unit tests (tests/unit/assets.test.js).
 *
 * Usage:
 *   const assets = new Assets({ renderer });   // the renderer is needed to pick the KTX2 transcode format
 *   await assets.load((f, label) => bar(f, label));
 *   assets.models[id].scene; assets.sounds[key] -> ArrayBuffer[]
 */

/** @typedef {{ scene: import('three').Group, animations: import('three').AnimationClip[] }} Model */

/**
 * Check a parsed manifest against the contract. Returns a list of problems
 * (empty = valid): version 1, `models` an object of id → GLB path, `sounds` an
 * object of key → non-empty list of file paths.
 * @param {any} m
 * @returns {string[]}
 */
export function validateManifest(m) {
  /** @type {string[]} */
  const errs = [];
  if (!m || typeof m !== 'object') return ['manifest is not an object'];
  if (m.version !== 1) errs.push('version must be 1');
  if (!m.models || typeof m.models !== 'object' || Array.isArray(m.models)) errs.push('models must be an object');
  else for (const [id, url] of Object.entries(m.models)) if (typeof url !== 'string' || !url) errs.push(`models.${id} must be a path`);
  if (!m.sounds || typeof m.sounds !== 'object' || Array.isArray(m.sounds)) errs.push('sounds must be an object');
  else {
    for (const [k, files] of Object.entries(m.sounds)) {
      if (!(Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === 'string'))) errs.push(`sounds.${k}`);
    }
  }
  if (m.data !== undefined) {
    if (!m.data || typeof m.data !== 'object' || Array.isArray(m.data)) errs.push('data must be an object');
    else for (const [id, url] of Object.entries(m.data)) if (typeof url !== 'string' || !url) errs.push(`data.${id} must be a path`);
  }
  return errs;
}

/**
 * What to fetch: every model and every distinct sound file once.
 * @param {any} m manifest
 * @returns {{ models: { id: string, url: string, bytes: number }[], data: { id: string, url: string, bytes: number }[], sounds: { url: string, bytes: number }[], soundKeys: Record<string, string[]>, totalBytes: number }}
 */
export function planLoad(m) {
  const size = (/** @type {string} */ u) => (m.bytes && typeof m.bytes[u] === 'number' ? m.bytes[u] : 20000);
  const models = Object.entries(m.models || {}).map(([id, url]) => ({ id, url: /** @type {string} */ (url), bytes: size(/** @type {string} */ (url)) }));
  const data = Object.entries(m.data || {}).map(([id, url]) => ({ id, url: /** @type {string} */ (url), bytes: size(/** @type {string} */ (url)) }));
  /** @type {Map<string, number>} */
  const uniq = new Map();
  /** @type {Record<string, string[]>} */
  const soundKeys = {};
  for (const [key, files] of Object.entries(m.sounds || {})) {
    soundKeys[key] = /** @type {string[]} */ (files);
    for (const f of /** @type {string[]} */ (files)) if (!uniq.has(f)) uniq.set(f, size(f));
  }
  const sounds = [...uniq.entries()].map(([url, bytes]) => ({ url, bytes }));
  const totalBytes = models.reduce((a, x) => a + x.bytes, 0) + data.reduce((a, x) => a + x.bytes, 0) + sounds.reduce((a, x) => a + x.bytes, 0);
  return { models, data, sounds, soundKeys, totalBytes };
}

/**
 * Sound buffers per key. A file used by several keys gets its own copy for every use after the first, because
 * decodeAudioData detaches the ArrayBuffer it is given.
 * @param {Record<string, string[]>} soundKeys
 * @param {Map<string, ArrayBuffer>} byUrl
 * @returns {Record<string, ArrayBuffer[]>}
 */
export function soundBuffers(soundKeys, byUrl) {
  /** @type {Set<string>} */
  const used = new Set();
  /** @type {Record<string, ArrayBuffer[]>} */
  const out = {};
  for (const [key, files] of Object.entries(soundKeys)) {
    out[key] = files.map((f) => {
      const buf = byUrl.get(f);
      if (!buf) throw new Error(`sound ${f} was not loaded`);
      if (used.has(f)) return buf.slice(0);
      used.add(f);
      return buf;
    });
  }
  return out;
}

/**
 * Progress over a known byte total (downloads) plus a parse phase.
 * Fractions only move forward and stay within [0, 1].
 */
export class ProgressTracker {
  /**
   * @param {number} totalBytes
   * @param {number} parseSteps
   * @param {(fraction: number, label: string) => void} [cb]
   * @param {number} [downloadShare] share of the bar for downloads
   */
  constructor(totalBytes, parseSteps, cb, downloadShare = 0.85) {
    this.total = Math.max(1, totalBytes);
    this.loaded = 0;
    this.steps = Math.max(1, parseSteps);
    this.done = 0;
    this.cb = cb;
    this.share = downloadShare;
    this.last = 0;
  }

  /** @param {number} n @param {string} label */
  bytes(n, label) { this.loaded += n; this.emit(label); }

  /** @param {string} label */
  step(label) { this.done++; this.emit(label); }

  /** @param {string} label */
  emit(label) {
    const f = this.share * Math.min(1, this.loaded / this.total) + (1 - this.share) * Math.min(1, this.done / this.steps);
    this.last = Math.max(this.last, Math.min(1, f));
    if (this.cb) this.cb(this.last, label);
  }
}

/**
 * Fetch a file as an ArrayBuffer, reporting bytes as they arrive; retries
 * network failures and 5xx responses.
 * @param {string} url
 * @param {(n: number) => void} onBytes
 * @param {{ fetch?: typeof fetch, retries?: number }} [opt]
 * @returns {Promise<ArrayBuffer>}
 */
export async function fetchBytes(url, onBytes, opt = {}) {
  const f = opt.fetch || fetch;
  const retries = opt.retries ?? 2;
  for (let attempt = 0; ; attempt++) {
    let got = 0;
    try {
      const res = await f(url);
      if (!res.ok) {
        const err = new Error(`${url}: HTTP ${res.status}`);
        if (res.status < 500) throw Object.assign(err, { fatal: true });
        throw err;
      }
      const body = res.body;
      if (!body || typeof body.getReader !== 'function') {
        const buf = await res.arrayBuffer();
        onBytes(buf.byteLength);
        return buf;
      }
      const reader = body.getReader();
      /** @type {Uint8Array[]} */
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.byteLength;
        onBytes(value.byteLength);
      }
      const out = new Uint8Array(got);
      let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.byteLength; }
      return out.buffer;
    } catch (e) {
      if (got) onBytes(-got); // the retry re-counts this file from zero
      if (/** @type {any} */ (e).fatal || attempt >= retries) throw e;
    }
  }
}

/**
 * Run async jobs with at most `limit` in flight.
 * @template T
 * @param {(() => Promise<T>)[]} jobs @param {number} limit
 * @returns {Promise<T[]>}
 */
export async function runLimited(jobs, limit) {
  /** @type {T[]} */
  const out = new Array(jobs.length);
  let next = 0;
  const worker = async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); } };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return out;
}

export class Assets {
  /**
   * @param {{ renderer?: import('three').WebGLRenderer, base?: string, transcoderPath?: string, fetch?: typeof fetch }} [opt]
   *   base: folder of manifest.json (default './assets/'); transcoderPath: Basis transcoder folder.
   */
  constructor(opt = {}) {
    this.renderer = opt.renderer || null;
    this.base = opt.base ?? './assets/';
    this.transcoderPath = opt.transcoderPath ?? './vendor/three/addons/libs/basis/';
    this.fetch = opt.fetch;
    /** @type {Record<string, Model>} */
    this.models = {};
    /** @type {Record<string, ArrayBuffer[]>} */
    this.sounds = {};
    /** @type {Record<string, ArrayBuffer>} */
    this.data = {};
    /** @type {any} */
    this.manifest = null;
    this.loaded = false;
  }

  /**
   * Fetch and parse everything. Rejects with a readable message on a missing
   * file or a manifest that does not match the contract.
   * @param {(fraction: number, label: string) => void} [onProgress]
   */
  async load(onProgress) {
    if (!this.renderer) throw new Error('Assets: pass { renderer } (KTX2 textures need it to pick a GPU format)');
    const opt = { fetch: this.fetch };
    const manifest = JSON.parse(new TextDecoder().decode(await fetchBytes(`${this.base}manifest.json`, () => {}, opt)));
    const errs = validateManifest(manifest);
    if (errs.length) throw new Error(`assets/manifest.json: ${errs.join('; ')}`);
    this.manifest = manifest;
    const plan = planLoad(manifest);
    const progress = new ProgressTracker(plan.totalBytes, plan.models.length, onProgress);
    progress.emit('manifest');

    if (!plan.models.length && !plan.sounds.length && !plan.data.length) { this.loaded = true; progress.emit('done'); return this; } // nothing listed (b0.1)

    const [{ GLTFLoader }, { KTX2Loader }, { MeshoptDecoder }] = await Promise.all([
      import('three/addons/loaders/GLTFLoader.js'),
      import('three/addons/loaders/KTX2Loader.js'),
      import('three/addons/libs/meshopt_decoder.module.js'),
    ]);
    const ktx2 = new KTX2Loader().setTranscoderPath(this.transcoderPath).detectSupport(this.renderer);
    const gltf = new GLTFLoader().setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder);

    try {
      const files = [...plan.models.map((x) => x.url), ...plan.data.map((x) => x.url), ...plan.sounds.map((x) => x.url)];
      const bufs = await runLimited(files.map((u) => () => fetchBytes(`${this.base}${u}`, (n) => progress.bytes(n, u), opt)), 6);
      /** @type {Map<string, ArrayBuffer>} */
      const byUrl = new Map(files.map((u, i) => [u, bufs[i]]));

      for (const { id, url } of plan.models) {
        const res = await gltf.parseAsync(/** @type {ArrayBuffer} */ (byUrl.get(url)), `${this.base}${url.replace(/[^/]*$/, '')}`);
        const scene = /** @type {import('three').Group} */ (res.scene);
        scene.name = id;
        this.models[id] = { scene, animations: res.animations || [] };
        progress.step(url);
      }
      for (const { id, url } of plan.data) this.data[id] = /** @type {ArrayBuffer} */ (byUrl.get(url));
      this.sounds = soundBuffers(plan.soundKeys, byUrl);
    } finally {
      ktx2.dispose(); // transcoder workers are not needed after load
    }
    this.loaded = true;
    progress.emit('done');
    return this;
  }

  /**
   * Every texture of every model, once (for renderer.initTexture in the warm-up).
   * @returns {import('three').Texture[]}
   */
  textures() {
    /** @type {Set<any>} */
    const set = new Set();
    for (const m of Object.values(this.models)) {
      m.scene.traverse((/** @type {any} */ o) => {
        if (!o.material) return;
        for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
          for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) if (mat[k]) set.add(mat[k]);
        }
      });
    }
    return [...set];
  }
}
