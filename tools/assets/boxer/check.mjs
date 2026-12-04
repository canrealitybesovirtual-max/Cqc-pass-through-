// Offline: render assets/models/boxer.glb (front/back, bind pose and mid-clip) with the runtime loaders.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const OUT = process.argv[2] || '.';
const srv = await serve(8096);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] }); const p = await b.newPage({ viewport: { width: 1400, height: 800 } });
p.on('pageerror', (e) => console.log('ERR', e.message)); p.on('console', (m) => { if (m.type() === 'error') console.log('console', m.text()); });
await p.goto('http://localhost:8096/tools/assets/boxer/page.html'); await p.waitForFunction('window.ready');
const info = await p.evaluate(async () => {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const { clone } = await import('three/addons/utils/SkeletonUtils.js');
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(1400, 800); document.body.appendChild(r.domElement);
  const ktx = new KTX2Loader().setTranscoderPath('/vendor/three/addons/libs/basis/').detectSupport(r);
  const g = await new GLTFLoader().setKTX2Loader(ktx).setMeshoptDecoder(MeshoptDecoder).loadAsync('/assets/models/boxer.glb');
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x777777);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2)); const d = new THREE.DirectionalLight(0xffffff, 2.5); d.position.set(1, 2, 3); scene.add(d);
  const poses = ['bind', 'Idle', 'Jab_Cross', 'Hook', 'Big_Hit_To_Head'];
  const mixers = [];
  const figs = poses.map((n, i) => {
    const o = clone(g.scene); o.position.x = (i - 2) * 1.1; scene.add(o);
    if (n !== 'bind') { const m = new THREE.AnimationMixer(o); const c = g.animations.find((a) => a.name === n); const a = m.clipAction(c); a.play(); m.setTime(c.duration * 0.45); mixers.push(m); }
    return o;
  });
  let tris = 0; g.scene.traverse((o) => { if (o.isMesh) tris += o.geometry.index.count / 3; });
  const cam = new THREE.PerspectiveCamera(35, 1400 / 800, 0.1, 50); cam.position.set(0, 1.1, 6.5); cam.lookAt(0, 0.9, 0);
  const close = new THREE.PerspectiveCamera(30, 1400 / 800, 0.05, 20);
  window.shot = (rot, near) => { figs.forEach((f) => (f.rotation.y = rot)); const c = near ? close : cam;
    if (near) { const h = figs[2].getObjectByName('mixamorigHead'); const p = new THREE.Vector3(); h.getWorldPosition(p); close.position.set(p.x + 0.25, p.y + 0.05, p.z + 0.9); close.lookAt(p.x, p.y - 0.1, p.z); }
    r.render(scene, c); };
  const box = new THREE.Box3().setFromObject(figs[0]);
  return { clips: g.animations.length, tris, height: +(box.max.y - box.min.y).toFixed(3), minY: +box.min.y.toFixed(3), morphs: Object.keys(g.scene.getObjectByName('BoxerBody').morphTargetDictionary || {}).length };
});
console.log(JSON.stringify(info));
for (const [n, rot, near] of [['front', 0], ['back', Math.PI], ['close', 0, 1]]) { await p.evaluate(([x, y]) => shot(x, y), [rot, near]); await p.screenshot({ path: `${OUT}/boxer-${n}.png` }); }
await b.close(); srv.close();
