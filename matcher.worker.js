const WORK_SIZE = 80;

function gaussianBlur3x3(mat, w, h) {
  const kernel = [
    1 / 16, 2 / 16, 1 / 16,
    2 / 16, 4 / 16, 2 / 16,
    1 / 16, 2 / 16, 1 / 16
  ];
  const res = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let ky = -1; ky <= 1; ky++) {
        const ny = Math.min(h - 1, Math.max(0, y + ky));
        for (let kx = -1; kx <= 1; kx++) {
          const nx = Math.min(w - 1, Math.max(0, x + kx));
          sum += mat[ny * w + nx] * kernel[(ky + 1) * 3 + (kx + 1)];
        }
      }
      res[y * w + x] = sum;
    }
  }
  return res;
}

function cropAndNormalize(rgba, srcW, srcH) {
  const ink = new Uint8Array(srcW * srcH);
  let minX = srcW;
  let maxX = -1;
  let minY = srcH;
  let maxY = -1;

  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      const i = y * srcW + x;
      const p = i * 4;
      const lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      const isInk = lum < 128 ? 1 : 0;
      ink[i] = isInk;
      if (isInk) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return new Float32Array(WORK_SIZE * WORK_SIZE);
  }

  const boxW = Math.max(1, maxX - minX + 1);
  const boxH = Math.max(1, maxY - minY + 1);
  const pad = 4;
  const inner = WORK_SIZE - pad * 2;
  const ratio = Math.min(inner / boxW, inner / boxH);
  const drawW = Math.max(1, Math.round(boxW * ratio));
  const drawH = Math.max(1, Math.round(boxH * ratio));
  const offsetX = Math.floor((WORK_SIZE - drawW) / 2);
  const offsetY = Math.floor((WORK_SIZE - drawH) / 2);

  const normalized = new Float32Array(WORK_SIZE * WORK_SIZE);
  for (let dy = 0; dy < drawH; dy++) {
    const sy = Math.min(maxY, minY + Math.floor((dy / drawH) * boxH));
    for (let dx = 0; dx < drawW; dx++) {
      const sx = Math.min(maxX, minX + Math.floor((dx / drawW) * boxW));
      normalized[(offsetY + dy) * WORK_SIZE + (offsetX + dx)] = ink[sy * srcW + sx];
    }
  }

  return gaussianBlur3x3(normalized, WORK_SIZE, WORK_SIZE);
}

function sampleBilinear(mat, x, y) {
  if (x < 0 || x >= WORK_SIZE - 1 || y < 0 || y >= WORK_SIZE - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;

  const row0 = y0 * WORK_SIZE;
  const row1 = (y0 + 1) * WORK_SIZE;

  const v00 = mat[row0 + x0];
  const v10 = mat[row0 + x0 + 1];
  const v01 = mat[row1 + x0];
  const v11 = mat[row1 + x0 + 1];

  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

function sumMatrix(mat) {
  let total = 0;
  for (let i = 0; i < mat.length; i++) {
    total += mat[i];
  }
  return total;
}

function evaluatePose(refMat, sigMat, sigEnergy, refEnergy, scalePct, angleDeg, dx, dy) {
  if (sigEnergy <= 1e-6 || refEnergy <= 1e-6) return 0;

  const s = scalePct / 100;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const half = WORK_SIZE / 2;

  let overlap = 0;

  for (let y = 0; y < WORK_SIZE; y++) {
    const py = y - half;
    const rowOffset = y * WORK_SIZE;
    for (let x = 0; x < WORK_SIZE; x++) {
      const sVal = sigMat[rowOffset + x];
      if (sVal < 0.02) continue;

      const px = x - half;
      const rx = (px * cos - py * sin) * s + half + dx;
      const ry = (px * sin + py * cos) * s + half + dy;

      const rVal = sampleBilinear(refMat, rx, ry);
      overlap += sVal < rVal ? sVal : rVal;
    }
  }

  const dice = (2 * overlap) / (sigEnergy + refEnergy);
  return Math.min(100, Math.max(0, dice * 100));
}

self.onmessage = (event) => {
  const { size, refBuffer, signatures, thresholdPercent } = event.data;
  const refRgba = new Uint8ClampedArray(refBuffer);
  const refMat = cropAndNormalize(refRgba, size, size);
  const refEnergy = sumMatrix(refMat);

  const scales = [];
  for (let sc = 80; sc <= 120; sc++) scales.push(sc); // 41 ölçek

  const angles = [];
  for (let a = -30; a <= 30; a++) angles.push(a); // 61 açı

  const shifts = [];
  for (let dy = -12; dy <= 12; dy++) {
    for (let dx = -12; dx <= 12; dx++) {
      shifts.push([dx, dy]); // 25 x 25 = 625 kaydırma
    }
  }

  const perSigPoses = scales.length * angles.length * shifts.length; // 1.563.125
  const totalPosesAll = signatures.length * perSigPoses;
  let testedTotal = 0;

  const results = [];
  let overallMaxPercent = 0;

  for (let sIdx = 0; sIdx < signatures.length; sIdx++) {
    const sig = signatures[sIdx];
    const sigRgba = new Uint8ClampedArray(sig.buffer);
    const sigMat = cropAndNormalize(sigRgba, sig.width, sig.height);
    const sigEnergy = sumMatrix(sigMat);

    let bestPercent = 0;
    let bestScale = 100;
    let bestAngle = 0;
    let bestDx = 0;
    let bestDy = 0;

    for (let i = 0; i < scales.length; i++) {
      const scale = scales[i];
      for (let j = 0; j < angles.length; j++) {
        const angle = angles[j];
        for (let k = 0; k < shifts.length; k++) {
          const [dx, dy] = shifts[k];
          const score = evaluatePose(refMat, sigMat, sigEnergy, refEnergy, scale, angle, dx, dy);
          testedTotal += 1;

          if (score > bestPercent) {
            bestPercent = score;
            bestScale = scale;
            bestAngle = angle;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }

      self.postMessage({
        type: 'progress',
        sigIndex: sIdx + 1,
        totalSigs: signatures.length,
        scale,
        testedTotal,
        percent: (testedTotal / totalPosesAll) * 100
      });
    }

    if (bestPercent > overallMaxPercent) {
      overallMaxPercent = bestPercent;
    }

    results.push({
      index: sig.index,
      bestPercent,
      bestScale,
      bestAngle,
      bestDx,
      bestDy
    });
  }

  const verified = results.some((r) => r.bestPercent >= thresholdPercent);

  self.postMessage({
    type: 'done',
    verified,
    overallMaxPercent,
    results
  });
};