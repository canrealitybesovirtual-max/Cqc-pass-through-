// @ts-check
import * as THREE from 'three';

/**
 * Blood, bruising and swelling on the boxer, and blood drops in the room (docs/DECISIONS.md "Gore").
 *
 * Everything on the body lives in the body's UV atlas (the body and the clothes share one), simulated on the GPU:
 * - `pos`: the rest-pose position of every texel (both meshes in one space), drawn once at load. Blows are stamped as 3D spheres around their
 *   bind-pose contact point, so a bruise is round and the right size across UV seams.
 * - `blood` (ping-pong, half float): R wet blood (film thickness, ~mm), G dried blood, B bleeding source (a cut;
 *   clots over ~70 s). Wet blood above the surface-tension pin runs downhill along the baked flow map (its direction
 *   bent by a fixed noise, so rivulets meander and later blood follows the same channel), fabric wicks it sideways,
 *   and it dries to a dark matte crust. A glove sliding over wet blood smears it along the glove's motion (the 3D
 *   motion mapped into the atlas through the position map's local derivatives).
 * - `damage` (ping-pong): R redness (fades over ~45 s), G hematoma (grows from the redness: red → purple), B swelling,
 *   A swelling target (it builds over ~12 s).
 * The sim steps at ~30 Hz, two full-screen passes of 512². The skin material is patched (compiled in the warm-up):
 * Beer-Lambert absorption through the blood film over the skin (thin = translucent scarlet, pooled = near black red),
 * wet blood glossy, dried matte brown; bruise tints; swelling pushes the skinned vertices out along their normal; the
 * film's edges catch the light (a bump from the thickness' screen derivatives).
 *
 * In the room: drops (Spray.js physics) drawn as small instanced spheres stretched along their velocity (what the eye
 * sees of a fast drop), and splats on the floor and walls (instanced quads, a procedural crown-and-satellites shape
 * per seed, drying darker over a minute).
 *
 * Zero allocations per frame; all programs compiled and targets allocated in `warmUp` (load time). Needs float colour
 * buffers (EXT_color_buffer_float): without them the body effects are off (`ok` false, `why` says so) and the drops
 * and splats still run.
 */

export const SIM_SIZE = 512;
const SIM_HZ = 30;
const MAX_STAMPS = 8;
const MAX_DROPS = 96;
const MAX_SPLATS = 160;

const FULL_VS = /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const STAMP_DECL = /* glsl */ `
uniform vec4 uSP[${MAX_STAMPS}]; // bind-space centre, radius
uniform vec4 uSA[${MAX_STAMPS}]; // bruise, swell, cut source, wipe
uniform vec4 uSS[${MAX_STAMPS}]; // smear: bind-space motion (xyz), strength
uniform int uSN;
uniform sampler2D tPos, tFlow;
uniform vec2 uTexel;
uniform float uDt;
varying vec2 vUv;
float gauss(vec3 P, int i) { float d = distance(P, uSP[i].xyz) / uSP[i].w; return d < 2.0 ? exp(-d * d * 2.0) : 0.0; }`;

