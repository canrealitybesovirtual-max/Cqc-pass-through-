// @ts-check
import * as THREE from 'three';

/**
 * Being hit: a dark-red vignette closing in from the edge of the view (the flash and tunnel of a hard shot), fading in
 * ~0.4 s, plus a slow tint while hurt. A quad 10 cm in front of the eyes, posed each frame from the player's head.
 * One program, warmed with the rest; only its uniform and visibility change in play.
 */
export class HitFlash {
  /** @param {THREE.Scene} scene */
  constructor(scene) {
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uA: { value: 0 }, uHurt: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `uniform float uA; uniform float uHurt; varying vec2 vUv;
        void main(){
          float r = length(vUv - 0.5) * 2.0;
          float edge = smoothstep(0.62 - 0.45 * uA, 1.15, r);
          float a = clamp(edge * (uA * 0.85 + uHurt * 0.35) + uA * 0.12, 0.0, 0.9);
          gl_FragColor = vec4(0.35, 0.0, 0.0, a);
        }`,
      transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.6), this.mat);
    this.mesh.renderOrder = 60;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.matrixAutoUpdate = false;
    scene.add(this.mesh);
    this.a = 0; this.hurt = 0; this.warm = false;
    this._v = new THREE.Vector3();
  }

  /** @param {number} sev 0..1+ */
  hit(sev) { this.a = Math.min(1, this.a + 0.35 + 0.65 * Math.min(1, sev)); this.hurt = Math.min(1, this.hurt + 0.25 * sev); }

  /** @param {boolean} on */
  setWarm(on) { this.warm = on; this.mesh.visible = on; if (on) this.mat.uniforms.uA.value = 0.5; }

  /**
   * @param {number} dt
   * @param {{ eye: THREE.Vector3, quat: THREE.Quaternion, valid: boolean }} P
   */
  update(dt, P) {
    if (this.warm) return;
    this.a *= Math.exp(-dt / 0.22);
    this.hurt = Math.max(0, this.hurt - dt * 0.05);
    const show = P.valid && (this.a > 0.004 || this.hurt > 0.02);
    this.mesh.visible = show;
    if (!show) return;
    this.mat.uniforms.uA.value = this.a;
    this.mat.uniforms.uHurt.value = this.hurt;
    const m = this.mesh;
    m.quaternion.copy(P.quat);
    m.position.copy(P.eye).add(this._v.set(0, 0, -0.1).applyQuaternion(P.quat));
    m.updateMatrix(); m.updateMatrixWorld();
  }

  reset() { this.a = 0; this.hurt = 0; this.mesh.visible = false; }
}
