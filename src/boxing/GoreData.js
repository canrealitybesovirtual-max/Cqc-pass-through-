// @ts-check
/**
 * The boxer's baked fight data, `assets/models/boxer_gore.bin` (tools/assets/boxer/bake.mjs). Pure: no three.js,
 * no DOM (tested in Node against the real file).
 *
 * Layout (little-endian): u32 header length, the JSON header (space-padded to 4 bytes), then
 *   flow     flowSize² × RGBA8   the blood flow map in glTF UV space (row 0 = v 0): RG = the direction "down" runs
 *                                in UV (×0.5+0.5), B = steepness (1 vertical, 0 level), A = 255 skin / 128 fabric / 0 none
 *   samples  n × 8 f32           joint-local position (cm), joint-local normal, u, v (grouped by joint)
 *   joint    n × u16             each sample's joint (index into header.joints)
 *   skin     n × u8              1 skin, 0 fabric
 * Header: { version, flowSize, samples, joints[], ranges[[start, end)] per joint, capsules[{ name, joint, a, b, r }]
 *   (joint-local cm), eyes [[x,y,z] left, right] (head-local cm), clips{ name: { dur, head[3], headPeakT, reachL,
 *   reachLT, reachR, reachRT } } }.
 */

/**
 * @typedef {{ name: string, joint: number, a: number[], b: number[], r: number }} CapsuleDef
 * @typedef {{ dur: number, head: number[], headPeakT: number, reachL: number, reachLT: number, reachR: number, reachRT: number }} ClipMeta
 * @typedef {{ version: number, flowSize: number, samples: number, joints: string[], ranges: number[][], capsules: CapsuleDef[],
 *   eyes: number[][], clips: Record<string, ClipMeta> }} GoreHeader
 * @typedef {{ header: GoreHeader, flow: Uint8Array, samples: Float32Array, sampleJoint: Uint16Array, sampleSkin: Uint8Array }} GoreData
 */

/**
 * @param {ArrayBuffer} buf
 * @returns {GoreData}
 */
export function parseGoreData(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 8) throw new Error('boxer_gore.bin: empty');
  const hl = new DataView(buf).getUint32(0, true);
  if (hl <= 0 || 4 + hl > buf.byteLength) throw new Error('boxer_gore.bin: bad header length');
  /** @type {GoreHeader} */
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
  if (header.version !== 1) throw new Error(`boxer_gore.bin: version ${header.version}`);
  const F = header.flowSize, n = header.samples;
  let o = 4 + hl;
  const need = o + F * F * 4 + n * 32 + n * 2 + n;
  if (buf.byteLength < need) throw new Error(`boxer_gore.bin: ${buf.byteLength} bytes, need ${need}`);
  const flow = new Uint8Array(buf, o, F * F * 4); o += F * F * 4;
  const samples = new Float32Array(buf.slice(o, o + n * 32)); o += n * 32;
  const sampleJoint = new Uint16Array(buf.slice(o, o + n * 2)); o += n * 2;
  const sampleSkin = new Uint8Array(buf, o, n);
  if (!Array.isArray(header.capsules) || !header.capsules.length) throw new Error('boxer_gore.bin: no capsules');
  return { header, flow, samples, sampleJoint, sampleSkin };
}
