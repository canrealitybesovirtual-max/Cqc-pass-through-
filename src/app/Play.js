// @ts-check
import { Events } from '../core/Events.js';
import { warmXR } from '../core/Warmup.js';
import { World, CaptureGate, captureSnapshot, DriftWatch, pickReferencePlanes, resetTransform, createWorldBuilder } from '../world/World.js';
import { CaptureJob } from '../world/Snapshot.js';
import { mul4, yawOf } from '../world/Realign.js';
import { Player } from '../game/Player.js';
import { VERSION } from '../version.js';
import { Learner } from '../learn/Learner.js';
import { createLearnClient } from '../learn/LearnClient.js';
import { HitRays } from '../learn/HitRays.js';
import { applyScan } from '../learn/overlay.js';
import { DepthTap } from '../xr/DepthTap.js';
import { ScanTint } from '../ui/ScanTint.js';
import { Boxer, RING_R } from '../boxing/Boxer.js';
import { parseGoreData } from '../boxing/GoreData.js';
import { HitFlash } from '../boxing/HitFlash.js';
import { HandOccluder } from '../boxing/HandOccluder.js';

/**
 * The learned overlay as the world used it, for the record (so the desktop replay of the user's house can rebuild
 * it). Session end only (allocates).
 * @param {any} ov
 */
function compactOverlay(ov) {
  if (!ov) return null;
  const w = ov.walked || [], step = Math.max(1, Math.ceil(w.length / 600));
  /** @type {number[][]} */ const walked = [];
  for (let i = 0; i < w.length; i += step) walked.push(w[i]);
  return { planes: ov.planes, meshes: ov.meshes, walked, walkedN: w.length, counts: ov.counts };
}

/**
 * The play session (CONTRACTS.md "Integration"), b0.1: the room-scan base of the in-home boxing simulator.
 * Everything is built ONCE at load (before the warm-up); each session only starts and stops it. App owns the XR
 * session, the Loop and the PerfMonitor; this owns the shared runtime context (`ctx`) and the session steps:
 *
 *   1. capture: CaptureGate waits until the Space Setup plane count is stable (0.5 s) or 3 s have passed, then the
 *      capture runs over several frames (CaptureJob: planes, then up to 16k mesh vertices a frame; in ?emulate the
 *      house fixture); the snapshot goes into the session record (`rec.spaceSnapshot`);
 *   2. house: the learner opens the house (its worker loads what it learned here from IndexedDB, at most
 *      LEARN.openWaitMs);
 *   3. build: `world.buildAsync(Space Setup + the learned overlay, head)` in the world worker (layout, nav, the
 *      Roam bake, the global mesh's prep, BVH, occluder tiles, static collider geometry) behind the opaque "Reading
 *      your room" card; world.update copies the result in within 0.5 ms a frame and streams the mesh occluder;
 *   4. post + warm: a frame for the card's lines, then one XR warm draw of everything (WARM_PARTS frames);
 *   5. scan (the page's Scan house, or the first time in a house with nothing learned): a short card, then
 *      nothing in the view but a faint floor tint; holding a trigger SCAN_HOLD_S finishes it (a haptic tick), the
 *      worker saves, and the world is built again from Space Setup + the scan;
 *   6. ready (`STEP.PLAY`): the scanned house, nothing in the view: an empty room for the boxing build. The
 *      learner keeps refining at a low rate; every LEARN_APPLY_MS a changed result is saved and built in silently
 *      (a worker build); the drift watch checks the Space Setup planes once a second;
 *   7. realign (a reference-space reset in the ready step, or drift of the planes found by the DriftWatch): the
 *      world is rebuilt in the worker, moved by the reset's transform / the drift correction (or, without a
 *      transform, from a fresh capture), then one warm draw (REWARM).
 *   A reset before the ready step goes back to capture silently.
 *   Exit: hold Y for EXIT_HOLD_S (the session ends from a timeout, never inside the frame callback).
 *
 * Systems, in the contract order (PerfMonitor names = PLAY_SYSTEMS): input → world → player → boxing → audio → ui → render.
 * Allocation-free per frame once ready (the one-time capture and builds and the 1/s drift check's browser poses aside).
 */
export const PLAY_SYSTEMS = Object.freeze(['input', 'world', 'player', 'boxing', 'audio', 'ui', 'render']);

/** Session steps. */
export const STEP = Object.freeze({ IDLE: 0, CAPTURE: 1, WARM: 2, PLAY: 4, REALIGN: 8, REWARM: 9, BUILD: 10, COPY: 11, HOUSE: 12, SCAN: 13, POST: 14, SCANGO: 15 });
const STEP_NAME = ['idle', 'capture', 'warm', '', 'ready', '', '', '', 'realign', 'rewarm', 'build', 'copy', 'house', 'scan', 'post', 'scan'];
/** The XR warm draw is spread over this many frames (≈ 2.5 ms each on the device). */
export const WARM_PARTS = 4;

/** Exit: hold Y (left B) this long (s). */
export const EXIT_HOLD_S = 2;
/** Hold A this long to move the boxer's ring to in front of the player. */
export const MOVE_HOLD_S = 1;
export const EXIT_LINE = 'Exit: hold Y for 2 s';
const CAPTURE_LINES = Object.freeze(['Get ready', 'Reading your room…', EXIT_LINE]);
/** The walkthrough scan's card (shown briefly; then nothing in the view but the floor tint). */
export const SCAN_LINES = Object.freeze(['Scan your house', 'Walk through every room you will use.', 'Look at the walls, the doorways and the furniture as you go.',
  'Hold the trigger for 2 s when you are done.', 'Pull the trigger to begin']);
const SCAN_BUILD_LINES = Object.freeze(['Get ready', 'Building your house from the scan…', EXIT_LINE]);
/** The scan card stays up at most this long (ms); a trigger hold this long (s) finishes the scan. */
export const SCAN_CARD_MS = 8000;
export const SCAN_HOLD_S = 1.5;
/** The scan card drops on a trigger release after this long (ms). */
export const CARD_MIN_MS = 1000;
/** After the finishing hold, the final analysis is waited for at most this long (ms). */
export const SCAN_FINAL_MS = 3000;
/** Roam bake budget per frame while the opaque card is up, and once ready (ms). */
export const BAKE_CARD_MS = 4;
export const BAKE_PLAY_MS = 1;
/** Once ready: the learner's save and silent rebuild window comes this often (ms). */
export const LEARN_APPLY_MS = 30000;
/** A 60 s timing run starts when the house is ready (or with the scan). */
export const RUN_MS = 60000;
/** PerfMonitor phase tags (PERF_TAGS: other, scan, play, card). */
const TAG = Object.freeze({ SCAN: 1, PLAY: 2, CARD: 3 });

/** @param {number} v */
const r3 = (v) => Math.round(v * 1000) / 1000;

/** @typedef {import('../world/Layout.js').SpaceSnapshot} SpaceSnapshot */

