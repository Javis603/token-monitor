// @ts-check
'use strict';

(function exposeRecapView(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const skyline = isNode ? require('./skyline') : win?.TokenMonitorRecapSkyline;
  const fx = isNode ? require('./fx') : win?.TokenMonitorRecapFx;
  const chaptersApi = isNode ? require('./chapters') : win?.TokenMonitorRecapChapters;
  const api = factory(skyline, fx, chaptersApi);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapView = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} skyline @param {any} fx @param {any} chaptersApi */ function createRecapViewApi(skyline, fx, chaptersApi) {
  const {
    FINISHES,
    ISO_CAM,
    ACCENT_PEAK_HEX,
    STORY_CHAPTER_MS,
    SEEN_STORAGE_PREFIX,
    HINT_STORAGE_KEY,
    CHAPTER_TITLES,
    clamp,
    lerp,
    defaultDuration,
    localizedWeekdayName,
    shortMonthDay,
    posterPeriodStamp,
    visibleVendorColor,
    readStorage,
    writeStorage,
    vendorPres,
    resolveModelVendor,
    preloadBrandIcons,
    drawSilkBg,
    inPoly,
    drawSkyline,
    renderDrum,
    finaleArtRect,
    renderFinalePng
  } = skyline;
  const { drawClockDial, drawRiverCanvas, drawStageFx } = fx;
  const { createRecapChapterBuilder } = chaptersApi;

  /** @param {HTMLElement} root */
  function buildDomShell(root) {
    root.innerHTML = `
      <div class="dash-recap-shell" data-role="shell" data-finish="obsidian">
        <div class="recap-bar" data-role="topBar">
          <div class="recap-bar-grp">
            <div class="recap-seg" data-seg="range"><span class="recap-seg-thumb" aria-hidden="true"></span></div>
          </div>
          <div class="recap-top-prog" data-role="topProgress"></div>
          <div class="recap-bar-grp">
            <div class="recap-seg" data-seg="finish">
              <span class="recap-seg-thumb" aria-hidden="true"></span>
              <button type="button" data-finish="obsidian" aria-pressed="true"></button>
              <button type="button" data-finish="paper" aria-pressed="false"></button>
            </div>
            <button type="button" class="recap-toggle" data-act="hideProj" aria-pressed="false"></button>
          </div>
        </div>

        <div class="recap-empty is-off" data-role="empty">
          <h3 data-role="emptyTitle"></h3>
          <p data-role="emptyBody"></p>
        </div>

        <div class="recap-stage-wrap" data-role="stageWrap">
          <section class="recap-stage" data-role="stage" data-ratio="16:9" data-finish="obsidian">
            <canvas class="recap-bg-cv" data-role="bgCv"></canvas>
            <canvas class="recap-sky-cv" data-role="skyCv"></canvas>
            <canvas class="recap-fx-cv" data-role="fxCv"></canvas>
            <div class="recap-scrim" data-role="scrim" data-scrim="none"></div>
            <div class="recap-sheen"></div>
            <span class="recap-pmark recap-pmark-tl" aria-hidden="true">+</span>
            <span class="recap-pmark recap-pmark-tr" aria-hidden="true">+</span>
            <span class="recap-pmark recap-pmark-bl" aria-hidden="true">+</span>
            <span class="recap-pmark recap-pmark-br" aria-hidden="true">+</span>
            <div class="recap-view" data-role="artView">
              <div class="recap-brand">
                <div class="recap-mark"><span class="recap-sig" aria-hidden="true">Σ</span><span>Token Monitor</span></div>
                <span class="recap-chap-tag" data-role="stTag"></span>
              </div>
              <div class="recap-chaps" data-role="chapters"></div>
              <div class="recap-art-note" data-role="artNote" data-show="0"></div>
            </div>
          </section>
        </div>

        <footer class="recap-bottom" data-role="bottomBar">
          <div class="recap-rail is-active" data-role="storyRail">
            <div class="recap-nav-cluster">
              <button type="button" class="recap-ctl" data-act="prev"></button>
              <button type="button" class="recap-ctl is-primary" data-act="pause"></button>
              <button type="button" class="recap-ctl" data-act="next"></button>
            </div>
            <div class="recap-scrubber-col">
              <div class="recap-scrubber" data-role="stBars"></div>
              <div class="recap-key-hint" data-role="keyHint"></div>
            </div>
            <button type="button" class="recap-ctl is-skip" data-act="skipFinale"></button>
          </div>
          <div class="recap-rail" data-role="finaleRail">
            <div class="recap-frail-left">
              <button type="button" class="recap-ctl" data-act="replay"></button>
              <span class="recap-priv" data-role="privBadge"></span>
            </div>
            <div class="recap-actions">
              <div class="recap-seg" data-seg="ratio">
                <span class="recap-seg-thumb" aria-hidden="true"></span>
                <button type="button" data-ratio="16:9" aria-pressed="true">16:9</button>
                <button type="button" data-ratio="1:1" aria-pressed="false">1:1</button>
                <button type="button" data-ratio="4:5" aria-pressed="false">4:5</button>
              </div>
              <button type="button" class="recap-ctl" data-act="copy"></button>
              <button type="button" class="recap-ctl is-primary" data-act="save"></button>
              <span class="recap-export-status" data-role="exportStatus"></span>
            </div>
          </div>
        </footer>
      </div>
    `;
  }
  /** @param {any} options */
  function createRecapController(options) {
    const container = options.container;
    const model = options.model;
    buildDomShell(container);

    /** @param {string} role @returns {any} */
    const roleEl = (role) => container.querySelector(`[data-role="${role}"]`);
    const els = {
      shell: roleEl('shell'),
      topBar: roleEl('topBar'),
      topProgress: roleEl('topProgress'),
      empty: roleEl('empty'),
      emptyTitle: roleEl('emptyTitle'),
      emptyBody: roleEl('emptyBody'),
      stageWrap: roleEl('stageWrap'),
      bottomBar: roleEl('bottomBar'),
      storyRail: roleEl('storyRail'),
      finaleRail: roleEl('finaleRail'),
      stage: roleEl('stage'),
      bgCv: roleEl('bgCv'),
      skyCv: roleEl('skyCv'),
      fxCv: roleEl('fxCv'),
      scrim: roleEl('scrim'),
      artNote: roleEl('artNote'),
      stBars: roleEl('stBars'),
      stTag: roleEl('stTag'),
      chapters: roleEl('chapters'),
      keyHint: roleEl('keyHint'),
      privBadge: roleEl('privBadge'),
      exportStatus: roleEl('exportStatus'),
      rangeSeg: container.querySelector('[data-seg="range"]'),
      finishSeg: container.querySelector('[data-seg="finish"]'),
      ratioSeg: container.querySelector('[data-seg="ratio"]'),
      hideProjBtn: container.querySelector('[data-act="hideProj"]'),
      replayBtn: container.querySelector('[data-act="replay"]'),
      pauseBtn: container.querySelector('[data-act="pause"]'),
      prevBtn: container.querySelector('[data-act="prev"]'),
      nextBtn: container.querySelector('[data-act="next"]'),
      skipFinaleBtn: container.querySelector('[data-act="skipFinale"]'),
      copyBtn: container.querySelector('[data-act="copy"]'),
      saveBtn: container.querySelector('[data-act="save"]')
    };

    const st = {
      finish: options.defaultFinish === 'paper' ? 'paper' : 'obsidian',
      hideProjects: false,
      ratio: '16:9',
      requestedRangeId: '',
      chap: 0,
      chapId: 'prologue',
      chapElapsedMs: 0,
      chapEnterAt: performance.now(),
      paused: false,
      stageHover: false,
      hovInteract: false,
      ptrNx: 0.5,
      ptrNy: 0.5,
      activeEra: -1,
      lockEra: -1,
      activeWd: 2,
      dialHour: -1,
      dialProg: 1,
      riverIdx: -1,
      riverProg: 1,
      journeyToolId: '',
      journeyLockId: '',
      spotTool: '',
      lockSpot: '',
      hovDate: '',
      cam: { yaw: -0.14, pitch: 0.28, zoom: 0.98, panX: 0, panY: 0 },
      orbitYaw: 0,
      orbitPitch: 0,
      dragging: false,
      dragMoved: false,
      downAt: 0,
      vy: 0,
      vp: 0,
      wv: 1,
      active: false,
      rafId: 0,
      t0: performance.now(),
      lastTickNow: performance.now(),
      reduceMotion: Boolean(options.reduceMotion),
      locale: options.locale || 'en',
      currency: options.currency || 'USD',
      deviceId: 'all',
      historyRef: null,
      sessionsRef: /** @type {any[] | null} */ (null),
      projectsRef: /** @type {any[] | null} */ (null),
      deviceNamesRef: /** @type {Record<string, string> | undefined} */ (undefined),
      hasSessions: false,
      hasProjects: false,
      pendingRefresh: false,
      latestHistory: /** @type {any} */ (null),
      latestSessions: /** @type {any[] | null} */ (null),
      latestProjects: /** @type {any[] | null} */ (null),
      latestDeviceNames: /** @type {Record<string, string> | undefined} */ (undefined),
      detailKey: '',
      settingsKey: '',
      coldInitialized: false,
      hintDismissed: readStorage(HINT_STORAGE_KEY) === '1',
      snapshot: /** @type {any} */ (null)
    };

    /** @type {Map<string, any>} */
    const animMap = new Map();
    /** @type {any[]} */
    let skyTargets = [];

    /** @type {(k: string, p?: Record<string, unknown>) => string} */
    const t = (k, p) => options.t(k, p);
    const fmtTok = (/** @type {number} */ v) => options.formatTokens(v);
    const fmtDur = (/** @type {number} */ ms) => (options.formatDuration ? options.formatDuration(ms) : defaultDuration(ms));
    const fmtCost = (/** @type {number} */ usd, /** @type {number} */ unp) => options.formatCost(usd, unp);
    const fmtNum = (/** @type {number} */ v, maxFrac = 0) =>
      new Intl.NumberFormat(st.locale || 'en-US', { maximumFractionDigits: maxFrac }).format(Number(v) || 0);
    const isReducedMotion = () => Boolean(st.reduceMotion || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

    const dismissHint = () => {
      if (st.hintDismissed) return;
      st.hintDismissed = true;
      writeStorage(HINT_STORAGE_KEY, '1');
      els.keyHint?.classList.add('is-gone');
    };
    /** @param {string} rangeId */
    const hasSeenRange = (rangeId) => Boolean(rangeId && readStorage(`${SEEN_STORAGE_PREFIX}${rangeId}`) === '1');
    /** @param {string} rangeId */
    const markRangeSeen = (rangeId) => { if (rangeId) writeStorage(`${SEEN_STORAGE_PREFIX}${rangeId}`, '1'); };


    /** @param {HTMLElement | null} seg */
    function moveThumb(seg) {
      if (!seg) return;
      const th = /** @type {HTMLElement | null} */ (seg.querySelector('.recap-seg-thumb'));
      const act = /** @type {HTMLElement | null} */ (seg.querySelector('[aria-pressed="true"]'));
      if (!th || !act) return;
      th.style.width = `${act.offsetWidth}px`;
      th.style.transform = `translateX(${act.offsetLeft}px)`;
    }

    function moveAllThumbs() {
      moveThumb(els.rangeSeg);
      moveThumb(els.finishSeg);
      moveThumb(els.ratioSeg);
    }

    function applyFinish() {
      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      if (els.shell) els.shell.setAttribute('data-finish', f.id);
      els.stage.setAttribute('data-finish', f.id);
      const s = els.stage.style;
      s.setProperty('--p-bg', f.bg);
      s.setProperty('--p-fg', f.fg);
      s.setProperty('--p-mu', f.mu);
      s.setProperty('--p-line', f.line);
      s.setProperty('--p-rim', f.rim);
      s.setProperty('--p-scrim-a', f.scrimA);
      s.setProperty('--p-scrim-b', f.scrimB);
    }
    /** @param {string} id */
    function vendorColorForId(id) {
      if (typeof options.vendorColor === 'function') {
        const c = options.vendorColor(id);
        if (c) return c;
      }
      const cols = vendorPres()?.vendorColors?.();
      return cols?.[id] || ACCENT_PEAK_HEX;
    }

    /** @param {string} chapId @param {any} snap */
    function chapterSpec(chapId, snap) {
      const pkPan = Number.isFinite(snap?.peakFocusPanX) ? snap.peakFocusPanX : 0;
      if (chapId === 'prologue') {
        return {
          sky: true,
          mode: 'wave',
          hidePin: true,
          scrim: 'top',
          artRect: { x: 0.04, y: 0.46, w: 0.92, h: 0.50 },
          cam: { yaw: -0.14, pitch: 0.28, zoom: 0.98, panX: 0, panY: 0 }
        };
      }
      if (chapId === 'rhythm') {
        return {
          sky: true,
          mode: 'weekday',
          hidePin: true,
          scrim: 'left',
          artRect: { x: 0.39, y: 0.13, w: 0.58, h: 0.80 },
          cam: { yaw: 0.08, pitch: 1.28, zoom: 1.04, panX: 0, panY: 0 }
        };
      }
      if (chapId === 'bossFight') {
        return {
          sky: true,
          mode: 'streak',
          hidePin: false,
          scrim: 'left',
          artRect: { x: 0.41, y: 0.11, w: 0.56, h: 0.82 },
          cam: { yaw: -0.34, pitch: 0.40, zoom: 1.42, panX: pkPan, panY: 0 }
        };
      }
      if (chapId === 'finale') {
        return {
          sky: true,
          mode: 'poster',
          hidePin: false,
          scrim: st.ratio === '16:9' ? 'left' : 'top',
          artRect: finaleArtRect(st.ratio),
          cam: ISO_CAM
        };
      }
      return {
        sky: false,
        mode: 'poster',
        hidePin: true,
        scrim: 'none',
        artRect: { x: 0.04, y: 0.22, w: 0.92, h: 0.56 },
        cam: ISO_CAM
      };
    }


    function syncErasUi() {
      container.querySelectorAll('.recap-era-btn').forEach((/** @type {any} */ btn) => {
        const idx = Number(btn.dataset.era);
        btn.classList.toggle('is-act', idx === st.activeEra);
        btn.setAttribute('aria-pressed', String(idx === st.lockEra));
      });
    }

    function syncWeekdaysUi() {
      container.querySelectorAll('.recap-wd-btn').forEach((/** @type {any} */ btn) => {
        const wd = Number(btn.dataset.wd);
        btn.classList.toggle('is-act', wd === st.activeWd);
        btn.setAttribute('aria-pressed', String(wd === st.activeWd));
      });
      const note = roleEl('wdNote');
      if (note && st.snapshot?.weekdays?.[st.activeWd]) {
        const row = st.snapshot.weekdays[st.activeWd];
        const deltaStr = `${row.deltaPct >= 0 ? '+' : ''}${row.deltaPct}%`;
        note.textContent = `${localizedWeekdayName(row.row, st.locale)} · ${fmtTok(row.tokens)} (${deltaStr})`;
      }
    }


    const { buildFinaleContent, buildChapter } = createRecapChapterBuilder({
      st,
      model,
      t,
      fmtTok,
      fmtDur,
      fmtCost,
      fmtNum,
      vendorColorForId,
      syncErasUi,
      syncWeekdaysUi
    });

    /** @param {any} snap @returns {string[]} */
    function getChapterIds(snap) {
      return Array.isArray(snap?.chapterIds) && snap.chapterIds.length > 0
        ? snap.chapterIds
        : ['prologue', 'rhythm', 'finale'];
    }

    function activeChapterId() {
      const ids = getChapterIds(st.snapshot);
      return ids[clamp(st.chap, 0, ids.length - 1)] || 'finale';
    }


    function syncBarLabels() {
      if (els.emptyTitle) els.emptyTitle.textContent = t('dashboard.recap.emptyTitle');
      if (els.emptyBody) els.emptyBody.textContent = t('dashboard.recap.emptyBody');
      const obsBtn = els.finishSeg?.querySelector('[data-finish="obsidian"]');
      const papBtn = els.finishSeg?.querySelector('[data-finish="paper"]');
      if (obsBtn) {
        obsBtn.textContent = t('dashboard.recap.finishObsidian');
        obsBtn.setAttribute('aria-pressed', String(st.finish === 'obsidian'));
      }
      if (papBtn) {
        papBtn.textContent = t('dashboard.recap.finishPaper');
        papBtn.setAttribute('aria-pressed', String(st.finish === 'paper'));
      }
      if (els.hideProjBtn) {
        els.hideProjBtn.textContent = t('dashboard.recap.hideProjects');
        els.hideProjBtn.setAttribute('aria-pressed', String(st.hideProjects));
      }
      if (els.prevBtn) {
        els.prevBtn.textContent = t('dashboard.recap.prev');
        els.prevBtn.setAttribute('aria-label', `${t('dashboard.recap.prev')} (←)`);
      }
      if (els.nextBtn) {
        els.nextBtn.textContent = t('dashboard.recap.next');
        els.nextBtn.setAttribute('aria-label', `${t('dashboard.recap.next')} (→)`);
      }
      if (els.pauseBtn) {
        els.pauseBtn.textContent = t(st.paused ? 'dashboard.recap.resume' : 'dashboard.recap.pause');
        els.pauseBtn.setAttribute('aria-label', `${els.pauseBtn.textContent} (Space)`);
      }
      if (els.skipFinaleBtn) {
        els.skipFinaleBtn.textContent = t('dashboard.recap.skipToCard');
        els.skipFinaleBtn.setAttribute('aria-label', `${t('dashboard.recap.skipToCard')} (End)`);
      }
      if (els.replayBtn) {
        els.replayBtn.textContent = t('dashboard.recap.replay');
        els.replayBtn.setAttribute('aria-label', `${t('dashboard.recap.replay')} (Home)`);
      }
      if (els.keyHint) {
        els.keyHint.textContent = t('dashboard.recap.keyHint');
        els.keyHint.classList.toggle('is-gone', st.hintDismissed);
      }
      if (els.privBadge) els.privBadge.textContent = t('dashboard.recap.privacyBadge');
      if (els.copyBtn) els.copyBtn.textContent = t('dashboard.recap.copyPng');
      if (els.saveBtn) els.saveBtn.textContent = t('dashboard.recap.exportPng');
      els.ratioSeg?.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.ratio === st.ratio));
      });
    }

    function renderRangeSeg() {
      if (!els.rangeSeg) return;
      const thumb = els.rangeSeg.querySelector('.recap-seg-thumb');
      els.rangeSeg.innerHTML = '';
      if (thumb) els.rangeSeg.appendChild(thumb);
      const snap = st.snapshot;
      const ranges = snap?.availableRanges?.length ? snap.availableRanges : [{ id: 'rolling365', kind: 'rolling365' }];
      for (const r of ranges) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.range = r.id;
        b.setAttribute('aria-pressed', String(r.id === (snap?.rangeId || st.requestedRangeId)));
        const isRolling = r.kind === 'rolling365' || r.kind === 'rolling' || r.id === 'rolling365';
        b.textContent = isRolling ? t('dashboard.recap.rangeRolling12m') : r.id;
        b.onclick = () => {
          if (!st.snapshot || r.id === st.snapshot.rangeId) return;
          st.requestedRangeId = r.id;
          st.orbitYaw = 0;
          st.orbitPitch = 0;
          st.spotTool = '';
          st.lockSpot = '';
          rebuildSnapshot(true, false);
        };
        els.rangeSeg.appendChild(b);
      }
    }

    /** @param {boolean} [animate] */
    function buildChaptersDom(animate = false) {
      const snap = st.snapshot;
      if (!snap?.hasData) {
        if (els.chapters) els.chapters.innerHTML = '';
        if (els.stBars) els.stBars.innerHTML = '';
        return;
      }
      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      const ids = getChapterIds(snap);
      els.chapters.innerHTML = '';

      for (const id of ids) {
        const node = buildChapter(id, snap, f, animate);
        if (node) els.chapters.appendChild(node);
      }

      els.stBars.innerHTML = '';
      ids.forEach((id, i) => {
        const isStar = id === 'finale';
        const seg = document.createElement('button');
        seg.type = 'button';
        seg.className = `recap-st-seg${isStar ? ' is-star' : ''}`;
        seg.dataset.idx = String(i);
        seg.setAttribute('aria-label', t(CHAPTER_TITLES[/** @type {keyof typeof CHAPTER_TITLES} */ (id)] || 'dashboard.recap.chap.finale'));
        if (isStar) seg.textContent = '★';
        else seg.appendChild(document.createElement('i'));
        seg.onclick = () => { dismissHint(); setChapter(i, false); };
        els.stBars.appendChild(seg);
      });
    }

    /** @param {number} idx @param {boolean} [cold] @param {boolean} [preserveProgress] */
    function setChapter(idx, cold = false, preserveProgress = false) {
      const snap = st.snapshot;
      if (!snap?.hasData) return;
      const ids = getChapterIds(snap);
      const nextIdx = clamp(idx, 0, ids.length - 1);
      const nextId = ids[nextIdx];
      st.chap = nextIdx;
      st.chapId = nextId;
      if (!preserveProgress) {
        st.chapElapsedMs = 0;
        st.chapEnterAt = performance.now();
        st.orbitYaw = 0;
        st.orbitPitch = 0;
      }

      const isFinale = nextId === 'finale';
      const rm = isReducedMotion();
      if (nextId === 'clock') st.dialProg = (cold || rm) ? 1 : 0;
      else if (nextId === 'journey') st.riverProg = (cold || rm) ? 1 : 0;
      if (isFinale) markRangeSeen(snap.rangeId);
      else if (nextIdx === 0 && !cold && !preserveProgress) st.wv = rm ? 1 : 0.22;

      container.querySelectorAll('.recap-chap').forEach((/** @type {any} */ c) => {
        const isOn = c.dataset.chap === nextId;
        c.classList.toggle('act', isOn);
        if (isOn && !cold && !preserveProgress && !rm) {
          c.querySelectorAll('[data-drum-val]').forEach((/** @type {any} */ dEl) => {
            renderDrum(dEl, dEl.dataset.drumVal || '', true);
          });
        }
      });

      els.stage.dataset.ratio = isFinale ? st.ratio : '16:9';
      const finaleEl = els.chapters.querySelector('.recap-finale');
      if (finaleEl) finaleEl.setAttribute('data-ratio', st.ratio);

      const storyTotal = Math.max(1, ids.filter((id) => id !== 'finale').length);
      const chapTitle = t(CHAPTER_TITLES[/** @type {keyof typeof CHAPTER_TITLES} */ (nextId)] || 'dashboard.recap.chap.finale');
      const numStr = String(nextIdx + 1).padStart(2, '0');
      const totStr = String(storyTotal).padStart(2, '0');
      if (els.stTag) els.stTag.textContent = isFinale ? `★ ${posterPeriodStamp(snap)}` : `${numStr} / ${totStr} · ${chapTitle}`;
      if (els.topProgress) {
        els.topProgress.textContent = isFinale
          ? t('dashboard.recap.topProgressFinale', { year: posterPeriodStamp(snap) })
          : t('dashboard.recap.topProgressStory', { current: numStr, total: totStr, title: chapTitle });
      }

      const spec = chapterSpec(nextId, snap);
      if (els.scrim) els.scrim.dataset.scrim = spec.scrim;
      if (cold) {
        st.cam.yaw = spec.cam.yaw;
        st.cam.pitch = spec.cam.pitch;
        st.cam.zoom = spec.cam.zoom;
        st.cam.panX = spec.cam.panX;
        st.cam.panY = spec.cam.panY;
      }

      if (els.storyRail) els.storyRail.classList.toggle('is-active', !isFinale);
      if (els.finaleRail) els.finaleRail.classList.toggle('is-active', isFinale);
      if (els.prevBtn) els.prevBtn.disabled = nextIdx <= 0;
      if (els.nextBtn) els.nextBtn.disabled = isFinale;
      if (els.exportStatus && !isFinale) els.exportStatus.textContent = '';

      container.querySelectorAll('.recap-st-seg').forEach((/** @type {any} */ seg, /** @type {number} */ i) => {
        const barFill = seg.querySelector('i');
        seg.classList.toggle('done', i < nextIdx);
        seg.classList.toggle('act', i === nextIdx);
        if (barFill) {
          if (i < nextIdx) barFill.style.transform = 'scaleX(1)';
          else if (i > nextIdx) barFill.style.transform = 'scaleX(0)';
          else barFill.style.transform = `scaleX(${rm ? 1 : clamp(st.chapElapsedMs / STORY_CHAPTER_MS, 0, 1)})`;
        }
      });
      requestAnimationFrame(moveAllThumbs);
    }

    /** @param {boolean} [animate] @param {boolean} [cold] @param {boolean} [preserveProgress] */
    function syncView(animate = false, cold = false, preserveProgress = false) {
      const snap = st.snapshot;
      const has = Boolean(snap?.hasData);
      els.empty?.classList.toggle('is-off', has);
      els.stageWrap?.classList.toggle('is-off', !has);
      els.bottomBar?.classList.toggle('is-off', !has);
      applyFinish();
      syncBarLabels();
      if (!has) {
        if (els.topProgress) els.topProgress.textContent = '';
        return;
      }
      const ids = getChapterIds(snap);
      let targetIdx = 0;
      if (preserveProgress && st.chapId) {
        const preservedIdx = ids.indexOf(st.chapId);
        targetIdx = preservedIdx >= 0 ? preservedIdx : clamp(st.chap, 0, ids.length - 1);
      } else if (hasSeenRange(snap.rangeId) && !animate) {
        targetIdx = ids.length - 1;
      }
      setChapter(targetIdx, cold, preserveProgress);
    }

    /** @param {string} text */
    function showNote(text) {
      if (!els.artNote) return;
      els.artNote.textContent = text;
      els.artNote.dataset.show = text ? '1' : '0';
    }

    /** @param {any} snap */
    function peakPinLabel(snap) {
      if (!snap?.peak) return '';
      return `${shortMonthDay(snap.peak.date, st.locale).toUpperCase()} · ${fmtTok(snap.peak.tokens)}`;
    }

    function exportDataUrl() {
      const snap = st.snapshot;
      if (!snap?.hasData) return '';
      const activeSpot = st.spotTool || st.lockSpot;
      const spotItem = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
      const content = buildFinaleContent(snap);
      return renderFinalePng(snap, st.ratio, content, {
        finish: st.finish,
        spotTool: activeSpot,
        spotColor: spotItem ? spotItem.color : '',
        pkLabel: peakPinLabel(snap),
        orbitYaw: activeChapterId() === 'finale' ? st.orbitYaw : 0,
        orbitPitch: activeChapterId() === 'finale' ? st.orbitPitch : 0
      });
    }

    /** @param {HTMLCanvasElement | null} cv @param {number} fw @param {number} fh */
    function sizeCv(cv, fw, fh) {
      if (!cv) return null;
      const rc = cv.getBoundingClientRect();
      const w = Math.max(100, Math.round(rc.width || fw));
      const h = Math.max(100, Math.round(rc.height || fh));
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
      }
      const ctx = cv.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { ctx, w, h };
    }

    /** @param {number} now */
    function tick(now) {
      const dt = st.lastTickNow > 0 ? clamp(now - st.lastTickNow, 0, 80) : 16;
      st.lastTickNow = now;
      const snap = st.snapshot;
      const rm = isReducedMotion();
      if (els.shell) els.shell.setAttribute('data-rm', rm ? '1' : '0');

      if (snap?.hasData && st.active) {
        if (st.wv < 1) st.wv = rm ? 1 : Math.min(1, st.wv + 0.011);
        if (!st.dragging && (Math.abs(st.vy) > 0.00015 || Math.abs(st.vp) > 0.00015)) {
          st.orbitYaw += st.vy;
          st.orbitPitch = clamp(st.orbitPitch + st.vp, -0.35, 0.72);
          st.vy *= 0.90;
          st.vp *= 0.90;
        }
        const cid = activeChapterId();
        const spec = chapterSpec(cid, snap);
        const k = rm ? 1 : 0.085;
        if (!Number.isFinite(st.cam.yaw)) st.cam.yaw = spec.cam.yaw;
        if (!Number.isFinite(st.cam.pitch)) st.cam.pitch = spec.cam.pitch;
        if (!Number.isFinite(st.cam.zoom)) st.cam.zoom = spec.cam.zoom;
        if (!Number.isFinite(st.cam.panX)) st.cam.panX = spec.cam.panX;
        if (!Number.isFinite(st.cam.panY)) st.cam.panY = spec.cam.panY;
        st.cam.yaw = lerp(st.cam.yaw, spec.cam.yaw + st.orbitYaw, k);
        st.cam.pitch = lerp(st.cam.pitch, clamp(spec.cam.pitch + st.orbitPitch, 0.22, 1.30), k);
        st.cam.zoom = lerp(st.cam.zoom, spec.cam.zoom, k);
        st.cam.panX = lerp(st.cam.panX, spec.cam.panX, k);
        st.cam.panY = lerp(st.cam.panY, spec.cam.panY, k);

        const idle = (!rm && !st.dragging && !st.hovDate) ? Math.sin((now - st.t0) * 0.00072) * 0.022 : 0;
        const cView = { yaw: st.cam.yaw + idle, pitch: st.cam.pitch, zoom: st.cam.zoom, panX: st.cam.panX, panY: st.cam.panY };
        const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
        const activeSpot = cid === 'finale' ? (st.spotTool || st.lockSpot) : (cid === 'journey' ? st.journeyToolId : '');
        const spotObj = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
        const eraPhase = cid === 'journey' && st.activeEra >= 0 ? snap.phases[st.activeEra] : null;
        const topModelVendor = cid === 'models' && snap.topModel ? resolveModelVendor(snap.topModel.id) : '';
        const silkSpot = spotObj
          ? visibleVendorColor(spotObj.color, f)
          : (eraPhase ? visibleVendorColor(eraPhase.color, f) : (topModelVendor ? visibleVendorColor(vendorColorForId(topModelVendor), f) : ''));

        const bgInfo = sizeCv(els.bgCv, 960, 540);
        if (bgInfo) drawSilkBg(bgInfo.ctx, bgInfo.w, bgInfo.h, f, now, silkSpot, rm);

        const skyInfo = sizeCv(els.skyCv, 960, 540);
        if (skyInfo) {
          if (spec.sky) {
            skyTargets = drawSkyline(skyInfo.ctx, skyInfo.w, skyInfo.h, f, snap, cView, st.wv, {
              mode: spec.mode,
              hovDate: cid === 'finale' ? st.hovDate : '',
              spotTool: cid === 'finale' ? activeSpot : '',
              spotColor: spotObj ? spotObj.color : '',
              activeEra: st.activeEra,
              activeWd: st.activeWd,
              hidePin: Boolean(spec.hidePin),
              pkLabel: peakPinLabel(snap),
              artRect: spec.artRect,
              rm
            }, now, false, animMap);
          } else {
            skyInfo.ctx.clearRect(0, 0, skyInfo.w, skyInfo.h);
            skyTargets = [];
          }
        }

        const fxInfo = sizeCv(els.fxCv, 960, 540);
        if (fxInfo) {
          drawStageFx(fxInfo.ctx, fxInfo.w, fxInfo.h, f, snap, cid, now, rm, {
            chapEnterAt: st.chapEnterAt,
            t0: st.t0,
            ptrNx: st.ptrNx,
            ptrNy: st.ptrNy,
            t,
            fmtNum,
            vendorColorForId
          });
        }

        if (cid === 'clock' && snap.hasHourly) {
          st.dialProg = rm ? 1 : Math.min(1, st.dialProg + 0.032);
          const dialInfo = sizeCv(roleEl('dialCv'), 320, 320);
          if (dialInfo) drawClockDial(dialInfo.ctx, dialInfo.w, dialInfo.h, f, snap, st.dialProg, st.dialHour, now, rm, t);
        } else if (cid === 'journey' && snap.monthlyRiver?.hasRiver) {
          st.riverProg = rm ? 1 : Math.min(1, st.riverProg + 0.028);
          const rInfo = sizeCv(roleEl('riverCv'), 820, 140);
          if (rInfo) drawRiverCanvas(rInfo.ctx, rInfo.w, rInfo.h, f, snap, st.riverProg, st.riverIdx, st.journeyToolId, st.locale, t);
        }

        if (cid !== 'finale') {
          const ids = getChapterIds(snap);
          if (!st.paused && !st.stageHover && !st.hovInteract && !st.dragging && !rm && dt > 0) {
            st.chapElapsedMs += dt;
            const actFill = els.stBars?.querySelector('.recap-st-seg.act i');
            if (actFill) /** @type {HTMLElement} */ (actFill).style.transform = `scaleX(${clamp(st.chapElapsedMs / STORY_CHAPTER_MS, 0, 1)})`;
            if (st.chapElapsedMs >= STORY_CHAPTER_MS) {
              if (st.chap < ids.length - 1) setChapter(st.chap + 1, false);
              else st.chapElapsedMs = STORY_CHAPTER_MS;
            }
          } else if (rm) {
            const actFill = els.stBars?.querySelector('.recap-st-seg.act i');
            if (actFill) /** @type {HTMLElement} */ (actFill).style.transform = 'scaleX(1)';
          }
        }
      }
      st.rafId = requestAnimationFrame(tick);
    }
    let sx = 0;
    let sy = 0;
    els.stage.addEventListener('pointerenter', () => { st.stageHover = true; });
    els.stage.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => {
      if (e.target && /** @type {HTMLElement} */ (e.target).closest('button, .recap-izone')) return;
      st.dragging = true;
      st.vy = 0;
      st.vp = 0;
      sx = e.clientX;
      sy = e.clientY;
      st.downAt = performance.now();
      st.dragMoved = false;
      els.stage.setPointerCapture(e.pointerId);
      els.stage.style.transform = 'none';
    });
    els.stage.addEventListener('pointermove', (/** @type {PointerEvent} */ e) => {
      const r = els.stage.getBoundingClientRect();
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      if (r.width > 0 && r.height > 0) {
        st.ptrNx = clamp(px / r.width, 0, 1);
        st.ptrNy = clamp(py / r.height, 0, 1);
      }
      if (!isReducedMotion() && !st.dragging && r.width > 0 && r.height > 0) {
        els.stage.style.setProperty('--sx', `${(st.ptrNx * 100).toFixed(1)}%`);
        els.stage.style.setProperty('--sy', `${(st.ptrNy * 100).toFixed(1)}%`);
        els.stage.style.setProperty('--px', `${((st.ptrNx - 0.5) * 26).toFixed(1)}px`);
        els.stage.style.setProperty('--py', `${((st.ptrNy - 0.5) * 18).toFixed(1)}px`);
        els.stage.style.transform = `rotateX(${((0.5 - st.ptrNy) * 2.0).toFixed(2)}deg) rotateY(${((st.ptrNx - 0.5) * 2.4).toFixed(2)}deg)`;
      }
      if (st.dragging) {
        const dx = e.clientX - sx;
        const dy = e.clientY - sy;
        if (Math.hypot(dx, dy) > 4) st.dragMoved = true;
        st.vy = -dx * 0.0052;
        st.vp = dy * 0.0042;
        st.orbitYaw += st.vy;
        st.orbitPitch = clamp(st.orbitPitch + st.vp, -0.35, 0.72);
        sx = e.clientX;
        sy = e.clientY;
        st.hovDate = '';
        showNote('');
        return;
      }
      if (activeChapterId() === 'finale' && st.snapshot?.hasData) {
        let hit = '';
        for (let i = skyTargets.length - 1; i >= 0; i -= 1) {
          if (skyTargets[i].pg.some((/** @type {number[][]} */ p) => inPoly(px, py, p))) {
            hit = skyTargets[i].c.date;
            break;
          }
        }
        st.hovDate = hit;
        if (hit) {
          const cell = st.snapshot.cells.find((/** @type {any} */ x) => x.date === hit);
          showNote(cell?.active
            ? `${cell.date} · ${fmtTok(cell.tokens)}${cell.topClientLabel ? ` · ${cell.topClientLabel}` : ''}`
            : `${hit} · ${t('dashboard.recap.restDay')}`);
        } else {
          showNote('');
        }
      }
    });
    const endStagePtr = (/** @type {PointerEvent} */ e) => {
      const quickTap = st.dragging && !st.dragMoved && (performance.now() - st.downAt <= 260) && e.type === 'pointerup';
      if (quickTap && activeChapterId() !== 'finale') {
        const r = els.stage.getBoundingClientRect();
        const nx = (e.clientX - r.left) / Math.max(1, r.width);
        const ids = getChapterIds(st.snapshot);
        dismissHint();
        if (nx <= 0.30 && st.chap > 0) setChapter(st.chap - 1, false);
        else if (nx > 0.30 && st.chap < ids.length - 1) setChapter(st.chap + 1, false);
      }
      st.dragging = false;
    };
    els.stage.addEventListener('pointerup', endStagePtr);
    els.stage.addEventListener('pointercancel', endStagePtr);
    els.stage.addEventListener('pointerleave', () => {
      st.stageHover = false;
      st.hovInteract = false;
      st.dragging = false;
      st.hovDate = '';
      st.ptrNx = 0.5;
      st.ptrNy = 0.5;
      showNote('');
      els.stage.style.transform = 'none';
    });

    container.querySelectorAll('[data-finish]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        st.finish = b.dataset.finish;
        buildChaptersDom(false);
        syncView(false, true, true);
      };
    });
    container.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        st.ratio = b.dataset.ratio;
        syncBarLabels();
        const finaleEl = els.chapters?.querySelector('.recap-finale');
        if (finaleEl) finaleEl.setAttribute('data-ratio', st.ratio);
        els.stage.dataset.ratio = activeChapterId() === 'finale' ? st.ratio : '16:9';
        if (els.scrim && activeChapterId() === 'finale') {
          els.scrim.dataset.scrim = st.ratio === '16:9' ? 'left' : 'top';
        }
        requestAnimationFrame(moveAllThumbs);
      };
    });
    if (els.hideProjBtn) {
      els.hideProjBtn.onclick = () => {
        st.hideProjects = !st.hideProjects;
        buildChaptersDom(false);
        syncView(false, true, true);
      };
    }
    els.replayBtn.onclick = () => {
      if (st.pendingRefresh) {
        st.historyRef = st.latestHistory;
        st.sessionsRef = st.latestSessions;
        st.projectsRef = st.latestProjects;
        st.deviceNamesRef = st.latestDeviceNames;
        st.pendingRefresh = false;
        rebuildSnapshot(false, false);
      }
      st.paused = false;
      st.wv = isReducedMotion() ? 1 : 0.22;
      setChapter(0, false);
    };
    els.pauseBtn.onclick = () => { dismissHint(); st.paused = !st.paused; syncBarLabels(); };
    els.prevBtn.onclick = () => { dismissHint(); if (st.chap > 0) setChapter(st.chap - 1, false); };
    els.nextBtn.onclick = () => {
      dismissHint();
      const ids = getChapterIds(st.snapshot);
      if (st.chap < ids.length - 1) setChapter(st.chap + 1, false);
    };
    els.skipFinaleBtn.onclick = () => {
      dismissHint();
      const ids = getChapterIds(st.snapshot);
      setChapter(ids.length - 1, false);
    };
    if (els.keyHint) els.keyHint.onclick = dismissHint;

    els.copyBtn.onclick = async () => {
      const dataUrl = exportDataUrl();
      if (!dataUrl) return;
      try {
        if (typeof options.copyImage === 'function') {
          await options.copyImage(dataUrl);
        } else if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
          const blob = await (await fetch(dataUrl)).blob();
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        } else {
          throw new Error('clipboard-unavailable');
        }
        els.exportStatus.textContent = t('dashboard.recap.copiedStatus', { ratio: st.ratio });
      } catch (_) {
        els.exportStatus.textContent = t('dashboard.recap.exportFailed');
      }
    };
    els.saveBtn.onclick = async () => {
      const dataUrl = exportDataUrl();
      if (!dataUrl) return;
      const defaultName = `token-monitor-recap-${st.snapshot?.rangeId || 'year'}-${st.ratio.replace(':', 'x')}-${st.finish}.png`;
      try {
        if (typeof options.saveImage === 'function') {
          const res = await options.saveImage({ dataUrl, defaultName });
          if (res?.canceled) return;
        } else {
          const a = document.createElement('a');
          a.download = defaultName;
          a.href = dataUrl;
          a.click();
        }
        els.exportStatus.textContent = t('dashboard.recap.savedStatus', { ratio: st.ratio });
      } catch (_) {
        els.exportStatus.textContent = t('dashboard.recap.exportFailed');
      }
    };

    const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
      if (!st.active || !st.snapshot?.hasData) return;
      const activeEl = /** @type {HTMLElement | null} */ (document.activeElement);
      if (activeEl && activeEl.closest('input, textarea, select, [popover]:popover-open')) return;
      const ids = getChapterIds(st.snapshot);
      const isFinale = activeChapterId() === 'finale';
      if (e.key === 'ArrowRight' && st.chap < ids.length - 1) {
        e.preventDefault();
        dismissHint();
        setChapter(st.chap + 1, false);
      } else if (e.key === 'ArrowLeft' && st.chap > 0) {
        e.preventDefault();
        dismissHint();
        setChapter(st.chap - 1, false);
      } else if (e.key === 'Home') {
        e.preventDefault();
        dismissHint();
        els.replayBtn.click();
      } else if (e.key === 'End' && !isFinale) {
        e.preventDefault();
        dismissHint();
        setChapter(ids.length - 1, false);
      } else if (e.code === 'Space' && !isFinale && (!activeEl || activeEl === document.body || container.contains(activeEl))) {
        e.preventDefault();
        els.pauseBtn.click();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    /** @param {boolean} [animateReveal] @param {boolean} [preserveProgress] */
    function rebuildSnapshot(animateReveal = false, preserveProgress = false) {
      const snap = model.buildRecapSnapshot(st.historyRef, {
        todayKey: options.getTodayKey ? options.getTodayKey() : '',
        rangeId: st.requestedRangeId,
        clientLabel: options.clientLabel,
        vendorColor: options.vendorColor,
        sessions: st.sessionsRef || [],
        projects: st.projectsRef || [],
        deviceNames: st.deviceNamesRef || {}
      });
      st.snapshot = snap;
      st.activeWd = snap.topWeekday;
      if (snap.rangeId) st.requestedRangeId = snap.rangeId;
      preloadBrandIcons(snap);
      animMap.clear();
      syncBarLabels();
      renderRangeSeg();
      const shouldAnimate = Boolean(animateReveal && !preserveProgress && !hasSeenRange(snap.rangeId));
      buildChaptersDom(shouldAnimate);
      if ((!st.coldInitialized && snap?.hasData && !animateReveal) || (preserveProgress && snap?.hasData)) {
        st.coldInitialized = true;
        const chaps = Array.from(container.querySelectorAll('.recap-chap'));
        chaps.forEach((/** @type {any} */ c) => { c.style.transition = 'none'; });
        syncView(false, true, preserveProgress);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          chaps.forEach((/** @type {any} */ c) => { c.style.transition = ''; });
        }));
      } else {
        syncView(animateReveal, !animateReveal, false);
      }
    }

    /** @param {any} payload */
    function update(payload = {}) {
      if (payload.locale) st.locale = payload.locale;
      if (payload.currency) st.currency = payload.currency;
      if (typeof payload.reduceMotion === 'boolean') st.reduceMotion = payload.reduceMotion;
      const nextSettingsKey = `${st.locale}|${st.currency}|${payload.vendorKey || ''}|${st.reduceMotion}`;
      const deviceChanged = payload.deviceId !== undefined && payload.deviceId !== st.deviceId;
      const historyChanged = payload.history !== st.historyRef;
      const settingsChanged = nextSettingsKey !== st.settingsKey;

      if (deviceChanged) {
        st.deviceId = payload.deviceId;
        st.requestedRangeId = '';
        st.lockSpot = '';
        st.lockEra = -1;
        st.activeEra = -1;
        st.dialHour = -1;
        st.riverIdx = -1;
        st.journeyToolId = '';
        st.journeyLockId = '';
        st.sessionsRef = null;
        st.projectsRef = null;
        st.deviceNamesRef = undefined;
        st.hasSessions = false;
        st.hasProjects = false;
        st.pendingRefresh = false;
      }

      const incomingSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
      const incomingProjects = Array.isArray(payload.projects) ? payload.projects : [];
      const effectiveSessions = incomingSessions.length > 0 ? incomingSessions : (st.sessionsRef || []);
      const effectiveProjects = incomingProjects.length > 0 ? incomingProjects : (st.projectsRef || []);
      const effectiveDeviceNames = payload.deviceNames || st.deviceNamesRef || {};
      st.latestHistory = payload.history;
      st.latestSessions = effectiveSessions;
      st.latestProjects = effectiveProjects;
      st.latestDeviceNames = effectiveDeviceNames;

      const detailArrived = (!st.hasSessions && effectiveSessions.length > 0)
        || (!st.hasProjects && effectiveProjects.length > 0);
      const mustRebuildNow = !st.snapshot || !st.snapshot.hasData || deviceChanged || settingsChanged || detailArrived;

      if (mustRebuildNow) {
        const preserveProgress = Boolean(st.snapshot?.hasData) && !deviceChanged && !settingsChanged && detailArrived;
        st.historyRef = payload.history;
        st.sessionsRef = effectiveSessions;
        st.projectsRef = effectiveProjects;
        st.deviceNamesRef = effectiveDeviceNames;
        st.hasSessions = effectiveSessions.length > 0;
        st.hasProjects = effectiveProjects.length > 0;
        st.detailKey = payload.detailKey || '';
        st.settingsKey = nextSettingsKey;
        st.pendingRefresh = false;
        rebuildSnapshot(false, preserveProgress);
      } else if (historyChanged || payload.detailKey !== st.detailKey) {
        st.detailKey = payload.detailKey || '';
        st.pendingRefresh = true;
      } else {
        requestAnimationFrame(moveAllThumbs);
      }
    }

    /** @param {boolean} active */
    function setActive(active) {
      const next = Boolean(active);
      if (st.active === next) return;
      st.active = next;
      if (next) {
        st.lastTickNow = performance.now();
        if (st.pendingRefresh) {
          st.historyRef = st.latestHistory;
          st.sessionsRef = st.latestSessions;
          st.projectsRef = st.latestProjects;
          st.deviceNamesRef = st.latestDeviceNames;
          st.hasSessions = Array.isArray(st.sessionsRef) && st.sessionsRef.length > 0;
          st.hasProjects = Array.isArray(st.projectsRef) && st.projectsRef.length > 0;
          st.pendingRefresh = false;
          rebuildSnapshot(false, true);
        }
        requestAnimationFrame(moveAllThumbs);
        if (!st.rafId) st.rafId = requestAnimationFrame(tick);
      } else if (st.rafId) {
        cancelAnimationFrame(st.rafId);
        st.rafId = 0;
      }
    }

    function destroy() {
      setActive(false);
      document.removeEventListener('keydown', onKeyDown);
      container.innerHTML = '';
    }

    return {
      update,
      setActive,
      resize: () => requestAnimationFrame(moveAllThumbs),
      destroy
    };
  }

  return {
    createRecapController
  };
});
