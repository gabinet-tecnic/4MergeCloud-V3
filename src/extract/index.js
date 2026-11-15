// Mòdul d'extracció d'elements a partir d'un GLB d'escaneig LiDAR.
// API pública (fase 1, passos 1–3). Vegeu README.md.

export { meshesToSoup, readGLBSoup, transformSoup, triangleStats } from './geometry.js';
export { buildFrame, estimateAlignment, detectPlanes, assignRoles, groupSurfaces, checkUnits, FRAME_DEFAULTS } from './frame.js';
export { createSlicer, sliceAt, sliceSeries, chainSegments, SLICE_DEFAULTS, PLANE_UV } from './slicer.js';
export { analyzeSections, analyzeSlice, extractContours, SECTION_DEFAULTS } from './sections.js';
export { fitCircleRansac, fitMinAreaRect, convexHull } from './fit2d.js';
export { buildLevelIndex, levelsAt } from './levels.js';

import { buildFrame } from './frame.js';
import { createSlicer } from './slicer.js';

/**
 * Prepara un model per a l'anàlisi: marc de referència + plans dominants + BVH de talls.
 * @param {{positions: Float32Array, index: Uint32Array}} soup  geometria en coordenades del model
 * @param {object} [opts]  opcions de FRAME_DEFAULTS
 */
export function prepareModel(soup, opts = {}) {
  const frame = buildFrame(soup, opts);
  const slicer = createSlicer(frame.aligned);
  return { frame, slicer };
}

/** Resum serialitzable del marc (sense buffers). */
export function frameSummary(frame) {
  return {
    vertical: frame.vertical,
    walls: frame.walls,
    units: frame.units,
    heights: frame.heights,
    alignedBounds: frame.alignedBounds,
    modelToAligned: frame.modelToAligned,
    alignedToModel: frame.alignedToModel,
    surfaces: frame.surfaces,
    planes: frame.planes,
  };
}