/**
 * The world's own JSON-safe build report, when it has one.
 * @param {any} w
 */
function worldReport(w) {
  try { return w.report(); } catch (e) { return { error: String(e) }; }
}

/**
 * One haptic pulse on a controller (event time only).
 * @param {any} h Input hand state @param {number} intensity @param {number} ms
 */
function pulse(h, intensity, ms) {
  const a = h && h.source && h.source.gamepad && h.source.gamepad.hapticActuators;
  if (a && a[0] && typeof a[0].pulse === 'function') { try { a[0].pulse(intensity, ms); } catch { /* not supported */ } }
}

export class PlayKit {
  /**
   * At load, after `assets.load()` and the audio decode, BEFORE the warm-up.
   * @param {{ gfx: { renderer: any, scene: import('three').Scene, camera: import('three').Camera, envTexture?: any, lighting?: any },
   *   assets: any, audio: any, input: import('../xr/Input.js').Input, fixture?: SpaceSnapshot|null, storage?: Storage | null,
   *   worldWorker?: boolean, learn?: boolean }} o
   *   fixture: a snapshot to use instead of the live capture (?emulate: IWER has no scene data);
   *   storage: localStorage (unused in b0.1; kept for the boxing build's settings, written only from a setTimeout);
   *   worldWorker (default true): build the world in the world worker (`?worker=0`: on this thread, for A/B);
   *   learn (default true): the walkthrough scan and the house learner (`?learn=0`: Space Setup only)
   */
  constructor({ gfx, assets, audio, input, fixture = null, storage = null, worldWorker = true, learn = true }) {
    const renderer = gfx.renderer, scene = gfx.scene;
    /** The scene camera the Loop renders with (three substitutes the XR camera). */
    this.sceneCamera = gfx.camera;
    this.events = new Events();
    this.world = new World();
    this.world.warmUp(); // the session's real build then runs on optimised code (and the fallback path stays warm)
    /** The world worker: every session build runs there; world.update applies the result in slices. @type {any} */
    this.builder = null;
    if (worldWorker) {
      try { this.builder = createWorldBuilder(this.world.config); this.world.attachBuilder(this.builder); } catch { this.builder = null; }
    }
    /** The world's meshes (the depth-only box occluder, the mesh occluder and the dev overlay): in the scene and in every warm-up draw. */
    this.worldMeshes = this.world.warmMeshes();
    for (const m of this.worldMeshes) scene.add(m);
    this.player = new Player();
    this.fixture = fixture;
    this.audio = audio || null;
    /** @type {Storage|null} */ this.storage = storage;
    /** The room environment (Renderer: PMREM, never replaced) and the light levels, for the record. */
    this.envTexture = gfx.envTexture || null;
    this.lighting = gfx.lighting || null;
    /** @type {any} */
    this.ctx = { renderer, scene, camera: renderer.xr.getCamera(), session: null, space: null, input, events: this.events, audio: this.audio,
      world: this.world, assets, player: this.player };

    this.gate = new CaptureGate();
    /** The capture spread over frames. */
    this.capJob = new CaptureJob();

    // ── the house learner (v0.5): the GPU depth tap (compiled and drawn here, before the warm-up), hit-test rays,
    // the worker (IndexedDB) ──
    /** @type {DepthTap|null} */ this.tap = null;
    /** @type {string|undefined} */ this.tapError = undefined;
    if (learn) {
      try { this.tap = new DepthTap(renderer); this.tap.warmUp(); } catch (e) { this.tap = null; this.tapError = String(e); }
    }
    this.learner = new Learner({ client: learn ? createLearnClient({ appVersion: VERSION }) : null, tap: this.tap, hits: learn ? new HitRays() : null });
    this.learnOn = !!learn;
    /** The walkthrough scan's floor tint (the only thing it shows in the view). */
    this.scanTint = new ScanTint();
    scene.add(this.scanTint.mesh);
    // ── b0.2: the boxer (model + baked hitbox/gore data from the preload; built and warmed here) ──
    /** @type {Boxer|null} */ this.boxer = null;
    /** @type {string|undefined} */ this.boxerError = undefined;
    const bm = assets && assets.models ? assets.models.boxer : null, bd = assets && assets.data ? assets.data.boxer_gore : null;
    if (bm && bd) {
      try { this.boxer = new Boxer({ renderer, scene, model: bm, gore: parseGoreData(bd) }); this.boxer.warmUp(); } catch (e) { this.boxer = null; this.boxerError = String(e); }
    } else this.boxerError = 'boxer assets not loaded';
    this.boxerPlaced = false;
    this.boxerKeep = false;
    // b0.4: his punches on you (a red flash), and the fight's sounds and haptics (functions made once, not per frame)
    this.hitFlash = new HitFlash(scene);
    /** b0.5: your real hands cut him away where they are in front of him (depth-only stand-ins; passthrough shows the hands). */
    this.hands = new HandOccluder(scene);
    if (this.boxer) {
      const au = () => this.audio, inp = () => this.ctx.input;
      this.boxer.fx = {
        sound: (/** @type {string} */ k, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z, /** @type {number} */ g, /** @type {number} */ r) => { const a = au(); if (a) a.play(k, x, y, z, g, r); },
        ui: (/** @type {string} */ k, /** @type {number} */ g, /** @type {number} */ r) => { const a = au(); if (a) a.playUI(k, g, r); },
        haptic: (/** @type {number} */ h, /** @type {number} */ i, /** @type {number} */ ms) => { const I = inp(); if (I) pulse(h ? I.right : I.left, i, ms); },
        hurt: (/** @type {number} */ sev) => this.hitFlash.hit(sev),
      };
    }
    this.aHeldS = 0;
    /** 'explicit' (the page's Scan house), 'auto' (scan when nothing is learned here yet), 'off'. */
    this.scanMode = 'auto';
    this.scanWanted = false;
    this.scanDone = false;
    this.scanS = { on: false, t0: 0, cardUp: false, hold: 0, finishing: false, finishAt: 0, finishSeq: 0, seenSeq: -1, ms: 0, rooms: 0, coverage: 0 };
    /** The learned result last built into the world (its key); when the next learn window is due (ms). */
    this.appliedKey = '';
    this.learnAt = 0;
    /** @type {any[]} */ this.learnBuilds = [];
    /** The post-build frame (card lines), then `next`. */
    this.post = { stage: 0, next: STEP.WARM, kind: '', /** @type {readonly string[]|null} */ lines: null };
    this._warmPart = 0;
    this._warmAcc = { ms: 0, maxMs: 0, calls: 0 };
    /**
     * The world build in flight (worker): its kind, whether its promise resolved, and the main thread's cost while it ran.
     */
    this._bq = { active: false, done: false, ok: false, seq: 0, kind: '', t0: 0, frames: 0, worldMaxMs: 0, sysMaxMs: 0, waitMs: 0 };
    this._buildSeq = 0;
    /** The last finished build's main-thread record (rec.play.world.async). @type {any} */ this.lastBuild = null;
    /** @type {number} STEP */ this.step = STEP.IDLE;
    /** @type {SpaceSnapshot|null} */ this.snapshot = null;
    this.captureStats = { planes: 0, meshes: 0, skippedPlanes: 0, skippedMeshes: 0 };
    /** @type {any} */ this.rec = null;
    /** @type {import('../debug/PerfMonitor.js').PerfMonitor|null} */ this.perf = null;
    /** @type {any} */ this.warmed = [];
    /** @type {any} */ this.warmReport = null;
    this.buildAtMs = -1;
    this.readyAtMs = -1;
    this.t0 = -1;
    this.runStarted = false;
    /** Exit: Y held this long (s); the exit was asked for. */
    this.yHeldS = 0;
    this.exitAsked = false;
    /** @type {XRSession|null} */ this.session = null;

    // ── Roam: drift watch and realign (research-roam §3) ──
    this.drift = new DriftWatch();
    /** @type {any[]} the live XRPlanes of the capture, in snapshot order */ this._keep = [];
    /** @type {number[]} indices of the reference planes in the snapshot */ this.refIdx = [];
    /** @type {any[]} the reference XRPlanes (drift checks) */ this.refPlanes = [];
    /** The pending realign: old → new transform (when `realignHasM`), its cause. */
    this.realignM = new Float64Array(16);
    this._mTmp = new Float64Array(16);
    this.realignHasM = false;
    this.realignCause = '';
    this.realignAt = 0;
    this.realignPlanes = 0;
    /** The realign build in flight: its transform, and whether another reset / drift came in meanwhile (`again`). */
    this._rq = { active: false, again: false, hasM: false, m: new Float64Array(16), fresh: false, started: false };
    /** Session-record arrays (event-time pushes only). @type {any[]} */ this.resets = [];
    /** @type {any[]} */ this.realigns = [];
    /** @type {string|null} attachSession's honest line when Roam has no `unbounded` */ this.spaceNote = null;
    this.spaceName = '';
    this.roam = true;
  }

