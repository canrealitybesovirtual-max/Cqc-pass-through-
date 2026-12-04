# Asset tools (offline)

b0.1 (the boxing pivot): the weapon and soldier bake scripts were removed with the shooter (they are in the git
history on the `wip` branch). What stays is `lib/`: GLB reading, geometry, texture packing and rasterising helpers
(glTF Transform, meshoptimizer, sharp, ktx2-encoder), kept for baking the boxing assets into `assets/` in the
layout `docs/CONTRACTS.md` "Assets" defines. Not part of the runtime.

```
cd tools/assets
npm install            # node_modules is gitignored
```

`tests/unit/assets-geom.test.js` covers the pure helpers in `lib/`.

## Boxer (`boxer/`)

`node boxer/bake.mjs` (after `npm i --no-save three@0.187.0`; Playwright from `NODE_PATH=$(npm root -g)`) builds
`assets/models/boxer.glb` from `assets/src/character/MikeAlger.fbx` (rigged, 50 face blendshapes) and the Mixamo
clips in `assets/src/mixamo/` (all but `Illegal_Elbow_Punch`). Shared FBX bones are unified into one 67-bone skeleton;
the body (with morphs) and the merged clothing are two skinned meshes with one material. Front-biased reduction:
vertices whose bind-pose normal faces front or sideways (n.z > -0.2) are locked at full source detail; back-facing
triangles are cut to 40%. Base colour: the 2048 source in UASTC KTX2. `node boxer/check.mjs <dir>` renders it with the
runtime loaders. `assets/src/character/scan_man.glb` (photo scan, unrigged) is kept as a source but not baked.