const BLOOD_FS = /* glsl */ `
uniform sampler2D tBlood;
${STAMP_DECL}
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
float wetAt(vec2 uv) { return texture2D(tFlow, uv).a > 0.1 ? texture2D(tBlood, uv).r : 0.0; }
void main() {
  vec4 f = texture2D(tFlow, vUv);
  if (f.a < 0.1) { gl_FragColor = vec4(0.0); return; }
  float skin = step(0.75, f.a);
  vec4 b = texture2D(tBlood, vUv);
  float wet = b.r, dry = b.g, src = b.b;
  vec3 P = texture2D(tPos, vUv).xyz;
  for (int i = 0; i < ${MAX_STAMPS}; i++) {
    if (i >= uSN) break;
    float g = gauss(P, i);
    if (g <= 0.0) continue;
    src += uSA[i].z * g;
    wet *= 1.0 - uSA[i].w * g; // the glove presses the film away where it lands
    if (uSS[i].w > 0.0 && g > 0.05) {
      // smear: the blood here comes from upstream of the glove's motion; the motion mapped into the atlas through
      // the position map's derivatives (least squares of the 3x2 Jacobian)
      vec3 du = (texture2D(tPos, vUv + vec2(uTexel.x, 0.0)).xyz - texture2D(tPos, vUv - vec2(uTexel.x, 0.0)).xyz) / (2.0 * uTexel.x);
      vec3 dv = (texture2D(tPos, vUv + vec2(0.0, uTexel.y)).xyz - texture2D(tPos, vUv - vec2(0.0, uTexel.y)).xyz) / (2.0 * uTexel.y);
      float a = dot(du, du), c = dot(du, dv), e = dot(dv, dv), det = a * e - c * c;
      if (det > 1e-12) {
        vec2 rhs = vec2(dot(du, uSS[i].xyz), dot(dv, uSS[i].xyz));
        vec2 duv = vec2(e * rhs.x - c * rhs.y, a * rhs.y - c * rhs.x) / det;
        float len = length(duv / uTexel);
        if (len > 24.0) duv *= 24.0 / len;
        wet = mix(wet, wetAt(vUv - duv), clamp(uSS[i].w * g, 0.0, 1.0));
      }
    }
  }
  wet += src * uDt * 0.9;            // a cut bleeds
  src *= exp(-uDt / 70.0);           // and clots
  // gravity: the film above the pin runs downhill (a meandering, repeatable path)
  vec2 dir = f.rg * 2.0 - 1.0;
  float ang = (vnoise(vUv * 70.0) - 0.5) * 1.6;
  vec2 rd = vec2(dir.x * cos(ang) - dir.y * sin(ang), dir.x * sin(ang) + dir.y * cos(ang));
  float thr = mix(0.6, 0.11, skin); // a skin film over ~0.11 runs; thinner, surface tension holds it
  float rate = clamp(uDt * mix(3.0, 22.0, skin) * (0.15 + f.b), 0.0, 0.85);
  vec2 up = vUv - rd * uTexel * 1.5;
  float exUp = max(wetAt(up) - thr, 0.0), exHere = max(wet - thr, 0.0);
  wet += (exUp - exHere) * rate;
  // wicking (fabric) / edge rounding (skin)
  float avg = 0.25 * (wetAt(vUv + vec2(uTexel.x, 0.0)) + wetAt(vUv - vec2(uTexel.x, 0.0)) + wetAt(vUv + vec2(0.0, uTexel.y)) + wetAt(vUv - vec2(0.0, uTexel.y)));
  wet += (avg - wet) * clamp(uDt * mix(5.0, 0.4, skin), 0.0, 0.24);
  // drying: a thin film dries first
  float dr = wet * uDt / (mix(45.0, 110.0, skin) * (0.4 + min(wet, 1.5)));
  wet -= dr; dry += dr * 0.7;
  gl_FragColor = vec4(max(wet, 0.0), min(dry, 3.0), min(src, 4.0), 1.0);
}`;

const DAMAGE_FS = /* glsl */ `
uniform sampler2D tDamage;
${STAMP_DECL}
void main() {
  vec4 f = texture2D(tFlow, vUv);
  if (f.a < 0.75) { gl_FragColor = vec4(0.0); return; } // skin only
  vec4 d = texture2D(tDamage, vUv);
  vec3 P = texture2D(tPos, vUv).xyz;
  for (int i = 0; i < ${MAX_STAMPS}; i++) {
    if (i >= uSN) break;
    float g = gauss(P, i);
    d.r += uSA[i].x * g;
    d.g += uSA[i].x * g * 0.12;  // a hard blow bursts vessels at once
    d.a += uSA[i].y * g;
  }
  d.g += d.r * uDt / 14.0 * (1.0 - min(d.g, 1.0)); // the hematoma develops under the redness
  d.r *= exp(-uDt / 45.0);
  d.b += (d.a - d.b) * min(1.0, uDt / 12.0);
  gl_FragColor = vec4(min(d.r, 2.0), min(d.g, 1.6), min(d.b, 1.5), min(d.a, 1.5));
}`;