  get stepName() { return STEP_NAME[this.step]; }

  /** Everything the warm-up must draw (all already in the scene). */
  warmObjects() {
    return [...this.worldMeshes, this.scanTint.mesh, this.hitFlash.mesh, ...this.hands.meshes, ...(this.boxer ? this.boxer.warmObjects() : [])];
  }

  /**
   * Show every pool for the warm-up draw (or restore after it).
   * @param {boolean} on
   */
  setWarm(on) {
    this.scanTint.show(on);
    this.hitFlash.setWarm(on);
    this.hands.setWarm(on);
    if (this.boxer) this.boxer.setWarm(on);
  }

  /**
   * A play session starts (after attachSession).
   * @param {{ session: XRSession, space: XRReferenceSpace, rec: any, perf: import('../debug/PerfMonitor.js').PerfMonitor, warmed: any[],
   *   roam?: boolean, spaceName?: string, spaceNote?: string|null, scan?: string, liveDepth?: any }} o
   *   roam: the Roam world build (default) or the stationary one; spaceName / spaceNote: the space in use and the honest line when
   *   Roam has no `unbounded`; scan: 'explicit' (the page's Scan house), 'auto' (scan when nothing is learned in this house yet) or
   *   'off'; liveDepth: App's LiveDepth (the learner's depth tap reads through its binding)
   */
  begin({ session, space, rec, perf, warmed, roam = true, spaceName = '', spaceNote = null, scan = 'auto', liveDepth = null }) {
    const c = this.ctx;
    c.session = session;
    c.space = space;
    this.session = session;
    this.rec = rec;
    this.perf = perf;
    this.warmed = warmed || [];
    this.roam = roam;
    this.player.reset();
    this.gate.reset();
    this.snapshot = null;
    this.step = STEP.CAPTURE;
    this.t0 = -1;
    this.buildAtMs = -1;
    this.readyAtMs = -1;
    this.runStarted = false;
    this.warmReport = null;
    this.yHeldS = 0;
    this.exitAsked = false;
    this.resets = [];
    this.realigns = [];
    this.realignHasM = false;
    this._rq.active = false;
    this._rq.again = false;
    this._bq.active = false;
    this._buildSeq++; // a build still in flight from the last session resolves into nothing
    this.lastBuild = null;
    this.refIdx = [];
    this.refPlanes = [];
    this.drift.setReference(null, []);
    this.spaceName = spaceName;
    this.spaceNote = spaceNote;
    rec.play = { step: 'capture', mode: roam ? 'roam' : 'spot' };
    this.scanMode = this.learnOn ? scan : 'off';
    this.scanWanted = false;
    this.scanDone = false;
    this.scanS.on = false;
    this.scanS.ms = 0;
    this.scanTint.show(false);
    this.appliedKey = '';
    this.learnAt = 0;
    this.learnBuilds = [];
    this.capJob.active = false;
    this._warmPart = 0;
    this.learner.begin({ session, space, liveDepth });
    this.boxerPlaced = false;
    if (this.boxer) this.boxer.hide();
  }

  /**
   * The `world` system: the capture, builds, XR warm draw, scan, realign steps and the drift watch, then world.update.
   * @param {number} dt @param {number} t @param {XRFrame} frame @param {any} ctx
   */
  worldUpdate(dt, t, frame, ctx) {
    if (this.t0 < 0) this.t0 = t;
    switch (this.step) {
      case STEP.CAPTURE: this.capture(t, frame); break;
      case STEP.COPY: this.copyStep(t, frame); break;
      case STEP.HOUSE: this.houseStep(t); break;
      case STEP.BUILD: this.buildWait(t); break;
      case STEP.POST: this.postStep(); break;
      case STEP.WARM: if (this.warmInXR()) { if (this.scanWanted && !this.scanDone) this.step = STEP.SCANGO; else this.ready(t); } break;
      case STEP.SCANGO: this.scanBegin(t); break; // its own frame, after the last warm part
      case STEP.SCAN: this.scanStep(dt, t); break;
      case STEP.PLAY: this.driftStep(t, frame); this.learnStep(t); break;
      case STEP.REALIGN: this.realignStep(t, frame); break;
      case STEP.REWARM: this.rewarm(t); break;
      default: break;
    }
    if (this.perf) this.perf.tag = this.step === STEP.SCAN ? TAG.SCAN : this.step === STEP.PLAY ? TAG.PLAY : TAG.CARD;
    // the learner: the depth readback, a hit-test ray, the head path (each skipped on a frame near budget)
    if (this.step !== STEP.IDLE && this.step !== STEP.CAPTURE && this.step !== STEP.COPY) {
      this.learner.update(t, frame, ctx.space, this.player.valid ? this.player.head : null, ctx.input, this.perf);
    }
    const W = this.world, B = this._bq;
    if (B.active) {
      // the main thread's share of a worker build: the world step's own time, and last frame's systems but render
      const c0 = performance.now();
      W.update(dt, t, frame, ctx);
      const ms = performance.now() - c0;
      B.frames++;
      if (ms > B.worldMaxMs) B.worldMaxMs = ms;
      const sys = prevFrameSysMs(this.perf);
      if (sys > B.sysMaxMs) B.sysMaxMs = sys;
    } else W.update(dt, t, frame, ctx);
  }

