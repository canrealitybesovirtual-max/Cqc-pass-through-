// End-to-end check in desktop Chromium with Meta's IWER emulator (Quest 3 profile).
// Needs Playwright installed globally (not a project dependency):
//   NODE_PATH=$(npm root -g) node tests/e2e/emulate.mjs
// Exit code 0 = all checks passed. Prints the play session's CPU time per frame.
// b0.1 (the boxing pivot): the house session only (scan, the scanned house, exit); the shooter's checks are in git history.
import { createRequire } from 'node:module';
import { serve } from '../../tools/serve.mjs';
import { runHouseReplay } from './replay-house.mjs';
import { VERSION } from '../../src/version.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const checks = [];
const ok = (name, cond, info = '') => { checks.push({ name, pass: !!cond, info }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @type {Record<string, any>} */
const report = {};

const server = await serve(0);
const port = server.address().port;
// The diagnostics upload host resolves to localhost here: nothing the e2e does can ever reach the real table
// (every upload below is intercepted by the route; one that slipped past would fail, and the checks would see it).
const UPLOAD_HOST = 'ysxcottwabhpajhcnbqr.supabase.co';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', `--host-resolver-rules=MAP ${UPLOAD_HOST} 127.0.0.1`] });
const mainContext = await browser.newContext(); // shared with the reload check (same localStorage)
/** Uploads seen by the stub (the main context's pages: `?emulate&upload=1`); `failNext` answers 503 (the retry path). */
const uploads = [];
const uploadStub = { fail: false };
await mainContext.route(`https://${UPLOAD_HOST}/**`, (route) => {
  const r = route.request();
  let body = null;
  try { body = JSON.parse(r.postData() || 'null'); } catch { body = null; }
  uploads.push({ method: r.method(), url: r.url(), headers: r.headers(), bytes: (r.postData() || '').length, body, answered: uploadStub.fail ? 503 : 201 });
  return route.fulfill({ status: uploadStub.fail ? 503 : 201, headers: { 'access-control-allow-origin': '*' }, body: '' });
});
const page = await mainContext.newPage();
const consoleErrors = [];
// a deliberate 503 from the upload stub is logged by the browser as a failed resource; it is not an app error
page.on('console', (m) => { if (m.type() === 'error' && !/status of 503/.test(m.text())) consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

// Every change of the load text, with the session buttons' state at that moment.
await page.addInitScript(() => {
  window.__loadTrace = [];
  document.addEventListener('DOMContentLoaded', () => {
    const t = document.getElementById('loadText');
    if (!t) return;
    const $ = (id) => document.getElementById(id).disabled;
    new MutationObserver(() => window.__loadTrace.push({ text: t.textContent, play: $('bPlay'), scan: $('bScan'), probe: $('bProbe'), bounds: $('bBounds'), at: performance.now() }))
      .observe(t, { childList: true, characterData: true, subtree: true });
  });
});

const state = () => page.evaluate(() => window.__app?.game.state);
const waitState = async (s, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if ((await state()) === s) return true; await sleep(100); } return false; };
const waitFor = async (fn, arg, ms = 10000, every = 150) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await page.evaluate(fn, arg); if (v) return v; await sleep(every); } return null; };
const button = (hand, id, v) => page.evaluate(([h, b, x]) => window.__iwer.controllers[h].updateButtonValue(b, x), [hand, id, v]);
const press = async (hand, id, holdMs = 150) => { await button(hand, id, 1); await sleep(holdMs); await button(hand, id, 0); await sleep(150); };
/** Page helpers (the probe checks use three from the page). */
const installHelpers = () => page.evaluate(async () => { window.__h = { THREE: await import('three') }; });

try {
  // ---- Without WebXR: clear message, no errors
  await page.goto(`http://localhost:${port}/`);
  await page.waitForFunction(() => document.getElementById('support').textContent !== 'Checking WebXR…');
  const noXr = await page.textContent('#support');
  ok('no-WebXR message', /not available|not supported/i.test(noXr), noXr);
  ok('no-WebXR: buttons disabled', await page.evaluate(() => document.getElementById('bPlay').disabled));
  ok('page: one button (Scan house); the rest only with ?dev', await page.evaluate(() => !document.getElementById('bScan').hidden
    && ['bPlay', 'bProbe', 'bBounds', 'bVR'].every((id) => document.getElementById(id).hidden)));
  ok('no-WebXR: app files not downloaded', await page.evaluate(() => window.__app?.preload?.state === 'idle'));

  // ---- With the emulator (?upload=1: the automatic diagnostics upload runs, against the stub above)
  await page.goto(`http://localhost:${port}/?emulate&upload=1`);
  await page.waitForFunction(() => window.__app?.game.state === 'menu', null, { timeout: 15000 });
  ok('emulator: AR supported', (await page.textContent('#support')) === 'Mixed reality is supported.', await page.textContent('#support'));

  // ---- With the emulator (?upload=1: the automatic diagnostics upload runs, against the stub above)
  await page.goto(`http://localhost:${port}/?emulate&upload=1`);
  await page.waitForFunction(() => window.__app?.game.state === 'menu', null, { timeout: 15000 });
  ok('emulator: AR supported', (await page.textContent('#support')) === 'Mixed reality is supported.', await page.textContent('#support'));
  ok('page: titled In-Home Boxing, version shown', (await page.title()) === 'In-Home Boxing' && (await page.textContent('#ver')) === VERSION, `${await page.title()} ${await page.textContent('#ver')}`);

  // ---- Preload before Enter: the (empty, b0.1) manifest, the audio engine, the house session built, warm-up
  await page.waitForFunction(() => ['ready', 'failed'].includes(window.__app?.preload?.state), null, { timeout: 120000 });
  const pre = await page.evaluate(() => {
    const a = window.__app, p = a.preload, m = p.assets && p.assets.models, k = a.play;
    const warmed = new Set(p.warmed);
    return { state: p.state, error: p.error, progress: p.progress, history: p.history, warm: p.warm, times: p.times, warnings: p.warnings,
      text: document.getElementById('loadText').textContent, bar: document.getElementById('loadBar').value,
      play: document.getElementById('bPlay').disabled, scan: document.getElementById('bScan').disabled, probe: document.getElementById('bProbe').disabled,
      gone: ['bSpot', 'bDefend'].every((id) => !document.getElementById(id)),
      models: m ? Object.keys(m) : null, data: p.assets && p.assets.data ? Object.keys(p.assets.data) : null, kit: !!k && k.stepName === 'idle',
      boxer: k && k.boxer ? { clips: Object.keys(k.boxer.actions).length, gore: k.boxer.gore.ok, why: k.boxer.gore.why, warmed: warmed.has(k.boxer.root) && warmed.has(k.boxer.gore.drops) } : { error: k && k.boxerError },
      warmed: !!k && warmed.has(k.world.occluder) && warmed.has(k.world.overlay) && warmed.has(k.world.meshOccluder) && warmed.has(k.scanTint.mesh) && warmed.has(a.card.mesh),
      restored: !!k && !k.scanTint.mesh.visible,
      env: { set: !!a.gfx.scene.environment, same: a.gfx.scene.environment === a.gfx.envTexture, intensity: a.gfx.scene.environmentIntensity, lighting: a.gfx.lighting },
      diag: JSON.parse(a.diag.json()).preload, trace: window.__loadTrace,
      builder: k && k.builder ? { kind: k.builder.kind, ready: k.builder.ready, failed: k.builder.failed, warmMs: k.builder.warmMs } : null,
      upload: { enabled: window.__upload.enabled, text: document.getElementById('upload').textContent } };
  });
  ok('preload: ready', pre.state === 'ready', pre.error || `${pre.times.totalMs} ms (assets ${pre.times.assetsMs}, audio ${pre.times.audioMs}, pools ${pre.times.poolsMs}, warm-up ${pre.times.warmMs})`);
  const pcts = pre.history.map((h) => h.pct);
  ok('preload: progress reaches 100 %', pre.progress === 1 && pcts.at(-1) === 100 && pre.bar === 1 && pcts.every((v, i) => i === 0 || v >= pcts[i - 1]),
    `${pcts.length} steps: ${pcts.slice(0, 6).join(',')}…${pcts.at(-1)}`);
  const during = pre.trace.filter((e) => /^Loading \d+%$/.test(e.text) && e.text !== 'Loading 100%');
  ok('preload: Enter MR, Scan house and Probe disabled while loading; Enter MR enabled only after the warm-up', !pre.play && !pre.scan && !pre.probe && /^Ready/.test(pre.text)
    && during.every((e) => e.play && e.scan && e.probe && e.bounds) && pre.trace.filter((e) => !e.play || !e.scan).every((e) => /^Ready/.test(e.text)), `${during.length} updates; ${pre.text}`);
  ok('preload (b0.2): the boxer model and its hitbox/gore data, no shooter assets; the shooter\'s buttons are gone', JSON.stringify(pre.models) === '["boxer"]' && JSON.stringify(pre.data) === '["boxer_gore"]' && pre.gone, JSON.stringify([pre.models, pre.data]));
  ok('preload: the boxer is built at load (clips, gore sim, drops) and in the warm-up draw', pre.boxer && pre.boxer.clips >= 30 && pre.boxer.gore && pre.boxer.warmed, JSON.stringify(pre.boxer));
  ok('preload: the house session is built at load (world, learner, scan tint)', pre.kit);
  ok('preload: the occluders, the dev overlay, the scan tint and the card are in the warm-up draw, then hidden again', pre.warmed && pre.restored);
  ok('preload: the room environment map is set before the warm-up (PMREM)', pre.env.set && pre.env.same && pre.env.intensity > 0, JSON.stringify(pre.env));
  ok('preload: programs count recorded', pre.warm && pre.warm.programs > 0 && pre.warm.geometries > 0 && pre.diag && pre.diag.warm.programs === pre.warm.programs,
    pre.warm && `${pre.warm.programs} programs, ${pre.warm.textures} textures, ${pre.warm.geometries} geometries; ${pre.warm.drawables} drawables, ${pre.warm.calls} calls`);
  // (the worker warms in parallel with the GPU warm-up; it may finish just after the bar: a build waits for it)
  const wk = await waitFor(() => { const b = window.__app.play && window.__app.play.builder; return b && (b.ready || b.failed) && { kind: b.kind, ready: b.ready, failed: b.failed, warmMs: b.warmMs }; }, null, 15000);
  pre.builder = wk || pre.builder;
  ok('preload: the world worker is up and warm (before the first build)', pre.builder && pre.builder.kind === 'worker' && pre.builder.ready && !pre.builder.failed, JSON.stringify(pre.builder));
  ok('upload: on with ?upload=1 (dev and ?emulate never upload otherwise); nothing sent before a session', pre.upload.enabled && uploads.length === 0, JSON.stringify(pre.upload));
  report.preload = { ...pre.times, programs: pre.warm.programs, textures: pre.warm.textures, geometries: pre.warm.geometries, drawables: pre.warm.drawables,
    worldWorkerWarmMs: pre.builder && pre.builder.warmMs };

  // Fake GPU depth (IWER has none): XRWebGLBinding.getDepthInformation returns, while on, one of two
  // R32F 2-layer textures, a DIFFERENT texture object for "far room" and "hand at 0.4 m", the way a
  // browser handing out a texture per frame would. Installed before the probe session starts.
  await page.evaluate(() => {
    const app = window.__app, gl = app.gfx.gl, N = 16;
    const mk = (z) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R32F, N, N, 2);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, N, N, 2, gl.RED, gl.FLOAT, new Float32Array(N * N * 2).fill(1 - 0.1 / z));
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D_ARRAY, p, gl.NEAREST);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      return t;
    };
    const tex = { far: mk(5), hand: mk(0.4) };
    app.gfx.renderer.resetState();
    const F = window.__fakeDepth = { on: false, mode: 'far', calls: 0 };
    const I = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const proto = XRWebGLBinding.prototype, orig = proto.getDepthInformation;
    proto.getDepthInformation = function (view) {
      if (!F.on) return orig.call(this, view);
      F.calls++;
      return { isValid: true, texture: tex[F.mode], width: N, height: N, depthNear: 0.1, depthFar: Infinity, rawValueToMeters: 0,
        normDepthBufferFromNormView: { matrix: I }, textureType: 'texture-array', imageIndex: view.eye === 'right' ? 1 : 0 };
    };
  });

  // ---- Probe session
  await page.click('#bProbe');
  ok('probe: entered xr', await waitState('xr'));
  await sleep(4000);
  await installHelpers();
  const p1 = await page.evaluate(() => {
    const a = window.__app, T = window.__h.THREE, cam = a.gfx.renderer.xr.getCamera();
    // the panel must not sit between the eyes and the cube (the hand test looks at the cube)
    const d = a.cube.mesh.position.clone().sub(cam.position);
    const ray = new T.Raycaster(cam.position.clone(), d.clone().normalize(), 0, d.length());
    const blocks = ray.intersectObject(a.panel.mesh, false).length;
    return { frames: a.loop.frames, lines: a.probes.lines(), rec: a.rec, uploads: a.panel.uploads, calls: a.gfx.renderer.info.render.calls,
      programs: a.gfx.renderer.info.programs.length, cube: a.cube.mesh.visible, panel: a.panel.mesh.visible, blocks };
  });
  ok('probe: frames running', p1.frames > 60, `${p1.frames} frames`);
  ok('probe: capability log', Array.isArray(p1.rec.granted.enabledFeatures) && p1.rec.granted.enabledFeatures.length > 0, p1.rec.granted.enabledFeatures.join(','));
  ok('probe: space chosen', ['unbounded', 'local-floor'].includes(p1.rec.granted.referenceSpace), p1.rec.granted.referenceSpace);
  ok('probe: layer logged', !!p1.rec.layer.type, JSON.stringify(p1.rec.layer));
  ok('probe: gl extensions logged', p1.rec.gl.extensions && 'OVR_multiview2' in p1.rec.gl.extensions);
  ok('probe: anchor probe finished', p1.rec.probes.anchor.state !== 'pending', p1.rec.probes.anchor.state);
  ok('probe: cube and panel visible', p1.cube && p1.panel);
  ok('probe: the panel does not hide the cube', p1.blocks === 0, `${p1.blocks} panel hits on the eye→cube line`);
  ok('probe: panel uploads limited', p1.uploads <= 8, `${p1.uploads} uploads in ~4 s`);
  ok('probe: HUD lines', p1.lines.length >= 8, p1.lines.join(' | '));
  const st1 = await page.evaluate(async () => { const m = await import('/src/core/Warmup.js'); return { ...m.assertStable(window.__app.gfx.renderer, () => {}), base: m.baselineOf(window.__app.gfx.renderer) }; });
  ok('probe: programs flat after warm-up', st1.checked && st1.programs <= 0 && p1.programs === pre.warm.programs,
    `${p1.programs} programs in XR vs ${pre.warm.programs} at warm-up; textures ${st1.textures >= 0 ? '+' : ''}${st1.textures}, geometries ${st1.geometries >= 0 ? '+' : ''}${st1.geometries}`);

  // ---- The user's report "Hand does not cover the cube": live depth must follow the CURRENT frame's texture.
  // The pixel under the cube's centre is read right after each render (left eye).
  await page.evaluate(() => {
    const a = window.__app, r = a.gfx.renderer, gl = a.gfx.gl, T = window.__h.THREE, v = new T.Vector3(), buf = new Uint8Array(16);
    const orig = r.render.bind(r);
    window.__px = null;
    r.render = function (scene, camera) {
      orig(scene, camera);
      const c0 = r.xr.isPresenting ? r.xr.getCamera().cameras[0] : null;
      if (!c0 || !a.cube.placed) return;
      v.copy(a.cube.mesh.position).project(c0);
      const x = Math.floor(c0.viewport.x + ((v.x + 1) / 2) * c0.viewport.z), y = Math.floor(c0.viewport.y + ((v.y + 1) / 2) * c0.viewport.w);
      gl.readPixels(x, y, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      let alpha = 0;
      for (let i = 3; i < 16; i += 4) alpha = Math.max(alpha, buf[i]);
      window.__px = { x, y, rgba: Array.from(buf.subarray(0, 4)), alpha };
    };
    window.__restoreRender = () => { r.render = orig; };
  });
  const px = () => page.evaluate(() => window.__px);
  const depthState = () => page.evaluate(() => { const a = window.__app, L = a.liveDepth; return { has: a.gfx.renderer.xr.hasDepthSensing(), active: L.active, valid: L.valid, changes: L.changes, line: L.line(), quad: a.gfx.renderer.xr.getDepthSensingMesh()?.material.colorWrite }; });
  await page.evaluate(() => { window.__fakeDepth.on = true; window.__fakeDepth.mode = 'far'; });
  await sleep(1500);
  const dFar = { px: await px(), d: await depthState() };
  ok('depth: three\'s occlusion pass runs with the fake depth', dFar.d.has && dFar.d.active && dFar.d.valid > 10 && dFar.d.quad === false, `${dFar.d.line}; depth quad colorWrite ${dFar.d.quad}`);
  ok('depth: room 5 m away, the cube (1.2 m) is visible', dFar.px && dFar.px.alpha > 200, JSON.stringify(dFar.px));
  await page.evaluate(() => { window.__fakeDepth.mode = 'hand'; });
  await sleep(800);
  const dHand = { px: await px(), d: await depthState() };
  ok('depth: a hand at 0.4 m (a new depth texture) covers the cube', dHand.px && dHand.px.alpha === 0 && dHand.d.changes > 0, `${JSON.stringify(dHand.px)}; ${dHand.d.line}`);
  // three r187's stock behaviour (no refresh): it keeps the texture it wrapped, so the view never follows the depth
  await page.evaluate(() => { window.__app.liveDepth.refresh = false; window.__fakeDepth.mode = 'far'; });
  await sleep(800);
  const dStale = await px();
  ok('depth: without the refresh (three r187 as shipped) the depth is stale: the hand "stays"', dStale && dStale.alpha === 0, `${JSON.stringify(dStale)} after the hand moved away`);
  await page.evaluate(() => { window.__app.liveDepth.refresh = true; });
  await sleep(800);
  const dBack = await px();
  ok('depth: with the refresh the cube shows again when the hand moves away', dBack && dBack.alpha > 200, JSON.stringify(dBack));
  await press('left', 'y-button');
  await sleep(500);
  const dv = await page.evaluate(() => { const a = window.__app; return { on: a.depthView.on, vis: a.depthView.mesh.visible, line: a.probes.lines().find((l) => /Depth/.test(l)), programs: a.gfx.renderer.info.programs.length }; });
  ok('depth: Y shows the depth picture', dv.on && dv.vis, dv.line);
  ok('depth: only three\'s lazily made depth quad compiled (picture warmed at load)', dv.programs <= pre.warm.programs + 1, `${dv.programs} programs vs ${pre.warm.programs} at warm-up`);
  await press('left', 'y-button');
  await page.evaluate(() => { window.__fakeDepth.on = false; window.__restoreRender(); });

  // Short timing run through the real button path is 60 s; use a 2 s run via the API to check the plumbing.
  await page.evaluate(() => window.__app.perf.startRun(2000, 'e2e 2 s'));
  await sleep(3000);
  const run = await page.evaluate(() => window.__app.rec.perfRuns[0]);
  ok('probe: timing run completes', run && run.frames > 20 && typeof run.cpu.p99 === 'number', run ? `${run.frames} frames, cpu p99 ${run.cpu.p99} ms, interval p99 ${run.interval.p99}` : 'none');

  // Buttons: A starts a run, X toggles clear, B tries a rate switch
  await press('right', 'a-button');
  ok('probe: A starts a 60 s run', await page.evaluate(() => window.__app.perf.running));
  await press('left', 'x-button');
  ok('probe: X toggles explicit clear', await page.evaluate(() => window.__app.loop.explicitClear === false));
  await press('left', 'x-button');
  await press('right', 'b-button');
  await sleep(500);
  const ev = await page.evaluate(() => window.__app.rec.events.map((e) => e.msg));
  ok('probe: B rate switch logged', ev.some((m) => /rate/.test(m)), ev.filter((m) => /rate/.test(m)).join('; '));

  // Visibility change pauses and cancels the run
  await page.evaluate(() => window.__iwer.updateVisibilityState('visible-blurred'));
  await sleep(400);
  const vis = await page.evaluate(() => ({ paused: window.__app.game.paused, running: window.__app.perf.running }));
  ok('probe: blur pauses and cancels the run', vis.paused && !vis.running, JSON.stringify(vis));
  await page.evaluate(() => window.__iwer.updateVisibilityState('visible'));
  await sleep(300);

  // Exit with both grips for > 1 s
  await page.evaluate(() => { window.__iwer.controllers.left.updateButtonValue('squeeze', 1); window.__iwer.controllers.right.updateButtonValue('squeeze', 1); });
  await sleep(1600);
  await page.evaluate(() => { window.__iwer.controllers.left.updateButtonValue('squeeze', 0); window.__iwer.controllers.right.updateButtonValue('squeeze', 0); });
  ok('probe: both grips end the session', await waitState('menu', 4000));
  const d1 = await page.evaluate(() => JSON.parse(window.__app.diag.json()));
  const last = d1.sessions.at(-1);
  ok('probe: session saved to diagnostics', last && last.mode === 'probe' && last.endedAt, last && last.endedAt);
  // the automatic upload after the record is saved (outside the frame loop): one POST, the row, the PostgREST headers
  const upProbe = await waitFor(() => /Sent ✓/.test(document.getElementById('upload').textContent) && document.getElementById('upload').textContent, null, 8000);
  const u0 = uploads.find((u) => u.body && u.body.kind === 'session' && u.body.mode === 'probe');
  ok('upload: the probe session is sent after it is saved (row: app, version, kind, mode, device, payload = the last session); "Sent ✓" on the page',
    !!upProbe && !!u0 && u0.method === 'POST' && u0.url === `https://${UPLOAD_HOST}/rest/v1/diagnostics` && u0.headers.apikey === 'sb_publishable_YNOltLcjVFMzeljWuHbzdg_sWCdgrfh'
      && u0.headers.authorization === 'Bearer sb_publishable_YNOltLcjVFMzeljWuHbzdg_sWCdgrfh' && /application\/json/.test(u0.headers['content-type'] || '') && u0.headers.prefer === 'return=minimal'
      && u0.body.app === 'cqc-pass-through' && u0.body.version === VERSION && /Chrome/.test(u0.body.device) && u0.body.device.length <= 120
      && Object.keys(u0.body).sort().join() === 'app,device,kind,mode,payload,version'
      && u0.body.payload.sessions.length === 1 && u0.body.payload.sessions[0].mode === 'probe' && u0.body.payload.app === 'cqc-pass-through' && !!u0.body.payload.preload,
    `${upProbe}; ${u0 ? `${(u0.bytes / 1024).toFixed(0)} KB, device "${u0.body.device}"` : 'no upload'}`);
  ok('probe: live-depth summary saved', last && last.probes.liveDepth && last.probes.liveDepth.textureChanges > 0, last && JSON.stringify(last.probes.liveDepth));
  ok('probe: incomplete 60 s run recorded', last.perfRuns.some((r) => r.incomplete || /cancelled/.test(r.label)), JSON.stringify(last.perfRuns.map((r) => r.label)));
  ok('probe: hitch log exported', last.hitches && typeof last.hitches.total === 'number', last.hitches && `${last.hitches.total} hitches`);
  ok('diagnostics persisted', await page.evaluate(() => !!localStorage.getItem('cqcpt.diag.v1')));
  ok('summary shown', /probe/.test(await page.textContent('#summary')));
  // IWER's controllers back to their default poses for the play session
  await page.evaluate(() => { const c = window.__iwer.controllers; c.left.position.set(-0.25, 1.5, -0.4); c.right.position.set(0.25, 1.5, -0.4); c.left.quaternion.set(0, 0, 0, 1); c.right.quaternion.set(0, 0, 0, 1); });

  // ---- The house session (?emulate: the two-room house fixture)
  // Counts before play: the probe's fake depth made three compile its lazily created depth quad
  // (one program, one geometry); play must add nothing on top.
  const before = await page.evaluate(() => { const r = window.__app.gfx.renderer; return { programs: r.info.programs.length, textures: r.info.memory.textures, geometries: r.info.memory.geometries }; });
  await page.click('#bPlay');
  ok('play: entered xr', await waitState('xr'));
  // ---- The walkthrough scan. The first time in a house with nothing learned starts with it: a short card, then
  // nothing in the view but a faint floor tint; the depth readback (the fake GPU depth: XRWebGLBinding is patched
  // above), the hit-test sources and the head path go to the learner worker; holding the trigger finishes it, the
  // worker saves the house (IndexedDB) and the world is built again from it.
  await page.evaluate(() => { window.__fakeDepth.on = true; window.__fakeDepth.mode = 'far'; });
  const sc0 = await waitFor(() => { const a = window.__app, k = a.play; return (k.stepName === 'scan' || k.stepName === 'ready') && { step: k.stepName, lines: a.card.lines.slice(), card: a.card.mesh.visible,
    learn: a.rec.play.learn || null, capture: a.rec.play.capture || null, three: a.gfx.renderer.xr.hasDepthSensing() }; }, null, 25000);
  ok('scan: the first time in a house with nothing learned starts with the walkthrough scan (its card up)', sc0 && sc0.step === 'scan' && sc0.card && sc0.lines[0] === 'Scan your house'
    && sc0.learn && sc0.learn.scanWanted && sc0.learn.open && sc0.learn.open.loaded === false && !sc0.three, JSON.stringify(sc0 && { ...sc0, lines: sc0.lines.slice(0, 2) }));
  await sleep(1300);
  await press('left', 'trigger', 150);
  // walk the fixture house for a few seconds (the headset moves; the controllers come along)
  const p0 = await page.evaluate(() => { const p = window.__iwer.position; return [p.x, p.z]; });
  for (const [dx, dz] of [[0.4, 0], [0.8, -0.3], [1.0, -0.8], [0.6, -1.2], [0, -1.0], [-0.4, -0.4], [0, 0]]) {
    await page.evaluate(([x, z]) => window.__iwer.position.set(x, 1.6, z), [p0[0] + dx, p0[1] + dz]);
    await sleep(900);
  }
  const sc1 = await page.evaluate(() => { const a = window.__app, k = a.play, L = k.learner; return { step: k.stepName, card: a.card.mesh.visible, tint: k.scanTint.mesh.visible, rep: L.report() }; });
  const sd = sc1.rep.depth || {};
  ok('scan: nothing in the view but the floor tint; the head path and the depth readbacks reach the learner worker',
    sc1.step === 'scan' && !sc1.card && sc1.tint && sc1.rep.state === 'open' && sc1.rep.headSamples > 5 && sc1.rep.flushes > 0
      && sd.enabled && sd.issued > 0 && sd.packets > 0 && sc1.rep.worker === 'worker',
    JSON.stringify({ head: sc1.rep.headSamples, flushes: sc1.rep.flushes, depth: { issued: sd.issued, packets: sd.packets, drops: sd.drops, issueMs: sd.issueMs, getMs: sd.getMs, why: sd.why, signal: sd.framesToSignal },
      hit: sc1.rep.hitTest && { created: sc1.rep.hitTest.created, entityTypes: sc1.rep.hitTest.entityTypes, errors: sc1.rep.hitTest.errors }, worker: sc1.rep.core && { depth: sc1.rep.core.depth, packets: sc1.rep.core.packets } }));
  report.scan = { headSamples: sc1.rep.headSamples, flushes: sc1.rep.flushes, depth: sd, results: sc1.rep.results };
  await button('left', 'trigger', 1);
  const fin = await waitFor(() => window.__app.play.scanS.finishing || window.__app.play.stepName !== 'scan', null, 12000);
  await button('left', 'trigger', 0);
  const sc2 = await waitFor(() => { const a = window.__app, k = a.play; return k.stepName === 'ready' && { card: a.card.mesh.visible, rec: a.rec.play.learn, scanResult: a.rec.play.scanResult, world: a.rec.play.world,
    tint: k.scanTint.mesh.visible, scanning: k.learner.scanning }; }, null, 25000);
  ok('scan: holding the trigger finishes it: the final analysis, the world built again from Space Setup + the scan, then the house (nothing in the view)',
    !!fin && sc2 && !sc2.card && sc2.scanResult && !sc2.tint && !sc2.scanning && sc2.world && sc2.world.beforeScan && sc2.world.async && sc2.world.async.kind === 'scan',
    JSON.stringify(sc2 && { result: sc2.scanResult, async: sc2.world && sc2.world.async && sc2.world.async.kind }));
  const saved = await waitFor(() => { const s = window.__app.play.learner.lastSave; return s && s; }, null, 8000);
  ok('scan: the learned house is saved by the worker (IndexedDB, compact chunks)', saved && saved.saved && saved.chunks > 0 && saved.bytes > 0, JSON.stringify(saved));
  // count every texture upload from here to the exit (the card draws from the glyph atlas uploaded at load: there
  // must be none), and the depth tap's GL calls
  await page.evaluate(() => {
    const gl = window.__app.gfx.gl, C = window.__glCount = { tex: 0, texNames: {}, readPixels: 0, getBufferSubData: 0, fence: 0 };
    for (const n of ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D', 'compressedTexImage2D', 'compressedTexSubImage2D', 'texStorage2D', 'texStorage3D', 'copyTexSubImage2D']) {
      const o = gl[n].bind(gl);
      // the boxer's skinning matrices (three's bone texture, 16 KB, rewritten every frame) are not an asset upload
      const bones = window.__app.play.boxer ? window.__app.play.boxer.meshes.map((m) => m.skeleton.boneMatrices) : [];
      gl[n] = (...a) => { if (bones.some((b) => a.includes(b))) { C.bones = (C.bones || 0) + 1; return o(...a); } C.tex++; C.texNames[n] = (C.texNames[n] || 0) + 1; return o(...a); };
    }
    for (const n of ['readPixels', 'getBufferSubData', 'fenceSync']) { const o = gl[n].bind(gl); gl[n] = (...a) => { C[n === 'fenceSync' ? 'fence' : n]++; return o(...a); }; }
  });
  const g0 = await page.evaluate(() => {
    const a = window.__app, k = a.play, rec = a.rec;
    return { space: rec.granted.referenceSpace, req: rec.requested, systems: a.perf.systems, loop: a.loop.systems.map((s) => s.name), play: rec.play, warmXR: rec.warmXR,
      snap: rec.spaceSnapshot && { planes: rec.spaceSnapshot.planes.length, meshes: rec.spaceSnapshot.meshes.length }, world: k.world.describe(), virtual: k.world.virtual,
      worldRoam: k.world.roamOn, rooms: k.world.stats.rooms, programs: a.gfx.renderer.info.programs.length, view: rec.view,
      xrNear: a.gfx.renderer.xr.getCamera().near, hasDepth: a.gfx.renderer.xr.hasDepthSensing(), card: a.card.mesh.visible, tint: k.scanTint.mesh.visible,
      visible: a.gfx.scene.children.filter((o) => o.visible && (o.isMesh || o.isLineSegments) && o !== k.world.occluder && o !== k.world.meshOccluder).map((o) => o.name || o.type),
      gm: rec.spaceSnapshot && rec.spaceSnapshot.globalMesh ? { encoding: rec.spaceSnapshot.globalMesh.encoding, data: typeof rec.spaceSnapshot.globalMesh.data === 'string' ? rec.spaceSnapshot.globalMesh.data.length : 0,
        tris: rec.spaceSnapshot.globalMesh.triangleCount } : null,
      run: { running: a.perf.running, label: a.perf.runLabel },
      boxer: k.boxer && { visible: k.boxer.root.visible, placed: k.boxerPlaced, dist: Math.hypot(k.boxer.root.position.x - k.player.head.x, k.boxer.root.position.z - k.player.head.z), at: rec.play.boxerAt } };
  });
  ok('play: whole house by default: `unbounded` requested (IWER grants it) and the Roam world build', g0.req.includes('unbounded') && ['unbounded', 'local-floor'].includes(g0.space) && g0.worldRoam
    && g0.play.mode === 'roam', `${g0.space}; ${g0.req.join(',')}; ${g0.rooms} rooms`);
  report.space = g0.space;
  ok('play: systems in the contract order (input, world, player, boxing, audio, ui, render)', g0.loop.join(',') === 'input,world,player,boxing,audio,ui'
    && g0.systems.join(',') === 'input,world,player,boxing,audio,ui,render', g0.systems.join(' → '));
  ok('play (b0.2): once the house is ready only the boxer is in the view (no card, no tint, no HUD; the depth-only occluders; his blood drops and splats, none yet; the depth-only stand-ins of your hands)', !g0.card && !g0.tint
    && g0.visible.every((n) => n === 'bloodDrops' || n === 'bloodSplats' || n === 'handOccluder') && g0.boxer && g0.boxer.visible && g0.boxer.dist > 0.6 && g0.boxer.dist < 1.5, JSON.stringify([g0.visible, g0.boxer]));
  // the build ran in the world worker; the main thread only copied, committed and uploaded in slices
  const wb = g0.play.world.async, wr = g0.play.world.report;
  ok('play: the world was built in the worker (global mesh, BVH, statics); the main thread\'s world step stayed short during the build',
    wb && wb.builder === 'worker' && wb.ok && wb.workerBuilds >= 1 && wb.worldMaxMs < 8 && wr.mesh && wr.mesh.tris > 10000 && wr.mesh.oneSided && wr.statics && wr.statics.tiles > 0 && wr.worker.builds >= 1,
    wb && `worker ${wb.workerMs} ms, waited ${wb.waitMs} ms over ${wb.frames} frames; main thread: world step max ${wb.worldMaxMs} ms, all systems but render max ${wb.sysMaxMs} ms; apply ${wb.applyFrames} slices, max ${wb.applyMaxMs} ms ${JSON.stringify(wb.phaseMs)}; mesh ${wr.mesh && wr.mesh.tris} tris (${wr.mesh && wr.mesh.kept} kept, ${wr.mesh && wr.mesh.tiles} tiles)`);
  report.worldBuild = wb && { workerMs: wb.workerMs, waitMs: wb.waitMs, frames: wb.frames, mainWorldMaxMs: wb.worldMaxMs, mainSysMaxMs: wb.sysMaxMs, applyMaxMs: wb.applyMaxMs, meshTris: wr.mesh && wr.mesh.tris };
  ok('play: the session record carries the encoded global mesh (snapshot v2, cqc-mesh-1)', g0.gm && g0.gm.encoding === 'cqc-mesh-1' && g0.gm.data > 1000, JSON.stringify(g0.gm));
  ok('play: Space Setup snapshot captured (house fixture) and stored in the session record', g0.snap && g0.snap.planes === 19 && g0.snap.meshes === 4 && g0.play.source === 'fixture',
    g0.snap && `${g0.snap.planes} planes, ${g0.snap.meshes} meshes`);
  ok('play: world built from it behind the Get ready card (Roam: rooms found)', !g0.virtual && /2 floors/.test(g0.world) && g0.play.world.buildMs >= 0 && g0.play.world.mode === 'roam' && g0.rooms >= 2,
    `${g0.world}; build ${g0.play.world.buildMs} ms`);
  ok('play: the XR warm draw, nothing new compiled', g0.warmXR && !g0.warmXR.skipped && g0.warmXR.programs === before.programs && g0.programs === before.programs,
    g0.warmXR && `${g0.warmXR.drawables} drawables, ${g0.warmXR.calls} calls, ${g0.warmXR.ms} ms; ${g0.programs} programs (before play ${before.programs}, warm-up ${pre.warm.programs})`);
  ok('play: a 60 s timing run starts when the house is ready', g0.run.running && g0.run.label === 'house ready' && g0.play.readyAtMs > 0, JSON.stringify(g0.run));
  ok('play: near plane 0.02 m: the depth (asked for the house learner) is never handed to three', g0.view && g0.view.near === 0.02 && !g0.view.depthToThree && Math.abs(g0.xrNear - 0.02) < 1e-9 && !g0.hasDepth, JSON.stringify(g0.view));
  const fr = await waitFor(() => { const F = window.__app.rec.probes.frameRate; return F && F.request !== 'pending' && { ...F }; }, null, 5000);
  ok('play: 72 Hz requested (updateTargetFrameRate), logged with the measured rate', fr && fr.target === 72 && fr.request === 'ok' && fr.offered.includes(72),
    fr && `${fr.request}; offered ${fr.offered.join('/')}; attr after ${fr.attrAfter}; measured ${fr.measuredHz}`);
  // Audio: context state at start and 1 s later; an XR 'select' resumes a suspended context
  const au0 = await waitFor(() => { const A = window.__app.rec.audio; return A && A.at1s !== null && { ...A }; }, null, 5000);
  ok('play: audio context state logged at session start and 1 s later', au0 && typeof au0.atStart === 'string' && typeof au0.at1s === 'string', au0 && `${au0.atStart} → ${au0.at1s}`);
  await page.evaluate(async () => { const au = window.__app.play.audio; au._resumeAt = Infinity; await au.ctx.suspend(); });
  await press('right', 'trigger', 150);
  const au1 = await waitFor(() => { const au = window.__app.play.audio, A = window.__app.rec.audio; return A.gestureResumes > 0 && au.state === 'running' && { ...A, state: au.state }; }, null, 4000);
  await page.evaluate(() => { window.__app.play.audio._resumeAt = 0; });
  ok('play: an XR select resumes a suspended audio context', !!au1, au1 && `first ${au1.firstGesture}, ${au1.gestureResumes} resumes, now ${au1.state}`);

  // ---- Boxing (b0.2): real controller motion against his hitboxes. The emulator runs ~12 fps, so a punch is the
  // glove jumping in one frame (~0.5 m / 84 ms ≈ 6 m/s): the swept test must still find the first touch.
  const jab = async (hand, bone, stopShort) => page.evaluate(async ([h, b, short]) => {
    const THREE = await import('three');
    const k = window.__app.play, B = k.boxer, c = window.__iwer.controllers[h];
    B.brain.off = true; // a scripted punch at a still target (his fight is checked on its own below)
    // back in guard and settled (a knockdown holds him down up to ~9 s; after a reaction he may step back in)
    for (let i = 0, still = 0; i < 200 && still < 6; i++) { await new Promise((r) => setTimeout(r, 100)); const p = B.root.position, ph = k.player.head; let dy = Math.atan2(ph.x - p.x, ph.z - p.z) - B.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      still = B.reaction.state === 'guard' && Math.abs(dy) < 0.03 ? still + 1 : 0; }
    // hold his pose while the punch is aimed and thrown (headless frames are long; his guard sways several cm a frame)
    B.mixer.timeScale = 0;
    const T = B.bones[B.bones.findIndex((x) => x.name === b)].getWorldPosition(new THREE.Vector3());
    const D = new THREE.Vector3(T.x - k.player.head.x, 0, T.z - k.player.head.z).normalize();
    const blows = B.blows, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // the glove sits at the grip pose, a little off the controller's origin: aim the grip, not the controller
    const G = B.strike.gloves[h === 'left' ? 0 : 1], off = new THREE.Vector3();
    const at = (d) => c.position.set(T.x - D.x * d - off.x, T.y - D.y * d - off.y, T.z - D.z * d - off.z);
    at(0.55); await wait(400);
    off.set(G.p[0] - c.position.x, G.p[1] - c.position.y, G.p[2] - c.position.z);
    at(0.55); await wait(100);
    if (b === 'mixamorigHead') {
      // his guard covers the face from straight in front: find an open line (around or over the gloves) now, as a
      // boxer would, and throw at once
      const D0 = D.clone(), want = B.hb.regions.indexOf('head') >= 0;
      search: for (const yaw of [0, 0.35, -0.35, 0.6, -0.6]) for (const pitch of [0, -0.25, -0.45, 0.25]) {
        const v = D0.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), yaw); v.y = Math.sin(pitch); v.normalize();
        const h0 = B.hb.sweep(T.x - v.x * 0.55, T.y - v.y * 0.55, T.z - v.z * 0.55, T.x + v.x * 0.06, T.y + v.y * 0.06, T.z + v.z * 0.06, 0.065);
        if (want && h0 && B.hb.regions[h0.capsule] === 'head') { D.copy(v); break search; }
      }
      at(0.55); await wait(60);
    }
    let end = -0.06; // follow through 6 cm past the joint
    if (short) { // or stop 10 cm (his guard bobs, and a headless frame is long) before the first thing the glove would touch (his guard or his face)
      const hit = B.hb.sweep(T.x - D.x * 0.55, T.y - D.y * 0.55, T.z - D.z * 0.55, T.x + D.x * 0.06, T.y + D.y * 0.06, T.z + D.z * 0.06, 0.065);
      end = hit ? 0.55 - hit.t * 0.61 + 0.1 : 0.3;
    }
    at(end); await wait(150); B.mixer.timeScale = 1; await wait(250);
    let fl = 0; for (let i = 0; i < 15; i++) fl = Math.max(fl, Math.abs(B.flinch.th[i])); // the head chain's flinch (Spine..Head)
    const out = { blows: B.blows - blows, last: { ...B.lastBlow }, state: B.reaction.state, clip: B.reaction.clip, dir: D.toArray().map((x) => +x.toFixed(2)), fl: +fl.toFixed(3) };
    at(0.55); await wait(300);
    c.position.set(h === 'left' ? -0.25 : 0.25, 1.5, -0.4);
    return out;
  }, [hand, bone, stopShort]);
  const bx0 = await page.evaluate(() => { const B = window.__app.play.boxer; return B && { blows: B.blows, ticks: B.gore.ticks }; });
  const miss = await jab('right', 'mixamorigHead', true);
  ok('boxing: a punch that stops short of his face touches nothing (no blow in the air)', bx0 && miss.blows === 0, JSON.stringify(miss));
  const hHead = await jab('right', 'mixamorigHead', false);
  ok('boxing: a straight to the face lands once, on a face zone, and he reacts', hHead.blows === 1 && /^(nose|mouth|chin|jaw_|brow_|eye_|cheek_|forehead|temple_)/.test(hHead.last.zone)
    && hHead.last.speed > 1.2 && (['react', 'falling', 'pending'].includes(hHead.state) || hHead.fl > 0.02), JSON.stringify(hHead));
  await page.waitForTimeout(1500);
  const hBody = await jab('left', 'mixamorigSpine1', false);
  ok('boxing: a body shot lands on his torso (or his guard)', hBody.blows === 1 && /^(solar|stomach|liver|spleen|ribs_|chest|guard)/.test(hBody.last.zone), JSON.stringify(hBody));
  await page.waitForTimeout(800);
  const gore = await page.evaluate(async () => {
    const THREE = await import('three');
    const B = window.__app.play.boxer, G = B.gore, r = window.__app.gfx.renderer, N = 512;
    if (!G.ok) return { ok: false, why: G.why };
    const buf = new Uint16Array(N * N * 4);
    r.readRenderTargetPixels(G.dmg[G.cur], 0, 0, N, N, buf);
    let red = 0, swell = 0, texels = 0;
    for (let i = 0; i < N * N; i++) { const v = THREE.DataUtils.fromHalfFloat(buf[i * 4]); if (v > 0.01) texels++; red += v; swell += THREE.DataUtils.fromHalfFloat(buf[i * 4 + 3]); }
    return { ok: true, ticks: G.ticks, simMaxMs: G.simMaxMs, red: +red.toFixed(1), swell: +swell.toFixed(2), texels, report: B.report() };
  });
  ok('boxing: the blows bruise him on the GPU (damage map painted around the contacts, the sim ticking)', gore.ok && gore.ticks > bx0.ticks && gore.texels > 20 && gore.red > 1,
    JSON.stringify(gore));
  report.boxing = gore;
  // his ring: after the blows and reactions he is still within it, on its floor; holding A moves it (he keeps his damage)
  const ring = await page.evaluate(async () => {
    const k = window.__app.play, B = k.boxer, p = B.root.position, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const before = { d: Math.hypot(p.x - B.ring[0], p.z - B.ring[2]), dy: Math.abs(p.y - B.ring[1]), blows: B.blows, rmScale: B.rmScale };
    const g = window.__iwer.controllers.right, r0 = [...B.ring];
    g.updateButtonValue('a-button', 1); await wait(1400); g.updateButtonValue('a-button', 0); await wait(300);
    return { ...before, moved: k.boxerPlaced && !!B.root.visible, shift: +Math.hypot(B.ring[0] - r0[0], B.ring[2] - r0[2]).toFixed(3), blowsAfter: B.blows, dHead: Math.hypot(B.ring[0] - k.player.head.x, B.ring[2] - k.player.head.z) };
  });
  ok('boxing: he stays in his arena (≤ 1.5 m from its centre, on its floor; root travel in metres, the rig at 0.0098); hold A re-places it in front of you, damage kept',
    ring.d <= 1.501 && ring.dy < 1e-6 && Math.abs(ring.rmScale - 0.0098) < 0.0005 && ring.moved && ring.blowsAfter === ring.blows && ring.dHead > 0.6 && ring.dHead < 1.5, JSON.stringify(ring));

  // b0.4: his fight. Left alone in front of him (your hands up in a guard), he presses and punches: his fists land on
  // you (red flash, haptics, the hit sound) or on your gloves; the fight's sounds are synthesised at load and play;
  // he never walks into your body
  const fight = await page.evaluate(async () => {
    const k = window.__app.play, B = k.boxer, au = k.audio, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const plays0 = au.stats.plays, missing0 = au.stats.missing, s0 = { ...B.brain.stats };
    B.brain.off = false;
    let minSep = 9, flash = 0;
    for (let i = 0; i < 100; i++) {
      await wait(100);
      minSep = Math.min(minSep, Math.hypot(B.root.position.x - k.player.head.x, B.root.position.z - k.player.head.z));
      flash = Math.max(flash, k.hitFlash.a);
      if (B.hitsOnYou + B.blocksByYou >= 2 && i > 40) break;
    }
    const banks = ['box_face', 'box_body', 'box_guard', 'box_whoosh', 'box_exhale', 'box_step', 'box_grunt', 'box_fall', 'box_hit_me'].map((n) => (au.buffers[n] || []).length);
    return { attacks: B.brain.stats.attacks - s0.attacks, steps: B.brain.stats.steps - s0.steps, hits: B.hitsOnYou, blocked: B.blocksByYou, flash: +flash.toFixed(2),
      plays: au.stats.plays - plays0, missing: au.stats.missing - missing0, banks, minSep: +minSep.toFixed(3) };
  });
  ok('boxing: he presses and punches; his fists land on you (flash) or your guard; the synthesised fight sounds play; he keeps out of your body',
    fight.attacks >= 2 && fight.hits + fight.blocked >= 1 && (fight.hits === 0 || fight.flash > 0) && fight.plays > 3 && fight.missing === 0
    && fight.banks.every((n) => n >= 2) && fight.minSep >= 0.4, JSON.stringify(fight));
  report.fight = fight;
  // b0.5: your real hands cut him away: depth-only stand-ins at your fists (controllers: a sphere at each grip, the forearm behind)
  const gl = await page.evaluate(async () => {
    const THREE = await import('three');
    const k = window.__app.play, I = k.ctx.input, S = k.hands.spheres, m = new THREE.Matrix4();
    const at = [];
    for (let i = 0; i < S.count; i++) { S.getMatrixAt(i, m); at.push([m.elements[12], m.elements[13], m.elements[14]]); }
    const near = (g) => at.some((p) => Math.hypot(p[0] - g[12], p[1] - g[13], p[2] - g[14]) < 1e-3);
    return { spheres: S.count, rods: k.hands.rods.count, visible: S.visible, colorWrite: S.material.colorWrite, left: near(I.left.grip), right: near(I.right.grip) };
  });
  ok('boxing: your hands cut him away (depth-only stand-ins at both fists and forearms, no colour)', gl.spheres === 2 && gl.rods === 2 && gl.visible && !gl.colorWrite && gl.left && gl.right, JSON.stringify(gl));

  // ---- Roam: a reference-space reset with a transform once the house is ready: the world moved and rebuilt in the
  // worker, one warm draw, ready again; then the inverse reset puts it back
  const rs0 = await page.evaluate(() => { const k = window.__app.play, r = window.__app.gfx.renderer; return { realigns: k.world.stats.realigns, programs: r.info.programs.length }; });
  const T = await page.evaluate(async () => {
    const THREE = await import('three');
    const m = new THREE.Matrix4().compose(new THREE.Vector3(0.4, 0, -0.3), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.1), new THREE.Vector3(1, 1, 1));
    window.__T = m;
    window.__app.refReset({ transform: { matrix: m.toArray() } });
    return { step: window.__app.play.stepName };
  });
  const realigned = await waitFor(() => { const k = window.__app.play; return k.stepName === 'ready' && k.realigns.length >= 1 && { ...k.realigns[0], realignsWorld: k.world.stats.realigns }; }, null, 10000);
  const rs1 = await page.evaluate(() => { const r = window.__app.gfx.renderer; return { programs: r.info.programs.length, errors: window.__app.rec.errors.slice(0, 3), card: window.__app.card.mesh.visible }; });
  ok('roam: a reset with a transform realigns the world in the worker, nothing in the view, nothing compiled',
    T.step === 'realign' && !!realigned && realigned.cause === 'reset' && realigned.worker && realigned.realignsWorld === rs0.realigns + 1
    && rs1.programs === rs0.programs && rs1.errors.length === 0 && !rs1.card, `${JSON.stringify(T)}; ${JSON.stringify(realigned)}; programs ${rs1.programs} (before ${rs0.programs}); ${rs1.errors.join(' | ')}`);
  await page.evaluate(() => window.__app.refReset({ transform: { matrix: window.__T.clone().invert().toArray() } }));
  ok('roam: the inverse reset realigns it back', !!(await waitFor(() => { const k = window.__app.play; return k.stepName === 'ready' && k.realigns.length >= 2; }, null, 10000)));

  // No program, texture or geometry created after the warm-up
  const st2 = await page.evaluate(async () => { const m = await import('/src/core/Warmup.js'); const r = window.__app.gfx.renderer; return { ...m.assertStable(r, () => {}), programs: r.info.programs.length, tex: r.info.memory.textures, geo: r.info.memory.geometries, growth: window.__app.rec.warmGrowth || null }; });
  ok('play: renderer.info.programs, textures and geometries flat through the session', st2.checked && st2.ok && st2.programs === before.programs && st2.tex === before.textures && st2.geo === before.geometries && !st2.growth,
    `${st2.programs} programs, ${st2.tex} textures, ${st2.geo} geometries (before play ${before.programs}/${before.textures}/${before.geometries})`);
  const glc = await page.evaluate(() => ({ ...window.__glCount, learn: window.__app.play.learner.report() }));
  ok('play: zero texture uploads once the house is ready; the depth tap read back asynchronously meanwhile',
    glc.tex === 0 && glc.readPixels > 0 && glc.fence > 0 && glc.getBufferSubData > 0 && glc.learn.depth && glc.learn.depth.packets > 0,
    `${glc.tex} texture uploads ${JSON.stringify(glc.texNames)}; readPixels ${glc.readPixels}, fences ${glc.fence}, getBufferSubData ${glc.getBufferSubData}`);
  report.glDuringPlay = { tex: glc.tex, readPixels: glc.readPixels, fences: glc.fence };
  // CPU time per frame (PerfMonitor: the frame callback, per system)
  const perf = await page.evaluate(() => { const a = window.__app; return { recent: a.perf.recent(120), sys: a.perf.systemAverages(120), loopErrors: a.loop.errors, errors: a.rec.errors.slice(0, 5) }; });
  ok('play: no errors in the frame loop', perf.loopErrors === 0 && perf.errors.length === 0, perf.errors.join(' | '));
  report.cpu = { framesSampled: perf.recent.frames, cpuAvgMs: perf.recent.cpuAvg, intervalAvgMs: perf.recent.intervalAvg, fps: perf.recent.fps, perSystemAvgMs: perf.sys };

  // Exit: hold Y for 2 s (the session ends from a timeout, never inside the frame callback).
  // The upload of this session is answered 503 by the stub: it must wait in localStorage and go on the next load.
  uploadStub.fail = true;
  const upBefore = uploads.length;
  await page.evaluate(() => { window.__iwer.controllers.right.updateButtonValue('trigger', 0); });
  await button('left', 'y-button', 1);
  const exited = await waitState('menu', 20000);
  await button('left', 'y-button', 0);
  ok('play: holding Y exits', exited);
  const upRetry = await waitFor(() => /Will retry/.test(document.getElementById('upload').textContent) && { text: document.getElementById('upload').textContent,
    pending: JSON.parse(localStorage.getItem('cqcpt.upload.v1') || '[]').map((p) => ({ kind: p.kind, mode: p.mode, bytes: p.body.length })) }, null, 10000);
  uploadStub.fail = false;
  ok('upload: a failed upload (HTTP 503) of the play session waits in localStorage and the page says "Will retry"', !!upRetry && upRetry.pending.length === 1
    && upRetry.pending[0].mode === 'play' && uploads.length === upBefore + 1 && uploads.at(-1).answered === 503, JSON.stringify(upRetry));
  const d2 = await page.evaluate(() => JSON.parse(window.__app.diag.json()));
  const pl = d2.sessions.at(-1), R = pl && pl.play;
  ok('play: session saved with the snapshot, the world report, the learner and the exit', pl && pl.mode === 'play' && pl.spaceSnapshot && pl.spaceSnapshot.planes.length === 19
    && R && R.world && R.world.report && R.exit === 'holdY' && R.step === 'ready' && R.learn && R.learn.scan && R.learn.scan.done && pl.systemsMs,
    R && JSON.stringify({ step: R.step, exit: R.exit, scan: R.learn && R.learn.scan }));
  ok('play: no XR-frame errors at exit', !consoleErrors.some((e) => /outside the callback/i.test(e)));
  ok('play: record has the audio states, the rate and the near plane', pl && pl.audio && pl.audio.at1s && pl.probes.frameRate.request === 'ok' && 'hzAtEnd' in pl.probes.frameRate && pl.view.near === 0.02,
    pl && `audio ${pl.audio.atStart}→${pl.audio.at1s}→${pl.audio.atEnd}; ${pl.probes.frameRate.hzAtEnd} Hz at end`);
  ok('play: record has the Roam report (the resets and realigns, the drift watch, rooms), the lighting',
    R && R.roam && R.roam.mode === 'roam' && R.roam.resets.length === 2 && R.roam.realigns.length === 2 && R.roam.realigns.every((x) => x.worker) && R.roam.drift && R.roam.world && R.roam.world.rooms >= 2
      && R.lighting && R.lighting.envMap && (report.space === 'unbounded' ? R.roam.spaceNote === null : /Whole-house tracking unavailable/.test(R.roam.spaceNote || '')),
    R && R.roam && `${JSON.stringify({ space: R.roam.space, note: R.roam.spaceNote, realigns: R.roam.realigns, drift: R.roam.drift })}`);

  // ---- A reload (same browser profile): the waiting upload goes
  const re = await mainContext.newPage();
  const upReload = uploads.length;
  await re.goto(`http://localhost:${port}/?emulate&upload=1`);
  await re.waitForFunction(() => ['ready', 'failed'].includes(window.__app?.preload?.state), null, { timeout: 120000 });
  // the next page load sends the waiting upload (after the preload), clears it, says "Sent ✓"
  const reSent = await (async () => { const t = Date.now(); while (Date.now() - t < 10000) { const v = await re.evaluate(() => ({ text: document.getElementById('upload').textContent, pending: localStorage.getItem('cqcpt.upload.v1') }));
    if (/Sent ✓/.test(v.text) && v.pending === null) return v; await sleep(200); } return null; })();
  const ur = uploads.slice(upReload).find((u) => u.body && u.body.mode === 'play');
  const urS = ur && ur.body.payload.sessions[0];
  ok('upload: the next page load sends the waiting play session (the compact last session with the encoded global mesh, the world build) and clears it',
    !!reSent && !!ur && ur.answered === 201 && ur.body.kind === 'session' && ur.body.version === VERSION && urS && urS.mode === 'play'
      && urS.spaceSnapshot && urS.spaceSnapshot.globalMesh && urS.spaceSnapshot.globalMesh.encoding === 'cqc-mesh-1' && typeof urS.spaceSnapshot.globalMesh.data === 'string' && urS.spaceSnapshot.globalMesh.data.length > 1000
      && urS.play && urS.play.world && urS.play.world.async && ur.bytes < 1.4 * 1024 * 1024 && ur.body.payload.sessionsKept >= 2,
    `${reSent ? reSent.text : 'not sent'}; ${ur ? `${(ur.bytes / 1024).toFixed(0)} KB, mesh ${urS && urS.spaceSnapshot && urS.spaceSnapshot.globalMesh ? urS.spaceSnapshot.globalMesh.data.length : 0} chars of base64` : 'no request'}`);
  report.upload = { playSessionKB: ur ? +(ur.bytes / 1024).toFixed(1) : null, requests: uploads.length };
  await re.close();

  // Diagnostics: Copy takes only the last session (Download / Share keep everything), sizes shown
  const cp = await page.evaluate(() => {
    const d = window.__app.diag, c = JSON.parse(d.lastJson());
    return { sessions: c.sessions.length, kept: c.sessionsKept, keys: Object.keys(c), last: c.sessions[0] && c.sessions[0].mode, copyLen: d.lastJson().length, allLen: d.json().length,
      allSessions: JSON.parse(d.json()).sessions.length, size: document.getElementById('diagSize').textContent };
  });
  ok('diagnostics: Copy exports only the last session (+ app, version, ua, support, preload, pageErrors)', cp.sessions === 1 && cp.last === 'play' && cp.kept === cp.allSessions && cp.kept >= 2
    && ['app', 'version', 'ua', 'support', 'preload', 'pageErrors'].every((k) => cp.keys.includes(k)) && cp.copyLen < cp.allLen,
    `copy ${(cp.copyLen / 1024).toFixed(0)} KB, all ${(cp.allLen / 1024).toFixed(0)} KB (${cp.allSessions} sessions)`);
  ok('diagnostics: export sizes shown on the page', /^Copy: the last session \(\d+ KB\)\. Download \/ Share: all \d+ kept sessions \(\d+ KB\)\.$/.test(cp.size), cp.size);
  const upCopy = uploads.length;
  await page.click('#bCopy');
  const copyMsg = await waitFor(() => { const t = document.getElementById('msg').textContent; return /\d+ KB/.test(t) && t; }, null, 4000);
  ok('diagnostics: Copy says what it copied and its size', !!copyMsg && /last session/.test(copyMsg), copyMsg);
  const upC = await waitFor(() => /Sent ✓ \(copy/.test(document.getElementById('upload').textContent) && document.getElementById('upload').textContent, null, 8000);
  const uc = uploads.slice(upCopy).find((u) => u.body && u.body.kind === 'copy');
  const copyMesh = await page.evaluate(() => { const c = JSON.parse(window.__app.diag.lastJson()).sessions[0]; return c && c.spaceSnapshot && c.spaceSnapshot.globalMesh ? { data: 'data' in c.spaceSnapshot.globalMesh, omitted: c.spaceSnapshot.globalMesh.dataOmitted } : null; });
  ok('upload: Copy also uploads the last session (kind "copy", with the mesh); the clipboard text leaves the mesh blob out', !!upC && !!uc && uc.body.mode === 'play'
    && typeof uc.body.payload.sessions[0].spaceSnapshot.globalMesh.data === 'string' && copyMesh && !copyMesh.data && copyMesh.omitted === true, `${upC}; ${JSON.stringify(copyMesh)}`);

  // ---- VR test scene
  await page.click('#bVR');
  ok('vr: entered xr', await waitState('xr'));
  await sleep(1000);
  ok('vr: grid visible', await page.evaluate(() => window.__app.cube.grid.visible));
  await page.evaluate(() => window.__app.session.end());
  ok('vr: ended', await waitState('menu'));

  // ---- Rejected request offers the reduced retry (fresh tap); reduced runs the house too (Roam world on local-floor).
  // The house is learned now: straight into it, no scan.
  await page.evaluate(() => {
    const orig = navigator.xr.requestSession.bind(navigator.xr);
    let once = true;
    navigator.xr.requestSession = (m, init) => { if (once) { once = false; return Promise.reject(Object.assign(new Error('test rejection'), { name: 'NotSupportedError' })); } return orig(m, init); };
  });
  await page.click('#bPlay');
  await sleep(500);
  ok('reject: back to menu with retry button', (await state()) === 'menu' && !(await page.evaluate(() => document.getElementById('bRetry').hidden)));
  await page.click('#bRetry');
  ok('reduced: entered xr', await waitState('xr'));
  const red = await page.evaluate(() => window.__app.rec.requested);
  ok('reduced: only local-floor requested', JSON.stringify(red) === '["local-floor"]', JSON.stringify(red));
  const redPlay = await waitFor(() => { const k = window.__app.play, a = window.__app; return (k.stepName === 'ready' || k.stepName === 'scan') && { step: k.stepName, roam: k.world.roamOn, note: k.spaceNote,
    page: document.getElementById('msg').textContent, learn: a.rec.play.learn, card: a.card.mesh.visible }; }, null, 25000);
  ok('second visit: straight into the scanned house (no scan, the learned house loaded, nothing in the view)', redPlay && redPlay.step === 'ready' && !redPlay.card
    && redPlay.learn && !redPlay.learn.scanWanted && redPlay.learn.open && redPlay.learn.open.loaded === true, JSON.stringify(redPlay && { step: redPlay.step, learn: redPlay.learn }));
  ok('reduced: the Roam world; the page (never the headset) says the Quest boundary applies', !!redPlay && redPlay.roam
    && /Whole-house tracking unavailable.*boundary applies/.test(redPlay.note || '') && /boundary applies/.test(redPlay.page), redPlay && `${redPlay.note} | page: ${redPlay.page}`);
  await page.evaluate(() => window.__app.session.end());
  await waitState('menu');
  await page.evaluate(() => window.__iwer.position.set(0, 1.6, 0));

  // ---- Scan house: the walkthrough scan again (to add rooms), whatever the house knows
  await page.click('#bScan');
  ok('scan house: entered xr', await waitState('xr'));
  const sh = await waitFor(() => { const k = window.__app.play; return (k.stepName === 'scan' || k.stepName === 'ready') && { step: k.stepName, mode: window.__app.rec.play.learn && window.__app.rec.play.learn.scanMode }; }, null, 25000);
  ok('scan house: the button starts with the scan even in a learned house', sh && sh.step === 'scan' && sh.mode === 'explicit', JSON.stringify(sh));
  await page.evaluate(() => window.__app.session.end());
  ok('scan house: ended', await waitState('menu'));

  // ---- A failed load says why and keeps the probe sessions usable (fresh page, the manifest missing)
  const bad = await browser.newPage();
  await bad.route('**/assets/manifest.json', (r) => r.fulfill({ status: 404, body: 'not found' }));
  await bad.goto(`http://localhost:${port}/?emulate`);
  await bad.waitForFunction(() => ['ready', 'failed'].includes(window.__app?.preload?.state), null, { timeout: 60000 });
  const fail = await bad.evaluate(() => ({ state: window.__app.preload.state, text: document.getElementById('loadText').textContent,
    play: document.getElementById('bPlay').disabled, probe: document.getElementById('bProbe').disabled, assets: window.__app.preload.assets }));
  ok('preload failure: error shown, Enter MR off, Probe usable', fail.state === 'failed' && /failed/i.test(fail.text) && /manifest/.test(fail.text) && fail.play && !fail.probe && fail.assets === null, fail.text);
  await bad.click('#bProbe');
  ok('preload failure: probe still enters XR', await bad.waitForFunction(() => window.__app.game.state === 'xr', null, { timeout: 8000 }).then(() => true, () => false));
  await bad.evaluate(() => window.__app.session && window.__app.session.end());
  await bad.close();

  // ---- The user's real houses (the v0.4 / v0.5 headset sessions' snapshots) replayed through the real World:
  // the occluder hides virtual things behind the real walls
  for (const c of await runHouseReplay(browser, port)) ok(c.name, c.pass, c.info);
} catch (e) {
  ok('test script crashed', false, e.stack);
} finally {
  await browser.close();
  server.close();
}

let failed = 0;
for (const c of checks) {
  if (!c.pass) failed++;
  console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.info ? `  — ${c.info}` : ''}`);
}
console.log('\nSession numbers (desktop Chromium + SwiftShader + IWER; not the headset):');
console.log(JSON.stringify(report, null, 1));
console.log(`\n${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
