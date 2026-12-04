// Offline: contact sheet of named clips (rows) at 0, 1/3, 2/3 and the end (columns): what a clip does at a glance.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const OUT = process.argv[2] || '.', NAMES = (process.argv[3] || 'Big_Hit_To_Head,Big_Hit_To_Head_2,Livershot_Knockdown').split(',');
const srv = await serve(8098);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] }); const p = await b.newPage({ viewport: { width: 1200, height: 300 * NAMES.length } });
p.on('pageerror', (e) => console.log('ERR', e.message));
await p.goto('http://localhost:8098/tools/assets/boxer/page.html'); await p.waitForFunction('window.ready');
await p.evaluate(async (names) => {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const { clone } = await import('three/addons/utils/SkeletonUtils.js');
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(1200, 300 * names.length); document.body.appendChild(r.domElement);
  const g = await new GLTFLoader().setKTX2Loader(new KTX2Loader().setTranscoderPath('/vendor/three/addons/libs/basis/').detectSupport(r)).setMeshoptDecoder(MeshoptDecoder).loadAsync('/assets/models/boxer.glb');
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x777777);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2)); const d = new THREE.DirectionalLight(0xffffff, 2.5); d.position.set(3, 2, 1); scene.add(d);
  names.forEach((n, row) => { const c = g.animations.find((a) => a.name === n); [0, 1 / 3, 2 / 3, 1].forEach((f, col) => {
    const o = clone(g.scene); o.rotation.y = Math.PI / 2; o.position.set((col - 1.5) * 2.2, -row * 2.2, 0); scene.add(o);
    const m = new THREE.AnimationMixer(o); m.clipAction(c).play(); m.setTime(c.duration * f - 1e-3 * (f === 1)); }); });
  const h = names.length * 2.2, cam = new THREE.OrthographicCamera(-4.4, 4.4, 1.1 * 2.2 / 2 + 1.1, 1.1 - h + 1.1, 0.1, 50); cam.position.set(0, 0, 10); r.render(scene, cam);
}, NAMES);
await p.screenshot({ path: `${OUT}/boxer-clips.png` });
await b.close(); srv.close();
