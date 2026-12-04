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
