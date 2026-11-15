#!/usr/bin/env node
// Execució sense navegador del mòdul d'extracció.
//
//   node src/extract/cli.mjs model.glb [--out sortida.json] [--step 0.05] [--weld 0.005]
//        [--axes x,y,z] [--range-x a,b] [--range-y a,b] [--range-z a,b] [--dump-slices] [--no-sections]
//
// Escriu el marc de referència (pas 1), les estadístiques dels talls (pas 2) i les seccions
// classificades (pas 3). Amb --dump-slices hi inclou també les polilínies de cada tall (fitxer gran).

import fs from 'node:fs';
import path from 'node:path';
import { readGLBSoup, prepareModel, frameSummary, sliceSeries, analyzeSections } from './index.js';

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.log('Ús: node src/extract/cli.mjs model.glb [--out f.json] [--step 0.05] [--weld 0.005] [--axes x,y,z] [--range-y a,b] [--dump-slices]');
  process.exit(args.length ? 0 : 1);
}
const file = args[0];
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const step = +opt('step', 0.05), weldTol = +opt('weld', 0.005);
const axes = opt('axes', 'x,y,z').split(',');
const dump = args.includes('--dump-slices');
const out = opt('out', null);

const t0 = performance.now();
const buf = fs.readFileSync(file);
const soup = readGLBSoup(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const t1 = performance.now();
const { frame, slicer } = prepareModel(soup);
const t2 = performance.now();

const slices = {}, allSlices = [];
for (const axis of axes) {
  const r = opt('range-' + axis, null);
  const range = r ? r.split(',').map(Number) : null;
  const ts = performance.now();
  const series = sliceSeries(slicer, axis, { step, weldTol, range });
  allSlices.push(...series);
  const polys = series.reduce((s, x) => s + x.polylines.length, 0);
  slices[axis] = {
    step, weldTol, range: range || [series[0]?.value, series.at(-1)?.value], count: series.length,
    segments: series.reduce((s, x) => s + x.segments, 0), polylines: polys,
    closedPolylines: series.reduce((s, x) => s + x.polylines.filter((p) => p.closed).length, 0),
    ms: Math.round(performance.now() - ts),
    ...(dump ? { data: series.map((s) => ({ value: s.value, polylines: s.polylines.map((p) => ({ closed: p.closed, length: +p.length.toFixed(4), points: p.points2d.map(([u, v]) => [+u.toFixed(4), +v.toFixed(4)]) })) })) } : {}),
  };
}

const ts3 = performance.now();
const sections = args.includes('--no-sections') ? null : analyzeSections(frame, allSlices);
const t3 = performance.now();

const result = {
  source: path.basename(file),
  generatedAt: new Date().toISOString(),
  model: { triangles: soup.index.length / 3, vertices: soup.positions.length / 3, ...soup.info },
  timingsMs: { read: Math.round(t1 - t0), frame: Math.round(t2 - t1), sections: Math.round(t3 - ts3) },
  frame: frameSummary(frame),
  slices,
  ...(sections ? { sections: sections.summary, sectionList: sections.sections } : {}),
};
const json = JSON.stringify(result, null, 1);
if (out) fs.writeFileSync(out, json); else console.log(json);

const h = frame.heights;
console.error(`${result.source}: ${result.model.triangles} triangles · vertical Y ${frame.vertical.gltfYConfirmed ? 'confirmada' : 'NO confirmada'} (${frame.vertical.tiltDeg}°) · parets a ${frame.walls.azimuthDeg}° · unitats ${frame.units.metersConfirmed ? 'm ✓' : '? ' + frame.units.detected}`);
console.error(`  terra ${h.floor} · fals sostre ${h.falseCeiling} · sostre/forjat ${h.ceiling} · ${frame.surfaces.length} superfícies, ${frame.planes.length} plans`);
for (const a of axes) console.error(`  talls ${a}: ${slices[a].count} × ${step} m → ${slices[a].polylines} polilínies (${slices[a].closedPolylines} tancades) en ${slices[a].ms} ms`);
if (sections) console.error(`  seccions (pas 3): ${sections.summary.total} → ${Object.entries(sections.summary.bySubtype).map(([k, n]) => k + ' ' + n).join(', ')} · descartats ${JSON.stringify(sections.summary.skipped)}`);