const POS_VS = /* glsl */ `varying vec3 vP; void main() { vP = position; gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0); }`;
const POS_FS = /* glsl */ `varying vec3 vP; void main() { gl_FragColor = vec4(vP, 1.0); }`;

/** The skin material patch (onBeforeCompile). Shared uniforms: the textures change by value only (ping-pong). */
function patchMaterial(mat, U) {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nuniform sampler2D tDamage;\nuniform float uSwell;`)
      .replace('#include <skinning_vertex>', `#include <skinning_vertex>\ntransformed += normalize(objectNormal) * texture2D(tDamage, uv).b * uSwell;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D tBlood, tDamage, tFlow;
uniform float uGoreOn, uGoreDebug;
float gWet, gDry, gSkin, gSwell;
vec3 goreBump(vec3 surf_pos, vec3 surf_norm, float h, float faceDirection) {
  vec3 vSigmaX = normalize(dFdx(surf_pos)), vSigmaY = normalize(dFdy(surf_pos));
  vec3 R1 = cross(vSigmaY, surf_norm), R2 = cross(surf_norm, vSigmaX);
  float fDet = dot(vSigmaX, R1) * faceDirection;
  vec2 dH = vec2(dFdx(h), dFdy(h));
  vec3 vGrad = sign(fDet) * (dH.x * R1 + dH.y * R2);
  return normalize(abs(fDet) * surf_norm - vGrad);
}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
{
  vec4 gb = texture2D(tBlood, vMapUv) * uGoreOn, gd = texture2D(tDamage, vMapUv) * uGoreOn;
  gSkin = step(0.75, texture2D(tFlow, vMapUv).a);
  gWet = gb.r; gDry = gb.g; gSwell = gd.b;
  // bruising (skin): the redness of burst capillaries, then the hematoma's deep red-purple, darker where it pools
  float gR = clamp(gd.r, 0.0, 1.0) * gSkin, gH = clamp(gd.g, 0.0, 1.2) * gSkin;
  // capillary redness is blotchy (vessels burst in patches), the hematoma under it smoother
  vec2 gq = vMapUv * 160.0, gi = floor(gq), gf = fract(gq); gf = gf * gf * (3.0 - 2.0 * gf);
  float gN = mix(mix(fract(sin(dot(gi, vec2(127.1, 311.7))) * 43758.5), fract(sin(dot(gi + vec2(1, 0), vec2(127.1, 311.7))) * 43758.5), gf.x),
                 mix(fract(sin(dot(gi + vec2(0, 1), vec2(127.1, 311.7))) * 43758.5), fract(sin(dot(gi + vec2(1, 1), vec2(127.1, 311.7))) * 43758.5), gf.x), gf.y);
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.0, 0.6, 0.56), gR * (0.35 + 0.4 * gN));
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.48, 0.2, 0.36), min(gH, 1.0) * 0.9);
  diffuseColor.rgb *= 1.0 - 0.25 * max(gH - 0.6, 0.0) - 0.08 * clamp(gSwell, 0.0, 1.0) * gSkin;
  // blood film: Beer-Lambert through the wet layer (blood absorbs green and blue ~10x more than red)
  vec3 T = exp(-vec3(0.9, 9.0, 10.0) * gWet * mix(2.2, 1.0, gSkin));
  diffuseColor.rgb = diffuseColor.rgb * T + vec3(0.17, 0.006, 0.005) * (1.0 - T); // fresh blood, deep crimson
  // dried: a dark brown, matte crust (thin dried film just stains)
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.075, 0.02, 0.014), clamp(gDry * 0.9, 0.0, 0.88));
  if (uGoreDebug > 0.5) diffuseColor.rgb = vec3(gd.r, gWet, gSkin * 0.3);
}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.78, clamp(gDry, 0.0, 1.0));
roughnessFactor = mix(roughnessFactor, 0.14, clamp(gWet * 3.0, 0.0, 1.0) * gSkin);
roughnessFactor = mix(roughnessFactor, roughnessFactor * 0.75, clamp(gSwell, 0.0, 1.0) * gSkin); // taut, shiny swelling`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
if (gWet + gDry > 0.002) normal = goreBump(-vViewPosition, normal, (gWet + gDry * 0.3) * 0.0012, faceDirection);`);
  };
  mat.customProgramCacheKey = () => 'boxer-gore-2';
  mat.needsUpdate = true;
}

export class Gore {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {{ flow: Uint8Array, header: { flowSize: number } }} data
   * @param {THREE.SkinnedMesh[]} meshes the boxer's skinned meshes (one shared material)
   * @param {THREE.BufferGeometry[]} restGeos the meshes skinned in the rest pose (position: root space; uv), for the position map
   * @param {THREE.Scene} scene for the drops and splats
   */
  constructor(renderer, data, meshes, restGeos, scene) {
    this.renderer = renderer;
    const gl = /** @type {any} */ (renderer).getContext();
    const ext = renderer.extensions;
    this.ok = !!(ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float'));
    this.why = this.ok ? '' : 'no float colour buffers: body gore off';
    this.webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const F = data.header.flowSize;
    this.flowTex = new THREE.DataTexture(data.flow, F, F, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.flowTex.magFilter = this.flowTex.minFilter = THREE.LinearFilter;
    this.flowTex.generateMipmaps = false;
    this.flowTex.needsUpdate = true;
    const rt = (type, filter) => new THREE.WebGLRenderTarget(SIM_SIZE, SIM_SIZE, { type, format: THREE.RGBAFormat, minFilter: filter, magFilter: filter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false });
    this.posRT = rt(THREE.FloatType, THREE.NearestFilter);
    this.blood = [rt(THREE.HalfFloatType, THREE.LinearFilter), rt(THREE.HalfFloatType, THREE.LinearFilter)];
    this.dmg = [rt(THREE.HalfFloatType, THREE.LinearFilter), rt(THREE.HalfFloatType, THREE.LinearFilter)];
    this.cur = 0;
    // stamps
    this.SP = Array.from({ length: MAX_STAMPS }, () => new THREE.Vector4());
    this.SA = Array.from({ length: MAX_STAMPS }, () => new THREE.Vector4());
    this.SS = Array.from({ length: MAX_STAMPS }, () => new THREE.Vector4());
    this.nStamps = 0;
    const common = { tPos: { value: this.posRT.texture }, tFlow: { value: this.flowTex }, uTexel: { value: new THREE.Vector2(1 / SIM_SIZE, 1 / SIM_SIZE) },
      uDt: { value: 1 / SIM_HZ }, uSP: { value: this.SP }, uSA: { value: this.SA }, uSS: { value: this.SS }, uSN: { value: 0 } };
    this.bloodMat = new THREE.ShaderMaterial({ vertexShader: FULL_VS, fragmentShader: BLOOD_FS, uniforms: { ...common, tBlood: { value: null } }, depthTest: false, depthWrite: false });
    this.dmgMat = new THREE.ShaderMaterial({ vertexShader: FULL_VS, fragmentShader: DAMAGE_FS, uniforms: { ...common, tDamage: { value: null } }, depthTest: false, depthWrite: false });
    // the two passes share uniform objects for the stamps (one upload each per pass)
    this.dmgMat.uniforms.uSN = this.bloodMat.uniforms.uSN;
    this.dmgMat.uniforms.uDt = this.bloodMat.uniforms.uDt;
    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.quad = new THREE.Mesh(tri, this.bloodMat);
    this.quad.frustumCulled = false;
    this.simScene = new THREE.Scene();
    this.simScene.add(this.quad);
    this.simCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    // the position map: the meshes' bind geometry unwrapped into UV space
    this.posMat = new THREE.ShaderMaterial({ vertexShader: POS_VS, fragmentShader: POS_FS, side: THREE.DoubleSide, depthTest: false, depthWrite: false });
    this.posScene = new THREE.Scene();
    for (const g of restGeos) { const u = new THREE.Mesh(g, this.posMat); u.frustumCulled = false; this.posScene.add(u); }
    // the skin material patch
    this.U = { tBlood: { value: this.blood[0].texture }, tDamage: { value: this.dmg[0].texture }, tFlow: { value: this.flowTex },
      uSwell: { value: 0 }, uGoreOn: { value: this.ok ? 1 : 0 }, uGoreDebug: { value: 0 } };
    const mats = new Set(meshes.map((m) => m.material));
    for (const mat of mats) patchMaterial(mat, this.U);
    this.acc = 0;
    this.ticks = 0;
    this.simMaxMs = 0;

    // ── the room: drops and splats ──
    const dropGeo = new THREE.IcosahedronGeometry(1, 1);
    this.dropMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.22, 0.004, 0.004), roughness: 0.12, metalness: 0 });
    this.drops = new THREE.InstancedMesh(dropGeo, this.dropMat, MAX_DROPS);
    this.drops.count = 0;
    this.drops.frustumCulled = false;
    this.drops.name = 'bloodDrops';
    this.drops.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(this.drops);
    const sq = new THREE.PlaneGeometry(1, 1);
    this.splatInfo = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SPLATS * 2), 2); // seed, birth time
    this.splatInfo.setUsage(THREE.DynamicDrawUsage);
    sq.setAttribute('aSplat', this.splatInfo);
    this.splatMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.2, metalness: 0, transparent: true, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    this.splatU = { uTime: { value: 0 } };
    this.splatMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, this.splatU);
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute vec2 aSplat;\nvarying vec2 vSp, vQ;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSp = aSplat; vQ = position.xy * 2.0;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', `#include <common>
uniform float uTime; varying vec2 vSp, vQ;
float sh21(float a, float s) { return fract(sin(a * 12.9898 + s * 78.233) * 43758.5453); }`)
        .replace('#include <color_fragment>', `#include <color_fragment>
{
  // a splat: the main pool, a crown of short spikes, satellite droplets thrown forward (+x is the travel direction)
  float s = vSp.x, r = length(vQ), a = atan(vQ.y, vQ.x);
  float k = floor((a + PI) / (2.0 * PI) * 14.0);
  float spike = 0.12 * pow(sh21(k, s), 3.0) * (0.6 + 0.4 * cos(a)) ;
  float body = 0.42 + 0.05 * sin(a * 5.0 + s * 20.0) + spike;
  float m = smoothstep(body, body - 0.03, r);
  for (int i = 0; i < 5; i++) {
    float fi = float(i), ang = (sh21(fi, s) - 0.5) * 1.4, dist = 0.55 + 0.4 * sh21(fi + 7.0, s), rad = 0.02 + 0.04 * sh21(fi + 3.0, s);
    vec2 c = dist * vec2(cos(ang), sin(ang));
    m = max(m, smoothstep(rad, rad - 0.015, length(vQ - c)));
  }
  if (m < 0.02) discard;
  float age = clamp((uTime - vSp.y) / 60.0, 0.0, 1.0); // wet scarlet-black, drying to brown
  diffuseColor.rgb = mix(vec3(0.24, 0.01, 0.008), vec3(0.11, 0.03, 0.02), age);
  diffuseColor.a = m * 0.96;
}`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(0.15, 0.7, clamp((uTime - vSp.y) / 60.0, 0.0, 1.0));');
    };
    this.splatMat.customProgramCacheKey = () => 'boxer-splat-1';
    this.splats = new THREE.InstancedMesh(sq, this.splatMat, MAX_SPLATS);
    this.splats.count = 0;
    this.splats.frustumCulled = false;
    this.splats.name = 'bloodSplats';
    this.splats.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(this.splats);
    this.nextSplat = 0;
    this.nSplatsLive = 0;
    // temps
    this._m = new THREE.Matrix4(); this._v = new THREE.Vector3(); this._q = new THREE.Quaternion(); this._s = new THREE.Vector3();
    this._x = new THREE.Vector3(); this._y = new THREE.Vector3(); this._z = new THREE.Vector3();
  }

  /** The drops and splats, for the warm-up draw. */
  warmObjects() { return [this.drops, this.splats]; }

  /** Show one drop and one splat for the warm-up draw (or hide them again). @param {boolean} on */
  setWarm(on) {
    this.drops.count = on ? 1 : 0;
    this.splats.count = on ? 1 : this.nSplatsLive;
    if (on) {
      this._m.makeScale(0.001, 0.001, 0.001).setPosition(0, -50, 0);
      this.drops.setMatrixAt(0, this._m); this.splats.setMatrixAt(0, this._m);
      this.drops.instanceMatrix.needsUpdate = true; this.splats.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * At load (before the warm-up baseline): draw the position map, clear the sim targets, run one sim tick (compiles
   * both passes), and upload the flow texture.
   */
  warmUp() {
    const r = this.renderer;
    r.initTexture(this.flowTex);
    if (!this.ok) return;
    this.renderOff(() => {
      const c = new THREE.Color(0, 0, 0), a = r.getClearAlpha(), cc = r.getClearColor(new THREE.Color());
      r.setClearColor(c, 0);
      for (const t of [this.posRT, ...this.blood, ...this.dmg]) { r.setRenderTarget(t); r.clear(true, false, false); }
      r.setRenderTarget(this.posRT);
      r.render(this.posScene, this.simCam);
      r.setClearColor(cc, a);
    });
    this.sim(1 / SIM_HZ);
    this.sim(1 / SIM_HZ); // both ping-pong directions
  }

  /** Wipe all gore (a new session). */
  reset() {
    this.nStamps = 0;
    this.nSplatsLive = 0; this.splats.count = 0; this.nextSplat = 0;
    this.drops.count = 0;
    if (!this.ok) return;
    this.renderOff(() => {
      const r = this.renderer, a = r.getClearAlpha();
      const cc = this._clearTmp || (this._clearTmp = new THREE.Color());
      r.getClearColor(cc);
      r.setClearColor(0x000000, 0);
      for (const t of [...this.blood, ...this.dmg]) { r.setRenderTarget(t); r.clear(true, false, false); }
      r.setClearColor(cc, a);
    });
  }

  /** @private render with XR off and the target restored (the DepthTap pattern) */
  renderOff(fn) {
    const r = this.renderer, prev = r.getRenderTarget(), xr = r.xr.enabled;
    r.xr.enabled = false;
    try { fn(); } finally { r.setRenderTarget(prev); r.xr.enabled = xr; }
  }

  /**
   * Queue a stamp for the next sim tick (bind-space centre and radius; dropped when the queue is full).
   * @param {number} x @param {number} y @param {number} z @param {number} radius
   * @param {number} bruise @param {number} swell @param {number} cut @param {number} wipe
   * @param {number} [sx] @param {number} [sy] @param {number} [sz] @param {number} [smear]
   */
  stamp(x, y, z, radius, bruise, swell, cut, wipe, sx = 0, sy = 0, sz = 0, smear = 0) {
    if (this.nStamps >= MAX_STAMPS) return false;
    const i = this.nStamps++;
    this.SP[i].set(x, y, z, radius);
    this.SA[i].set(bruise, swell, cut, wipe);
    this.SS[i].set(sx, sy, sz, smear);
    return true;
  }

  /** @param {number} m swelling displacement at full swelling, in the meshes' local units */
  setSwellScale(m) { this.U.uSwell.value = m; }

  /**
   * Step the body sim at ~30 Hz (call every frame).
   * @param {number} dt
   */
  update(dt) {
    if (!this.ok) return;
    this.acc += dt;
    if (this.acc < 1 / SIM_HZ && this.nStamps === 0) return;
    const step = Math.min(this.acc, 0.1);
    this.acc = 0;
    this.sim(step);
  }

  /** @private one tick: blood pass, damage pass, swap */
  sim(dt) {
    const r = this.renderer, t0 = performance.now();
    const src = this.cur, dst = 1 - src;
    this.bloodMat.uniforms.uDt.value = dt;
    this.bloodMat.uniforms.uSN.value = this.nStamps;
    this.bloodMat.uniforms.tBlood.value = this.blood[src].texture;
    this.dmgMat.uniforms.tDamage.value = this.dmg[src].texture;
    this.renderOff(() => {
      this.quad.material = this.bloodMat;
      r.setRenderTarget(this.blood[dst]); r.render(this.simScene, this.simCam);
      this.quad.material = this.dmgMat;
      r.setRenderTarget(this.dmg[dst]); r.render(this.simScene, this.simCam);
    });
    this.cur = dst;
    this.U.tBlood.value = this.blood[dst].texture;
    this.U.tDamage.value = this.dmg[dst].texture;
    this.nStamps = 0;
    this.ticks++;
    const ms = performance.now() - t0;
    if (ms > this.simMaxMs) this.simMaxMs = ms;
  }

  /**
   * Draw the drops (from Spray) and add its new splats.
   * @param {import('./Spray.js').Spray} spray
   * @param {number} time seconds (for the splats' drying)
   */
  draw(spray, time) {
    const m = this._m, p = this._v, q = this._q, s = this._s, dir = this._z, up = this._y;
    for (let i = 0; i < spray.n; i++) {
      const o = i * 3, r = spray.r[i];
      p.set(spray.p[o], spray.p[o + 1], spray.p[o + 2]);
      const vx = spray.v[o], vy = spray.v[o + 1], vz = spray.v[o + 2], sp = Math.hypot(vx, vy, vz);
      // a drop seen at 72-90 Hz: a short streak along its travel (~ a third of a frame's motion)
      dir.set(vx, vy, vz);
      if (sp > 1e-4) dir.multiplyScalar(1 / sp); else dir.set(0, 1, 0);
      up.set(0, 1, 0);
      q.setFromUnitVectors(up, dir);
      s.set(r, r + sp * 0.004, r);
      m.compose(p, q, s);
      this.drops.setMatrixAt(i, m);
    }
    this.drops.count = spray.n;
    if (spray.n) this.drops.instanceMatrix.needsUpdate = true;
    for (let k = 0; k < spray.nSplats; k++) this.addSplat(spray.splats[k], time);
    this.splatU.uTime.value = time;
  }

  /** @private */
  addSplat(sp, time) {
    const i = this.nextSplat, m = this._m, n = this._z, t = this._x, b = this._y;
    this.nextSplat = (i + 1) % MAX_SPLATS;
    this.nSplatsLive = Math.min(MAX_SPLATS, this.nSplatsLive + 1);
    // the quad's +X along the drop's travel (stretched), +Z out of the surface
    n.set(sp.nx, sp.ny, sp.nz);
    t.set(sp.sx, sp.sy, sp.sz);
    b.crossVectors(n, t).normalize();
    t.crossVectors(b, n);
    m.makeBasis(t.multiplyScalar(sp.size * sp.stretch), b.multiplyScalar(sp.size), n);
    m.setPosition(sp.x + sp.nx * 0.0015, sp.y + sp.ny * 0.0015, sp.z + sp.nz * 0.0015);
    this.splats.setMatrixAt(i, m);
    this.splatInfo.setXY(i, sp.seed, time);
    this.splatInfo.needsUpdate = true;
    this.splats.instanceMatrix.needsUpdate = true;
    this.splats.count = this.nSplatsLive;
  }
}
