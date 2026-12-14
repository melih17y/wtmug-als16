if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.error('Service Worker kaydı başarısız:', err);
    });
  });
}

const MAX_UNDO = 20;
const SIZE = 320;

const state = {
  signatureCount: 5,
  thresholdPercent: 85,
  rawSourceCanvas: null,
  panX: 0,
  panY: 0,
  zoom: 1,
  bwThreshold: 165,
  eraserSize: 18,
  undoStack: [],
  currentSignIndex: 0,
  collectedSignatures: [] // { index, dataUrl, width, height, buffer }
};

const stages = [
  document.getElementById('stage-1'),
  document.getElementById('stage-2'),
  document.getElementById('stage-3'),
  document.getElementById('stage-4')
];
const stepButtons = [...document.querySelectorAll('.stepper .step-item')];

function updateSetupBadge() {
  const badge = document.getElementById('setup-summary-badge');
  if (badge) {
    badge.textContent = `${state.signatureCount} İmza • %${state.thresholdPercent} Eşik`;
  }
}

function goToStage(index) {
  if (index !== 1) stopCamera();
  stages.forEach((sec, i) => sec.classList.toggle('active', i === index));
  stepButtons.forEach((btn, i) => {
    btn.classList.toggle('active', i === index);
    btn.classList.toggle('done', i < index);
  });
}

stepButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = Number(btn.dataset.step);
    if (target === 3 && state.collectedSignatures.length === 0) return;
    if (target === 2 && !state.rawSourceCanvas) return;
    goToStage(target);
  });
});

// --- AŞAMA 1: KONTROLÖR AYARLARI ---
document.querySelectorAll('#sig-count-group button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#sig-count-group button').forEach((b) => b.classList.remove('selected'));
    btn.classList.add('selected');
    state.signatureCount = Number(btn.dataset.count);
    updateSetupBadge();
  });
});

const thresholdSlider = document.getElementById('threshold-slider');
const thresholdValue = document.getElementById('threshold-value');
thresholdSlider.addEventListener('input', () => {
  state.thresholdPercent = Number(thresholdSlider.value);
  thresholdValue.textContent = `%${state.thresholdPercent}`;
  updateSetupBadge();
});

document.getElementById('to-stage-2').addEventListener('click', () => goToStage(1));

// --- AŞAMA 2: EVRAK İMZASI YÜKLEME VE TEMİZLEME ---
const cropCanvas = document.getElementById('crop-canvas');
const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });
const cleanCanvas = document.getElementById('clean-canvas');
const cleanCtx = cleanCanvas.getContext('2d', { willReadFrequently: true });
const cleanCircleWrap = document.getElementById('clean-circle-wrap');
const eraserCursor = document.getElementById('eraser-cursor');

function drawCircularClip(ctx, drawCallback) {
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.beginPath();
  ctx.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 2, 0, Math.PI * 2);
  ctx.clip();
  drawCallback();
  ctx.restore();
}

function createSampleReferenceSignature() {
  const c = document.createElement('canvas');
  c.width = SIZE;
  c.height = SIZE;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, SIZE, SIZE);

  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 4.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(75, 185);
  ctx.bezierCurveTo(105, 95, 130, 95, 135, 185);
  ctx.bezierCurveTo(140, 145, 175, 135, 195, 175);
  ctx.bezierCurveTo(215, 120, 240, 140, 255, 175);
  ctx.stroke();

  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(70, 205);
  ctx.lineTo(255, 198);
  ctx.stroke();

  state.rawSourceCanvas = c;
  state.panX = 0;
  state.panY = 0;
  state.zoom = 1;
  renderCropViewport();
  applyBinaryThreshold();
}

function renderCropViewport() {
  drawCircularClip(cropCtx, () => {
    if (!state.rawSourceCanvas) return;
    const sw = state.rawSourceCanvas.width * state.zoom;
    const sh = state.rawSourceCanvas.height * state.zoom;
    const dx = SIZE / 2 - sw / 2 + state.panX;
    const dy = SIZE / 2 - sh / 2 + state.panY;
    cropCtx.drawImage(state.rawSourceCanvas, dx, dy, sw, sh);
  });
}

