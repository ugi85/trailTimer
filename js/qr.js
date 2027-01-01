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
    const isPickup = (typeof isBibPickupMode === 'function') ? isBibPickupMode() : false;
    const isSpecific = (typeof isDeviceStationSpecific === 'function') ? isDeviceStationSpecific() : false;

    try {
      if (isPickup) {
        const ok = await handleBibPickup(runner.bib);
        if (statusEl) {
          statusEl.textContent = ok
            ? `🎒 BIB #${runner.bib} (${runner.name}) tercatat diambil! Scan peserta berikutnya...`
            : `ℹ️ BIB #${runner.bib} (${runner.name}) sudah pernah diambil sebelumnya.`;
          statusEl.style.color = ok ? '#34d399' : '#fbbf24';
        }
        return;
      }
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

  function findParticipant(bib) {
    const participants = (typeof state !== 'undefined' && Array.isArray(state.participants))
      ? state.participants
      : [];
    return participants.find(p => String(p.bib) === String(bib));
  }

  function renderCardToCanvas(p) {
    const width = 420;
    const height = 520;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');

    // White card background with subtle border
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, width - 4, height - 4);

    // Header banner
    ctx.fillStyle = '#0f766e';
    ctx.fillRect(0, 0, width, 56);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('STADION TO STADION', width / 2, 36);

    // Generate QR matrix
    const qr = window.qrcode(0, 'M');
    qr.addData(String(p.bib));
    qr.make();
    const count = qr.getModuleCount();
    const qrSize = 240;
    const cellSize = qrSize / count;
    const qrX = (width - qrSize) / 2;
    const qrY = 82;

    ctx.fillStyle = '#0f172a';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          ctx.fillRect(
            Math.floor(qrX + c * cellSize),
            Math.floor(qrY + r * cellSize),
            Math.ceil(cellSize),
            Math.ceil(cellSize)
          );
        }
      }
    }

    // BIB Number
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 38px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(String(p.bib), width / 2, 376);

    // Name
    ctx.fillStyle = '#1e293b';
    ctx.font = 'bold 22px sans-serif';
    const nameStr = String(p.name || '-').slice(0, 28);
    ctx.fillText(nameStr, width / 2, 418);

    // Category & Team
    ctx.fillStyle = '#64748b';
    ctx.font = '16px sans-serif';
    const metaStr = `${p.category || '-'}${p.team ? ' • ' + p.team : ''}`.slice(0, 38);
    ctx.fillText(metaStr, width / 2, 452);

    // Footer hint
    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px sans-serif';
    ctx.fillText('Tunjukkan QR ini ke Panitia Pos CP & Finish', width / 2, 492);

    return canvas;
  }

  function canvasToPngBlob(canvas) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
  }

  async function downloadCardPng(bib) {
    const p = findParticipant(bib);
    if (!p || typeof window.qrcode !== 'function') return;
    const canvas = renderCardToCanvas(p);
    const dataUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `QR_BIB_${String(p.bib).replace(/[^a-zA-Z0-9_-]/g, '_')}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    if (typeof showToast === 'function') {
      showToast(`Gambar QR BIB #${p.bib} berhasil diunduh!`, 'success');
    }
  }

  async function shareCardWhatsApp(bib) {
    const p = findParticipant(bib);
    if (!p || typeof window.qrcode !== 'function') return;

    const canvas = renderCardToCanvas(p);
    const blob = await canvasToPngBlob(canvas);
    const fileName = `QR_BIB_${String(p.bib).replace(/[^a-zA-Z0-9_-]/g, '_')}.png`;

    const baseUrl = window.location.origin + window.location.pathname;
    const ebibUrl = `${baseUrl}?qr_bib=${encodeURIComponent(p.bib)}&qr_name=${encodeURIComponent(p.name || '')}&qr_cat=${encodeURIComponent(p.category || '')}&qr_team=${encodeURIComponent(p.team || '')}`;

    const messageText =
      `Halo *${p.name || 'Peserta'}*,\n` +
      `Berikut Kartu E-BIB & QR Code Anda untuk *Stadion to Stadion*:\n\n` +
      `🏷️ *No. BIB:* ${p.bib}\n` +
      `📂 *Kategori:* ${p.category || '-'}\n` +
      `👥 *Tim:* ${p.team || '-'}\n\n` +
      `Simpan gambar QR ini atau buka link kartu di bawah untuk di-scan panitia di tiap pos:\n` +
      `🔗 ${ebibUrl}`;

    // 1. Mobile Native Share (hanya di HP Android/iOS agar tidak membuka Windows Share dialog di Laptop)
    const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    if (isMobileDevice && blob && navigator.canShare) {
      try {
        const file = new File([blob], fileName, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: `Kartu QR BIB #${p.bib}`,
            text: messageText
          });
          return;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }

    // 2. Desktop / WhatsApp Web Fallback: Salin gambar ke Clipboard + buka WhatsApp
    let copiedImage = false;
    if (blob && navigator.clipboard && window.ClipboardItem) {
      try {
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
        copiedImage = true;
      } catch (e) {
        copiedImage = false;
      }
    }

    if (copiedImage) {
      if (typeof showToast === 'function') {
        showToast(`Gambar QR #${p.bib} disalin! Tinggal Ctrl+V di chat WhatsApp peserta.`, 'success', 4500);
      }
    } else {
      await downloadCardPng(p.bib);
      if (typeof showToast === 'function') {
        showToast(`Gambar QR #${p.bib} diunduh. Lampirkan ke chat WhatsApp peserta.`, 'info', 4500);
      }
    }

    const waUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(messageText)}`;
    window.open(waUrl, '_blank');
  }

  function renderStandaloneParticipantCard(params) {
    const bib = params.get('qr_bib') || '';
    const name = params.get('qr_name') || '-';
    const cat = params.get('qr_cat') || '-';
    const team = params.get('qr_team') || '';

    const p = { bib, name, category: cat, team };

    let svgHtml = '';
    if (typeof window.qrcode === 'function') {
      const qr = window.qrcode(0, 'M');
      qr.addData(String(bib));
      qr.make();
      svgHtml = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
    }

    document.body.innerHTML = `
      <div class="ebib-standalone-wrap">
        <div class="qr-bib-card ebib-standalone-card">
          <div class="qr-bib-card-header" style="font-size: 0.85rem; padding: 6px 0;">STADION TO STADION</div>
          <div class="qr-bib-svg-wrap" style="width: 210px; height: 210px; margin: 10px auto;">${svgHtml}</div>
          <div class="qr-bib-number" style="font-size: 1.8rem;">${bib}</div>
          <div class="qr-bib-name" style="font-size: 1.05rem; margin-top: 6px;">${name}</div>
          <div class="qr-bib-meta" style="font-size: 0.85rem; margin-top: 4px;">${cat}${team ? ' • ' + team : ''}</div>
          <p style="font-size: 0.75rem; color: #64748b; margin-top: 12px;">
            Tunjukkan QR ini ke panitia di titik Start, Pos Checkpoint, dan Finish.
          </p>
          <button id="btnSaveStandalonePng" class="btn btn-primary" style="width: 100%; margin-top: 14px; justify-content: center;">
            ⬇️ Simpan Gambar Kartu (PNG)
          </button>
        </div>
      </div>
    `;

    const btnSave = document.getElementById('btnSaveStandalonePng');
    if (btnSave) {
      btnSave.addEventListener('click', () => {
        const canvas = renderCardToCanvas(p);
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = `E_BIB_${String(bib).replace(/[^a-zA-Z0-9_-]/g, '_')}.png`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      });
    }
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
      const safeBib = String(p.bib).replace(/'/g, "\\'");

      return `
        <div class="qr-bib-card">
          <div class="qr-bib-card-header">STADION TO STADION</div>
          <div class="qr-bib-svg-wrap">${svgHtml}</div>
          <div class="qr-bib-number">${p.bib}</div>
          <div class="qr-bib-name">${p.name || '-'}</div>
          <div class="qr-bib-meta">${p.category || '-'} ${p.team ? '• ' + p.team : ''}</div>
          <div class="qr-card-actions no-print">
            <button type="button" class="qr-card-btn" onclick="TrailQR.downloadCardPng('${safeBib}')" title="Unduh gambar PNG kartu ini">
              ⬇️ PNG
            </button>
            <button type="button" class="qr-card-btn qr-card-btn-wa" onclick="TrailQR.shareCardWhatsApp('${safeBib}')" title="Kirim kartu QR ke WhatsApp peserta">
              💬 Kirim WA
            </button>
          </div>
        </div>
      `;
    }).join('');

    if (typeof openModal === 'function') openModal('modalQrCards');
  }

  return {
    openScanner,
    stopScanner,
    openQrCardsModal,
    downloadCardPng,
    shareCardWhatsApp,
    renderStandaloneParticipantCard
  };
})();

window.TrailQR = TrailQR;
