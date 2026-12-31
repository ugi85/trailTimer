/**
 * StadionTimer - Offline QR / Barcode Scanner & BIB QR Card Generator
 * Uses native BarcodeDetector (when available) with jsQR fallback for 100% offline support.
 */

const TrailQR = (() => {
  let mediaStream = null;
  let rafId = null;
  let isScanning = false;
  let lastScannedCode = '';
  let lastScanTime = 0;
  let nativeDetector = null;
  let scanCanvas = null;
  let scanCtx = null;

  function playBeep() {
    try {
      if (navigator.vibrate) navigator.vibrate(100);
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1046.5, ctx.currentTime); // C6 beep
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.15);
    } catch (e) {
      // Ignore audio restrictions
    }
  }

  function extractBibFromQr(rawText) {
    if (!rawText) return '';
    let s = String(rawText).trim();
    // Support formats like "S2S-001", "BIB:S2S-001", or URL "?bib=S2S-001"
    if (s.includes('bib=')) {
      try {
        const u = new URL(s);
        const b = u.searchParams.get('bib');
        if (b) return b.trim();
      } catch (e) {}
    }
    s = s.replace(/^BIB\s*[:#\-]?\s*/i, '').trim();
    return s;
  }

  async function handleScannedCode(rawText) {
    const code = extractBibFromQr(rawText);
    if (!code) return;

    const now = Date.now();
    // Prevent accidental double-scan of same BIB within 2.5 seconds
    if (code === lastScannedCode && (now - lastScanTime) < 2500) {
      return;
    }
    lastScannedCode = code;
    lastScanTime = now;

    playBeep();

    const bibInput = document.getElementById('quickBibInput');
    if (bibInput) bibInput.value = code;

    const autoPunchEl = document.getElementById('qrAutoPunchCheckbox');
    const autoPunch = autoPunchEl ? autoPunchEl.checked : true;

    const statusEl = document.getElementById('qrScannerStatus');

    if (!autoPunch) {
      if (typeof showToast === 'function') {
        showToast(`📷 Terbaca: ${code}`, 'success');
      }
      stopScanner();
      if (bibInput) bibInput.focus();
      return;
    }

    // Find participant matching code
    const targets = (typeof resolvePunchTargets === 'function') ? resolvePunchTargets(code) : [];
    if (!targets || targets.length === 0) {
      if (statusEl) {
        statusEl.textContent = `❌ BIB "${code}" tidak ditemukan di daftar peserta.`;
        statusEl.style.color = '#f87171';
      }
      if (typeof showToast === 'function') {
        showToast(`QR "${code}" tidak ditemukan di daftar peserta.`, 'error');
      }
      return;
    }

    const runner = targets[0];
    const isSpecific = (typeof isDeviceStationSpecific === 'function') ? isDeviceStationSpecific() : false;

    try {
      if (isSpecific) {
        const match = resolveCheckpointMatch(state.stationName);
        if (match.isStart) {
          await handleStartRunner(runner.bib);
        } else if (match.isFinish) {
          await handleFinishRunner(runner.bib);
        } else {
          await handlePunchSpecificCheckpoint(runner.bib, state.stationName);
        }
      } else {
        // Mode Pos Utama / Master
        if (runner.status === 'dns') {
          await handleStartRunner(runner.bib);
        } else if (runner.status === 'running') {
          const nextCpIndex = (runner.splits || []).length + 1;
          const totalCps = (state.routeConfig.checkpoints || []).length;
          if (nextCpIndex >= totalCps - 1) {
            await handleFinishRunner(runner.bib);
          } else {
            await handlePunchCheckpoint(runner.bib);
          }
        } else {
          if (typeof showToast === 'function') {
            showToast(`BIB #${runner.bib} (${runner.name}) sudah berstatus ${runner.status}.`, 'info');
          }
        }
      }

      if (statusEl) {
        statusEl.textContent = `✅ Berhasil mencatat #${runner.bib} (${runner.name})! Arahkan ke QR berikutnya...`;
        statusEl.style.color = '#34d399';
      }
    } catch (err) {
      console.error('[TrailQR] Error processing scan:', err);
    }
  }

  async function scanLoop() {
    if (!isScanning) return;
    // Pause decoding while confirmation dialog is open
    const confirmModal = document.getElementById('modalCheckpointConfirm');
    if (confirmModal && confirmModal.classList.contains('active')) {
      rafId = requestAnimationFrame(scanLoop);
      return;
    }
    const video = document.getElementById('qrScannerVideo');
    if (!video || video.readyState !== video.HAVE_ENOUGH_DATA) {
      rafId = requestAnimationFrame(scanLoop);
      return;
    }

    try {
      if (nativeDetector) {
        const barcodes = await nativeDetector.detect(video);
        if (barcodes && barcodes.length > 0 && barcodes[0].rawValue) {
          await handleScannedCode(barcodes[0].rawValue);
        }
      } else if (typeof window.jsQR === 'function') {
        if (!scanCanvas) {
          scanCanvas = document.createElement('canvas');
          scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
        }
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (vw > 0 && vh > 0) {
          // Downscale to max 480px width for fast mobile CPU decoding
          const scale = Math.min(1, 480 / vw);
          scanCanvas.width = Math.floor(vw * scale);
          scanCanvas.height = Math.floor(vh * scale);
          scanCtx.drawImage(video, 0, 0, scanCanvas.width, scanCanvas.height);
          const imgData = scanCtx.getImageData(0, 0, scanCanvas.width, scanCanvas.height);
          const decoded = window.jsQR(imgData.data, imgData.width, imgData.height, {
            inversionAttempts: 'dontInvert'
          });
          if (decoded && decoded.data) {
            await handleScannedCode(decoded.data);
          }
        }
      }
    } catch (e) {
      // Continue scanning
    }

    if (isScanning) {
      rafId = requestAnimationFrame(scanLoop);
    }
  }

  async function openScanner() {
    const statusEl = document.getElementById('qrScannerStatus');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (typeof showToast === 'function') {
        showToast('Browser tidak mendukung akses kamera. Pastikan membuka lewat HTTPS atau localhost.', 'error');
      }
      return;
    }

    lastScannedCode = '';
    lastScanTime = 0;
    if (typeof openModal === 'function') openModal('modalQrScanner');
    if (statusEl) {
      statusEl.textContent = 'Mengaktifkan kamera...';
      statusEl.style.color = 'var(--text-muted)';
    }

    // Initialize native BarcodeDetector if available
    if ('BarcodeDetector' in window && !nativeDetector) {
      try {
        nativeDetector = new window.BarcodeDetector({
          formats: ['qr_code', 'code_128', 'code_39', 'ean_13']
        });
      } catch (e) {
        nativeDetector = null;
      }
    }

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      });

      const video = document.getElementById('qrScannerVideo');
      if (video) {
        video.srcObject = mediaStream;
        await video.play();
      }

      isScanning = true;
      if (statusEl) {
        statusEl.textContent = 'Arahkan kamera ke QR / Barcode BIB peserta...';
        statusEl.style.color = 'var(--text-muted)';
      }
      rafId = requestAnimationFrame(scanLoop);
    } catch (err) {
      console.error('[TrailQR] Camera error:', err);
      if (statusEl) {
        statusEl.textContent = '❌ Gagal mengakses kamera. Izinkan akses kamera di browser.';
        statusEl.style.color = '#f87171';
      }
    }
  }

  function stopScanner() {
    isScanning = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach(t => t.stop());
      mediaStream = null;
    }
    const video = document.getElementById('qrScannerVideo');
    if (video) {
      video.srcObject = null;
    }
    if (typeof closeModal === 'function') closeModal('modalQrScanner');
  }

  function openQrCardsModal() {
    const container = document.getElementById('qrCardsPrintArea');
    if (!container) return;

    const participants = (typeof state !== 'undefined' && Array.isArray(state.participants))
      ? state.participants
      : [];

    if (participants.length === 0) {
      if (typeof showToast === 'function') {
        showToast('Belum ada peserta terdaftar untuk dibuatkan kartu QR.', 'info');
      }
      return;
    }

    if (typeof window.qrcode !== 'function') {
      if (typeof showToast === 'function') {
        showToast('Library QR Generator belum siap.', 'error');
      }
      return;
    }

    container.innerHTML = participants.map(p => {
      const qr = window.qrcode(0, 'M');
      qr.addData(String(p.bib));
      qr.make();
      const svgHtml = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });

      return `
        <div class="qr-bib-card">
          <div class="qr-bib-card-header">STADION TO STADION</div>
          <div class="qr-bib-svg-wrap">${svgHtml}</div>
          <div class="qr-bib-number">${p.bib}</div>
          <div class="qr-bib-name">${p.name || '-'}</div>
          <div class="qr-bib-meta">${p.category || '-'} ${p.team ? '• ' + p.team : ''}</div>
        </div>
      `;
    }).join('');

    if (typeof openModal === 'function') openModal('modalQrCards');
  }

  return {
    openScanner,
    stopScanner,
    openQrCardsModal
  };
})();

window.TrailQR = TrailQR;
