// Pas 1 — Marc de referència i plans dominants.
//
//  1. Verifica l'eix vertical: estima la normal mitjana de les superfícies quasi horitzontals
//     i en mesura la desviació respecte a +Y (convenció glTF).
//  2. Alineació Manhattan: azimut dominant de les parets (mitjana circular de 4θ).
//  3. RANSAC de plans per famílies d'orientació i sentit (+X, −X, +Y, −Y, +Z, −Z al marc alineat): hipòtesi d'1 mostra
//     (punt + orientació de família), consens = àrea d'inliers, refinament per mínims quadrats
//     amb inclinació lliure, extracció seqüencial.
//  4. Rols: terra, sostre / fals sostre / forjat, parets; i plans secundaris (estrets: cares de
//     bigues, conductes, mobiliari) que no compten com a dominants però es guarden per al pas 3.
//
// Unitats: metres (glTF). Ho comprova l'alçada lliure terra-sostre.

import * as THREE from '../../three/three.module.js';
import { triangleStats, transformSoup } from './geometry.js';

export const FRAME_DEFAULTS = {
  upTolDeg: 12,            // triangles "horitzontals" per estimar la vertical
  angTolDeg: 15,           // tolerància angular de família de plans
  eps: 0.02,               // distància d'inlier (m)
  ransacIters: 300,
  minPlaneArea: 0.25,      // m² — per sota, s'atura l'extracció en aquella família
  componentCell: 0.35,     // m — graella de connectivitat: buits < 0,35–0,7 m no separen un pla
  minComponentArea: 0.05,  // m² — components d'un pla més petits no es guarden com a pla
  stripMinArea: 0.3,       // m² — franja estreta mínima per considerar-la relleu de forjat/terra
  plateMaxThickness: 0.25, // m — gruix màxim d'una placa de fals sostre (cara avall + cara amunt)
  stripMaxOffsetCeiling: 0.20, // m — una franja de forjat ha de ser a ±20 cm d'un forjat ample
  stripMaxOffsetFloor: 0.08,   // m — una franja de terra, a ±8 cm d'un terra ample
  maxPlanesPerFamily: 40,
  dominantMinArea: 3.0,    // m² — perquè un pla sigui dominant
  dominantMinWidth: 0.8,   // m — amplada mínima de la petjada (descarta cares de conductes/bigues)
  footprintCell: 0.10,     // m — graella per mesurar la petjada d'un pla
  columnCell: 0.50,        // m — graella de columnes per mesurar la massa per sobre/sota d'un pla
  sideGap: 0.15,           // m — separació mínima perquè una geometria compti com a 'per sobre/sota'
  groupTol: 0.10,          // m — plans del mateix rol a menys d'aquesta distància formen una superfície
  emptySideRatio: 0.15,    // àrea local per sobre/sota (relativa a l'àrea del pla) per considerar-la buida
  seed: 12345,
};

// PRNG determinista (mulberry32) — perquè els resultats siguin reproduïbles.
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

const AX = ['x', 'y', 'z'];

