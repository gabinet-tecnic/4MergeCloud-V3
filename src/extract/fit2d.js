// Ajustos geomètrics 2D per a les seccions: cercle (RANSAC + mínims quadrats) i
// rectangle orientat d'àrea mínima (envolupant convexa + rotating calipers).
// Tot treballa amb punts [u, v] en metres.

import { rng } from './frame.js';

/** Cercle per 3 punts. */
function circle3(a, b, c) {
  const bx = b[0] - a[0], by = b[1] - a[1], cx = c[0] - a[0], cy = c[1] - a[1];
  const d = 2 * (bx * cy - by * cx);
  if (Math.abs(d) < 1e-12) return null;
  const b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
  const ux = (cy * b2 - by * c2) / d, uy = (bx * c2 - cx * b2) / d;
  return { cx: a[0] + ux, cy: a[1] + uy, r: Math.hypot(ux, uy) };
}

/** Ajust algebraic de Kåsa (mínims quadrats) + 3 iteracions geomètriques (Gauss-Newton). */
export function fitCircleLSQ(pts) {
  const n = pts.length;
  let mx = 0, my = 0; for (const p of pts) { mx += p[0]; my += p[1]; } mx /= n; my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const p of pts) {
    const u = p[0] - mx, v = p[1] - my;
    suu += u * u; svv += v * v; suv += u * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-14) return null;
  const r1 = (suuu + suvv) / 2, r2 = (svvv + svuu) / 2;
  let cx = (r1 * svv - r2 * suv) / det + mx, cy = (r2 * suu - r1 * suv) / det + my;
  let r = 0; for (const p of pts) r += Math.hypot(p[0] - cx, p[1] - cy); r /= n;
  for (let it = 0; it < 3; it++) { // Gauss-Newton sobre la distància geomètrica
    let JtJ = [0, 0, 0, 0, 0, 0, 0, 0, 0], Jtr = [0, 0, 0];
    for (const p of pts) {
      const dx = p[0] - cx, dy = p[1] - cy, d = Math.hypot(dx, dy) || 1e-12;
      const J = [-dx / d, -dy / d, -1], res = d - r;
      for (let i = 0; i < 3; i++) { Jtr[i] += J[i] * res; for (let k = 0; k < 3; k++) JtJ[i * 3 + k] += J[i] * J[k]; }
    }
    const s = solve3(JtJ, Jtr); if (!s) break;
    cx -= s[0]; cy -= s[1]; r -= s[2];
  }
  return { cx, cy, r: Math.abs(r) };
}

function solve3(M, b) {
  const [a, bb, c, d, e, f, g, h, i] = M;
  const det = a * (e * i - f * h) - bb * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-14) return null;
  const inv = [e * i - f * h, c * h - bb * i, bb * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, bb * g - a * h, a * e - bb * d];
  return [0, 1, 2].map((r) => (inv[r * 3] * b[0] + inv[r * 3 + 1] * b[1] + inv[r * 3 + 2] * b[2]) / det);
}

/**
 * Cercle per RANSAC amb residu.
 * @returns {{cx, cy, r, rms, inlierFrac, coverage}|null}
 *   rms: RMS de la distància radial dels inliers; median: mediana del residu radial de TOTS els punts
 *   (robusta i sensible a la forma: un quadrat dona ~0,1·r); coverage: fracció d'arc coberta pels inliers.
 */
export function fitCircleRansac(pts, opts = {}) {
  const n = pts.length;
  if (n < 6) return null;
  const iters = opts.iters ?? 150, rand = rng(opts.seed ?? 7);
  const rMin = opts.rMin ?? 0.008, rMax = opts.rMax ?? 0.8;
  const tolOf = (r) => Math.max(opts.tolMin ?? 0.01, (opts.tolRel ?? 0.08) * r);
  let best = null;
  for (let it = 0; it < iters; it++) {
    const c = circle3(pts[(rand() * n) | 0], pts[(rand() * n) | 0], pts[(rand() * n) | 0]);
    if (!c || c.r < rMin || c.r > rMax) continue;
    const tol = tolOf(c.r);
    let cnt = 0; for (const p of pts) if (Math.abs(Math.hypot(p[0] - c.cx, p[1] - c.cy) - c.r) <= tol) cnt++;
    if (!best || cnt > best.cnt) best = { ...c, cnt };
  }
  if (!best) return null;
  let c = best, inl = [];
  for (let pass = 0; pass < 2; pass++) {
    const tol = tolOf(c.r);
    inl = pts.filter((p) => Math.abs(Math.hypot(p[0] - c.cx, p[1] - c.cy) - c.r) <= tol);
    if (inl.length < 5) return null;
    const f = fitCircleLSQ(inl); if (!f || f.r < rMin || f.r > rMax) break; c = f;
  }
  let ss = 0; for (const p of inl) ss += (Math.hypot(p[0] - c.cx, p[1] - c.cy) - c.r) ** 2;
  const bins = new Uint8Array(36);
  for (const p of inl) bins[Math.min(35, Math.floor(((Math.atan2(p[1] - c.cy, p[0] - c.cx) + Math.PI) / (2 * Math.PI)) * 36))] = 1;
  const med = median(pts.map((p) => Math.abs(Math.hypot(p[0] - c.cx, p[1] - c.cy) - c.r)));
  return { cx: c.cx, cy: c.cy, r: c.r, rms: Math.sqrt(ss / inl.length), median: med, inlierFrac: inl.length / n, coverage: bins.reduce((a, b) => a + b, 0) / 36 };
}