  // ── worker builds ───────────────────────────────────────────────────────

  /**
   * Track a world build (buildAsync / realignAsync): its promise only flips flags (it resolves after the
   * frame callback); the steps poll `buildReady()`.
   * @param {string} kind 'capture' | 'scan' | 'learn' | 'realign' @param {() => Promise<boolean>} start
   */
  startBuild(kind, start) {
    const B = this._bq, seq = ++this._buildSeq;
    B.active = true; B.done = false; B.ok = false; B.seq = seq; B.kind = kind; B.t0 = performance.now();
    B.frames = 0; B.worldMaxMs = 0; B.sysMaxMs = 0; B.waitMs = 0;
    /** @type {Promise<boolean>} */ let p;
    try { p = start(); } catch (e) { p = Promise.reject(e); }
    p.then((ok) => { if (B.seq === seq) { B.done = true; B.ok = !!ok; } },
      (e) => { if (B.seq === seq) { B.done = true; B.ok = false; this.note(`${kind} build failed: ${e instanceof Error ? e.message : e}`); } });
  }

  /** The tracked build is in place: resolved, committed, its occluder tiles uploaded. */
  buildReady() { return this._bq.active && this._bq.done && !this.world.busy; }

  /** Close the tracked build and keep its main-thread record (rec.play.world.async). */
  finishBuild() {
    const B = this._bq, W = this.world;
    B.active = false;
    B.waitMs = performance.now() - B.t0;
    this.lastBuild = { kind: B.kind, ok: B.ok, builder: this.builder ? this.builder.kind : 'none', builderFailed: this.builder ? !!this.builder.failed : null,
      builderError: this.builder && this.builder.error ? String(this.builder.error).slice(0, 200) : undefined, builderWarmMs: this.builder ? Math.round(this.builder.warmMs) : null,
      workerBuilds: W.stats.workerBuilds, workerMs: Math.round(W.stats.workerMs * 10) / 10, waitMs: Math.round(B.waitMs), frames: B.frames,
      worldMaxMs: Math.round(B.worldMaxMs * 100) / 100, sysMaxMs: Math.round(B.sysMaxMs * 100) / 100,
      applyFrames: W.stats.applyFrames, applyMaxMs: W.stats.applyMaxMs, phaseMs: { ...W.stats.applyPhaseMs } };
    return B;
  }

  /** @param {number} t @param {XRFrame} frame */
  capture(t, frame) {
    // A fixture needs no wait; a live capture waits for stable planes (or 3 s).
    // `gate.update` returns true once, so `gate.done` carries it to later frames.
    const ready = this.fixture ? t - this.t0 >= 300 : this.gate.update(frame, t) || this.gate.done;
    // the start is the head: wait for a pose (the player system ran last frame)
    if (!ready || !this.player.valid) return;
    const S = this.captureStats;
    S.planes = S.meshes = S.skippedPlanes = S.skippedMeshes = 0;
    if (this.fixture) { this._keep.length = 0; this.captured(this.fixture, t, null); return; }
    if (this.perf) this.perf.mark('capture');
    try {
      this.capJob.begin(frame, this.ctx.space, { spaceName: this.spaceName || (this.rec && this.rec.granted && this.rec.granted.referenceSpace) || 'local-floor',
        stats: this.captureStats, keep: this._keep });
      this.step = STEP.COPY;
    } catch (e) {
      this._keep.length = 0;
      this.note(`capture failed: ${e instanceof Error ? e.message : e}`);
      this.captured(null, t, null);
    }
  }

  /** The capture's mesh copies, a share a frame. @param {number} t @param {XRFrame} frame */
  copyStep(t, frame) {
    let done = false;
    try { done = this.capJob.step(frame, this.ctx.space); } catch (e) {
      this.capJob.active = false;
      this.note(`capture failed: ${e instanceof Error ? e.message : e}`);
      this.captured(null, t, this.capJob.report());
      return;
    }
    if (done) this.captured(this.capJob.snap, t, this.capJob.report());
  }

  /**
   * The snapshot is in: the drift watch's reference, the record, and the learner opens the house (its worker
   * loads what it learned here); the build waits for that (HOUSE) at most LEARN.openWaitMs.
   * @param {SpaceSnapshot|null} snap @param {number} t @param {{ ms: number, maxMs: number, frames: number }|null} cap
   */
  captured(snap, t, cap) {
    const S = this.captureStats;
    this.snapshot = snap;
    this.setDriftReference(snap, !this.fixture);
    this.buildAtMs = Math.round(t - this.t0);
    if (this.rec) {
      // the user's real house, replayable on desktop (?emulate&snapshot=…); a worker build adds the encoded global mesh
      this.rec.spaceSnapshot = snap;
      this.rec.play = {
        step: 'build', source: this.fixture ? 'fixture' : 'live', mode: this.roam ? 'roam' : 'spot',
        capture: { ...S, atMs: this.buildAtMs, planesInSnapshot: snap ? snap.planes.length : 0, meshesInSnapshot: snap ? snap.meshes.length : 0, refPlanes: this.refIdx.length,
          globalMesh: snap && snap.globalMesh ? { tris: snap.globalMesh.triangleCount, verts: snap.globalMesh.vertexCount, label: snap.globalMesh.label } : null,
          ...(cap ? { ms: cap.ms, maxMs: cap.maxMs, frames: cap.frames } : {}) },
      };
    }
    if (snap && this.learner.open(snap)) { this.step = STEP.HOUSE; return; }
    this.buildFromCapture(t);
  }

  /** The learner's worker is loading the house: wait for it (bounded), then build. @param {number} t */
  houseStep(t) {
    const L = this.learner;
    if (L.state === 'opening' && !L.openTimedOut()) return;
    if (L.state === 'opening') this.note('learner: the house did not load in time; Space Setup only this session');
    this.buildFromCapture(t);
  }

  /**
   * Space Setup + what the learner knows about this house (src/learn/overlay.js). Remembers the result's key.
   * @param {SpaceSnapshot|null} snap
   */
  mergedSnapshot(snap) {
    const L = this.learner;
    this.appliedKey = L.result ? L.result.key : '';
    return /** @type {SpaceSnapshot|null} */ (applyScan(snap, L.overlay()));
  }

