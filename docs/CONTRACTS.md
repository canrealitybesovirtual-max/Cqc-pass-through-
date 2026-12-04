# Contracts (b0.1: in-home boxing, room-scan base)

**Goal (b0.1):** the base of an in-home boxing simulator on Quest 3: Enter MR reads (and, the first time, scans) the
user's house and leaves them in it with nothing else in view, ready for the boxing build. The user supplies the boxing
assets later; nothing boxing-specific exists yet. No hitching. Realism is the priority.

The shooter these contracts were written for (v0.2–v0.6: guns, enemies, physics, the look, the watch, game modes) was
removed from the live build in b0.1; its contracts are in this file's git history (branch `wip`).

Read first: `CLAUDE.md`, `docs/PLAN.md` (§5, §9–10, §14), `docs/ARCHITECTURE.md`, `docs/DEVICE_LOG.md` (real Quest facts).

**Still in force from earlier versions:**
- **Play is Roam** (the whole house) by default: it requests `unbounded` and uses it when granted, else `local-floor` (the Quest boundary then applies; `spaceNote`).
- **`scene.environment`** is a PMREM room made in `createRenderer`, before the warm-up, and never replaced.
- **Reference-space resets and drift** realign the world (`src/world/Realign.js`).
- **Snapshot v2 and the world worker** (`src/world/README.md`): the global mesh is captured, encoded in the record, prepared in the worker (BVH, mesh occluder, static collider geometry); every session build is `buildAsync` / `realignAsync`.
- **Automatic diagnostics upload** (`src/debug/Upload.js`).
- **Session steps (b0.1):** CAPTURE → COPY (the capture over frames) → HOUSE (the learner opens the house) → BUILD → POST (one frame) → WARM → [SCAN → BUILD → POST → WARM] → READY (`STEP.PLAY`, `stepName` 'ready'); REALIGN → REWARM once ready. `rec.play.capture`, `rec.play.learn`, `rec.play.scanResult`, `rec.play.world`, `rec.play.roam`, `rec.play.exit`.
- **Learner** (`src/learn/`): `new Learner({ client, tap, hits })`; `begin({ session, space, liveDepth })`, `open(snapshot)`, `update(t, frame, space, head, input, perf)` in the world step, `setScanning`, `analyzeNow`, `save(reason)`, `overlay()`, `setFrame(snapshot)` after a realign, `end()` → `rec.play.learn`. `applyScan(snapshot, overlay)` is the only way learned data reaches the world. Once ready, PlayKit saves and applies a changed result every 30 s (`LEARN_APPLY_MS`).
- **Depth:** play requests `depth-sensing` (App `cfg.learn`); `LiveDepth.shareWithThree` is false in play unless `cfg.depth`; DepthTap reads through `liveDepth._orig`.
- **UI:** `GlyphPanel` for App's play card (`app.card`); the glyph atlas holds the card fonts only.
- **PerfMonitor:** phase tags `other`, `scan`, `play`, `card`.

## Rules for every module

- **Interfaces.** If you need something from another module, code against the interface in this file.
- **Code style.** Plain ES modules, `// @ts-check`, JSDoc. three.js comes from `import * as THREE from 'three'`. Add-ons come from `'three/addons/…'`, which the import map points at `./vendor/three/addons/` (vendored).
- **Units and axes.** Metres and seconds. Right-handed, +Y up.
    - World = the XR reference space (Roam: `unbounded` when granted, else `local-floor`; spot: `local-floor`). Under `unbounded` the floor is not at y = 0: read `world.floorY(x, z)`.
    - XR pose matrices are column-major `Float32Array(16)`. Use `matrix.fromArray()`.
- **Zero allocations per frame.**
    - No `new`, closures, array literals, spread, `forEach` or template strings in `update()` paths.
    - Preallocate scratch `Vector3`/`Matrix4` objects at module level or on the instance.
    - Reuse payload objects for events.