/** Estima la vertical i l'azimut de les parets. Retorna la matriu model→alineat. */
export function estimateAlignment(soup, opts = {}) {
  const o = { ...FRAME_DEFAULTS, ...opts };
  const st = triangleStats(soup);
  const { normals: N, areas: A, count } = st;
  const cosUp = Math.cos(o.upTolDeg * Math.PI / 180);

  // Fraccions d'àrea alineades amb cada eix del fitxer (diagnòstic de l'eix vertical)
  let total = 0; const axisArea = [0, 0, 0];
  const cos15 = Math.cos(15 * Math.PI / 180);
  for (let t = 0; t < count; t++) {
    total += A[t];
    for (let k = 0; k < 3; k++) if (Math.abs(N[t * 3 + k]) >= cos15) axisArea[k] += A[t];
  }

  // Vertical: mitjana (amb signe plegat cap a +Y) de les normals quasi horitzontals
  const up = new THREE.Vector3();
  let hArea = 0, hPos = 0, hNeg = 0;
  for (let t = 0; t < count; t++) {
    const ny = N[t * 3 + 1];
    if (Math.abs(ny) < cosUp) continue;
    const s = ny >= 0 ? 1 : -1;
    up.x += s * N[t * 3] * A[t]; up.y += s * ny * A[t]; up.z += s * N[t * 3 + 2] * A[t];
    hArea += A[t]; if (s > 0) hPos += A[t]; else hNeg += A[t];
  }
  if (hArea === 0) throw new Error('No hi ha superfícies horitzontals: no es pot verificar l\'eix vertical');
  up.normalize();
  const tiltDeg = Math.acos(Math.min(1, up.y)) * 180 / Math.PI;

  // Correcció d'inclinació (up → +Y)
  const qTilt = new THREE.Quaternion().setFromUnitVectors(up, new THREE.Vector3(0, 1, 0));

  // Azimut de parets: normals quasi verticals projectades al pla horitzontal (ja corregit)
  const sinWall = Math.sin(o.upTolDeg * Math.PI / 180);
  const n = new THREE.Vector3();
  let c4 = 0, s4 = 0, wArea = 0;
  for (let t = 0; t < count; t++) {
    n.set(N[t * 3], N[t * 3 + 1], N[t * 3 + 2]).applyQuaternion(qTilt);
    if (Math.abs(n.y) > sinWall) continue;
    const th = Math.atan2(n.z, n.x);
    c4 += A[t] * Math.cos(4 * th); s4 += A[t] * Math.sin(4 * th); wArea += A[t];
  }
  const phi = Math.atan2(s4, c4) / 4;              // direcció de paret dominant (mod 90°)
  const manhattanScore = wArea > 0 ? Math.hypot(c4, s4) / wArea : 0; // 1 = totes les parets a 90°
  // Rotació de +φ sobre Y: porta la normal de paret (cosφ, 0, sinφ) a +X
  const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), phi);

  const modelToAligned = new THREE.Matrix4().makeRotationFromQuaternion(qYaw.clone().multiply(qTilt));
  return {
    matrix: modelToAligned,
    vertical: {
      fileAxis: 'Y',
      estimatedUp: up.toArray().map(r6),
      tiltDeg: r3(tiltDeg),
      gltfYConfirmed: tiltDeg < 10,
      horizontalAreaFraction: r3(hArea / total),
      horizontalFacingUpFraction: r3(hPos / hArea),
      axisAlignedAreaFraction: { x: r3(axisArea[0] / total), y: r3(axisArea[1] / total), z: r3(axisArea[2] / total) },
    },
    walls: { azimuthDeg: r3(phi * 180 / Math.PI), manhattanScore: r3(manhattanScore), verticalAreaFraction: r3(wArea / total) },
    totalArea: r3(total),
  };
}

/** Ajust per mínims quadrats de coord_axis = a·u + b·v + c sobre punts (ponderats). */
function fitAxisPlane(pts, w, axis) {
  const [iu, iv] = [0, 1, 2].filter((k) => k !== axis);
  let Suu = 0, Suv = 0, Svv = 0, Su = 0, Sv = 0, S1 = 0, Sau = 0, Sav = 0, Sa = 0;
  for (let i = 0; i < w.length; i++) {
    const u = pts[i * 3 + iu], v = pts[i * 3 + iv], a = pts[i * 3 + axis], k = w[i];
    Suu += k * u * u; Suv += k * u * v; Svv += k * v * v; Su += k * u; Sv += k * v; S1 += k;
    Sau += k * a * u; Sav += k * a * v; Sa += k * a;
  }
  const M = new THREE.Matrix3().set(Suu, Suv, Su, Suv, Svv, Sv, Su, Sv, S1);
  if (Math.abs(M.determinant()) < 1e-12) return { a: 0, b: 0, c: Sa / S1 };
  const inv = M.clone().invert().elements; // column-major
  const r = [Sau, Sav, Sa];
  const sol = [0, 1, 2].map((row) => inv[row] * r[0] + inv[3 + row] * r[1] + inv[6 + row] * r[2]);
  return { a: sol[0], b: sol[1], c: sol[2] };
}

