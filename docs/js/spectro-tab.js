// Spectrometer tab of the lab.
// While the tab is open, the big display panel shows the live frequency
// spectrum from the microphone instead of the wave. Built on the shared
// MicEngine / SpectrumVisualizer / StrikeDetector from spectrum-engine.js.
//
// Two measuring modes:
//   live   - continuous: the strongest clear tone right now (singing,
//            whistling, birds, engines, the lab's own tones)
//   strike - one number per short sound (a struck bottle, stone or xylophone)

(function () {
  const $ = (id) => document.getElementById(id);
  const view = $('spectroView');
  const canvas = $('spectroCanvas');
  if (!view || !canvas || typeof MicEngine === 'undefined') return;

  const panel = view.closest('.visualization-panel');
  const panelTitle = panel ? panel.querySelector('h2') : null;
  const waveTitle = panelTitle ? panelTitle.textContent : '';

  const freqEl = $('spectroFreq');
  const noteEl = $('spectroNote');
  const meterEl = $('spectroMeterFill');
  const statusEl = $('spectroStatus');
  const startBtn = $('spectroStartBtn');
  const freezeBtn = $('spectroFreezeBtn');
  const saveBtn = $('spectroSaveBtn');
  const calibBtn = $('spectroCalibBtn');
  const histEl = $('spectroHistory');
  const modeHint = $('spectroModeHint');

  const MODE_HINTS = {
    live: 'רציף: מראה כל הזמן את התדרים שהמיקרופון שומע. מתאים לשירה, שריקה, ציפורים ורעשי סביבה.',
    strike: 'מכה: מקישים פעם אחת על בקבוק, אבן או קסילופון, ומקבלים מספר אחד לכל מכה. כל מדידה נשמרת ברשימה.',
  };
  const TARGET_TOL = 0.03;
  const LIVE_HOLD_MS = 1200;     // keep showing the last tone briefly after it stops
  const READOUT_EVERY_MS = 150;  // readable update rate for the number
  const LIVE_MIN_RMS = 0.004;    // below this the microphone hears (almost) nothing
  const LIVE_MIN_DB = -80;       // the peak itself must be clearly audible

  const mic = new MicEngine();
  const viz = new SpectrumVisualizer('spectroCanvas');
  let maxFreq = 5000;
  let mode = 'live';
  let target = 0;
  let frozen = false;
  let running = false;
  let starting = false;
  let raf = null;
  let tabOpen = false;
  let calibUntil = 0;
  let wakeLock = null;

  // live readout state
  let recent = [];               // recent peak frequencies (for a stable median)
  let lastToneAt = 0;
  let shownFreq = -1;
  let lastReadoutAt = 0;
  let current = null;            // { freq, note } shown now - what "save" stores

  let history = [];
  try { history = JSON.parse(localStorage.getItem('spectroHistory') || '[]').slice(0, 12); } catch (e) { history = []; }

  const detector = new StrikeDetector(mic, {
    getMaxFreq: () => maxFreq,
    onStrikeStart: () => setStatus('מודד…'),
    onUnclear: () => setStatus('לא נשמע צליל ברור. נסו להקיש שוב, חזק יותר או קרוב יותר למיקרופון.'),
    onStrike: (r) => {
      viz.setSnapshot(r.snapshot);
      showReading(r.freq, r.note);
      addHistory(r.freq, r.note, 'מכה');
      setStatus('נמדד! אפשר להקיש שוב.');
    },
  });

  // ── Helpers ──────────────────────────────────────────────────────────
  function setStatus(text) { statusEl.textContent = text; }

  function inTarget(freq) {
    return target > 0 && freq > 0 && Math.abs(freq - target) / target <= TARGET_TOL;
  }

  function showReading(freq, note) {
    if (freq > 0) {
      const rounded = Math.round(freq);
      freqEl.textContent = `${rounded} Hz`;
      noteEl.textContent = note ? `תו קרוב: ${note.he}` : '';
      current = { freq: rounded, note: note ? note.he : '' };
      view.classList.toggle('on-target', inTarget(freq));
    } else {
      freqEl.textContent = '— Hz';
      noteEl.textContent = '';
      current = null;
      view.classList.remove('on-target');
    }
    saveBtn.disabled = !current;
  }

  function renderHistory() {
    histEl.innerHTML = '';
    if (!history.length) {
      histEl.innerHTML = '<li class="spectro-empty">עוד אין מדידות</li>';
      return;
    }
    history.forEach((h) => {
      const li = document.createElement('li');
      const hz = document.createElement('bdi');
      hz.textContent = `${h.freq} Hz`;
      li.appendChild(hz);
      if (h.note) li.appendChild(document.createTextNode(` · ${h.note}`));
      if (h.kind) {
        const k = document.createElement('small');
        k.textContent = ` (${h.kind})`;
        li.appendChild(k);
      }
      histEl.appendChild(li);
    });
  }

  function addHistory(freq, note, kind) {
    history.unshift({ freq: Math.round(freq), note: note ? note.he || note : '', kind });
    history = history.slice(0, 12);
    try { localStorage.setItem('spectroHistory', JSON.stringify(history)); } catch (e) {}
    renderHistory();
  }

  function median(arr) {
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  // ── Main loop ────────────────────────────────────────────────────────
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (!mic.updateData()) return;
    const rms = computeRms(mic.timeData);

    // relative level meter: -60..0 dBFS → 0..100%
    const dbfs = 20 * Math.log10(rms + 1e-9);
    meterEl.style.width = `${Math.max(0, Math.min(100, ((dbfs + 60) / 60) * 100))}%`;

    if (mic.capturingNoise) {
      mic.accumulateNoise(rms);
      if (now >= calibUntil) {
        mic.endNoiseCapture();
        detector.reset();
        setStatus('הכיול הסתיים. רעש הרקע לא ייחשב כצליל.');
        calibBtn.disabled = false;
      }
    } else if (mode === 'strike') {
      detector.process(rms, now, mic.freqData, mic.binHz);
    } else {
      liveStep(rms, now);
    }

    if (!frozen) {
      viz.draw(mic.freqData, mic.binHz, mic.analyser.minDecibels, mic.analyser.maxDecibels, mode === 'strike' ? mic.noiseDb : null);
    }
  }

  // The LOUDEST clear tone (a narrow peak, not a broadband hiss) in range.
  // findProminentPeak picks the sharpest peak, which for a voice can be a
  // high, quiet overtone; a spectrometer readout should name the strongest.
  function strongestTone(db, tonal, binHz, minFreq, maxFreq) {
    const minBin = Math.max(1, Math.ceil(minFreq / binHz));
    const maxBin = Math.min(db.length - 2, Math.floor(maxFreq / binHz));
    let best = -1;
    let bestDb = LIVE_MIN_DB;
    for (let b = minBin; b <= maxBin; b++) {
      if (tonal[b] < 8 || db[b] < bestDb) continue;
      if (db[b] < db[b - 1] || db[b] < db[b + 1]) continue;
      bestDb = db[b];
      best = b;
    }
    if (best < 0) return -1;
    const y1 = db[best - 1], y2 = db[best], y3 = db[best + 1];
    let off = 0;
    const den = y1 - 2 * y2 + y3;
    if (Number.isFinite(y1) && Number.isFinite(y3) && den !== 0) off = Math.max(-0.5, Math.min(0.5, (0.5 * (y1 - y3)) / den));
    return (best + off) * binHz;
  }

  // Live mode measures against the sound itself, not a learned background:
  // a steady sound (an engine, a held note, the lab's own tone) is exactly
  // what we may want to measure outdoors, so it must not fade into "noise".
  function liveStep(rms, now) {
    let freq = -1;
    if (rms > LIVE_MIN_RMS) {
      const tonal = tonalSpectrum(mic.freqData, null, mic.binHz);
      freq = strongestTone(mic.freqData, tonal, mic.binHz, 60, Math.min(maxFreq, 8000));
      if (freq > 0 && !frozen) {
        viz.setSnapshot({ tonal, binHz: mic.binHz, freq, label: `${Math.round(freq)} Hz` });
      }
    }
    if (frozen) return;

    if (freq > 0) {
      recent.push(freq);
      if (recent.length > 7) recent.shift();
      lastToneAt = now;
    } else if (now - lastToneAt > LIVE_HOLD_MS) {
      recent = [];
      viz.setSnapshot(null);
    }

    if (now - lastReadoutAt < READOUT_EVERY_MS) return;
    lastReadoutAt = now;
    const f = recent.length >= 3 ? median(recent) : (recent.length ? shownFreq : -1);
    if (f !== shownFreq) {
      shownFreq = f;
      showReading(f, f > 0 ? frequencyToNote(f) : null);
    }
    setStatus(f > 0 ? (inTarget(f) ? '✓ בטווח של תדר היעד!' : 'שומעים צליל. אפשר לשמור את המדידה 📌') : 'מקשיב… השמיעו צליל ליד המיקרופון');
  }

  // ── Start / stop ─────────────────────────────────────────────────────
  async function start() {
    if (running || starting) return;
    starting = true;
    setStatus('מבקש גישה למיקרופון…');
    try {
      await mic.start();
    } catch (err) {
      starting = false;
      const name = err && (err.name || err.message);
      if (name === 'insecure') setStatus('המיקרופון עובד רק בכתובת מאובטחת (https).');
      else if (name === 'unsupported') setStatus('הדפדפן הזה לא תומך במיקרופון. נסו Chrome.');
      else if (name === 'NotAllowedError' || name === 'SecurityError') setStatus('הגישה למיקרופון נחסמה. לחצו על סמל המנעול בשורת הכתובת, אשרו מיקרופון ונסו שוב.');
      else if (name === 'NotFoundError') setStatus('לא נמצא מיקרופון. בדקו שהוא מחובר.');
      else setStatus('לא הצלחנו להפעיל את המיקרופון. נסו שוב.');
      return;
    }
    starting = false;
    running = true;
    frozen = false;
    recent = [];
    shownFreq = -1;
    detector.reset();
    viz.setSnapshot(null);
    viz.resize();
    startBtn.textContent = '⏹ עצור האזנה';
    startBtn.classList.add('listening');
    freezeBtn.disabled = false;
    freezeBtn.textContent = '⏸ הקפאה';
    calibBtn.disabled = false;
    setStatus(mode === 'strike' ? 'מקשיב… הקישו על החפץ' : 'מקשיב… השמיעו צליל ליד המיקרופון');
    try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { wakeLock = null; }
    raf = requestAnimationFrame(frame);
  }

  function stop(message) {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    if (running) mic.stop();
    running = false;
    frozen = false;
    startBtn.textContent = '🎤 התחל האזנה';
    startBtn.classList.remove('listening');
    freezeBtn.disabled = true;
    freezeBtn.textContent = '⏸ הקפאה';
    calibBtn.disabled = true;
    meterEl.style.width = '0%';
    if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
    if (message !== false) setStatus(message || 'ההאזנה נעצרה. לחצו "התחל האזנה" כדי להמשיך.');
    if (tabOpen) viz.clear();
  }

  function toggleFreeze() {
    if (!running) return;
    frozen = !frozen;
    freezeBtn.textContent = frozen ? '▶ המשך' : '⏸ הקפאה';
    view.classList.toggle('frozen', frozen);
    if (frozen) setStatus('התמונה קפואה. אפשר להצביע על הגרף ולשמור את המדידה.');
    else detector.reset();
  }

  // ── Showing / hiding with the tab ────────────────────────────────────
  function openTab() {
    if (tabOpen) return;
    tabOpen = true;
    document.body.classList.add('spectro-on');
    view.hidden = false;
    if (panelTitle) panelTitle.textContent = 'ספקטרומטר: אילו תדרים יש בצליל?';
    requestAnimationFrame(() => {
      viz.resize();
      if (!running) viz.clear('לחצו "התחל האזנה"');
    });
  }

  function closeTab() {
    if (!tabOpen) return;
    tabOpen = false;
    stop(false);
    exitFull();
    document.body.classList.remove('spectro-on');
    view.hidden = true;
    if (panelTitle) panelTitle.textContent = waveTitle;
    // the wave canvas was hidden; let the lab re-measure it
    window.dispatchEvent(new Event('resize'));
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab === 'spectro') openTab();
      else closeTab();
    });
  });

  // ── Fullscreen (for a projector or a group outdoors) ─────────────────
  const fullTarget = panel || view;
  function isFull() {
    return document.fullscreenElement === fullTarget || fullTarget.classList.contains('spectro-full');
  }
  function enterFull() {
    if (fullTarget.requestFullscreen) {
      fullTarget.requestFullscreen().catch(() => fullTarget.classList.add('spectro-full'));
    } else {
      fullTarget.classList.add('spectro-full');
    }
  }
  function exitFull() {
    if (document.fullscreenElement === fullTarget && document.exitFullscreen) document.exitFullscreen().catch(() => {});
    fullTarget.classList.remove('spectro-full');
  }
  $('spectroFullBtn').addEventListener('click', () => (isFull() ? exitFull() : enterFull()));
  document.addEventListener('fullscreenchange', () => setTimeout(() => viz.resize(), 50));

  // ── Controls ─────────────────────────────────────────────────────────
  startBtn.addEventListener('click', () => (running ? stop() : start()));
  freezeBtn.addEventListener('click', toggleFreeze);

  document.querySelectorAll('#spectro-tab [data-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#spectro-tab [data-mode]').forEach((x) => x.classList.toggle('active', x === b));
      mode = b.dataset.mode;
      modeHint.textContent = MODE_HINTS[mode];
      calibBtn.hidden = mode !== 'strike';
      recent = [];
      shownFreq = -1;
      detector.reset();
      viz.setSnapshot(null);
      showReading(-1);
      if (running) setStatus(mode === 'strike' ? 'מקשיב… הקישו על החפץ' : 'מקשיב… השמיעו צליל ליד המיקרופון');
    });
  });

  document.querySelectorAll('#spectro-tab [data-range]').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#spectro-tab [data-range]').forEach((x) => x.classList.toggle('active', x === b));
      maxFreq = Number(b.dataset.range);
      viz.setMaxFreq(maxFreq);
      if (!running) viz.clear();
    });
  });

  document.querySelectorAll('#spectroTargets [data-target]').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#spectroTargets [data-target]').forEach((x) => x.classList.toggle('active', x === b));
      target = Number(b.dataset.target);
      viz.setTarget(target, TARGET_TOL);
      if (target > maxFreq) document.querySelector('#spectro-tab [data-range="5000"]').click();
      if (current) view.classList.toggle('on-target', inTarget(current.freq));
      if (!running) viz.clear();
    });
  });

  saveBtn.addEventListener('click', () => {
    if (!current) return;
    addHistory(current.freq, current.note, frozen ? 'הקפאה' : 'רציף');
    setStatus(`נשמר: ${current.freq} Hz`);
  });

  $('spectroClearHist').addEventListener('click', () => {
    history = [];
    try { localStorage.removeItem('spectroHistory'); } catch (e) {}
    renderHistory();
  });

  calibBtn.addEventListener('click', () => {
    if (!running || mic.capturingNoise) return;
    calibBtn.disabled = true;
    mic.beginNoiseCapture();
    calibUntil = performance.now() + NOISE_CAPTURE_MS;
    setStatus('שקט בבקשה… מודדים את רעש הרקע');
  });

  // Keyboard on a computer: space = freeze (only while the tab is open and
  // the focus is not on a button or field)
  document.addEventListener('keydown', (e) => {
    if (!tabOpen || !running) return;
    const tag = (e.target && e.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT|BUTTON/.test(tag)) return;
    if (e.code === 'Space') { e.preventDefault(); toggleFreeze(); }
  });

  // Release the microphone when the page is hidden (tablet locked, app switched)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && running) stop('ההאזנה נעצרה כי המסך כבה או שעברתם לאפליקציה אחרת.');
  });

  calibBtn.hidden = true;
  renderHistory();
})();
