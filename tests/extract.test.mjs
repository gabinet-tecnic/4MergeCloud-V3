// Tests del mòdul src/extract (passos 1–2) amb geometria sintètica.
//   node tests/extract.test.mjs
import assert from 'node:assert/strict';
import * as THREE from '../three/three.module.js';
import { meshesToSoup, prepareModel, sliceAt, sliceSeries, chainSegments, analyzeSections, fitCircleRansac, fitMinAreaRect } from '../src/extract/index.js';

// Sala vista des de dins (normals cap a l'interior, com una malla LiDAR):
// terra y=0, forjat y=3.2, fals sostre (dues cares) a y=2.6 sobre mitja sala, conducte circular Ø0.3
// a y=2.9 dins el plenum i un conducte rectangular 0.4×0.25 penjat sota el forjat a la zona sense fals sostre.
function syntheticRoom({ yawDeg = 0, tiltDeg = 0 } = {}) {
  const g = new THREE.Group();
  const room = new THREE.BoxGeometry(12, 3.2, 8, 48, 13, 32).toNonIndexed();
  const p = room.attributes.position.array;
  for (let i = 0; i < p.length; i += 9) for (let k = 0; k < 3; k++) { const t = p[i + 3 + k]; p[i + 3 + k] = p[i + 6 + k]; p[i + 6 + k] = t; } // inverteix el sentit
  const roomMesh = new THREE.Mesh(room); roomMesh.position.y = 1.6; g.add(roomMesh);
  const fc = new THREE.PlaneGeometry(6, 8, 24, 32);
  const fcDown = new THREE.Mesh(fc); fcDown.rotation.x = Math.PI / 2; fcDown.position.set(-3, 2.6, 0); g.add(fcDown);       // mira avall
  const fcUp = new THREE.Mesh(fc); fcUp.rotation.x = -Math.PI / 2; fcUp.position.set(-3, 2.62, 0); g.add(fcUp);             // mira amunt
  const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 6, 32, 24, true)); tube.rotation.x = Math.PI / 2; tube.position.set(-3, 2.9, 0); g.add(tube);
  const duct = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.25, 6, 4, 3, 24)); duct.position.set(3, 3.2 - 0.3 - 0.125, 0); g.add(duct);
  g.rotation.set(THREE.MathUtils.degToRad(tiltDeg), THREE.MathUtils.degToRad(yawDeg), 0);
  return g;
}

// 1) Marc de referència: model alineat
{
  const { frame } = prepareModel(meshesToSoup(syntheticRoom()));
  assert.ok(frame.vertical.gltfYConfirmed, 'Y vertical confirmada');
  assert.ok(frame.vertical.tiltDeg < 0.5, 'inclinació nul·la: ' + frame.vertical.tiltDeg);
  assert.ok(frame.units.metersConfirmed, 'unitats en metres');
  const roles = (r) => frame.surfaces.filter((s) => s.role === r);
  assert.equal(roles('terra').length, 1); assert.ok(Math.abs(roles('terra')[0].offset - 0) < 0.01);
  assert.equal(roles('forjat').length, 1); assert.ok(Math.abs(roles('forjat')[0].offset - 3.2) < 0.01);
  assert.equal(roles('fals_sostre').length, 1); assert.ok(Math.abs(roles('fals_sostre')[0].offset - 2.6) < 0.01);
  assert.equal(roles('paret').length, 4, 'quatre parets');
  assert.ok(Math.abs(frame.heights.clearHeight - 2.6) < 0.02);
  // La cara inferior del conducte (0.4 m d'ample) NO és dominant
  const ductBottom = frame.planes.find((p) => p.axis === 'y' && Math.abs(p.offset - 2.65) < 0.01);
  assert.ok(ductBottom && !ductBottom.dominant, 'cara de conducte com a pla secundari');
}