function loadImageToSource(img) {
  const c = document.createElement('canvas');
  c.width = SIZE;
  c.height = SIZE;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, SIZE, SIZE);

  const scale = Math.max(SIZE / img.width, SIZE / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  ctx.drawImage(img, (SIZE - w) / 2, (SIZE - h) / 2, w, h);

  state.rawSourceCanvas = c;
  state.panX = 0;
  state.panY = 0;
  state.zoom = 1;
  document.getElementById('zoom-slider').value = '1';
  document.getElementById('zoom-value').textContent = '1.00x';

  document.getElementById('crop-phase').classList.remove('hidden');
  document.getElementById('clean-phase').classList.add('hidden');
  renderCropViewport();
}

createSampleReferenceSignature();

document.getElementById('file-input').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => loadImageToSource(img);
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
  e.target.value = '';
});

// Arka Kamera
let cameraStream = null;
const cameraModal = document.getElementById('camera-modal');
const cameraVideo = document.getElementById('camera-video');

document.getElementById('btn-camera').addEventListener('click', async () => {
  if (!navigator.mediaDevices?.getUserMedia) {
    alert('Bu tarayıcıda kamera API desteklenmiyor.');
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    });
    cameraVideo.srcObject = cameraStream;
    cameraModal.classList.remove('hidden');
  } catch (err) {
    alert(`Kamera açılamadı: ${err.message}`);
  }
});

function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }
  cameraModal.classList.add('hidden');
}

document.getElementById('btn-close-camera').addEventListener('click', stopCamera);

document.getElementById('btn-capture').addEventListener('click', () => {
  const temp = document.createElement('canvas');
  temp.width = SIZE;
  temp.height = SIZE;
  const tctx = temp.getContext('2d');
  const vw = cameraVideo.videoWidth || SIZE;
  const vh = cameraVideo.videoHeight || SIZE;
  const side = Math.min(vw, vh);
  const sx = (vw - side) / 2;
  const sy = (vh - side) / 2;
  tctx.drawImage(cameraVideo, sx, sy, side, side, 0, 0, SIZE, SIZE);

  const img = new Image();
  img.onload = () => {
    loadImageToSource(img);
    stopCamera();
  };
  img.src = temp.toDataURL('image/png');
});

// Dairesel Çerçevede Kaydırma ve Yakınlaştırma
let draggingPan = false;
let lastPanPt = null;

cropCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  draggingPan = true;
  lastPanPt = { x: e.clientX, y: e.clientY };
  cropCanvas.setPointerCapture(e.pointerId);
});

cropCanvas.addEventListener('pointermove', (e) => {
  if (!draggingPan || !lastPanPt) return;
  state.panX += e.clientX - lastPanPt.x;
  state.panY += e.clientY - lastPanPt.y;
  lastPanPt = { x: e.clientX, y: e.clientY };
  renderCropViewport();
});

cropCanvas.addEventListener('pointerup', () => {
  draggingPan = false;
  lastPanPt = null;
});

document.getElementById('zoom-slider').addEventListener('input', (e) => {
  state.zoom = Number(e.target.value);
  document.getElementById('zoom-value').textContent = `${state.zoom.toFixed(2)}x`;
  renderCropViewport();
});

// İkili (Siyah-Beyaz) Eşikleme
function applyBinaryThreshold() {
  renderCropViewport();
  const imgData = cropCtx.getImageData(0, 0, SIZE, SIZE);
  const data = imgData.data;
  const thresh = state.bwThreshold;
  const radius = SIZE / 2 - 2;

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const idx = (y * SIZE + x) * 4;
      const dist = Math.hypot(x - SIZE / 2, y - SIZE / 2);
      if (dist > radius) {
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = 255;
        continue;
      }
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      const val = lum < thresh ? 0 : 255;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }

  cleanCtx.putImageData(imgData, 0, 0);
  state.undoStack = [];
  updateUndoUI();
}

