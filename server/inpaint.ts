/**
 * Texture-Matched Exemplar Patch Inpainting for Watermark Removal
 *
 * Reconstructs masked regions using concentric exemplar patch matching sampled from
 * the surrounding clean background collar, with fast collar-delta offset reuse so
 * static and moving watermarks run smoothly while matching background grain & edges.
 */

export interface BoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface InpaintState {
  prevPatchCenters: Int16Array | null;
  prevCandOffsets: Int16Array | null;
  prevCollarMean: number;
  lastBoxKey: string;
  frameCounter: number;
}

export function createInpaintState(): InpaintState {
  return {
    prevPatchCenters: null,
    prevCandOffsets: null,
    prevCollarMean: -1,
    lastBoxKey: '',
    frameCounter: 0,
  };
}

export function inpaintRegionInRgbFrame(
  frame: Uint8Array,
  frameW: number,
  frameH: number,
  box: BoxRect,
  state?: InpaintState
): void {
  const bx = Math.max(2, Math.min(frameW - 6, Math.round(box.x)));
  const by = Math.max(2, Math.min(frameH - 6, Math.round(box.y)));
  const bw = Math.max(4, Math.min(frameW - bx - 2, Math.round(box.w)));
  const bh = Math.max(4, Math.min(frameH - by - 2, Math.round(box.h)));

  const collar = 24;
  const rx0 = Math.max(0, bx - collar);
  const ry0 = Math.max(0, by - collar);
  const rx1 = Math.min(frameW, bx + bw + collar);
  const ry1 = Math.min(frameH, by + bh + collar);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const lx0 = bx - rx0;
  const ly0 = by - ry0;
  const lx1 = lx0 + bw;
  const ly1 = ly0 + bh;

  const roiSize = rw * rh;
  const roi = new Uint8Array(roiSize * 3);
  const mask = new Uint8Array(roiSize);

  let collarSampleSum = 0;
  let collarSampleCount = 0;

  for (let y = 0; y < rh; y++) {
    const srcRow = ((ry0 + y) * frameW + rx0) * 3;
    const dstRow = y * rw * 3;
    roi.set(frame.subarray(srcRow, srcRow + rw * 3), dstRow);

    const inBoxY = y >= ly0 && y < ly1;
    for (let x = 0; x < rw; x++) {
      const isClean = !(inBoxY && x >= lx0 && x < lx1);
      mask[y * rw + x] = isClean ? 1 : 0;
      if (isClean && (x & 3) === 0 && (y & 3) === 0) {
        const idx = dstRow + x * 3;
        collarSampleSum += roi[idx] + roi[idx + 1] + roi[idx + 2];
        collarSampleCount++;
      }
    }
  }

  const origRoi = new Uint8Array(roi);
  const collarMean = collarSampleCount > 0 ? collarSampleSum / (collarSampleCount * 3) : 0;
  const boxKey = `${bx}_${by}_${bw}_${bh}`;
  const halfP = 3; // 7x7 patch

  // Fast path: if box hasn't moved and collar luminance/texture is stable,
  // re-copy live background pixels using previously matched patch offsets (updates grain/lighting at 0.5ms/frame)
  if (
    state &&
    state.lastBoxKey === boxKey &&
    state.prevPatchCenters &&
    state.prevCandOffsets &&
    state.frameCounter % 10 !== 0 &&
    Math.abs(collarMean - state.prevCollarMean) < 4.5
  ) {
    state.frameCounter++;
    const centers = state.prevPatchCenters;
    const cands = state.prevCandOffsets;
    for (let i = 0; i < centers.length; i += 2) {
      const px = centers[i];
      const py = centers[i + 1];
      const cx = cands[i];
      const cy = cands[i + 1];

      for (let dy = -halfP; dy <= halfP; dy++) {
        const ty = py + dy;
        const sy = cy + dy;
        if (ty < ly0 || ty >= ly1 || sy < 0 || sy >= rh) continue;
        for (let dx = -halfP; dx <= halfP; dx++) {
          const tx = px + dx;
          const sx = cx + dx;
          if (tx < lx0 || tx >= lx1 || sx < 0 || sx >= rw) continue;
          const tM = ty * rw + tx;
          const tIdx = tM * 3;
          const sIdx = (sy * rw + sx) * 3;
          if (mask[tM] === 0) {
            roi[tIdx] = roi[sIdx];
            roi[tIdx + 1] = roi[sIdx + 1];
            roi[tIdx + 2] = roi[sIdx + 2];
            mask[tM] = 1;
          } else {
            roi[tIdx] = (roi[tIdx] * 3 + roi[sIdx]) >> 2;
            roi[tIdx + 1] = (roi[tIdx + 1] * 3 + roi[sIdx + 1]) >> 2;
            roi[tIdx + 2] = (roi[tIdx + 2] * 3 + roi[sIdx + 2]) >> 2;
          }
        }
      }
    }
  } else {
    // Full exemplar patch search in clean background collar
    const candStride = Math.max(4, Math.floor(Math.min(rw, rh) / 20));
    const candX: number[] = [];
    const candY: number[] = [];
    const candR: number[] = [];
    const candG: number[] = [];
    const candB: number[] = [];

    for (let cy = halfP; cy < rh - halfP; cy += candStride) {
      for (let cx = halfP; cx < rw - halfP; cx += candStride) {
        if (
          cx + halfP >= lx0 &&
          cx - halfP < lx1 &&
          cy + halfP >= ly0 &&
          cy - halfP < ly1
        ) {
          continue;
        }
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        for (let dy = -halfP; dy <= halfP; dy += 2) {
          for (let dx = -halfP; dx <= halfP; dx += 2) {
            const idx = ((cy + dy) * rw + (cx + dx)) * 3;
            sumR += roi[idx];
            sumG += roi[idx + 1];
            sumB += roi[idx + 2];
          }
        }
        candX.push(cx);
        candY.push(cy);
        candR.push(sumR >> 4);
        candG.push(sumG >> 4);
        candB.push(sumB >> 4);
      }
    }

    const numCands = candX.length;
    if (numCands === 0) {
      for (let y = ly0; y < ly1; y++) {
        const ty = (y - ly0 + 0.5) / bh;
        for (let x = lx0; x < lx1; x++) {
          const tx = (x - lx0 + 0.5) / bw;
          const leftP = (y * rw + Math.max(0, lx0 - 1)) * 3;
          const rightP = (y * rw + Math.min(rw - 1, lx1)) * 3;
          const topP = (Math.max(0, ly0 - 1) * rw + x) * 3;
          const botP = (Math.min(rh - 1, ly1) * rw + x) * 3;
          const dst = (y * rw + x) * 3;
          for (let c = 0; c < 3; c++) {
            const hVal = roi[leftP + c] * (1 - tx) + roi[rightP + c] * tx;
            const vVal = roi[topP + c] * (1 - ty) + roi[botP + c] * ty;
            roi[dst + c] = Math.round((hVal + vVal) * 0.5);
          }
        }
      }
    } else {
      const step = 4;
      const maxRings = Math.ceil(Math.min(bw, bh) / 2 / step) + 2;
      const recCenters: number[] = [];
      const recCands: number[] = [];

      const processPatchAt = (px: number, py: number) => {
        let kR = 0;
        let kG = 0;
        let kB = 0;
        let knownCount = 0;
        for (let dy = -halfP; dy <= halfP; dy++) {
          const yy = py + dy;
          if (yy < 0 || yy >= rh) continue;
          for (let dx = -halfP; dx <= halfP; dx++) {
            const xx = px + dx;
            if (xx < 0 || xx >= rw) continue;
            const mIdx = yy * rw + xx;
            if (mask[mIdx] === 1) {
              const pIdx = mIdx * 3;
              kR += roi[pIdx];
              kG += roi[pIdx + 1];
              kB += roi[pIdx + 2];
              knownCount++;
            }
          }
        }

        if (knownCount === 0) return;
        const meanR = kR / knownCount;
        const meanG = kG / knownCount;
        const meanB = kB / knownCount;

        let bestCand = -1;
        let bestScore = Number.MAX_SAFE_INTEGER;
        let fallbackCand = 0;
        let minColorDiff = Number.MAX_SAFE_INTEGER;

        for (let ci = 0; ci < numCands; ci++) {
          const colorDiff =
            Math.abs(candR[ci] - meanR) +
            Math.abs(candG[ci] - meanG) +
            Math.abs(candB[ci] - meanB);
          if (colorDiff < minColorDiff) {
            minColorDiff = colorDiff;
            fallbackCand = ci;
          }
          if (colorDiff > 90) continue;

          const cx = candX[ci];
          const cy = candY[ci];
          let sad = 0;

          for (let dy = -halfP; dy <= halfP; dy++) {
            const ty = py + dy;
            const sy = cy + dy;
            if (ty < 0 || ty >= rh || sy < 0 || sy >= rh) continue;
            for (let dx = -halfP; dx <= halfP; dx++) {
              const tx = px + dx;
              const sx = cx + dx;
              if (tx < 0 || tx >= rw || sx < 0 || sx >= rw) continue;
              const tM = ty * rw + tx;
              if (mask[tM] === 1) {
                const tIdx = tM * 3;
                const sIdx = (sy * rw + sx) * 3;
                sad +=
                  Math.abs(roi[tIdx] - roi[sIdx]) +
                  Math.abs(roi[tIdx + 1] - roi[sIdx + 1]) +
                  Math.abs(roi[tIdx + 2] - roi[sIdx + 2]);
              }
            }
          }

          if (sad < bestScore) {
            bestScore = sad;
            bestCand = ci;
          }
        }

        if (bestCand < 0) bestCand = fallbackCand;
        const bestCx = candX[bestCand];
        const bestCy = candY[bestCand];
        recCenters.push(px, py);
        recCands.push(bestCx, bestCy);

        for (let dy = -halfP; dy <= halfP; dy++) {
          const ty = py + dy;
          const sy = bestCy + dy;
          if (ty < ly0 || ty >= ly1 || sy < 0 || sy >= rh) continue;
          for (let dx = -halfP; dx <= halfP; dx++) {
            const tx = px + dx;
            const sx = bestCx + dx;
            if (tx < lx0 || tx >= lx1 || sx < 0 || sx >= rw) continue;
            const tM = ty * rw + tx;
            const tIdx = tM * 3;
            const sIdx = (sy * rw + sx) * 3;
            if (mask[tM] === 0) {
              roi[tIdx] = roi[sIdx];
              roi[tIdx + 1] = roi[sIdx + 1];
              roi[tIdx + 2] = roi[sIdx + 2];
              mask[tM] = 1;
            } else {
              roi[tIdx] = (roi[tIdx] * 3 + roi[sIdx]) >> 2;
              roi[tIdx + 1] = (roi[tIdx + 1] * 3 + roi[sIdx + 1]) >> 2;
              roi[tIdx + 2] = (roi[tIdx + 2] * 3 + roi[sIdx + 2]) >> 2;
            }
          }
        }
      };

      for (let ring = 0; ring < maxRings; ring++) {
        const xStart = lx0 + ring * step;
        const xEnd = lx1 - 1 - ring * step;
        const yStart = ly0 + ring * step;
        const yEnd = ly1 - 1 - ring * step;
        if (xStart > xEnd || yStart > yEnd) break;

        for (let px = xStart; px <= xEnd; px += step) {
          processPatchAt(px, yStart);
          if (yEnd > yStart) processPatchAt(px, yEnd);
        }
        for (let py = yStart + step; py < yEnd; py += step) {
          processPatchAt(xStart, py);
          if (xEnd > xStart) processPatchAt(xEnd, py);
        }
      }

      if (state) {
        state.lastBoxKey = boxKey;
        state.prevPatchCenters = Int16Array.from(recCenters);
        state.prevCandOffsets = Int16Array.from(recCands);
        state.prevCollarMean = collarMean;
        state.frameCounter = 1;
      }
    }
  }

  // Fill any single straggler pixel
  for (let y = ly0; y < ly1; y++) {
    for (let x = lx0; x < lx1; x++) {
      if (mask[y * rw + x] === 0) {
        const src = (Math.max(0, y - 1) * rw + x) * 3;
        const dst = (y * rw + x) * 3;
        roi[dst] = roi[src];
        roi[dst + 1] = roi[src + 1];
        roi[dst + 2] = roi[src + 2];
        mask[y * rw + x] = 1;
      }
    }
  }

  // Feather 3px perimeter edge against original video pixels
  const feather = 3;
  for (let y = ly0; y < ly1; y++) {
    const distY = Math.min(y - ly0, ly1 - 1 - y);
    for (let x = lx0; x < lx1; x++) {
      const distX = Math.min(x - lx0, lx1 - 1 - x);
      const edgeDist = Math.min(distX, distY);
      if (edgeDist < feather) {
        const alpha = (edgeDist + 1) / (feather + 1);
        const idx = (y * rw + x) * 3;
        roi[idx] = Math.round(origRoi[idx] * (1 - alpha) + roi[idx] * alpha);
        roi[idx + 1] = Math.round(origRoi[idx + 1] * (1 - alpha) + roi[idx + 1] * alpha);
        roi[idx + 2] = Math.round(origRoi[idx + 2] * (1 - alpha) + roi[idx + 2] * alpha);
      }
    }
  }

  for (let y = ly0; y < ly1; y++) {
    const srcRow = (y * rw + lx0) * 3;
    const dstRow = ((ry0 + y) * frameW + rx0 + lx0) * 3;
    frame.set(roi.subarray(srcRow, srcRow + bw * 3), dstRow);
  }
}
