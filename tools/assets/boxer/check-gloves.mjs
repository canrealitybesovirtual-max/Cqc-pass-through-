// Offline: the player's gloves (GloveView) from four angles, posed in Input's fist frame.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const OUT = process.argv[2] || '.';
const srv = await serve(8098);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
const p = await b.newPage({ viewport: { width: 1200, height: 400 } });
p.on('pageerror', (e) => console.log('ERR', e.message));
await p.goto('http://localhost:8098/tools/assets/boxer/page.html'); await p.waitForFunction('window.ready');
await p.evaluate(async () => {
  const { GloveView } = await import('/src/boxing/GloveView.js');
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(1200, 400); r.setScissorTest(true); document.body.appendChild(r.domElement);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x777777);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2)); const d = new THREE.DirectionalLight(0xffffff, 2.5); d.position.set(1, 3, 2); scene.add(d);
  const G = new GloveView(scene), fist = (x) => { const m = new THREE.Matrix4().makeTranslation(x, 1.3, -0.4); return { hasFist: true, fist: Float32Array.from(m.elements) }; };
  G.update({ left: fist(-0.1), right: fist(0.1) }, true);
  const cam = new THREE.PerspectiveCamera(40, 1, 0.02, 20);
  [[0, 1.45, 0.05], [0.45, 1.35, -0.3], [0, 1.35, -0.95], [-0.2, 1.1, -0.2]].forEach((c, i) => {
    cam.position.set(...c); cam.lookAt(0, 1.3, -0.4);
    r.setViewport(i * 300, 0, 300, 400); r.setScissor(i * 300, 0, 300, 400); cam.aspect = 0.75; cam.updateProjectionMatrix(); r.render(scene, cam);
  });
});
await p.locator('canvas').screenshot({ path: `${OUT}/gloves.png` });
await b.close(); srv.close();