/** RANSAC de plans al marc alineat. `aligned` és la sopa ja transformada. */
export function detectPlanes(aligned, opts = {}) {
  // (aligned s'usa també per a la petjada dels components)
  const o = { ...FRAME_DEFAULTS, ...opts };
  const st = triangleStats(aligned);
  const { normals: N, areas: A, centroids: C, count } = st;
  const cosTol = Math.cos(o.angTolDeg * Math.PI / 180);
  const rand = rng(o.seed);
  const triPlane = new Int32Array(count).fill(-1);
  const planes = [];

  // Sis famílies (±X, ±Y, ±Z): les dues cares d'una placa prima són plans diferents.
  // Si la malla no té el sentit de les normals coherent, opts.signedFamilies = false les ajunta.
  const signs = o.signedFamilies === false ? [0] : [1, -1];
  for (let axis = 0; axis < 3; axis++) for (const sign of signs) {
    const [iu, iv] = [0, 1, 2].filter((k) => k !== axis);
    // Candidats de la família: normal quasi paral·lela a l'eix (i amb el sentit de la família)
    let cand = [];
    for (let t = 0; t < count; t++) {
      const nk = N[t * 3 + axis];
      if (A[t] > 0 && (sign === 0 ? Math.abs(nk) : sign * nk) >= cosTol) cand.push(t);
    }

    for (let round = 0; round < o.maxPlanesPerFamily && cand.length; round++) {
      // Ordena per coordenada i prepara sumes prefix d'àrea (consens en O(log n))
      cand.sort((p, q) => C[p * 3 + axis] - C[q * 3 + axis]);
      const coord = Float64Array.from(cand, (t) => C[t * 3 + axis]);
      const pref = new Float64Array(cand.length + 1);
      for (let i = 0; i < cand.length; i++) pref[i + 1] = pref[i] + A[cand[i]];
      const lower = (x) => { let lo = 0, hi = coord.length; while (lo < hi) { const m = (lo + hi) >> 1; if (coord[m] < x) lo = m + 1; else hi = m; } return lo; };
      const windowArea = (c) => pref[lower(c + o.eps)] - pref[lower(c - o.eps)];

      // RANSAC: mostres ponderades per àrea
      let best = { area: 0, c: 0 };
      const totalA = pref[cand.length];
      for (let it = 0; it < o.ransacIters; it++) {
        const r = rand() * totalA;
        let lo = 0, hi = cand.length; while (lo < hi) { const m = (lo + hi) >> 1; if (pref[m + 1] < r) lo = m + 1; else hi = m; }
        const c = coord[Math.min(lo, coord.length - 1)];
        const ar = windowArea(c);
        if (ar > best.area) best = { area: ar, c };
      }
      if (best.area < o.minPlaneArea) break;

      // Refinament: ajust amb inclinació lliure sobre els inliers inicials; dues iteracions
      let fit = { a: 0, b: 0, c: best.c };
      let inl = [];
      for (let pass = 0; pass < 2; pass++) {
        const nrm = new THREE.Vector3(); nrm.setComponent(axis, 1); nrm.setComponent(iu, -fit.a); nrm.setComponent(iv, -fit.b); nrm.normalize();
        inl = [];
        for (const t of cand) {
          const pred = fit.a * C[t * 3 + iu] + fit.b * C[t * 3 + iv] + fit.c;
          const d = Math.abs(C[t * 3 + axis] - pred) * nrm.getComponent(axis);
          const dot = Math.abs(N[t * 3] * nrm.x + N[t * 3 + 1] * nrm.y + N[t * 3 + 2] * nrm.z); // el sentit ja el filtra la família
          if (d <= o.eps && dot >= cosTol) inl.push(t);
        }
        if (inl.length < 3) break;
        const pts = new Float64Array(inl.length * 3), w = new Float64Array(inl.length);
        inl.forEach((t, i) => { pts[i * 3] = C[t * 3]; pts[i * 3 + 1] = C[t * 3 + 1]; pts[i * 3 + 2] = C[t * 3 + 2]; w[i] = A[t]; });
        fit = fitAxisPlane(pts, w, axis);
      }
      if (inl.length < 3) { cand = cand.filter((t) => Math.abs(C[t * 3 + axis] - best.c) > o.eps); continue; }

      // Un pla RANSAC pot ajuntar trossos coplanaris però separats (p. ex. les cares inferiors de dos
      // conductes a la mateixa cota). Es parteix en components connexos de la seva petjada, en una
      // graella de componentCell: salta forats d'~una placa (fals sostre amb plaques retirades).
      for (const comp of footprintComponents(inl, aligned, axis, o.componentCell)) {
        let ca = 0; for (const t of comp) ca += A[t];
        if (ca < o.minComponentArea) continue; // trossets: queden sense pla (triPlane = −1)
        const id = planes.length;
        const plane = summarizePlane(id, axis, fit, comp, st, o);
        for (const t of comp) triPlane[t] = id;
        planes.push(plane);
      }
      const inSet = new Set(inl);
      cand = cand.filter((t) => !inSet.has(t));
    }
  }
  return { planes, triPlane, stats: st };
}

