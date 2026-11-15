// Pas 3 — Identificació per seccions.
//
// Per a cada tall:
//  1. Separa els trams de polilínia que NO pertanyen a plans dominants (terra, parets, sostres).
//  2. Agrupa els trams propers (< joinTol) en contorns.
//  3. A cada contorn hi ajusta un cercle (RANSAC, amb residu i cobertura d'arc) i un rectangle
//     orientat d'àrea mínima (amb residu i cobertura per costat).
//  4. Classifica amb el context local (sostre a sobre, suport a sota):
//     tub rodó, conducte rectangular, biga, pilar o dubtós, amb una confiança 0–1.
// La continuïtat entre talls (pas 4) confirma o descarta aquestes hipòtesis.

import { fitCircleRansac, fitMinAreaRect, resample } from './fit2d.js';
import { buildLevelIndex, levelsAt } from './levels.js';
import { PLANE_UV } from './slicer.js';

export const SECTION_DEFAULTS = {
  resample: 0.01,            // m — remostreig dels contorns abans d'ajustar
  joinTol: 0.03,             // m — trams a menys d'aquesta distància formen el mateix contorn
  minPoints: 8,
  minSize: 0.025,            // m — contorns més petits: soroll
  maxSize: 1.6,              // m — més grans: tall longitudinal d'un element o mobiliari
  minThickness: 0.03,        // m — més prims: soroll de superfície enganxat a un pla
  elongation: 5,             // relació llarg/curt a partir de la qual és un tall longitudinal
  minHeightAboveFloor: 1.6,  // m — talls verticals: per sota, zona de mobiliari (s'ignora)
  pillarBand: [0.6, 0.4],    // talls horitzontals: de terra+0,6 a sostre−0,4
  contactTol: 0.05,          // m — distància per considerar que toca el sostre / el suport
  corrugatMaxDiameter: 0.075,// m — tubs més petits poden ser corrugats
  doubtfulBelow: 0.4,        // confiança mínima per no ser "dubtós"
  reliefMaxDepth: 0.20,      // m — relleu de superfície: profunditat màxima respecte a la corda
  reliefMaxRatio: 0.35,      //     i relació profunditat/corda màxima (un conducte enganxat és més profund)
  circleResidualScale: 0.04, // escala del residu radial medià relatiu (median/r)
  rectResidualScale: 0.02,   // escala del residu medià relatiu a la vora (median/costat curt)
  meshNoise: 0.004,          // m — soroll absolut de la malla LiDAR, sumat a les escales relatives
};

const AXI = { x: 0, y: 1, z: 2 };

/** Converteix un punt (u, v) d'un tall a 3D (marc alineat). */
export function to3d(axis, value, u, v) {
  const p = [0, 0, 0]; const [iu, iv] = PLANE_UV[axis];
  p[AXI[axis]] = value; p[iu] = u; p[iv] = v; return p;
}