// 2) Marc de referència: model girat 23° i inclinat 3° → es recupera l'alineació
{
  const { frame } = prepareModel(meshesToSoup(syntheticRoom({ yawDeg: 23, tiltDeg: 3 })));
  assert.ok(Math.abs(frame.vertical.tiltDeg - 3) < 0.2, 'inclinació detectada: ' + frame.vertical.tiltDeg);
  assert.ok(frame.vertical.gltfYConfirmed, '3° encara es considera Y vertical');
  const az = ((frame.walls.azimuthDeg % 90) + 90) % 90;
  assert.ok(Math.abs(az - (90 - 23)) < 0.5 || Math.abs(az - 23) < 0.5, 'azimut de parets: ' + frame.walls.azimuthDeg);
  assert.equal(frame.surfaces.filter((s) => s.role === 'paret').length, 4);
  assert.ok(Math.abs(frame.heights.clearHeight - 2.6) < 0.03);
}

// 3) Talls: el tub surt com a polilínia tancada de perímetre 2πr; el conducte com a rectangle
{
  const { slicer } = prepareModel(meshesToSoup(syntheticRoom()));
  const s = sliceAt(slicer, 'z', 0.013);
  const closed = s.polylines.filter((p) => p.closed);
  const tube = closed.find((p) => Math.abs(p.length - 2 * Math.PI * 0.15) < 0.01);
  assert.ok(tube, 'secció circular tancada');
  const cx = tube.points2d.reduce((a, q) => a + q[0], 0) / tube.points2d.length;
  const cy = tube.points2d.reduce((a, q) => a + q[1], 0) / tube.points2d.length;
  assert.ok(Math.abs(cx + 3) < 0.005 && Math.abs(cy - 2.9) < 0.005, 'centre del tub');
  // La unió amb tolerància (5 mm) arrodoneix lleugerament les cantonades: ±1 cm
  const duct = closed.find((p) => Math.abs(p.length - 2 * (0.4 + 0.25)) < 0.01);
  assert.ok(duct, 'secció rectangular tancada (perímetre 1,30 m)');
  // Tall horitzontal: el contorn de la sala és una polilínia tancada de 40 m
  const h = sliceAt(slicer, 'y', 1.0);
  assert.ok(h.polylines.some((p) => p.closed && Math.abs(p.length - 40) < 0.01), 'perímetre de la sala');
}

// 4) Unió de segments amb tolerància: extrems separats 2 mm s'uneixen amb tol 5 mm i no amb 1 mm
{
  const sq = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const segs = [];
  for (let i = 0; i < 4; i++) { const a = sq[i], b = sq[(i + 1) % 4]; segs.push(a[0], a[1], b[0] + 0.002, b[1], i); }
  assert.equal(chainSegments(segs, 0.005).filter((p) => p.closed).length, 1);
  assert.equal(chainSegments(segs, 0.001).filter((p) => p.closed).length, 0);
}

// 5) Tall que passa exactament per una fila de vèrtexs: el contorn ha de continuar tancat
{
  const box = new THREE.Mesh(new THREE.BoxGeometry(10, 3, 8, 20, 6, 16)); box.position.y = 1.5; // files de vèrtexs cada 0,5 m
  const { slicer } = prepareModel(meshesToSoup(box));
  for (const y of [1.0, 1.5, 0.75]) {
    const s = sliceAt(slicer, 'y', y);
    assert.equal(s.polylines.length, 1, 'una sola polilínia a y=' + y);
    assert.ok(s.polylines[0].closed && Math.abs(s.polylines[0].length - 36) < 1e-6, 'contorn tancat de 36 m a y=' + y);
  }
}