/**
 * Components connexos (8-veïnatge) de la petjada d'un conjunt de triangles en el pla (u, v).
 * Cada triangle marca totes les cel·les que toca la seva caixa: robust amb triangles grans o petits.
 */
function footprintComponents(tris, soup, axis, cell) {
  const [iu, iv] = [0, 1, 2].filter((k) => k !== axis);
  const P = soup.positions, I = soup.index;
  const cellOf = new Map(); // "i,j" -> índex de node
  const triCells = [];
  for (const t of tris) {
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let k = 0; k < 3; k++) { const vi = I[t * 3 + k] * 3; const u = P[vi + iu], v = P[vi + iv]; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; }
    const cs = [];
    for (let i = Math.floor(u0 / cell); i <= Math.floor(u1 / cell); i++) for (let j = Math.floor(v0 / cell); j <= Math.floor(v1 / cell); j++) {
      const key = i + ',' + j; if (!cellOf.has(key)) cellOf.set(key, cellOf.size); cs.push(cellOf.get(key));
    }
    triCells.push(cs);
  }
  const parent = new Int32Array(cellOf.size).map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (const [key, id] of cellOf) {
    const [i, j] = key.split(',').map(Number);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const nb = cellOf.get((i + di) + ',' + (j + dj)); if (nb !== undefined) { const a = find(id), b = find(nb); if (a !== b) parent[a] = b; }
    }
  }
  // Un triangle que toca diverses cel·les les uneix totes (ja són adjacents o solapades)
  const groups = new Map();
  tris.forEach((t, k) => { const r = find(triCells[k][0]); (groups.get(r) || groups.set(r, []).get(r)).push(t); });
  return [...groups.values()];
}