document.getElementById('btn-apply-threshold').addEventListener('click', () => {
  document.getElementById('crop-phase').classList.add('hidden');
  document.getElementById('clean-phase').classList.remove('hidden');
  applyBinaryThreshold();
});

document.getElementById('btn-reframe').addEventListener('click', () => {
  eraserCursor.classList.add('hidden');
  document.getElementById('clean-phase').classList.add('hidden');
  document.getElementById('crop-phase').classList.remove('hidden');
  renderCropViewport();
});

document.getElementById('bw-threshold-slider').addEventListener('input', (e) => {
  state.bwThreshold = Number(e.target.value);
  document.getElementById('bw-threshold-value').textContent = String(state.bwThreshold);
  applyBinaryThreshold();
});

const eraserSlider = document.getElementById('eraser-size-slider');
eraserSlider.addEventListener('input', (e) => {
  state.eraserSize = Number(e.target.value);
  document.getElementById('eraser-size-value').textContent = `${state.eraserSize} px`;
  updateEraserCursorSize();
});

function updateEraserCursorSize() {
  const rect = cleanCanvas.getBoundingClientRect();
  const displayRatio = rect.width ? rect.width / SIZE : 1;
  const pxSize = Math.max(8, state.eraserSize * displayRatio);
  eraserCursor.style.width = `${pxSize}px`;
  eraserCursor.style.height = `${pxSize}px`;
}

function pushUndoSnapshot() {
  const snap = cleanCtx.getImageData(0, 0, SIZE, SIZE);
  state.undoStack.push(snap);
  if (state.undoStack.length > MAX_UNDO) {
    state.undoStack.shift();
  }
  updateUndoUI();
}

function updateUndoUI() {
  document.getElementById('undo-count').textContent = String(state.undoStack.length);
  document.getElementById('btn-undo').disabled = state.undoStack.length === 0;
}

document.getElementById('btn-undo').addEventListener('click', () => {
  const previous = state.undoStack.pop();
  if (previous) {
    cleanCtx.putImageData(previous, 0, 0);
    updateUndoUI();
  }
});

function getCanvasCoords(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((clientX - rect.left) / rect.width) * canvas.width,
    y: ((clientY - rect.top) / rect.height) * canvas.height
  };
}

function eraseAt(x, y) {
  cleanCtx.save();
  cleanCtx.beginPath();
  cleanCtx.arc(x, y, state.eraserSize / 2, 0, Math.PI * 2);
  cleanCtx.fillStyle = '#ffffff';
  cleanCtx.fill();
  cleanCtx.restore();
}

let erasing = false;

cleanCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  pushUndoSnapshot();
  erasing = true;
  cleanCanvas.setPointerCapture(e.pointerId);
  const pt = getCanvasCoords(cleanCanvas, e.clientX, e.clientY);
  eraseAt(pt.x, pt.y);
});

cleanCanvas.addEventListener('pointermove', (e) => {
  const wrapRect = cleanCircleWrap.getBoundingClientRect();
  updateEraserCursorSize();
  eraserCursor.classList.remove('hidden');
  eraserCursor.style.left = `${e.clientX - wrapRect.left}px`;
  eraserCursor.style.top = `${e.clientY - wrapRect.top}px`;

  if (!erasing) return;
  e.preventDefault();
  const pt = getCanvasCoords(cleanCanvas, e.clientX, e.clientY);
  eraseAt(pt.x, pt.y);
});

cleanCanvas.addEventListener('pointerup', () => {
  erasing = false;
});

cleanCanvas.addEventListener('pointerleave', () => {
  if (!erasing) eraserCursor.classList.add('hidden');
});

document.getElementById('to-stage-3').addEventListener('click', () => {
  eraserCursor.classList.add('hidden');
  state.currentSignIndex = 0;
  state.collectedSignatures = [];
  prepareSignerStep();
  goToStage(2);
});