// 6) Ajustos 2D: cercle sobre un arc de 180° amb soroll; rectangle girat 30°
{
  const arc = [];
  for (let i = 0; i <= 60; i++) { const a = Math.PI * i / 60, n = 0.003 * Math.sin(i * 7.3); arc.push([1 + (0.2 + n) * Math.cos(a), 2 + (0.2 + n) * Math.sin(a)]); }
  const c = fitCircleRansac(arc);
  assert.ok(Math.abs(c.r - 0.2) < 0.004 && Math.abs(c.cx - 1) < 0.005 && Math.abs(c.cy - 2) < 0.005, 'cercle per un semicercle');
  assert.ok(c.coverage > 0.45 && c.coverage < 0.6, 'cobertura ~50 %: ' + c.coverage);
  const rc = [], a = Math.PI / 6, cs = Math.cos(a), sn = Math.sin(a);
  for (const [u, v] of [[-0.3, -0.1], [0.3, -0.1], [0.3, 0.1], [-0.3, 0.1]]) rc.push([u * cs - v * sn, u * sn + v * cs]);
  const pts = []; for (let i = 0; i < 4; i++) for (let t = 0; t < 1; t += 0.05) { const p = rc[i], q = rc[(i + 1) % 4]; pts.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
  const r = fitMinAreaRect(pts);
  assert.ok(Math.abs(Math.max(r.w, r.h) - 0.6) < 1e-6 && Math.abs(Math.min(r.w, r.h) - 0.2) < 1e-6, 'rectangle 0,6 × 0,2');
  assert.ok(r.median < 1e-9 && r.sideCoverage.every((x) => x >= 0.8), 'rectangle perfecte');
}

// 7) Seccions: tub penjat, conducte penjat, biga enganxada al forjat i pilar terra-sostre
{
  const g = new THREE.Group();
  const room = new THREE.BoxGeometry(10, 3, 8, 40, 12, 32).toNonIndexed();
  const p = room.attributes.position.array;
  for (let i = 0; i < p.length; i += 9) for (let k = 0; k < 3; k++) { const t = p[i + 3 + k]; p[i + 3 + k] = p[i + 6 + k]; p[i + 6 + k] = t; }
  const rm = new THREE.Mesh(room); rm.position.y = 1.5; g.add(rm);
  const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 7, 32, 28, true)); tube.rotation.x = Math.PI / 2; tube.position.set(-3, 2.6, 0); g.add(tube);
  const duct = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.25, 7, 5, 3, 28)); duct.position.set(0, 2.625, 0); g.add(duct);
  const beam = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.41, 8, 3, 4, 32)); beam.position.set(3, 3.01 - 0.205, 0); g.add(beam); // cara superior amagada dins el forjat
  const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.4, 3, 0.4, 4, 12, 4)); pillar.position.set(1.5, 1.5, 2.5); g.add(pillar);
  const { frame, slicer } = prepareModel(meshesToSoup(g));
  const near = (s, u, v) => s.find((x) => Math.hypot(x.center[0] - u, x.center[1] - v) < 0.1);
  const { sections } = analyzeSections(frame, [sliceAt(slicer, 'z', 0.513)]);
  const t = near(sections, -3, 2.6), d = near(sections, 0, 2.625), b = near(sections, 3, 2.8);
  assert.equal(t?.subtype, 'tub_rodo'); assert.ok(Math.abs(t.dims.diameter - 0.2) < 0.01, 'Ø ' + t.dims.diameter);
  assert.equal(d?.subtype, 'conducte_rectangular'); assert.ok(Math.abs(d.dims.width - 0.5) < 0.01 && Math.abs(d.dims.height - 0.25) < 0.01);
  assert.ok(d.context.gapTop > 0.2 && !d.context.touchesTop, 'conducte penjat a ' + d.context.gapTop);
  assert.equal(b?.subtype, 'biga'); assert.ok(b.context.touchesTop && b.context.above.role === 'sostre');
  assert.equal(frame.surfaces.filter((x) => x.role === 'fals_sostre').length, 0, 'les cares inferiors del tub i el conducte no són fals sostre');
  for (const s of [t, d, b]) assert.ok(s.confidence >= 0.5, s.subtype + ' confiança ' + s.confidence);
  const hs = analyzeSections(frame, sliceSeries(slicer, 'y', { step: 0.25 })).sections;
  const pil = hs.filter((x) => x.subtype === 'pilar' && Math.hypot(x.center[0] - 1.5, x.center[2] - 2.5) < 0.05);
  assert.ok(pil.length >= 7, 'pilar a tots els talls horitzontals de la banda: ' + pil.length);
  assert.ok(Math.abs(pil[0].dims.width - 0.4) < 0.01);
}

console.log('PASS: extract — vertical/unitats, rols (terra, forjat, fals sostre, parets), alineació amb gir i inclinació, talls de tub i conducte, unió amb tolerància, talls sobre vèrtexs, ajust de cercle i rectangle, seccions (tub, conducte, biga, pilar)');