- **Nothing may compile a shader or upload a texture after warm-up.** Every material, geometry and texture is created at load. Pools are prebuilt. Never toggle `transparent`, `alphaTest` or `instanceColor` later, and never swap to a material that wasn't warmed up. Call `setColorAt(0, white)` on instanced pools at creation.
- **Light set is fixed:** hemisphere + directional (b0.1: the shooter's two muzzle-flash point lights are gone). Only `intensity`, `position` and `color` are animated.
- **No post-processing, no shadows, no transmission materials.** Blob shadows are optional (one instanced pool).
- **Pure logic is testable.** Pure modules (state machines, springs, nav, geometry) must not import three or touch the DOM. Each has `node --test` tests in `tests/unit/<module>.test.js`.
- **Never claim untested device behaviour.** Write "desktop-tested" or "implemented" in notes.

## Shared runtime context

Built by PlayKit and passed to every system:

```js
/** @typedef {Object} Ctx
 * @property {import('three').WebGLRenderer} renderer
 * @property {import('three').Scene} scene
 * @property {import('three').Camera} camera   // renderer.xr.getCamera(): world pose of the head (position/quaternion), valid inside the frame
 * @property {XRSession} session
 * @property {XRReferenceSpace} space
 * @property {import('../src/xr/Input.js').Input} input  // poses + buttons, updated first each frame (see src/xr/Input.js)
 * @property {import('../src/core/Events.js').Events} events
 * @property {AudioEngine} audio
 * @property {World} world
 * @property {Assets} assets
 * @property {Player} player
 */
```

Every system implements `update(dt, t, frame, ctx)`, where `dt` is in seconds (clamped to 0.1 s) and `t` in ms. Systems run in this order:

1. input
2. world
3. player
4. audio
5. ui (App: the card; PlayKit: the exit hold)
6. render

**Hit record** (`world.raycast`): one reused object.

```js
/** @typedef {{ dist:number, x:number,y:number,z:number, nx:number,ny:number,nz:number, kind:string, surface:string }} Hit */
```

**Player** (`src/game/Player.js`, updated from the camera): `head`, `forward`, `flatForward`, `eye`, `vel`, `speed`, `floorY`, `eyeHeight`, `seated`, `valid`.

## Assets: `src/core/Assets.js`, `assets/`

```js
export class Assets { async load(onProgress?: (fraction:number, label:string)=>void): Promise<void> }
// after load:
assets.models[id]   // { scene: THREE.Group } for every id in manifest.models
assets.sounds       // { [key:string]: ArrayBuffer[] }  (variants; AudioEngine decodes them)
assets.manifest     // parsed assets/manifest.json
```

`assets/manifest.json`: `{ version: 1, models: { id: 'models/x.glb' }, sounds: { key: ['sounds/a.mp3', …] }, bytes?: { path: n } }`. b0.1: both empty; the boxing assets come next (GLB with KTX2 textures and meshopt geometry, like the shooter's; `tools/assets/lib` has the bake helpers). Every model scene is in the warm-up draw.

## World (builder S): `src/world/`

```js
export function captureSnapshot(frame, space): SpaceSnapshot   // from frame.detectedPlanes (+ detectedMeshes bbox); pure data, no XR refs
export async function loadFixture(url): Promise<SpaceSnapshot>
export class World {
  build(snapshot: SpaceSnapshot|null, playerStart:{x:number,z:number}): void   // one-time, at session start behind the "Get ready" panel; null → virtual open room
  raycast(ox,oy,oz, dx,dy,dz, max, out: Hit): boolean   // walls, furniture boxes, floor, ceiling; out.surface = label
  segmentClear(ax,ay,az, bx,by,bz): boolean             // line of sight
  occluder: THREE.Mesh          // ONE merged depth-only mesh (colorWrite false, depthWrite true, renderOrder -10), boxes shrunk 2 cm, door openings left open
  nav: NavGrid                  // 0.10 m cells; walkable = verified floor, minus walls (door gaps carved), furniture footprints (+0.25 m)
  floorY(x,z): number
  update(dt, t, frame, ctx): void
}
// SpaceSnapshot = { version:1, space:string, planes:[{label:string|null, orientation:'horizontal'|'vertical', pose:number[16], polygon:[[x,z],...]}],
//   meshes:[{label:string|null, pose:number[16], min:[x,y,z], max:[x,y,z], vertexCount:number}] }
export class NavGrid { /* pure */ isWalkable(x,z), clearance(x,z) }
```

- `tests/fixtures/house.json` is a two-room house: a 5 × 4 m living room and a 3.5 × 3 m bedroom joined by a 0.85 m door. It has a sofa, a table, a bed, and a second door to a hallway. The player starts in the living room. It uses the same format as `captureSnapshot`, so a real capture can replace it.
- On Quest, plane `lastChangedTime` changes about 3 times per second, so capture once (when the plane count has been stable for 0.5 s, or after 3 s) and never rebuild during play.

- b0.1: the enemy spawner (`findSpawn`, `spawnRoam`), the path planner and the door curtains were removed with the shooter. Kept: the layout, nav grid, Roam index (rooms, door graph, door distance fields, edge margin), the global mesh (BVH, mesh occluder tiles, static collider geometry), realign, the worker build. `NAV_HIDDEN` still marks unscanned space; `world.report().hidden` is `{ rooms }`.

## Audio: `src/audio/`

- `src/audio/AudioEngine.js`:
    - `unlock()` is called inside the Enter click.
    - `async decodeAll(assets.sounds)` runs before Enter.
    - `play(key, x,y,z, gain=1, rate=1)` picks a random variant and returns a voice id; per-key settings come from `SOUNDS` (b0.1: empty) or `new AudioEngine({ sounds })`, else `SOUND_DEFAULT`.
    - `playUI(key)`.
    - Pools: 24 voices, 8 HRTF `PannerNode`s created at unlock, equal-power panning beyond that.
    - The listener is updated from `ctx.camera` each frame.
    - No decode or allocation per play beyond the `AudioBufferSourceNode` the browser requires.

## Integration

- **Load before Enter:** `Assets.load` (progress bar) → audio decode → `buildPools` (PlayKit: world, learner depth tap, scan tint; App's card) → warm-up (compile, texture uploads, one draw). Only then is "Enter MR" enabled.
- **App wiring:** modes `play` (Roam), `reduced` (play's fallback request, `local-floor`) and `spot` (stationary world build; no page button) run PlayKit. `probe`, `bounds` and `vr` stay as they are.
- **Exit:** hold **Y** for 2 s (PlayKit's ui step; the session ends from a `setTimeout`).
- **`?emulate`:** loads `tests/fixtures/house.json` (IWER has no scene data); `?emulate&snapshot=<url>` or `&replay` plays in a recorded house.
- **Automatic diagnostics upload** (`src/debug/Upload.js`): App sends every saved session record after it is saved (`setTimeout`, never the frame loop); the page's Copy sends the last session too (kind `copy`).
- **End-to-end check:** `tests/e2e/emulate.mjs`: preload, probe session, the scan, the ready house (nothing in view), realign, exit, upload, reduced retry, Scan house, the house replays (`replay-house.mjs`: the occluder hides things behind real walls).
