# Feature checklist

Each item moves through four statuses: **planned → implemented → desktop-tested → device-verified**. Anything that depends on a LIKELY or UNRELIABLE browser API is not done until it is device-verified on the Quest 3. Phases are defined in [PLAN.md](PLAN.md) §12.

## b0.1: the pivot to an in-home boxing simulator (room-scan base)

The project is now an **in-home boxing simulator**. b0.1 removes the shooter (v0.2–v0.6: guns, enemies, physics, the look, the watch, game modes) from the live build and keeps the room-scan base the boxing build will stand on. The shooter, its checklist and its tests are in git history (branch `wip`, v0.6; this file's v0.6 version lists every item it had). Nothing boxing-specific exists yet: the user supplies the boxer, gloves and other assets next.

Desktop = headless Chromium with SwiftShader and Meta's IWER emulator (`NODE_PATH=$(npm root -g) node tests/e2e/emulate.mjs`, 102 checks) plus `npm test` (286 tests). **b0.1 has not run on the Quest yet.** Device notes below come from the earlier versions' headset records (DEVICE_LOG.md).

### What Enter MR does now

| Item | Status | Notes |
|---|---|---|
| First time in a house: the walkthrough scan (short card, then only a faint floor tint; hold the trigger 2 s to finish), then the house built from Space Setup + the scan | desktop-tested | e2e. v0.5 ran the scan on the headset (DEVICE_LOG); b0.1 changed what surrounds it (no watch: the finishing hold gives a haptic tick instead of a watch count) |
| Later visits: straight into the scanned house (the learned house loads from IndexedDB; no scan) | desktop-tested | e2e (the reduced retry after the scan) |
| Once ready: nothing in the view (no card, no HUD; only the depth-only occluders): an empty room for the boxing build | desktop-tested | e2e checks every visible scene object |
| **Scan house** button: the scan again, to add rooms | desktop-tested | e2e |
| Exit: hold **Y** for 2 s (session ends from a timeout, never inside the frame) | desktop-tested | e2e; Node test |
| "Get ready / Reading your room…" card (opaque glyph panel, no texture upload) while the room is read and built | desktop-tested | e2e: zero texture uploads once ready |
| Silent learner once ready: saves and builds a changed result in every 30 s (worker build, nothing shown) | desktop-tested (Node) | The fixture never changes its result in the e2e |
| Reference-space reset or plane drift → realign the world in the worker, then ready again | desktop-tested | e2e: a reset with a transform and its inverse; nothing compiled |

### Kept from the shooter (unchanged unless noted)

| Item | Status | Notes |
|---|---|---|
| XR session modes: play (Roam: requests `unbounded`, else `local-floor` with an honest page note), reduced retry, probe, boundary probe, VR test scene | desktop-tested | e2e. Roam was used on the headset in v0.3–v0.6 |
| Space Setup capture over frames (snapshot v2 incl. the global mesh, `rec.spaceSnapshot`, encoded `cqc-mesh-1`) | desktop-tested | Device records exist from v0.4 / v0.5 |
| World build in the worker: floors, walls, doors, furniture, nav grid, Roam index (rooms, door graph, edge margin), mesh BVH, box + mesh occluders, static collider geometry | desktop-tested | e2e; Node world tests incl. the user's v0.4 / v0.5 houses. b0.1: the enemy spawner, path planner and door curtains removed |
| Occluder hides virtual things behind the real walls (house replays) | desktop-tested | `tests/e2e/replay-house.mjs`: zero pixels through real walls in both recorded houses (scanned space) |
| Walkthrough scan + house learner (depth tap, hit-test rays, worker fusion and analysis) + IndexedDB persistence | desktop-tested | Node + e2e; v0.5 headset record |
| Passthrough / depth plumbing (LiveDepth, DepthTap, soft depth occlusion module) | desktop-tested | e2e incl. `depth-occlusion.mjs` |
| Loop, PerfMonitor (phase tags now other / scan / play / card), hitch log, heap watch, diagnostics, automatic Supabase upload with retry | desktop-tested | e2e (upload stub incl. a 503 retry); the upload ran from the headset in v0.4+ |
| Preload + warm-up before Enter (empty asset manifest in b0.1), `warmXR` on entry, programs / textures / geometries flat | desktop-tested | e2e |
| Asset loader for any GLB models / sound keys in `assets/manifest.json` | desktop-tested (Node) | Empty until the boxing assets arrive; `tools/assets/lib` keeps the bake helpers |
| Audio engine (24 voices, HRTF, room reverb, occlusion), configurable sound table (empty in b0.1) | desktop-tested | Node tests with a test sound table; e2e: audio context states and the gesture resume |
| Safety modules (`src/safety/`: obstacle warnings, Roam safety cues, pause manager, safe spot) | desktop-tested (Node) | Kept for the boxing build but **not wired** in b0.1 (they ran inside the shooter's game session) |

### Removed in b0.1 (git history)

Weapons, player holster/slots/gun fit, enemies, physics (Rapier vendored copy too), the look (room light, contact shadows, impacts, decals), the watch and its menu, survival / room clearing / home defense, the gun / soldier / sound assets and their bake scripts, the shooter's tests and e2e checks.

### Ask in the headset (keep it short)

Enter MR: does the scan (first time) or your house (after) appear with nothing else in view; does holding Y for 2 s exit; Scan house again; any stutter.

## Later phases

The boxing build: the user's boxer and glove assets, then the boxing rules on this base.
