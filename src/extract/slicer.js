// Pas 2 — Motor de talls: intersecció malla-pla accelerada amb three-mesh-bvh.
//
// Treballa al marc alineat (vegeu frame.js), de manera que els plans de tall són ortogonals
// als eixos: 'y' = talls horitzontals, 'x' i 'z' = talls verticals en les dues direccions de paret.
//
// Cada tall retorna polilínies (obertes o tancades) en coordenades 2D del pla (u, v) i 3D,
// i per a cada segment l'índex del triangle d'origen (per saber si pertany a un pla dominant).

import * as THREE from '../../three/three.module.js';
import { MeshBVH } from './vendor/three-mesh-bvh.module.js';

export const SLICE_DEFAULTS = {
  step: 0.05,        // m — pas entre talls
  weldTol: 0.005,    // m — tolerància d'unió d'extrems de segments
  range: null,       // [min, max] al llarg de l'eix; null = extensió del model
  minPolylineLength: 0, // m — descarta polilínies més curtes
};

const AXIS = { x: 0, y: 1, z: 2 };
// Coordenades del pla de tall: per a 'y' (horitzontal) u=x, v=z; per a 'x' u=z, v=y; per a 'z' u=x, v=y.
export const PLANE_UV = { x: [2, 1], y: [0, 2], z: [0, 1] };

/** Construeix el context de talls (BVH) per a una sopa ja alineada. */
export function createSlicer(aligned) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(aligned.positions, 3));
  geo.setIndex(new THREE.BufferAttribute(aligned.index, 1));
  // `indirect` conserva l'ordre original de l'índex: el triangle `t` del callback és el de la sopa.
  const bvh = new MeshBVH(geo, { indirect: true, targetLeafSize: 16 });
  geo.computeBoundingBox();
  return { geometry: geo, bvh, bbox: geo.boundingBox };
}

/**
 * Talla la malla amb el pla axis = value.
 * @returns {{axis, value, segments: number, polylines: Array<{points2d, points3d, closed, length, tris}>}}
 */
export function sliceAt(slicer, axis, value, opts = {}) {
  const o = { ...SLICE_DEFAULTS, ...opts };
  const ai = AXIS[axis];
  const [iu, iv] = PLANE_UV[axis];
  const normal = new THREE.Vector3(); normal.setComponent(ai, 1);
  const plane = new THREE.Plane(normal, -value);
  const P = slicer.geometry.attributes.position.array;
  const I = slicer.geometry.index.array;

  const segs = []; // [u0, v0, u1, v1, tri]
  const d = [0, 0, 0], vtx = [0, 0, 0];
  slicer.bvh.shapecast({
    intersectsBounds: (box) => plane.intersectsBox(box),
    intersectsTriangle: (tri, triIndex) => {
      // Usem els vèrtexs originals (no l'objecte Triangle) per poder ordenar per índex:
      // així el punt d'intersecció sobre una aresta compartida és bit a bit idèntic als dos triangles.
      for (let k = 0; k < 3; k++) { vtx[k] = I[triIndex * 3 + k]; d[k] = P[vtx[k] * 3 + ai] - value; }
      const pts = [];
      for (let k = 0; k < 3; k++) {
        let a = vtx[k], b = vtx[(k + 1) % 3], da = d[k], db = d[(k + 1) % 3];
        // Pertorbació simbòlica: un vèrtex exactament sobre el pla compta com a "per sobre" (d ≥ 0).
        // Així una aresta continguda al pla surt una sola vegada (del triangle que té el tercer
        // vèrtex per sota) i no queden segments duplicats ni contorns trencats.
        if ((da >= 0) === (db >= 0)) continue;
        if (a > b) { [a, b] = [b, a]; [da, db] = [db, da]; }
        const t = da / (da - db);
        const u = P[a * 3 + iu] + t * (P[b * 3 + iu] - P[a * 3 + iu]);
        const v = P[a * 3 + iv] + t * (P[b * 3 + iv] - P[a * 3 + iv]);
        if (!pts.some((q) => q[0] === u && q[1] === v)) pts.push([u, v]);
      }
      if (pts.length === 2) segs.push(pts[0][0], pts[0][1], pts[1][0], pts[1][1], triIndex);
      return false;
    },
  });

  const polylines = chainSegments(segs, o.weldTol)
    .filter((pl) => pl.length >= o.minPolylineLength)
    .map((pl) => ({ ...pl, points3d: pl.points2d.map(([u, v]) => { const p = [0, 0, 0]; p[ai] = value; p[iu] = u; p[iv] = v; return p; }) }));
  return { axis, value, segments: segs.length / 5, polylines };
}