/** Contorns candidats d'un tall: trams fora de plans dominants, agrupats per proximitat. */
export function extractContours(frame, slice, opts = {}) {
  const o = { ...SECTION_DEFAULTS, ...opts };
  const isStructure = (t) => { const pid = frame.triPlane[t]; return pid >= 0 && frame.planes[pid].dominant; };
  // Trams fora de l'estructura. Cada tram recorda si els seus extrems s'enganxen a un pla dominant
  // (el segment anterior/posterior és estructura) o queden lliures (final de polilínia oberta).
  const runs = [];
  for (const pl of slice.polylines) {
    const pts = pl.closed ? [...pl.points2d, pl.points2d[0]] : pl.points2d;
    const n = pl.tris.length;
    const struct = pl.tris.map(isStructure);
    if (pl.closed && !struct.some(Boolean)) { runs.push({ pts: pts.slice(), closed: true, attachedStart: false, attachedEnd: false }); continue; }
    // En una polilínia tancada, comencem just després d'un segment d'estructura perquè cap tram quedi partit
    const start = pl.closed ? (struct.indexOf(true) + 1) % n : 0;
    let cur = null;
    for (let j = 0; j < n; j++) {
      const k = (start + j) % n;
      if (struct[k]) { if (cur) { cur.attachedEnd = true; runs.push(cur); cur = null; } continue; }
      if (!cur) cur = { pts: [pts[k]], closed: false, attachedStart: pl.closed || j > 0 };
      cur.pts.push(pts[k + 1]);
    }
    if (cur) { cur.attachedEnd = pl.closed; runs.push(cur); }
  }
  if (!runs.length) return [];
  // Agrupació per proximitat (graella de mida joinTol)
  const parent = runs.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const inv = 1 / o.joinTol, grid = new Map();
  runs.forEach((r, ri) => {
    for (const p of r.pts) {
      const gx = Math.floor(p[0] * inv), gy = Math.floor(p[1] * inv);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const l = grid.get((gx + dx) + ',' + (gy + dy)); if (!l) continue;
        for (const [rj, q] of l) if (rj !== ri && (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 <= o.joinTol ** 2) parent[find(ri)] = find(rj);
      }
      const key = gx + ',' + gy; (grid.get(key) || grid.set(key, []).get(key)).push([ri, p]);
    }
  });
  const groups = new Map();
  runs.forEach((r, i) => { const g = find(i); (groups.get(g) || groups.set(g, []).get(g)).push(r); });
  return [...groups.values()].map((rs) => {
    const pts = [];
    for (const r of rs) pts.push(...(r.pts.length > 1 ? resample(r.pts, o.resample, r.closed) : r.pts));
    // Relleu de superfície: tots els trams enganxats a l'estructura pels dos extrems i poc profunds
    // respecte a la corda (ondulacions del forjat, revoltons, juntes, sòcols).
    const relief = rs.every((r) => {
      if (!r.attachedStart || !r.attachedEnd) return false;
      const a = r.pts[0], b = r.pts[r.pts.length - 1];
      const span = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (span < 1e-6) return false;
      let depth = 0;
      for (const p of r.pts) depth = Math.max(depth, Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / span);
      return depth <= o.reliefMaxDepth && depth / span <= o.reliefMaxRatio;
    });
    return { runs: rs.length, closed: rs.length === 1 && rs[0].closed, relief, points: pts };
  });
}

/** Analitza un tall: retorna les seccions classificades. */
export function analyzeSlice(frame, slice, levelIdx, opts = {}) {
  const o = { ...SECTION_DEFAULTS, ...opts };
  const out = [], skipped = { relief: 0, small: 0, large: 0, thin: 0, furniture: 0, longitudinal: 0, outsideBand: 0 };
  const vertical = slice.axis !== 'y';
  for (const c of extractContours(frame, slice, o)) {
    const P = c.points;
    if (c.relief) { skipped.relief++; continue; }
    if (P.length < o.minPoints) { skipped.small++; continue; }
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of P) { if (p[0] < u0) u0 = p[0]; if (p[0] > u1) u1 = p[0]; if (p[1] < v0) v0 = p[1]; if (p[1] > v1) v1 = p[1]; }
    const size = Math.max(u1 - u0, v1 - v0);
    if (size < o.minSize) { skipped.small++; continue; }
    const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
    const center = to3d(slice.axis, slice.value, cu, cv);
    // Context local: per als talls verticals v és l'alçada; per als horitzontals, l'alçada és el valor del tall
    const yTop = vertical ? v1 : slice.value, yBot = vertical ? v0 : slice.value;
    const lv = levelsAt(levelIdx, center[0], center[2], yTop, yBot);
    const floorY = lv.floor?.level ?? frame.heights.floor ?? -Infinity;
    if (vertical && center[1] < floorY + o.minHeightAboveFloor) { skipped.furniture++; continue; }
    if (!vertical) {
      const top = lv.falseCeiling?.level ?? lv.ceiling?.level ?? Infinity;
      if (slice.value < floorY + o.pillarBand[0] || slice.value > top - o.pillarBand[1]) { skipped.outsideBand++; continue; }
    }
    if (size > o.maxSize) { skipped.large++; continue; }

    const rect = fitMinAreaRect(P);
    if (!rect) { skipped.small++; continue; }
    const minSide = Math.min(rect.w, rect.h), maxSide = Math.max(rect.w, rect.h);
    if (minSide < o.minThickness) { skipped.thin++; continue; }
    if (maxSide / minSide > o.elongation) { skipped.longitudinal++; continue; }
    // Un cercle no pot ser més gran que el contorn (amb marge per a arcs parcials ≥ mig cercle)
    const circle = fitCircleRansac(P, { rMax: Math.min(0.8, 0.6 * size) });

    const sec = classify({ slice, P, rect, circle, lv, u: [u0, u1], v: [v0, v1], vertical, center, o });
    sec.slice = { axis: slice.axis, value: slice.value };
    sec.center = center.map(r4);
    sec.points = P.length; sec.closed = c.closed; sec.runs = c.runs;
    out.push(sec);
  }
  return { sections: out, skipped };
}

