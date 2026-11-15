// Nivells locals: quins plans horitzontals dominants hi ha per sobre i per sota d'un punt (x, y, z)
// del marc alineat. Serveix per donar context a les seccions (penjat sota el forjat, recolzat sobre
// el fals sostre, terra de la zona) sense dependre dels nivells "principals" del model, que poden
// variar entre zones (p. ex. dos terres a cotes diferents).

const DOWN_ROLES = new Set(['sostre', 'forjat', 'fals_sostre', 'cara_inferior']);
const UP_ROLES = new Set(['terra', 'cara_superior']);

export function buildLevelIndex(frame, opts = {}) {
  const cell = opts.columnCell ?? 0.5;
  const map = new Map();
  for (const p of frame.planes) {
    if (!p.dominant || p.orientation !== 'horitzontal' || !p._coarse) continue;
    for (const k of p._coarse) (map.get(k) || map.set(k, []).get(k)).push(p);
  }
  return { cell, map };
}

/** Plans horitzontals que cobreixen (x, z), cercant fins a `ring` cel·les al voltant si no n'hi ha cap. */
function planesAt(idx, x, z, ring = 2) {
  const i = Math.floor(x / idx.cell), j = Math.floor(z / idx.cell);
  for (let r = 0; r <= ring; r++) {
    const set = new Set();
    for (let di = -r; di <= r; di++) for (let dj = -r; dj <= r; dj++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
      for (const p of idx.map.get((i + di) + ',' + (j + dj)) || []) set.add(p);
    }
    if (set.size) return [...set];
  }
  return [];
}

const ref = (p) => (p ? { plane: p.id, surface: p.surface ?? null, role: p.role, level: p.offset } : null);

/**
 * @returns {{ceiling, falseCeiling, floor, above, below}}
 *   above: cara avall dominant més propera per sobre de yTop (on es penja l'element)
 *   below: cara dominant més propera per sota de yBottom (on es recolza)
 *   floor / ceiling / falseCeiling: nivells de la zona (x, z)
 */
export function levelsAt(idx, x, z, yTop, yBottom = yTop, tol = 0.05) {
  const ps = planesAt(idx, x, z);
  let above = null, below = null, floor = null, ceiling = null, falseCeiling = null;
  for (const p of ps) {
    if (DOWN_ROLES.has(p.role) && p.offset >= yTop - tol && (!above || p.offset < above.offset)) above = p;
    if (p.offset <= yBottom + tol && (!below || p.offset > below.offset) && (UP_ROLES.has(p.role) || p.role === 'fals_sostre')) below = p;
    if (p.role === 'terra' && (!floor || p.area > floor.area)) floor = p;
    if ((p.role === 'sostre' || p.role === 'forjat') && (!ceiling || p.area > ceiling.area)) ceiling = p;
    if (p.role === 'fals_sostre' && (!falseCeiling || p.area > falseCeiling.area)) falseCeiling = p;
  }
  return { above: ref(above), below: ref(below), floor: ref(floor), ceiling: ref(ceiling), falseCeiling: ref(falseCeiling) };
}
