// Geometria base del mòdul d'extracció: una "sopa" de triangles indexada en coordenades de món.
//
//   { positions: Float32Array (x,y,z,...), index: Uint32Array (a,b,c,...) }
//
// Dues fonts:
//   - meshesToSoup(object3D): a partir d'objectes THREE ja carregats (navegador, app).
//   - readGLBSoup(arrayBuffer): lector mínim de GLB només de geometria (Node / CLI),
//     aplica les transformacions dels nodes. No llegeix textures ni materials.

import * as THREE from '../../three/three.module.js';

/** Recull tots els THREE.Mesh d'un objecte (o llista) i n'aplica la matriu de món. */
export function meshesToSoup(root) {
  const roots = Array.isArray(root) ? root : [root];
  const pos = [], idx = [];
  let base = 0;
  const v = new THREE.Vector3();
  for (const r of roots) {
    r.updateMatrixWorld?.(true);
    r.traverse?.((o) => {
      if (!o.isMesh || !o.geometry?.attributes?.position) return;
      const g = o.geometry, p = g.attributes.position, m = o.matrixWorld;
      for (let i = 0; i < p.count; i++) {
        v.fromBufferAttribute(p, i).applyMatrix4(m);
        pos.push(v.x, v.y, v.z);
      }
      if (g.index) for (let i = 0; i < g.index.count; i++) idx.push(base + g.index.getX(i));
      else for (let i = 0; i < p.count; i++) idx.push(base + i);
      base += p.count;
    });
  }
  return { positions: new Float32Array(pos), index: new Uint32Array(idx) };
}

const COMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const CTYPE = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };

/** Lector GLB mínim (només POSITION + indices, mode TRIANGLES). Retorna també informació del fitxer. */
export function readGLBSoup(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  if (dv.getUint32(0, true) !== 0x46546C67) throw new Error('No és un GLB (magic incorrecte)');
  let off = 12, json = null, bin = null;
  while (off < arrayBuffer.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    const start = off + 8;
    if (type === 0x4E4F534A) json = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, start, len)));
    else if (type === 0x004E4942) bin = { start, len };
    off = start + len;
  }
  if (!json) throw new Error('GLB sense JSON');

  const readAcc = (i) => {
    const a = json.accessors[i], bv = json.bufferViews[a.bufferView];
    const C = CTYPE[a.componentType], n = COMP[a.type];
    const stride = bv.byteStride || n * C.BYTES_PER_ELEMENT;
    const out = new Float64Array(a.count * n);
    const o0 = bin.start + (bv.byteOffset || 0) + (a.byteOffset || 0);
    const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[a.componentType];
    for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) out[k * n + c] = dv[get](o0 + k * stride + c * C.BYTES_PER_ELEMENT, true);
    return { data: out, count: a.count, n };
  };

  const pos = [], idx = [];
  let base = 0, nodesWithTransform = 0;
  const nodeMatrix = (nd) => {
    const m = new THREE.Matrix4();
    if (nd.matrix) m.fromArray(nd.matrix);
    else m.compose(new THREE.Vector3(...(nd.translation || [0, 0, 0])), new THREE.Quaternion(...(nd.rotation || [0, 0, 0, 1])), new THREE.Vector3(...(nd.scale || [1, 1, 1])));
    if (!m.equals(new THREE.Matrix4())) nodesWithTransform++;
    return m;
  };
  const v = new THREE.Vector3();
  const visit = (ni, parentM) => {
    const nd = json.nodes[ni];
    const M = parentM.clone().multiply(nodeMatrix(nd));
    if (nd.mesh != null) {
      for (const prim of json.meshes[nd.mesh].primitives) {
        if (prim.mode != null && prim.mode !== 4) continue;
        const p = readAcc(prim.attributes.POSITION);
        for (let i = 0; i < p.count; i++) {
          v.set(p.data[i * 3], p.data[i * 3 + 1], p.data[i * 3 + 2]).applyMatrix4(M);
          pos.push(v.x, v.y, v.z);
        }
        if (prim.indices != null) { const ix = readAcc(prim.indices); for (let i = 0; i < ix.count; i++) idx.push(base + ix.data[i]); }
        else for (let i = 0; i < p.count; i++) idx.push(base + i);
        base += p.count;
      }
    }
    for (const c of nd.children || []) visit(c, M);
  };
  const scene = json.scenes?.[json.scene || 0];
  const rootNodes = scene ? scene.nodes : json.nodes.map((_, i) => i);
  for (const r of rootNodes) visit(r, new THREE.Matrix4());

  return {
    positions: new Float32Array(pos),
    index: new Uint32Array(idx),
    info: { meshes: json.meshes.length, nodes: json.nodes.length, nodesWithTransform, generator: json.asset?.generator || null },
  };
}

/** Aplica una Matrix4 a una sopa (retorna una còpia). */
export function transformSoup(soup, matrix) {
  const out = new Float32Array(soup.positions.length);
  const v = new THREE.Vector3();
  for (let i = 0; i < out.length; i += 3) {
    v.set(soup.positions[i], soup.positions[i + 1], soup.positions[i + 2]).applyMatrix4(matrix);
    out[i] = v.x; out[i + 1] = v.y; out[i + 2] = v.z;
  }
  return { positions: out, index: soup.index };
}

/** Normal unitària, àrea i centroide de cada triangle. */
export function triangleStats(soup) {
  const { positions: P, index: I } = soup;
  const n = I.length / 3;
  const normals = new Float32Array(n * 3), areas = new Float32Array(n), cents = new Float32Array(n * 3);
  for (let t = 0; t < n; t++) {
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
    const ex = P[b] - P[a], ey = P[b + 1] - P[a + 1], ez = P[b + 2] - P[a + 2];
    const fx = P[c] - P[a], fy = P[c + 1] - P[a + 1], fz = P[c + 2] - P[a + 2];
    let nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
    const l = Math.hypot(nx, ny, nz);
    areas[t] = l / 2;
    if (l > 0) { nx /= l; ny /= l; nz /= l; }
    normals[t * 3] = nx; normals[t * 3 + 1] = ny; normals[t * 3 + 2] = nz;
    cents[t * 3] = (P[a] + P[b] + P[c]) / 3; cents[t * 3 + 1] = (P[a + 1] + P[b + 1] + P[c + 1]) / 3; cents[t * 3 + 2] = (P[a + 2] + P[b + 2] + P[c + 2]) / 3;
  }
  return { count: n, normals, areas, centroids: cents };
}
