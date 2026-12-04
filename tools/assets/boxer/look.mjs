// Offline: front/back renders of both source characters for a visual check.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const srv = await serve(8093);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] }); const p = await b.newPage({ viewport: { width: 1200, height: 700 } });
p.on('pageerror', (e) => console.log('ERR', e.message));
await p.goto('http://localhost:8093/tools/assets/boxer/page.html'); await p.waitForFunction('window.ready');
await p.evaluate(async () => {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const ch = await new FBXLoader().loadAsync('/assets/src/character/MikeAlger.fbx');
  const tex = await new THREE.TextureLoader().loadAsync('/assets/src/character/MikeAlger_Texture.jpeg'); tex.colorSpace = THREE.SRGBColorSpace;
  window.texSize = [tex.image.width, tex.image.height];
  const keep = []; ch.traverse((o) => { if (o.isMesh && !o.isSkinnedMesh) keep.push(o); }); keep.forEach((o) => o.removeFromParent());
  ch.traverse((o) => { if (o.isSkinnedMesh) o.material = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.8 }); });
  ch.scale.setScalar(0.01);
  const sc = (await new GLTFLoader().loadAsync('/assets/src/character/scan_man.glb')).scene;
  const box = new THREE.Box3().setFromObject(sc); const s = 1.786 / (box.max.y - box.min.y); sc.scale.setScalar(s);
  sc.updateMatrixWorld(true); const b2 = new THREE.Box3().setFromObject(sc); sc.position.set(-b2.getCenter(new THREE.Vector3()).x, -b2.min.y, -b2.getCenter(new THREE.Vector3()).z);
  window.scanInfo = { box: [box.min.toArray(), box.max.toArray()] };
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(1200, 700); document.body.appendChild(r.domElement); r.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x777777);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2)); const d = new THREE.DirectionalLight(0xffffff, 2); d.position.set(1, 2, 3); scene.add(d);
  const g1 = new THREE.Group(); g1.add(ch); g1.position.x = -1; const g2 = new THREE.Group(); g2.add(sc); g2.position.x = 1; scene.add(g1, g2);
  const cam = new THREE.PerspectiveCamera(40, 1200 / 700, 0.1, 50); cam.position.set(0, 1.0, 5.2); cam.lookAt(0, 0.9, 0);
  window.shot = (rot) => { g1.rotation.y = g2.rotation.y = rot; r.render(scene, cam); };
});
for (const [n, rot] of [['front', 0], ['back', Math.PI], ['side', Math.PI / 2]]) { await p.evaluate((x) => shot(x), rot); await p.screenshot({ path: `/tmp/claude-0/-home-user/26c4b760-915e-5398-9fc3-10dc8fbf4328/scratchpad/look-${n}.png` }); }
console.log(await p.evaluate(() => JSON.stringify({ tex: window.texSize, scan: window.scanInfo })));
await b.close(); srv.close();