export function median(a) {
  if (!a.length) return 0;
  const s = Float64Array.from(a).sort(), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Envolupant convexa (monotone chain). */
export function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  up.pop(); lo.pop();
  return lo.concat(up);
}

/**
 * Rectangle orientat d'àrea mínima (rotating calipers sobre l'envolupant convexa)
 * i qualitat de l'ajust: RMS de la distància a la vora i cobertura de cada costat.
 * @returns {{cx, cy, w, h, angle, rms, sideCoverage:[4], corners}}
 *   angle: direcció del costat w (rad, [0, π/2)); w ≥ h no es garanteix.
 *   sideCoverage: [u−, v−, u+, v+] al marc del rectangle (u al llarg de w).
 */
export function fitMinAreaRect(pts, opts = {}) {
  if (pts.length < 3) return null;
  const hull = convexHull(pts);
  if (hull.length < 3) return null;
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    let ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    ang = ((ang % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
    const c = Math.cos(ang), s = Math.sin(ang);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of hull) { const u = q[0] * c + q[1] * s, v = -q[0] * s + q[1] * c; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { area, ang, u0, u1, v0, v1 };
  }
  const { ang, u0, u1, v0, v1 } = best;
  const c = Math.cos(ang), s = Math.sin(ang);
  const w = u1 - u0, h = v1 - v0;
  const tol = opts.sideTol ?? Math.max(0.012, 0.1 * Math.min(w, h));
  // Distància de cada punt a la vora del rectangle i cobertura per costat (20 trams)
  const NB = 20, cov = [new Uint8Array(NB), new Uint8Array(NB), new Uint8Array(NB), new Uint8Array(NB)];
  let ss = 0; const dists = [];
  for (const q of pts) {
    const u = q[0] * c + q[1] * s, v = -q[0] * s + q[1] * c;
    const d = [u - u0, v - v0, u1 - u, v1 - v];
    const inside = d.every((x) => x >= 0);
    const dist = inside ? Math.min(...d) : Math.hypot(Math.max(0, -d[0], -d[2]), Math.max(0, -d[1], -d[3]));
    ss += dist * dist; dists.push(dist);
    for (let k = 0; k < 4; k++) if (Math.abs(d[k]) <= tol) {
      const t = k % 2 === 0 ? (v - v0) / (h || 1) : (u - u0) / (w || 1);
      cov[k][Math.max(0, Math.min(NB - 1, Math.floor(t * NB)))] = 1;
    }
  }
  const um = (u0 + u1) / 2, vm = (v0 + v1) / 2;
  const toXY = (u, v) => [u * c - v * s, u * s + v * c];
  return {
    cx: toXY(um, vm)[0], cy: toXY(um, vm)[1], w, h, angle: ang,
    rms: Math.sqrt(ss / pts.length), median: median(dists),
    sideCoverage: cov.map((b) => b.reduce((x, y) => x + y, 0) / NB),
    corners: [toXY(u0, v0), toXY(u1, v0), toXY(u1, v1), toXY(u0, v1)],
  };
}

/** Remostreig uniforme d'una polilínia (pas `ds`): evita que l'ajust depengui de la densitat de la malla. */
export function resample(points, ds, closed = false) {
  const pts = closed ? [...points, points[0]] : points;
  const out = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let t = ds - carry;
    while (t <= L) { out.push([a[0] + (b[0] - a[0]) * t / L, a[1] + (b[1] - a[1]) * t / L]); t += ds; }
    carry = L - (t - ds);
  }
  return out;
}