function classify({ rect, circle, lv, u, v, vertical, o }) {
  // Contactes: el costat superior toca la cara de sostre de sobre; l'inferior, el suport de sota
  const gapTop = vertical && lv.above ? lv.above.level - v[1] : null;
  const gapBottom = vertical && lv.below ? v[0] - lv.below.level : null;
  const touchesTop = gapTop != null && gapTop <= o.contactTol;
  const touchesBottom = gapBottom != null && gapBottom <= o.contactTol;

  // Qualitat del cercle: inliers, cobertura d'arc i residu relatiu
  let qc = 0;
  // Residus medians: robustos davant dels bonys de la malla i de les cantonades arrodonides del LiDAR.
  // Un rectangle ajustat amb un cercle dona median/r ≈ 0,1; un cercle ajustat amb un rectangle, median/costat ≈ 0,04.
  // L'escala és relativa a la mida + el soroll absolut de la malla (pesa en els tubs petits).
  if (circle) qc = Math.min(1, circle.inlierFrac / 0.8) * Math.min(1, circle.coverage / 0.6) * Math.exp(-circle.median / (o.circleResidualScale * circle.r + o.meshNoise));
  // Qualitat del rectangle: costats coberts (els que toquen un pla compten com a ocults) i residu relatiu
  const minSide = Math.min(rect.w, rect.h);
  const cov = rect.sideCoverage;
  let sides = cov.filter((x) => x >= 0.5).length;
  const axisAligned = Math.min(rect.angle, Math.PI / 2 - rect.angle) < 0.17; // < ~10°
  if (vertical && axisAligned) {
    // Costats [u−, v−, u+, v+] del rectangle. Amb angle ≈ 0 el seu eix u és la u del tall (v+ = dalt);
    // amb angle ≈ 90° el seu eix u apunta cap a +v del tall (u+ = dalt).
    const topIdx = rect.angle < Math.PI / 4 ? 3 : 2, botIdx = rect.angle < Math.PI / 4 ? 1 : 0;
    if (touchesTop && cov[topIdx] < 0.5) sides++;
    if (touchesBottom && cov[botIdx] < 0.5) sides++;
  }
  const qr = Math.min(1, sides / 3) * Math.exp(-rect.median / (o.rectResidualScale * minSide + o.meshNoise));

  const best = Math.max(qc, qr), other = Math.min(qc, qr);
  let shape = qc >= qr ? 'cercle' : 'rectangle';
  // Penalització per ambigüitat entre les dues formes
  let confidence = best * (1 - 0.5 * (other / (best || 1)) ** 2);
  const width = u[1] - u[0], height = v[1] - v[0];
  const sec = {
    type: null, subtype: null, shape, confidence: 0,
    dims: null, alternatives: [],
    fits: {
      circle: circle ? { center: [r4(circle.cx), r4(circle.cy)], diameter: r4(2 * circle.r), rms: r4(circle.rms), median: r4(circle.median), inlierFrac: r3(circle.inlierFrac), arcCoverage: r3(circle.coverage), quality: r3(qc) } : null,
      rect: { center: [r4(rect.cx), r4(rect.cy)], w: r4(rect.w), h: r4(rect.h), angleDeg: r3(rect.angle * 180 / Math.PI), rms: r4(rect.rms), median: r4(rect.median), sideCoverage: rect.sideCoverage.map(r3), quality: r3(qr) },
    },
    context: { above: lv.above, below: lv.below, floor: lv.floor, gapTop: gapTop == null ? null : r3(gapTop), gapBottom: gapBottom == null ? null : r3(gapBottom), touchesTop, touchesBottom },
  };

  if (best < o.doubtfulBelow) {
    sec.type = 'dubtós'; sec.subtype = 'dubtós'; sec.shape = null;
    sec.alternatives = [qc >= qr ? 'tub_rodo' : 'conducte_rectangular'];
    sec.dims = { width: r3(width), height: r3(height) };
    sec.confidence = r3(1 - best);           // confiança que és dubtós
    sec.reason = 'cap ajust prou bo (cercle ' + r3(qc) + ', rectangle ' + r3(qr) + ')';
    return sec;
  }

  if (shape === 'cercle') {
    const D = 2 * circle.r;
    sec.dims = { diameter: r3(D) };
    if (!vertical && D >= 0.2) {
      sec.type = 'constructiu'; sec.subtype = 'pilar'; sec.alternatives = ['tub_rodo'];
      confidence *= 0.6; // cal confirmar terra-sostre al pas 4
    } else {
      sec.type = 'instal·lació'; sec.subtype = 'tub_rodo';
      if (D <= o.corrugatMaxDiameter) { sec.possibleCorrugat = true; sec.alternatives = ['corrugat']; confidence *= 0.8; }
    }
  } else {
    sec.dims = axisAligned ? { width: r3(width), height: r3(height) } : { width: r3(Math.max(rect.w, rect.h)), height: r3(Math.min(rect.w, rect.h)), rotatedDeg: r3(rect.angle * 180 / Math.PI) };
    if (!vertical) {
      if (minSide >= 0.15) { sec.type = 'constructiu'; sec.subtype = 'pilar'; sec.alternatives = ['conducte_rectangular']; confidence *= 0.6; }
      else { sec.type = 'instal·lació'; sec.subtype = 'conducte_rectangular'; sec.alternatives = ['pilar']; confidence *= 0.6; }
    } else if (touchesTop && lv.above && lv.above.role !== 'fals_sostre' && lv.above.role !== 'cara_inferior') {
      // Enganxat al forjat: biga o conducte. Un conducte acostuma a ser més ample que alt.
      const flat = width / Math.max(height, 1e-6) >= 1.8;
      sec.type = flat ? 'instal·lació' : 'constructiu';
      sec.subtype = flat ? 'conducte_rectangular' : 'biga';
      sec.alternatives = [flat ? 'biga' : 'conducte_rectangular'];
      confidence *= 0.75; // la continuïtat (pas 4: de paret a paret?) ho ha de confirmar
    } else {
      sec.type = 'instal·lació'; sec.subtype = 'conducte_rectangular';
    }
    if (!axisAligned) { sec.alternatives.push('element_obliqu'); confidence *= 0.8; }
  }
  sec.confidence = r3(confidence);
  if (sec.confidence < o.doubtfulBelow) { sec.alternatives.unshift(sec.subtype); sec.type = 'dubtós'; sec.subtype = 'dubtós'; sec.reason = 'confiança baixa'; }
  return sec;
}

/** Analitza una sèrie de talls; retorna totes les seccions amb id i un resum. */
export function analyzeSections(frame, slices, opts = {}) {
  const idx = buildLevelIndex(frame, opts);
  const sections = [], skipped = {};
  for (const s of slices) {
    const r = analyzeSlice(frame, s, idx, opts);
    for (const sec of r.sections) { sec.id = 'T' + (sections.length + 1); sections.push(sec); }
    for (const [k, n] of Object.entries(r.skipped)) skipped[k] = (skipped[k] || 0) + n;
  }
  const bySubtype = {};
  for (const s of sections) bySubtype[s.subtype] = (bySubtype[s.subtype] || 0) + 1;
  return { sections, summary: { total: sections.length, bySubtype, skipped } };
}

const r3 = (x) => Math.round(x * 1000) / 1000;
const r4 = (x) => Math.round(x * 10000) / 10000;
