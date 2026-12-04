// Offline: shoulder close-ups (front 3/4 and back 3/4) in named clips at given times: deformation and clipping check.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const OUT = process.argv[2] || '.', SHOTS = (process.argv[3] || 'Boxing_3:0.5,Lead_Jab:0.4,Hook:0.9,Gen_Uppercut:0.8').split(',');
const srv = await serve(8097);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
const p = await b.newPage({ viewport: { width: 400 * SHOTS.length, height: 800 } });
p.on('pageerror', (e) => console.log('ERR', e.message));
await p.goto('http://localhost:8097/tools/assets/boxer/page.html'); await p.waitForFunction('window.ready');
await p.evaluate(async (shots) => {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(400 * shots.length, 800); r.setScissorTest(true); document.body.appendChild(r.domElement);
  const g = await new GLTFLoader().setKTX2Loader(new KTX2Loader().setTranscoderPath('/vendor/three/addons/libs/basis/').detectSupport(r)).setMeshoptDecoder(MeshoptDecoder).loadAsync('/assets/models/boxer.glb');
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x777777);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2)); const d = new THREE.DirectionalLight(0xffffff, 2.5); d.position.set(1, 3, 2); scene.add(d);
  scene.add(g.scene); g.scene.traverse((o) => { if (o.isSkinnedMesh) o.frustumCulled = false; });
  const m = new THREE.AnimationMixer(g.scene), cam = new THREE.PerspectiveCamera(40, 1, 0.05, 20);
  const sh = { l: null, r: null }; g.scene.traverse((o) => { if (o.name === 'mixamorigLeftArm') sh.l = o; if (o.name === 'mixamorigRightArm') sh.r = o; });
  shots.forEach((s, i) => {
    const [n, t] = s.split(':'); const c = g.animations.find((a) => a.name === n); m.stopAllAction(); m.clipAction(c).play(); m.setTime(+t);
    g.scene.updateMatrixWorld(true);
    [[sh.l, 1], [sh.r, -1]].forEach(([bone, side], row) => {
      const P = bone.getWorldPosition(new THREE.Vector3());
      cam.position.set(P.x + side * 0.35, P.y + 0.12, P.z + 0.45); cam.lookAt(P);
      r.setViewport(i * 400, (1 - row) * 400, 400, 400); r.setScissor(i * 400, (1 - row) * 400, 400, 400); r.render(scene, cam);
    });
  });
}, SHOTS);
await p.screenshot({ path: `${OUT}/boxer-shoulders.png` });
await b.close(); srv.close();