function summarizePlane(id, axis, fit, inl, st, o) {
  const { normals: N, areas: A, centroids: C } = st;
  const [iu, iv] = [0, 1, 2].filter((k) => k !== axis);
  const normal = new THREE.Vector3(); normal.setComponent(axis, 1); normal.setComponent(iu, -fit.a); normal.setComponent(iv, -fit.b); normal.normalize();
  // Valor de l'eix al centre de la petjada
  let area = 0, sgn = 0, su = 0, sv = 0, rss = 0;
  let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
  const cells = new Map(), coarse = new Set();
  const cc = o.columnCell ?? 0.5;
  for (const t of inl) {
    const u = C[t * 3 + iu], v = C[t * 3 + iv];
    area += A[t]; sgn += A[t] * Math.sign(N[t * 3 + axis]); su += A[t] * u; sv += A[t] * v;
    const d = C[t * 3 + axis] - (fit.a * u + fit.b * v + fit.c); rss += A[t] * d * d;
    umin = Math.min(umin, u); umax = Math.max(umax, u); vmin = Math.min(vmin, v); vmax = Math.max(vmax, v);
    const key = Math.floor(u / o.footprintCell) + ',' + Math.floor(v / o.footprintCell);
    cells.set(key, (cells.get(key) || 0) + A[t]);
    coarse.add(Math.floor(u / cc) + ',' + Math.floor(v / cc));
  }
  su /= area; sv /= area;
  // Petjada: cel·les ocupades i amplada principal (PCA 2D de les cel·les)
  let cu = 0, cv = 0, cuu = 0, cuv = 0, cvv = 0; const nc = cells.size;
  for (const k of cells.keys()) { const [a, b] = k.split(',').map(Number); cu += a; cv += b; }
  cu /= nc; cv /= nc;
  for (const k of cells.keys()) { const [a, b] = k.split(',').map(Number); cuu += (a - cu) ** 2; cuv += (a - cu) * (b - cv); cvv += (b - cv) ** 2; }
  cuu /= nc; cuv /= nc; cvv /= nc;
  const tr = cuu + cvv, det = cuu * cvv - cuv * cuv, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const l1 = tr / 2 + disc, l2 = Math.max(0, tr / 2 - disc);
  // amplada ≈ sqrt(12·λ) per a una distribució uniforme
  const length = Math.sqrt(12 * l1) * o.footprintCell + o.footprintCell;
  const width = Math.sqrt(12 * l2) * o.footprintCell + o.footprintCell;
  const offset = fit.a * su + fit.b * sv + fit.c;
  const center = [0, 0, 0]; center[axis] = offset; center[iu] = su; center[iv] = sv;
  const facing = sgn / area; // +1: normals cap a +eix; −1: cap a −eix
  const dominant = area >= o.dominantMinArea && width >= o.dominantMinWidth;
  const plane = {
    id, axis: AX[axis], orientation: axis === 1 ? 'horitzontal' : 'vertical',
    normal: normal.toArray().map(r6), offset: r4(offset), center: center.map(r3),
    area: r3(area), footprintArea: r3(nc * o.footprintCell ** 2), length: r3(length), width: r3(width),
    bounds: { [AX[iu]]: [r3(umin), r3(umax)], [AX[iv]]: [r3(vmin), r3(vmax)] },
    facing: r3(facing), rms: r4(Math.sqrt(rss / area)), triangles: inl.length,
    tiltDeg: r3(Math.acos(Math.min(1, Math.abs(normal.getComponent(axis)))) * 180 / Math.PI),
    dominant, role: null,
  };
  // Petjada (claus "i,j" de la graella u,v del pla). No enumerable: no surt al JSON.
  Object.defineProperty(plane, '_cells', { value: cells, enumerable: false });
  Object.defineProperty(plane, '_coarse', { value: coarse, enumerable: false });
  return plane;
}

/**
 * Assigna rols constructius als plans dominants a partir del sentit de la normal (les malles LiDAR
 * orienten les cares cap a l'observador) i de la massa de geometria LOCAL per sobre i per sota
 * de cada pla, dins la seva petjada:
 *   terra       → cara amunt, res a sota
 *   sostre      → cara avall, res a sobre (si hi ha fals sostre, s'anomena forjat)
 *   fals_sostre → cara avall, i cara amunt just a sobre (placa) o geometria a sobre (plenum); sala a sota
 * Les components estretes (no dominants) que són la cara extrema —res a sobre si miren avall,
 * res a sota si miren amunt— es tracten com a franges de forjat o terra (revoltons, ondulacions).
 */
