// "Musical bottles" game.
// Level 0 measures the EMPTY bottle. Levels 1-5 ask for lower and lower
// target frequencies (a descending major scale built from the empty bottle),
// which the kids reach by adding water. Requires spectrum-engine.js.

// ── Game rules (pure functions - tested in Node) ──────────────────────────

const SCALE_STEPS   = [1, 3, 5, 7, 8]; // semitones below the empty bottle (ti, la, sol, fa, mi)
const HIT_TOLERANCE = 0.03;            // ±3% counts as a hit
const CLOSE_RANGE   = 0.08;            // within ±8% is "very close"
const METER_RANGE   = 0.15;            // the hot/cold meter shows ±15%
const BASE_AGREE    = 0.03;            // two empty-bottle strikes must agree within 3%
const WATER_LEVELS  = [0, 0.18, 0.34, 0.5, 0.64, 0.76]; // water drawn in each level's bottle icon

function makeTargets(base) {
  return SCALE_STEPS.map((s) => base * Math.pow(2, -s / 12));
}

// verdict: 'hit' | 'high' | 'low'. dev = relative deviation (+0.05 = 5% too high)
function judgeStrike(freq, target, tol = HIT_TOLERANCE) {
  const dev = freq / target - 1;
  if (Math.abs(dev) <= tol) return { verdict: 'hit', dev, close: true };
  return { verdict: dev > 0 ? 'high' : 'low', dev, close: Math.abs(dev) <= CLOSE_RANGE };
}

function starsFor(attempts) {
  if (attempts <= 2) return 3;
  if (attempts <= 5) return 2;
  return 1;
}

// Returns the base frequency once the last two strikes agree, otherwise null
function consistentBase(strikes) {
  if (strikes.length < 2) return null;
  const a = strikes[strikes.length - 1];
  const b = strikes[strikes.length - 2];
  if (Math.abs(a / b - 1) > BASE_AGREE) return null;
  return (a + b) / 2;
}

// Graph range that comfortably shows the empty bottle and all targets
function rangeForBase(base) {
  if (!base) return 10000;
  if (base * 1.25 <= 2000) return 2000;
  if (base * 1.25 <= 5000) return 5000;
  return 10000;
}

// Position of a frequency on the hot/cold meter, 0..100 (50 = exactly on target)
function meterPosition(freq, target) {
  const pos = 50 + (Math.log(freq / target) / Math.log(1 + METER_RANGE)) * 50;
  return Math.max(0, Math.min(100, pos));
}

const starString = (n) => '⭐'.repeat(n) + '☆'.repeat(3 - n);
const noteTag = (name) => `<span class="note-name">${name}</span>`;

// ── Game ──────────────────────────────────────────────────────────────────

class BottleGame {
  constructor() {
    this.mic = new MicEngine();
    this.visualizer = new SpectrumVisualizer('spectrumCanvas');
    this.detector = new StrikeDetector(this.mic, {
      onStrikeStart: () => this.onStrikeStart(),
      onStrike: (r) => this.onStrike(r),
      onUnclear: () => this.onUnclear(),
      getMaxFreq: () => this.visualizer.maxFreq,
    });

    this.animationId = null;
    this.screen = 'start';
    this.demo = false;
    this.celebrating = false;
    this.calibrationTimer = null;

    this.resetGameState();
    this.bindElements();
    this.bindEvents();
    this.setDemo(new URLSearchParams(location.search).has('demo'));
    this.mic.setSensitivity(parseInt(this.el.sensitivity.value, 10));
  }

  resetGameState() {
    this.level = 0;            // 0 = measure the empty bottle, 1..5 = targets
    this.base = null;
    this.baseStrikes = [];
    this.targets = [];
    this.results = [];         // per level 1..5: { target, achieved, note, stars, attempts, skipped }
    this.attempts = 0;
  }

  bindElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      screens: {
        start: $('screenStart'),
        prep: $('screenPrep'),
        play: $('screenPlay'),
        finish: $('screenFinish'),
      },
      startBtn: $('startBtn'),
      prepRingFg: $('prepRingFg'),
      prepIcon: $('prepIcon'),
      prepTitle: $('prepTitle'),
      prepText: $('prepText'),
      prepError: $('prepError'),
      prepRetryBtn: $('prepRetryBtn'),
      levelPath: $('levelPath'),
      targetCard: $('targetCard'),
      levelTitle: $('levelTitle'),
      targetInstruction: $('targetInstruction'),
      targetFreqWrap: $('targetFreqWrap'),
      targetFreq: $('targetFreq'),
      targetNote: $('targetNote'),
      strikePanel: $('strikePanel'),
      yourFreq: $('yourFreq'),
      yourNote: $('yourNote'),
      hotcold: $('hotcold'),
      hotcoldZone: $('hotcoldZone'),
      hotcoldMarker: $('hotcoldMarker'),
      feedbackMsg: $('feedbackMsg'),
      attemptsInfo: $('attemptsInfo'),
      statusDot: $('micStatusDot'),
      statusText: $('micStatusText'),
      level: $('levelFill'),
      demoBar: $('demoBar'),
      finishStars: $('finishStars'),
      finishList: $('finishList'),
      playScaleBtn: $('playScaleBtn'),
      playAgainBtn: $('playAgainBtn'),
      celebrate: $('celebrate'),
      confetti: $('confettiCanvas'),
      celebrateStars: $('celebrateStars'),
      celebrateTitle: $('celebrateTitle'),
      celebrateMsg: $('celebrateMsg'),
      nextLevelBtn: $('nextLevelBtn'),
      resumeOverlay: $('resumeOverlay'),
      resumeBtn: $('resumeBtn'),
      teacherBtn: $('teacherBtn'),
      teacherPanel: $('teacherPanel'),
      teacherCloseBtn: $('teacherCloseBtn'),
      recalibrateBtn: $('recalibrateBtn'),
      sensitivity: $('sensitivitySlider'),
      sensitivityDisplay: $('sensitivityDisplay'),
      skipLevelBtn: $('skipLevelBtn'),
      restartBtn: $('restartBtn'),
      demoToggle: $('demoToggle'),
      toast: $('toast'),
    };
  }

  bindEvents() {
    const el = this.el;
    el.startBtn.addEventListener('click', () => this.startGame());
    el.prepRetryBtn.addEventListener('click', () => this.startGame());
    el.nextLevelBtn.addEventListener('click', () => this.nextLevel());
    el.playScaleBtn.addEventListener('click', () => this.playScale());
    el.playAgainBtn.addEventListener('click', () => this.restart());
    el.resumeBtn.addEventListener('click', () => this.resume());

    el.teacherBtn.addEventListener('click', () => el.teacherPanel.classList.toggle('open'));
    el.teacherCloseBtn.addEventListener('click', () => el.teacherPanel.classList.remove('open'));
    el.recalibrateBtn.addEventListener('click', () => {
      el.teacherPanel.classList.remove('open');
      this.recalibrate();
    });
    el.skipLevelBtn.addEventListener('click', () => {
      el.teacherPanel.classList.remove('open');
      this.skipLevel();
    });
    el.restartBtn.addEventListener('click', () => {
      el.teacherPanel.classList.remove('open');
      this.restart();
    });
    el.sensitivity.addEventListener('input', (e) => {
      const value = parseInt(e.target.value, 10);
      el.sensitivityDisplay.textContent = `${value}%`;
      this.mic.setSensitivity(value);
    });
    el.demoToggle.addEventListener('change', (e) => this.setDemo(e.target.checked));

    el.demoBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-demo]');
      if (btn) this.demoStrike(btn.dataset.demo);
    });
    document.addEventListener('keydown', (e) => {
      if (!this.demo || this.screen !== 'play') return;
      const key = e.key.toLowerCase();
      if (key === 'h') this.demoStrike('hit');
      else if (key === 'u') this.demoStrike('high');
      else if (key === 'l') this.demoStrike('low');
      else if (key === 'enter' && this.celebrating) this.nextLevel();
    });

    // Release the microphone when the page is hidden (saves battery on mobile)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.mic.isRunning) this.pauseForHidden();
    });
    window.addEventListener('resize', () => this.visualizer.resize());
  }

  // ── Screens ─────────────────────────────────────────────────────────────

  showScreen(name) {
    this.screen = name;
    Object.entries(this.el.screens).forEach(([key, node]) => {
      node.classList.toggle('active', key === name);
    });
    if (name === 'play') {
      // The canvas only gets a size once it is visible
      requestAnimationFrame(() => {
        this.visualizer.resize();
        this.visualizer.clear();
      });
    }
  }

  // ── Start, microphone & calibration ─────────────────────────────────────

  async startGame() {
    this.showScreen('prep');
    this.el.prepError.style.display = 'none';
    this.el.prepRetryBtn.style.display = 'none';
    this.el.prepIcon.textContent = '🎤';
    this.el.prepTitle.textContent = 'מפעילים את המיקרופון...';
    this.el.prepText.textContent = 'אשרו את הגישה למיקרופון בחלון שיופיע';
    this.setRing(0);

    if (this.demo && !this.mic.isRunning) {
      // Demo mode works without a microphone
      try { await this.mic.start(); } catch (e) { /* demo continues anyway */ }
      if (this.mic.isRunning) {
        this.startLoop();
        this.setStatus(true, 'מאזין · הדגמה');
      } else {
        this.setStatus(false, 'הדגמה בלי מיקרופון');
      }
      this.beginLevel(0);
      return;
    }

    try {
      if (!this.mic.isRunning) await this.mic.start();
    } catch (error) {
      this.showMicError(error);
      return;
    }
    this.startLoop();
    this.setStatus(true, 'מאזין');
    await this.runCalibration(true);
    this.beginLevel(0);
  }

  // Two quiet seconds to learn the background noise.
  // fullScreen: on the prep screen; otherwise as a toast during play.
  runCalibration(fullScreen) {
    return new Promise((resolve) => {
      this.detector.pause();
      this.mic.beginNoiseCapture();
      if (fullScreen) {
        this.el.prepIcon.textContent = '🤫';
        this.el.prepTitle.textContent = 'שקט בבקשה...';
        this.el.prepText.textContent = 'מכינים את המיקרופון ולומדים את רעש הרקע';
      } else {
        this.toast('🤫 שקט בבקשה... מכיילים רעש', NOISE_CAPTURE_MS + 300);
      }

      const started = performance.now();
      const tick = () => {
        const p = Math.min(1, (performance.now() - started) / NOISE_CAPTURE_MS);
        if (fullScreen) this.setRing(p);
        if (p < 1 && this.mic.isRunning) {
          this.calibrationTimer = requestAnimationFrame(tick);
          return;
        }
        this.calibrationTimer = null;
        this.mic.endNoiseCapture();
        this.detector.resume();
        if (!fullScreen) this.toast('✓ הרעש כויל', 1500);
        resolve();
      };
      tick();
    });
  }

  recalibrate() {
    if (!this.mic.isRunning || this.mic.capturingNoise) return;
    this.runCalibration(false);
  }

  setRing(progress) {
    const circumference = 2 * Math.PI * 52;
    this.el.prepRingFg.style.strokeDasharray = `${circumference}`;
    this.el.prepRingFg.style.strokeDashoffset = `${circumference * (1 - progress)}`;
  }

  showMicError(error) {
    console.error('Microphone error:', error);
    let message;
    if (error && error.message === 'insecure') {
      message = 'גישה למיקרופון אפשרית רק בחיבור מאובטח (https) או ב-localhost.';
    } else if (error && error.message === 'unsupported') {
      message = 'הדפדפן הזה אינו תומך בגישה למיקרופון. נסו בדפדפן Chrome או Safari מעודכן.';
    } else if (error && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
      message = 'ההרשאה למיקרופון נדחתה. אפשרו גישה למיקרופון בהגדרות הדפדפן ונסו שוב.';
    } else if (error && error.name === 'NotFoundError') {
      message = 'לא נמצא מיקרופון במכשיר.';
    } else if (error && error.name === 'NotReadableError') {
      message = 'המיקרופון תפוס על ידי אפליקציה אחרת. סגרו אותה ונסו שוב.';
    } else {
      message = 'לא הצלחנו להפעיל את המיקרופון. נסו שוב.';
    }
    this.el.prepIcon.textContent = '😕';
    this.el.prepTitle.textContent = 'המיקרופון לא הופעל';
    this.el.prepText.textContent = '';
    this.el.prepError.textContent = message;
    this.el.prepError.style.display = 'block';
    this.el.prepRetryBtn.style.display = 'inline-block';
    this.setStatus(false, 'המיקרופון כבוי');
  }

  pauseForHidden() {
    this.stopMic();
    this.el.resumeOverlay.classList.add('show');
  }

  async resume() {
    this.el.resumeOverlay.classList.remove('show');
    try {
      await this.mic.start();
    } catch (error) {
      this.showScreen('prep');
      this.showMicError(error);
      return;
    }
    this.detector.reset();
    this.startLoop();
    this.setStatus(true, 'מאזין');
    await this.runCalibration(false);
  }

  stopMic() {
    if (this.calibrationTimer) cancelAnimationFrame(this.calibrationTimer);
    this.calibrationTimer = null;
    this.mic.stop();
    if (this.animationId) cancelAnimationFrame(this.animationId);
    this.animationId = null;
    this.setStatus(false, 'המיקרופון כבוי');
  }

  startLoop() {
    if (this.animationId) cancelAnimationFrame(this.animationId);
    const loop = () => {
      if (!this.mic.isRunning) return;
      this.renderFrame();
      this.animationId = requestAnimationFrame(loop);
    };
    loop();
  }

  renderFrame() {
    if (!this.mic.updateData()) return;
    const { analyser, freqData, timeData } = this.mic;
    const binHz = this.mic.binHz;
    const rms = computeRms(timeData);
    this.updateLevel(rms);

    if (this.mic.capturingNoise) this.mic.accumulateNoise(rms);
    else this.detector.process(rms, performance.now(), freqData, binHz);

    if (this.screen === 'play') {
      this.visualizer.draw(freqData, binHz, analyser.minDecibels, analyser.maxDecibels, this.mic.noiseDb);
    }
  }

  // ── Levels ──────────────────────────────────────────────────────────────

  get totalLevels() {
    return SCALE_STEPS.length;
  }

  get currentTarget() {
    return this.level >= 1 ? this.targets[this.level - 1] : null;
  }

  beginLevel(level) {
    this.level = level;
    this.attempts = 0;
    this.showScreen('play');

    const el = this.el;
    el.yourFreq.textContent = '—';
    el.yourNote.textContent = '';
    el.attemptsInfo.textContent = '';
    el.hotcoldMarker.classList.remove('show');
    this.visualizer.setSnapshot(null);

    if (level === 0) {
      this.baseStrikes = [];
      this.visualizer.setTarget(null);
      this.visualizer.setMaxFreq(rangeForBase(null));
      el.levelTitle.textContent = 'שלב 0 · הבקבוק שלנו';
      el.targetInstruction.innerHTML = 'הקישו על הבקבוק <strong>הריק</strong> כדי לגלות את הצליל שלו';
      el.targetFreqWrap.style.display = 'none';
      el.targetNote.textContent = 'צריך 2 הקשות דומות';
      el.hotcold.style.display = 'none';
      this.setFeedback('🥢 הקישו על הבקבוק הריק!', '');
    } else {
      const target = this.currentTarget;
      const note = frequencyToNote(target);
      this.visualizer.setTarget(target, HIT_TOLERANCE);
      el.levelTitle.textContent = `שלב ${level} מתוך ${this.totalLevels}`;
      el.targetInstruction.innerHTML =
        level === 1
          ? 'הוסיפו <strong>מעט מים</strong> והקישו – נסו להגיע לתדר:'
          : 'הוסיפו עוד קצת מים והקישו – התדר הבא:';
      el.targetFreqWrap.style.display = '';
      el.targetFreq.textContent = `${Math.round(target)} Hz`;
      el.targetNote.innerHTML = `התו הקרוב: ${noteTag(note.he)} (${note.en})`;
      el.hotcold.style.display = '';
      this.setFeedback('💧 הוסיפו מים והקישו!', '');
    }

    this.bump(el.targetCard, 'bounce');
    this.renderLevelPath();
  }

  renderLevelPath() {
    const path = this.el.levelPath;
    path.textContent = '';
    for (let i = 0; i <= this.totalLevels; i++) {
      const step = document.createElement('div');
      let state = 'locked';
      if (i < this.level) state = 'done';
      if (i === this.level && this.screen !== 'finish') state = 'current';
      if (this.screen === 'finish') state = 'done';
      step.className = `path-step ${state}`;

      const result = i >= 1 ? this.results[i - 1] : null;
      const water = WATER_LEVELS[i] || 0;
      step.innerHTML = `
        ${bottleSvg(water, state)}
        <div class="path-label">${i === 0 ? 'ריק' : `שלב ${i}`}</div>
        <div class="path-sub">${
          i === 0
            ? (this.base ? `${Math.round(this.base)} Hz` : '?')
            : result
              ? (result.skipped ? 'דילגנו' : starString(result.stars))
              : (this.targets[i - 1] ? `${Math.round(this.targets[i - 1])} Hz` : '')
        }</div>`;
      path.appendChild(step);

      if (i < this.totalLevels) {
        const link = document.createElement('div');
        link.className = `path-link ${i < this.level || this.screen === 'finish' ? 'done' : ''}`;
        path.appendChild(link);
      }
    }
  }

  // ── Strikes ─────────────────────────────────────────────────────────────

  onStrikeStart() {
    if (this.screen !== 'play' || this.celebrating) return;
    this.el.feedbackMsg.textContent = '🔎 מקשיבים...';
    this.el.feedbackMsg.className = 'feedback-msg listening';
  }

  onUnclear() {
    if (this.screen !== 'play' || this.celebrating) return;
    this.setFeedback('🤔 לא שמענו צליל ברור – הקישו שוב, קרוב יותר למיקרופון', 'unclear');
  }

  onStrike(result) {
    if (this.screen !== 'play' || this.celebrating) return;
    const el = this.el;
    el.yourFreq.textContent = `${result.rounded} Hz`;
    el.yourNote.innerHTML = `התו הקרוב: ${noteTag(result.note.he)}`;
    if (result.snapshot) this.visualizer.setSnapshot(result.snapshot);
    this.bump(el.strikePanel, 'pop');

    if (this.level === 0) {
      this.handleBaseStrike(result);
      return;
    }

    this.attempts++;
    el.attemptsInfo.textContent = `ניסיון ${this.attempts}`;
    const target = this.currentTarget;
    const judge = judgeStrike(result.freq, target);

    el.hotcoldMarker.style.insetInlineStart = '';
    el.hotcoldMarker.style.left = `${meterPosition(result.freq, target)}%`;
    el.hotcoldMarker.classList.add('show');
    el.hotcoldMarker.classList.toggle('hit', judge.verdict === 'hit');

    if (judge.verdict === 'hit') {
      this.levelSuccess(result);
      return;
    }

    const pct = Math.round(Math.abs(judge.dev) * 100);
    const close = judge.close ? '🔥 ממש קרוב! ' : '';
    if (judge.verdict === 'high') {
      this.setFeedback(`${close}🔼 גבוה מדי ב-${pct}% – הוסיפו עוד קצת מים 💧`, judge.close ? 'close' : 'miss');
    } else {
      this.setFeedback(`${close}🔽 נמוך מדי ב-${pct}% – שפכו מעט מים`, judge.close ? 'close' : 'miss');
    }
    if (!judge.close) this.bump(el.strikePanel, 'shake');
  }

  handleBaseStrike(result) {
    this.baseStrikes.push(result.freq);
    const base = consistentBase(this.baseStrikes);

    if (!base) {
      if (this.baseStrikes.length === 1) {
        this.setFeedback(`👍 שמענו ${result.rounded} Hz! הקישו פעם נוספת כדי לוודא`, 'close');
      } else {
        this.setFeedback('🤔 שתי ההקשות האחרונות שונות – הקישו שוב בעדינות ובאותה נקודה', 'miss');
      }
      return;
    }

    this.base = base;
    this.targets = makeTargets(base);
    this.results = [];
    this.visualizer.setMaxFreq(rangeForBase(base));
    const note = frequencyToNote(base);
    this.celebrate({
      stars: 0,
      title: '🍾 מצאנו את הצליל של הבקבוק!',
      message: `הבקבוק הריק שלכם מצלצל ב-<strong>${Math.round(base)} Hz</strong> (${noteTag(note.he)}). עכשיו נבנה ממנו סולם – בכל שלב תוסיפו קצת מים 💧`,
      button: 'לשלב הראשון ←',
      tone: base,
    });
  }

  levelSuccess(result) {
    const stars = starsFor(this.attempts);
    this.results[this.level - 1] = {
      target: this.currentTarget,
      achieved: result.rounded,
      note: result.note,
      stars,
      attempts: this.attempts,
      skipped: false,
    };
    this.setFeedback('🎯 פגיעה!', 'hit');
    const isLast = this.level === this.totalLevels;
    this.celebrate({
      stars,
      title: '🎉 כל הכבוד!',
      message: `הצלחתם לייצר את הצליל <strong>${result.rounded} Hz</strong> (${noteTag(result.note.he)})!<br>${
        isLast ? 'זה היה השלב האחרון – בואו נראה מה בניתם!' : 'המשיכו לתדר הבא 💧'
      }`,
      button: isLast ? '🏆 לסיום' : 'לתדר הבא ←',
      tone: result.freq,
    });
  }

  skipLevel() {
    if (this.screen !== 'play' || this.level === 0) {
      this.toast('קודם צריך למדוד את הבקבוק הריק', 2000);
      return;
    }
    this.results[this.level - 1] = {
      target: this.currentTarget,
      achieved: null,
      note: frequencyToNote(this.currentTarget),
      stars: 0,
      attempts: this.attempts,
      skipped: true,
    };
    this.nextLevel(true);
  }

  nextLevel(fromSkip) {
    if (!fromSkip && !this.celebrating) return;
    this.closeCelebration();
    if (this.level >= this.totalLevels) {
      this.showFinish();
      return;
    }
    this.beginLevel(this.level + 1);
  }

  restart() {
    this.closeCelebration();
    this.resetGameState();
    if (this.mic.isRunning || this.demo) this.beginLevel(0);
    else this.startGame();
  }

  // ── Celebration ─────────────────────────────────────────────────────────

  celebrate({ stars, title, message, button, tone }) {
    this.celebrating = true;
    this.detector.pause();
    const el = this.el;
    el.celebrateStars.textContent = stars > 0 ? starString(stars) : '🎵';
    el.celebrateTitle.textContent = title;
    el.celebrateMsg.innerHTML = message;
    el.nextLevelBtn.textContent = button;
    el.celebrate.classList.add('show');
    this.launchConfetti();
    this.playSuccess(tone);
    this.renderLevelPath();
  }

  closeCelebration() {
    if (!this.celebrating) return;
    this.celebrating = false;
    this.el.celebrate.classList.remove('show');
    this.stopConfetti();
    // Let the speaker go quiet before listening again
    setTimeout(() => { if (!this.celebrating) this.detector.resume(); }, 400);
  }

  showFinish() {
    this.showScreen('finish');
    this.renderLevelPath();
    const total = this.results.reduce((sum, r) => sum + (r ? r.stars : 0), 0);
    this.el.finishStars.textContent = `${total} ⭐ מתוך ${this.totalLevels * 3}`;

    const list = this.el.finishList;
    list.textContent = '';
    const rows = [{ label: 'הבקבוק הריק', freq: Math.round(this.base), note: frequencyToNote(this.base).he, stars: null }];
    this.results.forEach((r, i) => {
      rows.push({
        label: `שלב ${i + 1}`,
        freq: r.skipped ? null : r.achieved,
        note: r.note.he,
        stars: r.skipped ? 'דילגנו' : starString(r.stars),
        target: Math.round(r.target),
      });
    });
    rows.forEach((row, i) => {
      const item = document.createElement('div');
      item.className = 'finish-row';
      item.style.setProperty('--water', `${(WATER_LEVELS[i] || 0) * 100}%`);
      item.innerHTML = `
        <span class="finish-row-label">${row.label}</span>
        <span class="finish-row-freq">${row.freq ? `${row.freq} Hz` : `(יעד ${row.target} Hz)`}</span>
        <span class="finish-row-note">${noteTag(row.note)}</span>
        <span class="finish-row-stars">${row.stars || '🍾'}</span>`;
      list.appendChild(item);
    });
    this.launchConfetti();
  }

  // ── Sound ───────────────────────────────────────────────────────────────

  get audioCtx() {
    if (this.mic.audioContext) return this.mic.audioContext;
    if (!this._ctx) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      this._ctx = new AudioContext();
    }
    return this._ctx;
  }

  // A soft bell-like tone
  playTone(freq, startAt, duration, volume = 0.18) {
    const ctx = this.audioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(volume, startAt + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(startAt + duration + 0.05);
  }

  playSuccess(tone) {
    try {
      const ctx = this.audioCtx;
      if (ctx.state === 'suspended') ctx.resume();
      const t = ctx.currentTime + 0.05;
      [784, 988, 1175].forEach((f, i) => this.playTone(f, t + i * 0.09, 0.25, 0.12));
      if (tone) this.playTone(tone, t + 0.4, 1.2, 0.2);
    } catch (e) { /* sound is optional */ }
  }

  playScale() {
    try {
      const ctx = this.audioCtx;
      if (ctx.state === 'suspended') ctx.resume();
      this.detector.pause();
      const freqs = [this.base, ...this.results.map((r) => r.achieved || r.target)];
      const t = ctx.currentTime + 0.05;
      freqs.forEach((f, i) => this.playTone(f, t + i * 0.45, 0.6, 0.2));
      const rows = this.el.finishList.children;
      freqs.forEach((_, i) => {
        setTimeout(() => {
          Array.from(rows).forEach((r) => r.classList.remove('playing'));
          if (rows[i]) rows[i].classList.add('playing');
        }, 50 + i * 450);
      });
      setTimeout(() => {
        Array.from(rows).forEach((r) => r.classList.remove('playing'));
        this.detector.resume();
      }, 50 + freqs.length * 450 + 500);
    } catch (e) { /* sound is optional */ }
  }

  // ── Confetti ────────────────────────────────────────────────────────────

  launchConfetti() {
    const canvas = this.el.confetti;
    const host = this.screen === 'finish' ? document.body : this.el.celebrate;
    if (canvas.parentElement !== host) host.appendChild(canvas);
    canvas.classList.toggle('fixed', host === document.body);

    const rect = { width: window.innerWidth, height: window.innerHeight };
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = ['#667eea', '#764ba2', '#f093fb', '#27ae60', '#f1c40f', '#e74c3c', '#3498db'];
    const pieces = Array.from({ length: 140 }, () => ({
      x: Math.random() * rect.width,
      y: -20 - Math.random() * rect.height * 0.5,
      w: 6 + Math.random() * 6,
      h: 8 + Math.random() * 8,
      vy: 2 + Math.random() * 3,
      vx: -1.5 + Math.random() * 3,
      rot: Math.random() * Math.PI,
      vr: -0.2 + Math.random() * 0.4,
      color: colors[Math.floor(Math.random() * colors.length)],
    }));
    const started = performance.now();
    this.stopConfetti();
    const frame = () => {
      const elapsed = performance.now() - started;
      ctx.clearRect(0, 0, rect.width, rect.height);
      pieces.forEach((p) => {
        p.x += p.vx;
        p.y += p.vy;
        p.rot += p.vr;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.globalAlpha = Math.max(0, 1 - elapsed / 3200);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      });
      if (elapsed < 3200) this.confettiId = requestAnimationFrame(frame);
      else ctx.clearRect(0, 0, rect.width, rect.height);
    };
    frame();
  }

  stopConfetti() {
    if (this.confettiId) cancelAnimationFrame(this.confettiId);
    this.confettiId = null;
    const ctx = this.el.confetti.getContext('2d');
    ctx.clearRect(0, 0, this.el.confetti.width, this.el.confetti.height);
  }

  // ── Demo mode ───────────────────────────────────────────────────────────

  setDemo(on) {
    this.demo = on;
    this.el.demoToggle.checked = on;
    this.el.demoBar.style.display = on ? '' : 'none';
  }

  demoStrike(kind) {
    if (this.screen !== 'play' || this.celebrating) return;
    const wobble = 1 + (Math.random() - 0.5) * 0.01;
    let freq;
    if (this.level === 0) {
      freq = 1320 * wobble;
    } else {
      const target = this.currentTarget;
      if (kind === 'hit') freq = target * wobble;
      else if (kind === 'high') freq = target * (1.05 + Math.random() * 0.06);
      else freq = target * (0.95 - Math.random() * 0.06);
    }
    const note = frequencyToNote(freq);
    const rounded = Math.round(freq);

    // A synthetic tonal spike, so the graph looks like a real strike
    const binHz = this.mic.binHz;
    const tonal = new Float32Array(4096);
    const bin = Math.round(freq / binHz);
    for (let d = -3; d <= 3; d++) {
      if (tonal[bin + d] !== undefined) tonal[bin + d] = 26 * Math.exp(-(d * d) / 2);
    }
    const snapshot = { tonal, binHz, freq, label: `${rounded} Hz` };
    this.onStrike({ freq, rounded, note, snapshot });

    if (!this.mic.isRunning) {
      this.visualizer.draw(new Float32Array(4096).fill(-140), binHz, -95, -20, null);
    }
  }

  // ── Small UI helpers ────────────────────────────────────────────────────

  setFeedback(text, kind) {
    this.el.feedbackMsg.textContent = text;
    this.el.feedbackMsg.className = `feedback-msg ${kind || ''}`;
  }

  bump(node, cls) {
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
  }

  toast(text, ms) {
    const t = this.el.toast;
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  updateLevel(rms) {
    const percent = Math.max(0, Math.min(100, Math.round(rms * 400)));
    this.el.level.style.width = `${percent}%`;
    this.el.level.classList.toggle('loud', percent > 85);
  }

  setStatus(active, text) {
    this.el.statusDot.classList.toggle('active', active);
    this.el.statusText.textContent = text;
  }
}

// Bottle icon with a water level (0..1)
function bottleSvg(water, state) {
  const top = 30;     // y where the body starts
  const bottom = 92;  // y of the bottom
  const waterY = bottom - (bottom - top) * water;
  const id = `clip${Math.random().toString(36).slice(2, 8)}`;
  return `
    <svg class="bottle-svg" viewBox="0 0 48 96" aria-hidden="true">
      <defs>
        <clipPath id="${id}">
          <path d="M19 4 h10 v16 c0 4 11 8 11 18 v48 c0 4 -3 6 -6 6 h-20 c-3 0 -6 -2 -6 -6 v-48 c0 -10 11 -14 11 -18 z" />
        </clipPath>
      </defs>
      <rect class="bottle-water" x="0" y="${waterY}" width="48" height="${96 - waterY}" clip-path="url(#${id})" />
      <path class="bottle-glass" d="M19 4 h10 v16 c0 4 11 8 11 18 v48 c0 4 -3 6 -6 6 h-20 c-3 0 -6 -2 -6 -6 v-48 c0 -10 11 -14 11 -18 z" />
      ${state === 'done' ? '<text x="24" y="66" class="bottle-check">✓</text>' : ''}
    </svg>`;
}

if (typeof document !== 'undefined' && document.getElementById) {
  document.addEventListener('DOMContentLoaded', () => { window.bottleGame = new BottleGame(); });
}