// --- AŞAMA 3: ARDIŞIK DOKUNMATİK İMZA ALMA ---
const signCanvas = document.getElementById('sign-canvas');
const signCtx = signCanvas.getContext('2d', { willReadFrequently: true });
const signerDots = document.getElementById('signer-dots');

function renderSignerDots() {
  signerDots.innerHTML = '';
  for (let i = 0; i < state.signatureCount; i++) {
    const dot = document.createElement('span');
    dot.className = 'dot';
    if (i < state.currentSignIndex) dot.classList.add('completed');
    else if (i === state.currentSignIndex) dot.classList.add('current');
    signerDots.appendChild(dot);
  }
}

function resetSignCanvas() {
  drawCircularClip(signCtx, () => {
    signCtx.fillStyle = '#ffffff';
    signCtx.fillRect(0, 0, SIZE, SIZE);
  });
}

function prepareSignerStep() {
  resetSignCanvas();
  const current = state.currentSignIndex + 1;
  const total = state.signatureCount;
  document.getElementById('signer-progress-title').textContent = `İmza ${current} / ${total}`;
  renderSignerDots();
  const nextBtn = document.getElementById('btn-next-sig');
  nextBtn.textContent = current === total ? 'Analize Geç' : 'Sonraki İmza';
}

let signing = false;
let lastSignPt = null;

signCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  signing = true;
  signCanvas.setPointerCapture(e.pointerId);
  lastSignPt = getCanvasCoords(signCanvas, e.clientX, e.clientY);
});

signCanvas.addEventListener('pointermove', (e) => {
  if (!signing || !lastSignPt) return;
  e.preventDefault();
  const pt = getCanvasCoords(signCanvas, e.clientX, e.clientY);
  signCtx.save();
  signCtx.beginPath();
  signCtx.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 2, 0, Math.PI * 2);
  signCtx.clip();
  signCtx.strokeStyle = '#000000';
  signCtx.lineWidth = 4;
  signCtx.lineCap = 'round';
  signCtx.lineJoin = 'round';
  signCtx.beginPath();
  signCtx.moveTo(lastSignPt.x, lastSignPt.y);
  signCtx.lineTo(pt.x, pt.y);
  signCtx.stroke();
  signCtx.restore();
  lastSignPt = pt;
});

signCanvas.addEventListener('pointerup', () => {
  signing = false;
  lastSignPt = null;
});

document.getElementById('btn-clear-sig').addEventListener('click', resetSignCanvas);

document.getElementById('btn-next-sig').addEventListener('click', () => {
  const imgData = signCtx.getImageData(0, 0, SIZE, SIZE);
  const copy = new Uint8ClampedArray(imgData.data);
  const dataUrl = signCanvas.toDataURL('image/png');

  state.collectedSignatures.push({
    index: state.currentSignIndex + 1,
    dataUrl,
    width: SIZE,
    height: SIZE,
    buffer: copy.buffer
  });

  if (state.currentSignIndex < state.signatureCount - 1) {
    state.currentSignIndex += 1;
    prepareSignerStep();
  } else {
    startWorkerAnalysis();
  }
});

// --- AŞAMA 4: WEB WORKER KARŞILAŞTIRMA MOTORU VE SONUÇLAR ---
function startWorkerAnalysis() {
  goToStage(3);
  document.getElementById('worker-progress-box').classList.remove('hidden');
  document.getElementById('result-box').classList.add('hidden');
  document.getElementById('worker-bar').style.width = '0%';
  document.getElementById('worker-percent-label').textContent = '%0.0';
  document.getElementById('tel-tested').textContent = '0';

  const refData = new Uint8ClampedArray(cleanCtx.getImageData(0, 0, SIZE, SIZE).data);
  const worker = new Worker('./matcher.worker.js');

  const sigPayloads = state.collectedSignatures.map((s) => ({
    index: s.index,
    width: s.width,
    height: s.height,
    buffer: s.buffer.slice(0)
  }));

  worker.postMessage(
    {
      size: SIZE,
      refBuffer: refData.buffer,
      signatures: sigPayloads,
      thresholdPercent: state.thresholdPercent
    },
    [refData.buffer, ...sigPayloads.map((s) => s.buffer)]
  );

  worker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === 'progress') {
      const pct = Math.min(100, Math.max(0, msg.percent));
      document.getElementById('worker-bar').style.width = `${pct.toFixed(1)}%`;
      document.getElementById('worker-percent-label').textContent = `%${pct.toFixed(1)}`;
      document.getElementById('worker-status').textContent =
        `İmza ${msg.sigIndex} / ${msg.totalSigs} karşılaştırılıyor...`;
      document.getElementById('tel-sig').textContent = `${msg.sigIndex} / ${msg.totalSigs}`;
      document.getElementById('tel-scale').textContent = `%${msg.scale}`;
      document.getElementById('tel-tested').textContent = msg.testedTotal.toLocaleString('tr-TR');
    } else if (msg.type === 'done') {
      worker.terminate();
      renderResults(msg);
    }
  };
}