  /** The capture's build (worker), behind the card. @param {number} t */
  buildFromCapture(t) {
    const p = this.player, L = this.learner;
    this.world.bakeBudgetMs = BAKE_CARD_MS; // the opaque card is up: bake faster (a worker build bakes there)
    if (this.perf) this.perf.mark('world build');
    const start = { x: p.head.x, z: p.head.z }, roam = this.roam;
    this.scanWanted = this.scanMode === 'explicit' || (this.scanMode === 'auto' && L.state === 'open' && !L.hasHouse);
    const snap = this.mergedSnapshot(this.snapshot);
    this.startBuild('capture', () => this.world.buildAsync(snap, start, { roam }));
    if (this.rec && this.rec.play) {
      const ov = /** @type {any} */ (snap) && /** @type {any} */ (snap).scanBase ? L.overlay() : null;
      this.rec.play.learn = { open: L.openInfo, state: L.state, scanWanted: this.scanWanted, scanMode: this.scanMode, applied: ov ? ov.counts : null, houseMs: Math.round(t - this.t0) - this.buildAtMs };
    }
    this.step = STEP.BUILD;
  }

  /**
   * The capture's (or the scan's) worker build in flight, behind the card: once it is in place, the post frame.
   * @param {number} _t
   */
  buildWait(_t) {
    if (!this.buildReady()) return;
    const B = this.finishBuild();
    if (this.perf) this.perf.mark('world built');
    if (this.rec && this.rec.play) {
      this.rec.play.step = 'warm';
      const first = this.rec.play.world;
      this.rec.play.world = B.kind === 'scan' && first ? { ...this.worldRecord(), beforeScan: { describe: first.describe, buildMs: first.buildMs } } : this.worldRecord();
    }
    this.postStart(STEP.WARM, B.kind);
  }

  /**
   * After a build: one frame for the card's lines, then `next`.
   * @param {number} next STEP @param {string} kind the build's kind ('capture', 'scan', 'realign', 'learn')
   */
  postStart(next, kind) {
    const P = this.post;
    P.stage = 0;
    P.next = next;
    P.kind = kind;
    P.lines = kind === 'scan' ? SCAN_BUILD_LINES : CAPTURE_LINES;
    this.step = STEP.POST;
  }

  postStep() {
    const P = this.post;
    if (P.stage++ === 0) { if (this.perf) this.perf.mark('post'); return; }
    this.step = P.next;
  }