export function assignRoles(planes, aligned, triPlane, stats, opts = {}) {
  const o = { ...FRAME_DEFAULTS, ...opts };
  const { areas: A, centroids: C, count } = stats;
  // Ignora la geometria a menys de sideGap: una mateixa superfície irregular (forjat ondulat,
  // revoltons) o l'altra cara d'una placa no compten com a massa "per sobre" o "per sota".
  const cell = o.columnCell ?? 0.5, gap = o.sideGap ?? 0.15;
  const cols = new Map();
  for (let t = 0; t < count; t++) {
    const key = Math.floor(C[t * 3] / cell) + ',' + Math.floor(C[t * 3 + 2] / cell);
    (cols.get(key) || cols.set(key, []).get(key)).push(t);
  }
  // Plans horitzontals a valorar: els dominants i les "franges" (components estrets) prou grans
  const hor = planes.filter((p) => p.orientation === 'horitzontal' && (p.dominant || p.area >= o.stripMinArea));
  for (const p of hor) {
    let above = 0, below = 0;
    for (const key of p._coarse) for (const t of cols.get(key) || []) {
      if (triPlane[t] === p.id) continue;
      const dy = C[t * 3 + 1] - p.offset;
      if (dy > gap) above += A[t]; else if (dy < -gap) below += A[t];
    }
    // Dominants: relatiu a l'àrea del pla. Franges: relatiu a la petjada de columnes (una franja
    // estreta té poca àrea pròpia i qualsevol soroll proper dispararia la ràtio).
    const den = p.dominant ? p.area : p._coarse.size * cell * cell;
    p.localAbove = r3(above / den); p.localBelow = r3(below / den);
  }
  // Placa: una cara avall amb una cara amunt just a sobre (≤ plateMaxThickness) sobre la mateixa
  // petjada és una placa prima (fals sostre), encara que el plenum de sobre no s'hagi escanejat.
  const upFaces = planes.filter((q) => q.orientation === 'horitzontal' && q.facing > 0.3);
  const plateFraction = (p) => {
    let hit = 0;
    for (const key of p._coarse) if (upFaces.some((q) => q.offset > p.offset && q.offset - p.offset <= o.plateMaxThickness && q._coarse.has(key))) hit++;
    return hit / p._coarse.size;
  };
  const EMPTY = o.emptySideRatio ?? 0.15;
  for (const p of hor) {
    const upF = p.facing > 0.3, downF = p.facing < -0.3;
    if (!p.dominant) continue; // franges: després, quan ja hi ha superfícies amples de referència
    p.plateFraction = r3(plateFraction(p));
    if (upF || (!downF && p.localBelow < EMPTY)) p.role = p.localBelow < EMPTY ? 'terra' : 'cara_superior';
    else if (p.plateFraction >= 0.3 && p.localBelow > 2 * EMPTY) p.role = 'fals_sostre';
    else if (downF || p.localAbove < EMPTY) p.role = p.localAbove < EMPTY ? 'sostre' : (p.localBelow > 2 * EMPTY ? 'fals_sostre' : 'cara_inferior');
  }
  // Fals sostre inferit: un "sostre" sense res escanejat a sobre, a la mateixa cota que un fals sostre
  // confirmat, quan el model té un sostre/forjat clarament més amunt (el plenum no s'ha escanejat allà).
  const fcs = hor.filter((p) => p.role === 'fals_sostre');
  const tops = hor.filter((p) => p.role === 'sostre');
  for (const p of tops) {
    const fc = fcs.find((q) => Math.abs(q.offset - p.offset) <= o.groupTol);
    if (fc && tops.some((q) => q.offset - p.offset >= 0.5)) {
      p.role = 'fals_sostre'; p.inferred = 'mateixa cota que el fals sostre del pla ' + fc.id + ' i sense plenum escanejat a sobre';
    }
  }
  // Franges estretes (relleu): estructura només si són la cara extrema i són a prop d'una superfície
  // ampla del mateix rol (revoltons a ±20 cm del forjat; terra a ±8 cm). Descarta tapes de mobiliari
  // amb el terra ocult a sota i cares soltes del plenum.
  const wide = hor.filter((p) => p.dominant);
  for (const p of hor) {
    if (p.dominant) continue;
    const upF = p.facing > 0.3, downF = p.facing < -0.3;
    if (downF && p.localAbove < EMPTY && plateFraction(p) < 0.3
      && wide.some((q) => (q.role === 'sostre') && Math.abs(q.offset - p.offset) <= o.stripMaxOffsetCeiling)) {
      p.dominant = true; p.strip = true; p.role = 'sostre';
    } else if (upF && p.localBelow < EMPTY && wide.some((q) => q.role === 'terra' && Math.abs(q.offset - p.offset) <= o.stripMaxOffsetFloor)) {
      p.dominant = true; p.strip = true; p.role = 'terra';
    }
  }
  if (hor.some((p) => p.role === 'fals_sostre')) for (const p of hor) if (p.role === 'sostre') p.role = 'forjat';
  for (const p of planes.filter((q) => q.orientation === 'vertical' && q.dominant)) p.role = 'paret';
  for (const p of planes) if (!p.role) p.role = p.dominant ? 'dubtós' : 'secundari';

  const surfaces = groupSurfaces(planes, o);
  const byRole = (r) => surfaces.filter((s) => s.role === r).sort((a, b) => b.area - a.area);
  const heights = {};
  const lv = (r) => byRole(r).map((s) => ({ surface: s.id, level: s.offset, area: s.area }));
  heights.floorLevels = lv('terra');
  heights.ceilingLevels = lv('sostre').concat(lv('forjat'));
  heights.falseCeilingLevels = lv('fals_sostre');
  const main = (r) => byRole(r)[0]?.offset;
  heights.floor = main('terra') ?? null;
  heights.ceiling = main('sostre') ?? main('forjat') ?? null;
  heights.falseCeiling = main('fals_sostre') ?? null;
  const top = heights.falseCeiling ?? heights.ceiling;
  if (heights.floor != null && top != null) heights.clearHeight = r3(top - heights.floor);
  if (heights.floorLevels.length > 1) {
    const ls = heights.floorLevels.map((l) => l.level);
    heights.floorSpread = r3(Math.max(...ls) - Math.min(...ls));
  }
  return { heights, surfaces };
}

