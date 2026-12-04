// Offline: contact sheet of the generated clips (peak frame) + measured height and floor contact from boxer.glb.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const OUT = process.argv[2] || '.';
const srv = await serve(8097);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] }); const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
p.on('pageerror', (e) => console.log('ERR', e.message));
await p.goto('http://localhost:8097/tools/assets/boxer/page.html'); await p.waitForFunction('window.ready');
console.log(await p.evaluate(async () => {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const { clone } = await import('three/addons/utils/SkeletonUtils.js');
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(1600, 900); document.body.appendChild(r.domElement);
  const g = await new GLTFLoader().setKTX2Loader(new KTX2Loader().setTranscoderPath('/vendor/three/addons/libs/basis/').detectSupport(r)).setMeshoptDecoder(MeshoptDecoder).loadAsync('/assets/models/boxer.glb');
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x777777);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2)); const d = new THREE.DirectionalLight(0xffffff, 2.5); d.position.set(1, 2, 3); scene.add(d);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x555555 })); floor.rotation.x = -Math.PI / 2; scene.add(floor);
  const v = new THREE.Vector3();
  const extent = (o) => { o.updateMatrixWorld(true); let lo = Infinity, hi = -Infinity; o.traverse((m) => { if (m.isSkinnedMesh) { const pa = m.geometry.attributes.position; for (let i = 0; i < pa.count; i += 3) { m.getVertexPosition(i, v); v.applyMatrix4(m.matrixWorld); lo = Math.min(lo, v.y); hi = Math.max(hi, v.y); } } }); return [lo, hi]; };
  const gen = g.animations.filter((a) => a.name.startsWith('Gen_')).concat(g.animations.filter((a) => a.name === 'Walking'));
  const out = [];
  gen.forEach((c, i) => {
    const o = clone(g.scene); o.position.set((i % 7 - 3) * 1.1, 0, -Math.floor(i / 7) * 2.2); scene.add(o);
    const m = new THREE.AnimationMixer(o); m.clipAction(c).play(); m.setTime(c.name === 'Walking' ? 0 : c.duration * (c.name.includes('Uppercut') || c.name.includes('Hook') || c.name.includes('Cross') ? 0.42 : 0.5));
    const [lo, hi] = extent(o); out.push(`${c.name}: floor ${(lo * 100).toFixed(1)} top ${(hi * 100).toFixed(1)}cm`);
  });
  let worst = 0; for (const c of g.animations) { const o = clone(g.scene); const m = new THREE.AnimationMixer(o); m.clipAction(c).play(); for (let t = 0; t <= c.duration; t += c.duration / 12) { m.setTime(t); const [lo] = extent(o); worst = Math.min(worst, lo); } }
  out.push(`worst floor penetration over all ${g.animations.length} clips: ${(worst * 100).toFixed(2)} cm`);
  const cam = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 50); cam.position.set(0, 1.6, 6.2); cam.lookAt(0, 0.7, -1); r.render(scene, cam);
  return out.join('\n');
}));
await p.screenshot({ path: `${OUT}/boxer-gen.png` });
await b.close(); srv.close();