/**
 * Uneix segments en polilínies. Extrems a menys de `tol` es consideren el mateix node
 * (graella de hash de mida tol, cercant les 9 cel·les veïnes).
 * Els nodes de grau > 2 (bifurcacions, malla no-manifold) tallen la polilínia.
 */
export function chainSegments(segs, tol) {
  const n = segs.length / 5;
  if (!n) return [];
  const inv = 1 / tol;
  const grid = new Map();
  const nodes = []; // [u, v]
  const nodeOf = (u, v) => {
    const gx = Math.floor(u * inv), gy = Math.floor(v * inv);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const list = grid.get((gx + dx) + ',' + (gy + dy));
      if (!list) continue;
      for (const id of list) { const q = nodes[id]; if ((q[0] - u) ** 2 + (q[1] - v) ** 2 <= tol * tol) return id; }
    }
    const id = nodes.length; nodes.push([u, v]);
    const key = gx + ',' + gy; (grid.get(key) || grid.set(key, []).get(key)).push(id);
    return id;
  };
  const adj = new Map(); // node -> [segIndex...]
  const ends = new Int32Array(n * 2);
  for (let s = 0; s < n; s++) {
    const a = nodeOf(segs[s * 5], segs[s * 5 + 1]), b = nodeOf(segs[s * 5 + 2], segs[s * 5 + 3]);
    ends[s * 2] = a; ends[s * 2 + 1] = b;
    if (a === b) continue; // segment col·lapsat per la tolerància
    (adj.get(a) || adj.set(a, []).get(a)).push(s);
    (adj.get(b) || adj.set(b, []).get(b)).push(s);
  }
  const used = new Uint8Array(n);
  const deg = (node) => adj.get(node)?.length || 0;
  const other = (s, node) => (ends[s * 2] === node ? ends[s * 2 + 1] : ends[s * 2]);

  const walk = (startNode, s0) => {
    const ids = [startNode], tris = [];
    let node = startNode, s = s0;
    while (s != null && !used[s]) {
      used[s] = 1; tris.push(segs[s * 5 + 4]);
      node = other(s, node); ids.push(node);
      if (deg(node) !== 2) break;
      s = adj.get(node).find((q) => !used[q]);
    }
    return { ids, tris };
  };
  const out = [];
  const emit = (w) => {
    const closed = w.ids.length > 2 && w.ids[0] === w.ids[w.ids.length - 1];
    const pts = w.ids.map((id) => nodes[id]);
    let len = 0; for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (closed) pts.pop();
    out.push({ points2d: pts, closed, length: len, tris: w.tris });
  };
  // Primer, cadenes que comencen en extrems (grau != 2); després, els cicles restants.
  for (const [node, list] of adj) if (list.length !== 2) for (const s of list) if (!used[s]) emit(walk(node, s));
  for (let s = 0; s < n; s++) if (!used[s] && ends[s * 2] !== ends[s * 2 + 1]) emit(walk(ends[s * 2], s));
  return out;
}

/** Sèrie de talls paral·lels amb pas i rang configurables. */
export function sliceSeries(slicer, axis, opts = {}) {
  const o = { ...SLICE_DEFAULTS, ...opts };
  const ai = AXIS[axis];
  const [lo, hi] = o.range || [slicer.bbox.min.getComponent(ai), slicer.bbox.max.getComponent(ai)];
  const out = [];
  // Alineem els valors a múltiples del pas: talls reproduïbles entre execucions i fitxers
  for (let k = Math.ceil(lo / o.step); k * o.step <= hi + 1e-9; k++) out.push(sliceAt(slicer, axis, +(k * o.step).toFixed(6), o));
  return out;
}