/**
 * Agrupa plans dominants quasi coplanaris (mateix rol, eix i sentit; desfasament ≤ groupTol;
 * petjades a menys de 0,5 m) en superfícies. Un mateix element real sovint surt fragmentat
 * en diversos plans a pocs cm per soroll o deriva de l'escaneig.
 * Després aparella cares de paret oposades (gruix 5–60 cm) en parets amb gruix.
 */
export function groupSurfaces(planes, o = FRAME_DEFAULTS) {
  const tol = o.groupTol ?? 0.10, near = 0.5;
  const dom = planes.filter((p) => p.dominant);
  const parent = dom.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const bb = (p) => Object.values(p.bounds);
  const close = (p, q) => bb(p).every(([a0, a1], k) => { const [b0, b1] = bb(q)[k]; return a0 - near <= b1 && b0 - near <= a1; });
  for (let i = 0; i < dom.length; i++) for (let j = i + 1; j < dom.length; j++) {
    const p = dom[i], q = dom[j];
    if (p.role !== q.role || p.axis !== q.axis || Math.sign(p.facing) !== Math.sign(q.facing)) continue;
    if (Math.abs(p.offset - q.offset) > tol || !close(p, q)) continue;
    parent[find(i)] = find(j);
  }
  const groups = new Map();
  dom.forEach((p, i) => { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push(p); });
  const surfaces = [];
  for (const g of groups.values()) {
    const area = g.reduce((s, p) => s + p.area, 0);
    const offs = g.map((p) => p.offset);
    const keys = Object.keys(g[0].bounds);
    const bounds = {};
    for (const k of keys) bounds[k] = [Math.min(...g.map((p) => p.bounds[k][0])), Math.max(...g.map((p) => p.bounds[k][1]))];
    surfaces.push({
      id: null, role: g[0].role, axis: g[0].axis, orientation: g[0].orientation,
      facing: Math.sign(g[0].facing), offset: r4(g.reduce((s, p) => s + p.offset * p.area, 0) / area),
      offsetRange: [Math.min(...offs), Math.max(...offs)], area: r3(area), bounds, planeIds: g.map((p) => p.id),
    });
  }
  surfaces.sort((a, b) => (a.orientation === b.orientation ? b.area - a.area : a.orientation === 'horitzontal' ? -1 : 1));
  surfaces.forEach((s, i) => { s.id = 'S' + (i + 1); for (const pid of s.planeIds) planes[pid].surface = s.id; });

  // Parets amb gruix: dues cares oposades del mateix eix, gruix plausible i solapament en planta
  const faces = surfaces.filter((s) => s.role === 'paret');
  const cands = [];
  for (const a of faces) for (const b of faces) {
    // a mira cap a −eix i b cap a +eix, amb a per sota de b: el sòlid queda entre les dues cares
    if (a.axis !== b.axis || !(a.facing < 0 && b.facing > 0 && b.offset > a.offset)) continue;
    const th = b.offset - a.offset;
    if (th < 0.05 || th > 0.6) continue;
    const hk = Object.keys(a.bounds).find((k) => k !== 'y');
    const [a0, a1] = a.bounds[hk], [b0, b1] = b.bounds[hk];
    const ov = Math.min(a1, b1) - Math.max(a0, b0);
    if (ov < 0.5 * Math.min(a1 - a0, b1 - b0)) continue;
    cands.push({ a, b, th });
  }
  // Primer els parells més prims: la cara oposada més propera és la de la mateixa paret
  cands.sort((p, q) => p.th - q.th);
  const used = new Set(), pairs = [];
  for (const { a, b, th } of cands) {
    if (used.has(a.id) || used.has(b.id)) continue;
    pairs.push({ faces: [a.id, b.id], thickness: r3(th) });
    used.add(a.id); used.add(b.id);
  }
  for (const p of pairs) for (const id of p.faces) surfaces.find((s) => s.id === id).wallPair = p;
  return surfaces;
}

