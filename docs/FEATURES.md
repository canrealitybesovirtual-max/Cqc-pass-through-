# Feature checklist

Each item moves through four statuses: **planned → implemented → desktop-tested → device-verified**. Anything that depends on a LIKELY or UNRELIABLE browser API is not done until it is device-verified on the Quest 3. Phases are defined in [PLAN.md](PLAN.md) §12.

## b0.5: your real hands in front of him, and bare-hand tracking

| Item | Status | Notes |
|---|---|---|
| Your real hands show in front of him: invisible depth-only stand-ins of each hand and forearm cut him away where your hand is nearer, so the passthrough shows the real hand (behind his body he still covers it). b0.5's drawn gloves were removed (the user did not want them) | desktop-tested | e2e (stand-ins at both fists, no colour); the look is headset only |
| Tracked hands: a sphere per joint (tracked radius) and rods along every bone, the knuckle webbing and the palm, and the forearm | implemented | Node with fake joints; IWER has no hands |
| Controllers: a 7 cm sphere round the fist and controller, the forearm behind it | desktop-tested | e2e |
| Bare-hand punching: put the controllers down; the hit sphere follows your fist from the wrist, knuckle and metacarpal joints. Hold-A-to-move needs a controller | implemented | Node; headset only |

### Ask in the headset (keep it short)
- Do your real hands and forearms show in front of him, and does he still cover them when your fist is behind his head?
- Controllers down: do bare-hand punches land?

## b0.4: he fights back (sound, physical flinch, real defence, pressure, walls, shoulders)

| Item | Status | Notes |
|---|---|---|
| Sounds, synthesised at load (no files, no decode in play): glove on face / body / guard, his footsteps, punch whoosh, exhale on each punch, grunts when hurt, the fall, being hit (you) | desktop-tested | Node (finite, unclipped, deterministic) + e2e (all banks, plays, none missing) |
| Flinch physics on top of the mocap: each blow's momentum (reduced mass of glove and the struck part) spins the struck chain (head-neck-spine, or the guard arm) on spring-damped joints and shoves his body; hard shots buckle his knees; dazed he is looser; light blows no longer play a canned clip | desktop-tested | Node + e2e |
| Defence by anticipation: he reads your glove's path, reacts after 0.14-0.24 s (slower dazed or tired), then slips, ducks, rolls, covers or steps back from body shots, chosen by the punch and where it passes, never the same move three times running; fast or close punches beat him | desktop-tested | Node |
| Offence: steps in out of range, throws what reaches (jabs, crosses, hooks, uppercuts, combos, body shots), counters after a slip, more when you are hurt or backing off, less when he is tired; his punches find your height | desktop-tested | e2e |
| His fists hit you: head and torso, or blocked on your gloves; red vignette, haptics on both hands, the hit sound | desktop-tested | e2e |
| Walls and furniture stop him (the scan's mesh at knee and chest height; he slides along them); never inside your body (0.42 m); moves up to 1.5 m from his spot | desktop-tested | e2e |
| Shoulders: smoothed skin weights round the shoulder joint, the hoodie takes the body's weights (no crease or poke-through when the arm lifts) | desktop-tested | headless render |

### Ask in the headset (keep it short)
- Does he slip / duck / block varied moves, and do your faster punches still land?
- Does he press you and throw punches that hit you (red flash, buzz, sound)?
- Do hits sound right, and do his head and body give with the punch?
- Does he stop at walls? Do the shoulders look natural?

## b0.3: one button, and the boxer's fixed ring

| Item | Status | Notes |
|---|---|---|
| The page shows one button, **Scan house** (scan, then the boxer); Enter MR and the probes only with `?dev` | desktop-tested | e2e |
| His ring: placed ~1 m in front of you on the clearest spot whose 0.5 m ring (plus 0.3 m reach) is clear of walls and furniture at knee and chest height, on one floor. He never leaves it and stays on its floor height; he steps only where the ring has room; he doesn't follow you around the house | desktop-tested | e2e: still in the ring after blows and knock-backs |
| Hold **A** 1 s: his ring moves to in front of you (damage, blood and state kept; after a knockout, a fresh fight); a reference-space reset re-places it the same way | desktop-tested | e2e |
| b0.3.1 fixes: root travel in metres (he slid ~100× too far), close-range face/body shots, cramped-room placement | desktop-tested | Node + e2e |

## b0.2: the boxer, exact hitboxes, hit reactions, blood and bruising

A 1.75 m boxer (`assets/models/boxer.glb`, baked by `tools/assets/boxer/bake.mjs`) stands 0.85–1.2 m in front of you in the scanned room, turns to face you and steps in or back to keep range. You hit him with the controllers (no gloves model yet). His attacks come next build. Desktop: `npm test` (300) and the e2e (107 checks) pass. **Not run on the Quest yet.**

| Item | Status | Notes |
|---|---|---|
| Boxer placed on the real floor, clear of furniture (chest and knee height), facing you; hidden outside play | desktop-tested | e2e |
| Hitboxes: per-bone capsules from the bake; head, neck and torso solved exactly on ~7,900 baked surface points (brow, nose, chin, hoodie); glove = 6.5 cm sphere at the grip, swept frame to frame in each bone's moving frame | desktop-tested | e2e: a punch stopping short touches nothing; a face line that passes the guard lands on a face zone. The grip-to-fist offset is unverified on the device |
| A blow needs ≥ 1.2 m/s approach speed and the glove itself driving in; locks until the glove backs off 3 cm; tracking jumps (> 20 m/s) ignored | desktop-tested | Node + e2e |
| Damage: zones (16 head, 15 body), punch type (straight / hook / uppercut from the path), concussive and body load, knockdowns (3 = out), liver shot delay, cuts, nosebleed | desktop-tested (Node) | |
| Reactions: clip picked by blow direction, started just before the head's peak; blocks; knockdown, kneel 4.5–8.5 s, get up; dazed guard; facial morphs | desktop-tested | e2e sees react / falling / down |
| GPU skin sim (512², 30 Hz): bruise redness (blotchy) → purple hematoma over ~15 s → swelling that pushes the skin out; blood from cuts (a 2 cm split) and the nose runs downhill, meanders, is wiped and smeared by later blows, dries dark and matte; wet blood glossy | desktop-tested | e2e GPU readback; screenshots via `tools/assets/boxer/check-gore.mjs`. Sim cost on the device unknown (SwiftShader ~20 ms is CPU emulation) |
| Blood drops: sized 0.2–2.5 mm, drag by Reynolds number, land as splats sized and stretched by impact on the floor, walls and furniture | desktop-tested (Node) | |

### Ask in the headset (keep it short)

Punch his face and body: does it only count on real contact (not in the air), do his reactions look right, do bruises / swelling / blood / splats appear, and is it smooth (any stutter)?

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