function renderResults(payload) {
  document.getElementById('worker-progress-box').classList.add('hidden');
  const resultBox = document.getElementById('result-box');
  resultBox.classList.remove('hidden');

  const banner = document.getElementById('decision-banner');
  banner.className = `decision-banner ${payload.verified ? 'verified' : 'rejected'}`;
  banner.textContent = payload.verified
    ? 'İMZA SAHİBİ DOĞRULANDI.'
    : 'İMZA SAHİBİ DOĞRULANMADI.';

  document.getElementById('max-score-summary').textContent =
    `Genel Maksimum Benzerlik: %${payload.overallMaxPercent.toFixed(2)} • Belirlenen Eşik: %${state.thresholdPercent}`;

  const grid = document.getElementById('results-grid');
  grid.innerHTML = '';

  const refUrl = cleanCanvas.toDataURL('image/png');

  payload.results.forEach((res, idx) => {
    const passed = res.bestPercent >= state.thresholdPercent;
    const card = document.createElement('div');
    card.className = `result-card ${passed ? 'pass' : ''}`;

    const circleWrap = document.createElement('div');
    circleWrap.className = 'result-circle';

    const outCanvas = document.createElement('canvas');
    outCanvas.width = 160;
    outCanvas.height = 160;
    const octx = outCanvas.getContext('2d');

    const refImg = new Image();
    const sigImg = new Image();

    refImg.onload = () => {
      octx.save();
      octx.beginPath();
      octx.arc(80, 80, 78, 0, Math.PI * 2);
      octx.clip();
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, 160, 160);
      octx.drawImage(refImg, 0, 0, 160, 160);

      sigImg.onload = () => {
        const displayScale = 160 / SIZE;
        octx.save();
        octx.translate(80 + res.bestDx * displayScale, 80 + res.bestDy * displayScale);
        octx.rotate((res.bestAngle * Math.PI) / 180);
        octx.scale(res.bestScale / 100, res.bestScale / 100);
        octx.globalAlpha = 0.6;
        octx.drawImage(sigImg, -80, -80, 160, 160);
        octx.restore();
        octx.restore();
      };
      sigImg.src = state.collectedSignatures[idx].dataUrl;
    };
    refImg.src = refUrl;

    circleWrap.appendChild(outCanvas);
    card.appendChild(circleWrap);

    const scoreEl = document.createElement('div');
    scoreEl.className = 'result-score';
    scoreEl.style.color = passed ? '#86efac' : '#f8fafc';
    scoreEl.textContent = `İmza #${res.index} — %${res.bestPercent.toFixed(2)}`;

    const paramsEl = document.createElement('div');
    paramsEl.className = 'result-params';
    paramsEl.textContent =
      `Ölçek: %${res.bestScale} • Açı: ${res.bestAngle}° • Kayma: (${res.bestDx}, ${res.bestDy}) px`;

    card.appendChild(scoreEl);
    card.appendChild(paramsEl);
    grid.appendChild(card);
  });
}

document.getElementById('btn-restart').addEventListener('click', () => {
  goToStage(0);
});