/** Valida les unitats a partir de l'alçada lliure (o de l'extensió vertical si no hi ha terra). */
export function checkUnits(heights, alignedBounds) {
  const h = heights.clearHeight ?? (alignedBounds.max[1] - alignedBounds.min[1]);
  const src = heights.clearHeight != null ? 'alçada terra-sostre' : 'extensió vertical del model';
  let unit = 'm', ok = true;
  if (h > 150 && h < 800) { unit = 'cm'; ok = false; } else if (h > 1500) { unit = 'mm'; ok = false; } else if (h < 1.8 || h > 12) ok = false;
  return { assumed: 'm', detected: unit, metersConfirmed: ok && unit === 'm', reference: src, value: r3(h) };
}

/** Pas 1 complet. */
export function buildFrame(soup, opts = {}) {
  const al = estimateAlignment(soup, opts);
  const aligned = transformSoup(soup, al.matrix);
  const { planes, triPlane, stats } = detectPlanes(aligned, opts);
  const { heights, surfaces } = assignRoles(planes, aligned, triPlane, stats, opts);
  const b = bounds(aligned.positions);
  const units = checkUnits(heights, b);
  return {
    modelToAligned: al.matrix.toArray(), alignedToModel: al.matrix.clone().invert().toArray(),
    vertical: al.vertical, walls: al.walls, units, heights,
    alignedBounds: { min: b.min.map(r3), max: b.max.map(r3) },
    surfaces, planes, triPlane, aligned, stats,
  };
}

export function bounds(P) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
  return { min, max };
}

export const r3 = (x) => Math.round(x * 1000) / 1000;
export const r4 = (x) => Math.round(x * 10000) / 10000;
export const r6 = (x) => Math.round(x * 1e6) / 1e6;