  /**
   * The Space Setup snapshot now: the fixture, or a live capture that keeps the XRPlanes (allocates: realign only).
   * @param {XRFrame} frame
   * @returns {SpaceSnapshot|null}
   */
  takeSnapshot(frame) {
    if (this.fixture) { this._keep.length = 0; return this.fixture; }
    try {
      return captureSnapshot(frame, this.ctx.space, { spaceName: this.spaceName || (this.rec && this.rec.granted && this.rec.granted.referenceSpace) || 'local-floor',
        stats: this.captureStats, keep: this._keep });
    } catch (e) {
      this._keep.length = 0;
      this.note(`capture failed: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * The drift watch's reference planes from a live capture (none for the fixture: IWER has no planes).
   * @param {SpaceSnapshot|null} snap @param {boolean} live
   */
  setDriftReference(snap, live) {
    this.refIdx = live && snap ? pickReferencePlanes(snap) : [];
    this.refPlanes = this.refIdx.map((i) => this._keep[i]).filter((x) => !!x);
    if (this.refPlanes.length !== this.refIdx.length) { this.refIdx = []; this.refPlanes = []; }
    this.drift.setReference(this.refIdx.length ? snap : null, this.refIdx);
  }

  /** One draw of everything inside this XR frame (WARM_PARTS frames), before its own render (which clears and draws over it). */
  warmInXR() {
    const k = this._warmPart;
    this.setWarm(true);
    let rep = null;
    try {
      rep = warmXR(this.ctx.renderer, this.ctx.scene, this.sceneCamera, this.warmed, { part: k, parts: WARM_PARTS });
    } finally {
      this.setWarm(false);
    }
    const W = this._warmAcc;
    if (k === 0) { W.ms = 0; W.maxMs = 0; W.calls = 0; }
    if (rep) { W.ms += rep.ms; if (rep.ms > W.maxMs) W.maxMs = rep.ms; W.calls += rep.calls; }
    const last = !rep || !!rep.skipped || k >= WARM_PARTS - 1;
    this._warmPart = last ? 0 : k + 1;
    if (!last) return false;
    this.warmReport = rep;
    if (this.rec) this.rec.warmXR = rep ? { skipped: rep.skipped || undefined, ms: Math.round(W.ms * 10) / 10, maxMs: Math.round(W.maxMs * 10) / 10, parts: WARM_PARTS,
      drawables: rep.drawables, calls: W.calls, grew: rep.grew, programs: rep.programs } : null;
    if (this.perf) this.perf.mark('warmXR');
    return true;
  }

  /**
   * The session record's view of the world just built (allocates: build time only).
   * `buildMs` is the build itself (in the worker for a worker build); `async` is what the main thread paid while it ran.
   */
  worldRecord() {
    const W = this.world;
    return { describe: W.describe(), buildMs: Math.round(W.stats.buildMs * 10) / 10, mode: W.roamOn ? 'roam' : 'spot', virtual: W.virtual, partialVirtual: W.partialVirtual,
      zone: { ...W.zone }, occluderBoxes: W.occluderBoxes, stats: { ...W.stats, applyPhaseMs: { ...W.stats.applyPhaseMs }, notes: W.stats.notes.slice(0, 20) },
      async: this.lastBuild, report: worldReport(W) };
  }

  /** The house is in place and warmed: nothing in the view from here. @param {number} t */
  ready(t) {
    this.world.bakeBudgetMs = BAKE_PLAY_MS;
    this.step = STEP.PLAY;
    this.learnAt = t + LEARN_APPLY_MS;
    if (this.readyAtMs < 0) this.readyAtMs = Math.round(t - this.t0);
    if (this.perf) {
      this.perf.mark('ready');
      if (!this.runStarted && !this.perf.running) { this.runStarted = true; this.perf.startRun(RUN_MS, 'house ready'); }
    }
    if (this.rec && this.rec.play) { this.rec.play.step = 'ready'; this.rec.play.readyAtMs = this.readyAtMs; }
  }

  // ── the walkthrough scan (v0.5) ───────────────────────────────────────

  /**
   * The scan: a short card, then nothing in the view but the floor tint. A trigger held SCAN_HOLD_S finishes it:
   * the worker's final analysis (at most SCAN_FINAL_MS), a save, then the world built again from Space Setup + the
   * scan, behind the card.
   * @param {number} dt @param {number} t
   */
  scanStep(dt, t) {
    const S = this.scanS, L = this.learner, I = this.ctx.input, p = this.player;
    if (!S.on) this.scanBegin(t);
    S.ms = t - S.t0;
    const released = !!I && ((I.left && I.left.triggerUp) || (I.right && I.right.triggerUp));
    if (S.cardUp && ((released && t - S.t0 >= CARD_MIN_MS) || t - S.t0 >= SCAN_CARD_MS)) { S.cardUp = false; S.hold = 0; }
    if (p.valid) this.scanTint.update(p.head.x, this.world.floorY(p.head.x, p.head.z), p.head.z, dt);
    // progress for the record (a new result only)
    if (L.result && L.resultSeq !== S.seenSeq) {
      S.seenSeq = L.resultSeq;
      S.rooms = L.result.rooms;
      S.coverage = L.result.coverage;
    }
    if (S.cardUp) return;
    if (!S.finishing) {
      const held = !!I && ((I.left && I.left.triggerHeld) || (I.right && I.right.triggerHeld));
      S.hold = held ? S.hold + dt : 0;
      if (S.hold < SCAN_HOLD_S) return;
      S.finishing = true;
      S.finishAt = t;
      S.finishSeq = L.resultSeq;
      L.analyzeNow(t);
      if (I) { pulse(I.left, 0.6, 80); pulse(I.right, 0.6, 80); }
      if (this.perf) this.perf.mark('scan finish');
      return;
    }
    if (L.resultSeq <= S.finishSeq && t - S.finishAt < SCAN_FINAL_MS) return;
    // done: back to the silent learner's rates, saved by the worker, the world built again from the scan
    S.on = false;
    this.scanDone = true;
    if (this.perf && this.perf.running && /^scan/.test(this.perf.runLabel)) this.perf.cancelRun('scan finished'); // the ready step starts its own
    L.setScanning(false);
    L.save('scan');
    this.scanTint.show(false);
    if (this.rec && this.rec.play) this.rec.play.scanResult = L.report().result;
    const Wd = this.world, roam = this.roam;
    const snap = this.mergedSnapshot(this.snapshot), start = { x: p.head.x, z: p.head.z };
    Wd.bakeBudgetMs = BAKE_CARD_MS;
    this.startBuild('scan', () => Wd.buildAsync(snap, start, { roam, force: true }));
    this.step = STEP.BUILD;
  }

  /** The scan starts (its card up from this frame on). @param {number} t */
  scanBegin(t) {
    const S = this.scanS;
    S.on = true; S.t0 = t; S.cardUp = true; S.hold = 0; S.finishing = false; S.seenSeq = -1; S.rooms = 0; S.coverage = 0;
    this.learner.setScanning(true);
    this.scanTint.show(true);
    if (this.perf) {
      this.perf.mark('scan start');
      if (!this.perf.running) this.perf.startRun(RUN_MS, 'scan'); // the 60 s gate applies during the scan too
    }
    if (this.rec && this.rec.play) this.rec.play.step = 'scan';
    this.step = STEP.SCAN;
  }

  /**
   * The silent learner's window (every LEARN_APPLY_MS once ready): the worker saves, and a learned result that
   * differs from the one in the world is built in (a worker build, committed atomically; nothing is shown).
   * @param {number} t
   */
  learnStep(t) {
    const B = this._bq, L = this.learner;
    if (B.active && B.kind === 'learn') {
      if (!this.buildReady()) return;
      const r = this.finishBuild();
      if (this.learnBuilds.length < 20) this.learnBuilds.push({ t: this.t0 >= 0 ? Math.round(t - this.t0) : 0, ok: r.ok, waitMs: Math.round(r.waitMs), worldMaxMs: Math.round(r.worldMaxMs * 100) / 100 });
      this.postStart(STEP.PLAY, 'learn');
      return;
    }
    if (t < this.learnAt) return;
    this.learnAt = t + LEARN_APPLY_MS;
    L.save('interval');
    const r = L.result;
    if (!r || r.key === this.appliedKey || B.active || this.world.busy) return;
    const W = this.world, snap = this.mergedSnapshot(W.snapshot);
    if (this.perf) this.perf.mark('learn build');
    this.startBuild('learn', () => W.buildAsync(snap, W.start, { roam: this.roam, force: true }));
  }

  // ── reference-space resets, drift, realign ─────────────────────────────

  /**
   * App's lifecycle: the reference space was reset (recentred, relocalised). Before the house is ready: capture
   * again, silently. Once ready: the REALIGN step rebuilds the world moved by the event's transform (or from a fresh
   * capture without one).
   * @param {{ transform?: any }|null} [e] the XRReferenceSpaceEvent (or a copy)
   */
  onReferenceReset(e) {
    const tr = e && e.transform ? e.transform : null;
    const m = tr ? resetTransform(tr) : null;
    if (this.resets.length < 20) {
      const p = tr && tr.position, yaw = m ? Math.round((yawOf(m) * 1800) / Math.PI) / 10 : null;
      this.resets.push({ step: this.stepName, hasTransform: !!tr, x: p ? r3(p.x) : null, y: p ? r3(p.y) : null, z: p ? r3(p.z) : null, yawDeg: yaw });
    }
    switch (this.step) {
      case STEP.IDLE: return;
      case STEP.PLAY: case STEP.REALIGN: case STEP.REWARM: break;
      case STEP.POST: if (this.post.kind === 'learn' || this.post.kind === 'realign') break; // falls through otherwise
      // eslint-disable-next-line no-fallthrough
      default:
        // before the house is ready: read the room again in the new space (a build in flight is superseded)
        this._bq.active = false;
        this._buildSeq++;
        this.gate.reset();
        this.capJob.active = false;
        this._warmPart = 0;
        if (this.scanS.on) { this.scanS.on = false; this.scanTint.show(false); this.learner.setScanning(false); }
        this.snapshot = null;
        this.t0 = -1;
        this.step = STEP.CAPTURE;
        if (this.rec && this.rec.play) this.rec.play.step = 'capture';
        return;
    }
    this.queueRealign('reset', m);
  }

  /**
   * Queue a realign: compose with one still pending (both with a transform), else a fresh capture.
   * @param {'reset'|'drift'} cause @param {ArrayLike<number>|null} m old → new
   */
  queueRealign(cause, m) {
    const pending = this.step === STEP.REALIGN, R = this._rq;
    if (!pending) { R.started = false; R.again = false; }
    if (pending && R.active) {
      // a realign build is in flight: this one follows it, from the world it makes
      if (m && (!R.again || this.realignHasM)) {
        if (R.again) { mul4(m, this.realignM, this._mTmp); this.realignM.set(this._mTmp); } else this.realignM.set(m);
        this.realignHasM = true;
      } else this.realignHasM = false;
      R.again = true;
    } else if (m && pending && this.realignHasM) {
      mul4(m, this.realignM, this._mTmp);
      this.realignM.set(this._mTmp);
    } else if (m && !pending) {
      this.realignM.set(m);
      this.realignHasM = true;
    } else this.realignHasM = false;
    if (!pending) this.realignCause = cause;
    else if (this.realignCause !== cause) this.realignCause = 'reset+drift';
    this.realignAt = performance.now();
    if (!this.realignHasM) this.gate.reset();
    if (this._bq.active && this._bq.kind === 'learn') { this._bq.active = false; this._buildSeq++; } // superseded by the realign
    this.step = STEP.REALIGN;
    if (this.perf) this.perf.mark(`realign ${cause}`);
  }

  /**
   * Once a second when ready: are the Space Setup planes where they were at capture? Drift over 0.10 m or 2° twice
   * in a row realigns.
   * @param {number} t @param {XRFrame} frame
   */
  driftStep(t, frame) {
    if (!this.refPlanes.length || !frame) return;
    const s = t / 1000;
    if (!this.drift.due(s)) return;
    if (!this.drift.check(frame, this.ctx.space, this.refPlanes, s)) return;
    this.queueRealign('drift', this.drift.correction);
  }

  /**
   * Rebuild the world in the new coordinates, in the worker (realignAsync), then REWARM. A reset or drift arriving
   * meanwhile queues one more build after it.
   * @param {number} t @param {XRFrame} frame
   */
  realignStep(t, frame) {
    const R = this._rq, W = this.world;
    if (!R.active) {
      /** @type {SpaceSnapshot|null} */ let fresh = null;
      if (!this.realignHasM) {
        const ready = this.fixture ? true : this.gate.update(frame, t) || this.gate.done;
        if (!ready) return;
        fresh = this.takeSnapshot(frame);
        if (!fresh && !this.fixture) this.note('realign: no snapshot; the world keeps its old coordinates');
      }
      if (!R.started) { R.started = true; this.realignPlanes = W.snapshot ? W.snapshot.planes.length : 0; }
      R.active = true;
      R.again = false;
      R.hasM = this.realignHasM;
      R.m.set(this.realignM);
      R.fresh = !!fresh;
      this.realignHasM = false;
      const m = R.hasM ? R.m : null;
      if (m || fresh) this.startBuild('realign', () => W.realignAsync(m, fresh));
      else { R.active = false; this.step = STEP.REWARM; } // nothing to rebuild from: the world keeps its coordinates
      return;
    }
    if (!this.buildReady()) return;
    this.finishBuild();
    R.active = false;
    // the drift watch's reference follows the world
    if (this.realignCause === 'drift' && R.hasM) this.drift.rebase();
    else if (R.hasM) { if (this.refIdx.length) this.drift.setReference(W.snapshot, this.refIdx); }
    else if (R.fresh) this.setDriftReference(W.snapshot, !this.fixture);
    if (W.snapshot) this.snapshot = W.snapshot;
    if (R.again) return; // another reset / drift came in meanwhile: one more build from this world (next frame)
    this.postStart(STEP.REWARM, 'realign');
  }

  /** One warm draw for the rewritten occluder, then ready again. @param {number} t */
  rewarm(t) {
    if (!this.warmInXR()) return;
    if (this.realigns.length < 20) {
      const A = this.lastBuild;
      this.realigns.push({ t: this.t0 >= 0 ? Math.round(t - this.t0) : 0, cause: this.realignCause,
        planesBefore: this.realignPlanes, planesAfter: this.world.snapshot ? this.world.snapshot.planes.length : 0,
        buildMs: Math.round(this.world.stats.buildMs * 10) / 10, worldMaxMs: A ? A.worldMaxMs : null, worker: A ? A.workerBuilds > 0 : false,
        waitMs: Math.round(performance.now() - this.realignAt) });
    }
    this.realignHasM = false;
    this._rq.started = false;
    this.learner.setFrame(this.world.snapshot); // the house frame follows the session's new coordinates
    if (this.boxerPlaced) { this.boxerPlaced = false; this.boxerKeep = true; } // his ring, again in front of the player
    if (this.perf) this.perf.mark('realigned');
    this.step = STEP.PLAY;
  }

  /**
   * The systems for the Loop, in the contract order ('input', 'ui' and 'render' are App's / Loop's).
   */
  systems() {
    const c = this.ctx, P = this.player;
    return [
      { name: 'world', update: (/** @type {number} */ dt, /** @type {number} */ t, /** @type {XRFrame} */ f) => this.worldUpdate(dt, t, f, c) },
      { name: 'player', update: (/** @type {number} */ dt, /** @type {number} */ t, /** @type {XRFrame} */ f) => P.update(dt, t, f, c) },
      { name: 'boxing', update: (/** @type {number} */ dt, /** @type {number} */ t) => this.boxingUpdate(dt, t) },
      { name: 'audio', update: (/** @type {number} */ dt, /** @type {number} */ t, /** @type {XRFrame} */ f) => { if (this.audio) this.audio.update(dt, t, f, c); } },
    ];
  }

  /**
   * The 'boxing' system: once the house is ready (and no scan is running), the boxer is placed in front of the player
   * and fights from there.
   * @param {number} dt @param {number} t ms
   */
  boxingUpdate(dt, t) {
    const B = this.boxer, P = this.player;
    this.hands.update(this.ctx.input, this.step === STEP.PLAY && !this.scanS.on);
    if (!B || this.step !== STEP.PLAY || this.scanS.on || !P.valid) return;
    // hold A (right) 1 s: his ring moves to in front of the player (he keeps his damage)
    const Rh = this.ctx.input ? this.ctx.input.right : null;
    if (!(Rh && Rh.a)) this.aHeldS = 0;
    else if (this.aHeldS >= 0 && (this.aHeldS += dt) >= MOVE_HOLD_S) {
      this.aHeldS = -1; // once per hold
      // he keeps his damage, unless he is out (three knockdowns): then a fresh fight
      if (this.boxerPlaced) { this.boxerPlaced = false; this.boxerKeep = B.reaction.state !== 'out'; }
    }
    if (!this.boxerPlaced) { this.placeBoxer(this.boxerKeep); this.boxerKeep = false; if (!this.boxerPlaced) return; }
    B.update(dt, t / 1000, this.ctx.input, P, this.world);
    this.hitFlash.update(dt, P);
  }

  /** @private 1.2 m in front of the player (or the clearest nearby direction), his ring clear of the room, facing them */
  placeBoxer(keep = false) {
    const B = /** @type {Boxer} */ (this.boxer), P = this.player, W = this.world;
    for (let pass = 0; pass < 2; pass++) { const last = pass === 1; // second pass: a clear line is enough
    const hx = P.head.x, hz = P.head.z, f = Math.atan2(P.flatForward.x, P.flatForward.z);
    for (const d of [1.2, 1.0, 0.85]) {
      for (const a of [0, 0.5, -0.5, 1, -1, 1.6, -1.6]) {
        const x = hx + Math.sin(f + a) * d, z = hz + Math.cos(f + a) * d;
        // a clear line at chest and knee height to the spot and 35 cm past it (his body and his step back)
        const xb = hx + Math.sin(f + a) * (d + 0.35), zb = hz + Math.cos(f + a) * (d + 0.35);
        if (W.built && !(W.segmentClear(hx, P.floorY + 1.3, hz, xb, P.floorY + 1.3, zb) && W.segmentClear(hx, P.floorY + 0.5, hz, xb, P.floorY + 0.5, zb))) continue;
        // his whole ring (and his reach past it) clear at knee and chest height, on one floor
        let clear = true;
        const fy = W.built ? W.floorY(x, z) : P.floorY, y0 = Number.isFinite(fy) ? fy : P.floorY;
        for (let k = 0; k < 8 && clear && W.built; k++) {
          const ex = x + Math.sin(k * Math.PI / 4) * (RING_R + 0.3), ez = z + Math.cos(k * Math.PI / 4) * (RING_R + 0.3), fe = W.floorY(ex, ez);
          clear = W.segmentClear(x, y0 + 0.5, z, ex, y0 + 0.5, ez) && W.segmentClear(x, y0 + 1.3, z, ex, y0 + 1.3, ez) && (!Number.isFinite(fe) || Math.abs(fe - y0) < 0.08);
        }
        if (!clear && !last) continue;
        B.place(x, y0, z, Math.atan2(hx - x, hz - z), keep);
        this.boxerPlaced = true;
        if (this.rec && this.rec.play) this.rec.play.boxerAt = { x: r3(x), z: r3(z), d, a, ring: !last };
        return;
      }
    }
    }
    // nowhere clear (a cramped spot): 0.85 m straight ahead anyway, rather than searching again every frame
    const x = hx + Math.sin(f) * 0.85, z = hz + Math.cos(f) * 0.85;
    B.place(x, P.floorY, z, Math.atan2(hx - x, hz - z), keep);
    this.boxerPlaced = true;
    if (this.rec && this.rec.play) this.rec.play.boxerAt = { x: r3(x), z: r3(z), d: 0.85, a: 0, ring: false, cramped: true };
  }

  /**
   * The 'ui' system's part: the exit hold (Y, the left B, for EXIT_HOLD_S). The session ends from a timeout,
   * never inside the frame callback.
   * @param {number} dt @param {number} _t @param {XRFrame} _f @param {any} c
   */
  uiUpdate(dt, _t, _f, c) {
    const L = c && c.input ? c.input.left : null;
    this.yHeldS = L && L.b ? this.yHeldS + dt : 0;
    if (this.exitAsked || this.yHeldS < EXIT_HOLD_S || !this.session) return;
    this.exitAsked = true;
    if (this.rec && this.rec.play) this.rec.play.exit = 'holdY';
    if (this.perf) this.perf.mark('exit');
    const s = this.session;
    setTimeout(() => { s.end().catch(() => { /* already ended */ }); }, 0);
  }

  /** @param {string} state XRSession.visibilityState */
  setVisibility(state) {
    if (this.perf) this.perf.mark(`house ${state}`);
  }

  /** Session over: everything idle and hidden, a summary into the record. */
  end() {
    const rec = this.rec;
    if (rec) {
      const world = rec.play && rec.play.world;
      if (world && this.world.built) world.report = worldReport(this.world);
      /** @type {any} */ let roam = null;
      try {
        const wr = this.world.built ? worldReport(this.world) : null;
        roam = { mode: this.roam ? 'roam' : 'spot', space: this.spaceName, spaceNote: this.spaceNote,
          drift: this.drift.report(), resets: this.resets.slice(), realigns: this.realigns.slice(),
          world: wr && wr.roam ? wr.roam : null, nav: wr && wr.nav ? wr.nav : null, bakeDone: this.world.bakeDone };
      } catch (err) { roam = { error: String(err) }; }
      rec.play = {
        ...(rec.play || {}), step: this.stepName, roam,
        lighting: this.lighting ? { ...this.lighting, envMap: !!this.envTexture } : null,
      };
      // v0.5: the learner (the house, the scan, the depth readbacks, hit-test, the worker, saves)
      try {
        const S = this.scanS;
        rec.play.learn = { ...(rec.play.learn || {}), ...this.learner.end(), builds: this.learnBuilds.slice(), appliedKey: this.appliedKey || undefined,
          scan: S.ms ? { ms: Math.round(S.ms), done: this.scanDone, rooms: S.rooms, coverage: S.coverage } : (this.scanWanted ? { done: this.scanDone } : undefined),
          tapError: this.tapError, overlay: compactOverlay(this.learner.overlay()) };
      } catch (err) { rec.play.learn = { error: String(err) }; }
    }
    if (rec && rec.play) rec.play.boxing = this.boxer ? this.boxer.report() : { error: this.boxerError };
    if (!rec) this.learner.end();
    if (this.boxer) this.boxer.hide();
    this.boxerPlaced = false;
    this.hitFlash.reset();
    this.hands.hide();
    this.scanTint.show(false);
    this.scanS.on = false;
    this._bq.active = false;
    this._buildSeq++;
    this._rq.active = false;
    this.step = STEP.IDLE;
    this.ctx.session = null;
    this.ctx.space = null;
    this.session = null;
    this.refPlanes = [];
    this._keep.length = 0;
    this.rec = null;
    this.perf = null;
  }

  /** @param {string} msg */
  note(msg) {
    if (this.rec && this.rec.errors && this.rec.errors.length < 50) this.rec.errors.push(msg);
  }

  /**
   * Lines for App's opaque card (null = hide it): while the room is read and built, and the scan's first seconds.
   * Nothing once the house is ready (or during a silent learned rebuild or a realign). Cached arrays: no allocation per frame.
   */
  panelLines() {
    switch (this.step) {
      case STEP.CAPTURE: case STEP.COPY: case STEP.HOUSE: return CAPTURE_LINES;
      case STEP.BUILD: return this._bq.kind === 'scan' ? SCAN_BUILD_LINES : CAPTURE_LINES;
      case STEP.POST: return this.post.kind === 'learn' || this.post.kind === 'realign' ? null : this.post.lines;
      case STEP.WARM: return this.post.lines || CAPTURE_LINES;
      case STEP.SCANGO: return SCAN_LINES;
      case STEP.SCAN: return this.scanS.cardUp ? SCAN_LINES : null;
      default: return null; // IDLE, PLAY, REALIGN, REWARM
    }
  }

  /** True once the house is ready (App checks the warm-up baseline from here on). */
  get playing() {
    const s = this.step;
    return s === STEP.PLAY || s === STEP.REALIGN || s === STEP.REWARM || (s === STEP.POST && (this.post.kind === 'learn' || this.post.kind === 'realign'));
  }
}

/**
 * The last recorded frame's time in every system but render (ms; 0 before any frame). Allocation-free.
 * @param {any} perf PerfMonitor
 */
function prevFrameSysMs(perf) {
  if (!perf || !perf.count) return 0;
  const n = perf.nSys, h = ((perf.head - 1 + perf.capacity) % perf.capacity) * n, ri = perf.systems.indexOf('render');
  let s = 0;
  for (let i = 0; i < n; i++) if (i !== ri) s += perf.ringSys[h + i];
  return s;
}
