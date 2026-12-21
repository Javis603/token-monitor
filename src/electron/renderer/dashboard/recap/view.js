// @ts-check
'use strict';

// Recap controller: owns the stage, the story clock and the export actions.
// One canvas paints the colour field and the active chapter's graphic; the
// chapter copy sits above it as DOM.
(function exposeRecapView(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const kit = isNode ? require('./kit') : win?.TokenMonitorRecapKit;
  const skyline = isNode ? require('./skyline') : win?.TokenMonitorRecapSkyline;
  const scenes = isNode ? require('./scenes') : win?.TokenMonitorRecapScenes;
  const chaptersApi = isNode ? require('./chapters') : win?.TokenMonitorRecapChapters;
  const api = factory(kit, skyline, scenes, chaptersApi);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapView = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} kit @param {any} skyline @param {any} scenes @param {any} chaptersApi */ function createRecapViewApi(kit, skyline, scenes, chaptersApi) {
  const {
    FINISHES,
    STORY_CHAPTER_MS,
    SEEN_STORAGE_PREFIX,
    CHAPTER_TITLES,
    FALLBACK_SANS,
    FALLBACK_MONO,
    clamp,
    seg,
    mixRgb,
    rgba,
    chapterAccent,
    defaultDuration,
    shortMonthDay,
    readStorage,
    writeStorage,
    preloadBrandIcons
  } = kit;
  const { SKYLINE_CHAPTERS, poseFor, hitTest } = skyline;
  const { heroProgress, drawBackdrop, drawScene, renderPosterPng } = scenes;
  const { createRecapChapterBuilder } = chaptersApi;

  const SCENE_FADE_MS = 260;
  const ICON_PREV = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_NEXT = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5v9M10.5 3.5v9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const ICON_PLAY = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.6v8.8a.4.4 0 0 0 .6.34l7-4.4a.4.4 0 0 0 0-.68l-7-4.4a.4.4 0 0 0-.6.34Z" fill="currentColor"/></svg>';

  /** @param {HTMLElement} root */
  function buildDomShell(root) {
    root.innerHTML = `
      <div class="dash-recap-shell" data-role="shell" data-finish="obsidian">
        <div class="recap-empty is-off" data-role="empty">
          <h3 data-role="emptyTitle"></h3>
          <p data-role="emptyBody"></p>
        </div>
        <section class="recap-stage" data-role="stage" data-finish="obsidian">
          <canvas class="recap-cv" data-role="cv" aria-hidden="true"></canvas>
          <div class="recap-chaps" data-role="chapters"></div>
          <div class="recap-chip" data-role="chip" role="status"></div>
          <div class="recap-head">
            <div class="recap-progress" data-role="stBars"></div>
            <div class="recap-brand">
              <span class="recap-brand-mark row-icon row-icon-token-monitor" aria-hidden="true"></span>
              <span class="recap-brand-name">Token Monitor</span>
              <span class="recap-chap-tag" data-role="stTag"></span>
            </div>
          </div>
        </section>
        <footer class="recap-bar" data-role="bottomBar">
          <div class="recap-bar-grp">
            <div class="recap-seg" data-seg="range"></div>
            <div class="recap-seg" data-seg="finish">
              <button type="button" data-finish="obsidian" aria-pressed="true"></button>
              <button type="button" data-finish="paper" aria-pressed="false"></button>
            </div>
            <button type="button" class="recap-btn" data-act="hideProj" aria-pressed="false"></button>
          </div>
          <div class="recap-bar-grp is-on" data-role="storyRail">
            <button type="button" class="recap-btn is-icon" data-act="prev">${ICON_PREV}</button>
            <button type="button" class="recap-btn is-icon" data-act="pause">${ICON_PAUSE}</button>
            <button type="button" class="recap-btn is-icon" data-act="next">${ICON_NEXT}</button>
            <button type="button" class="recap-btn" data-act="skipFinale"></button>
          </div>
          <div class="recap-bar-grp" data-role="finaleRail">
            <span class="recap-export-status" data-role="exportStatus" role="status"></span>
            <button type="button" class="recap-btn" data-act="replay"></button>
            <div class="recap-seg" data-seg="ratio">
              <button type="button" data-ratio="16:9" aria-pressed="true">16:9</button>
              <button type="button" data-ratio="1:1" aria-pressed="false">1:1</button>
              <button type="button" data-ratio="4:5" aria-pressed="false">4:5</button>
            </div>
            <button type="button" class="recap-btn" data-act="copy"></button>
            <button type="button" class="recap-btn is-primary" data-act="save"></button>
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
      empty: roleEl('empty'),
      emptyTitle: roleEl('emptyTitle'),
      emptyBody: roleEl('emptyBody'),
      bottomBar: roleEl('bottomBar'),
      storyRail: roleEl('storyRail'),
      finaleRail: roleEl('finaleRail'),
      stage: roleEl('stage'),
      cv: roleEl('cv'),
      stBars: roleEl('stBars'),
      stTag: roleEl('stTag'),
      chapters: roleEl('chapters'),
      chip: roleEl('chip'),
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
      prevChapId: '',
      chapEnterAt: performance.now(),
      chapElapsedMs: 0,
      paused: false,
      holding: false,
      downAt: 0,
      dragged: false,
      dragX: 0,
      dragY: 0,
      orbitYaw: 0,
      orbitPitch: 0,
      spinYaw: 0,
      spinPitch: 0,
      hovDate: '',
      cam: /** @type {any} */ (null),
      prevCam: /** @type {any} */ (null),
      active: false,
      rafId: 0,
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
      snapshot: /** @type {any} */ (null),
      finaleContent: /** @type {any} */ (null),
      fonts: { sans: FALLBACK_SANS, mono: FALLBACK_MONO },
      field: /** @type {number[] | null} */ (null)
    };

    // Each skyline tower's drawn height and colour, carried between frames.
    /** @type {Map<string, any>} */
    const skyState = new Map();
    /** @type {any[]} */
    let skyTargets = [];
    const isSkyline = (/** @type {string} */ id) => SKYLINE_CHAPTERS.includes(id);

    /** @type {Map<string, Array<{ el: HTMLElement, render: (p: number) => string }>>} */
    const counterMap = new Map();

    /** @type {(k: string, p?: Record<string, unknown>) => string} */
    const t = (k, p) => options.t(k, p);
    const fmtTok = (/** @type {number} */ v) => options.formatTokens(v);
    const fmtDur = (/** @type {number} */ ms) => (options.formatDuration ? options.formatDuration(ms) : defaultDuration(ms));
    const fmtCost = (/** @type {number} */ usd, /** @type {number} */ unp) => options.formatCost(usd, unp);
    const fmtNum = (/** @type {number} */ v, maxFrac = 0) =>
      new Intl.NumberFormat(st.locale || 'en-US', { maximumFractionDigits: maxFrac }).format(Number(v) || 0);
    const isReducedMotion = () => Boolean(st.reduceMotion || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    const finish = () => FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];

    /** @param {string} rangeId */
    const hasSeenRange = (rangeId) => Boolean(rangeId && readStorage(`${SEEN_STORAGE_PREFIX}${rangeId}`) === '1');
    /** @param {string} rangeId */
    const markRangeSeen = (rangeId) => { if (rangeId) writeStorage(`${SEEN_STORAGE_PREFIX}${rangeId}`, '1'); };

    const { buildFinaleContent, buildChapter } = createRecapChapterBuilder({
      st,
      model,
      t,
      fmtTok,
      fmtDur,
      fmtCost,
      fmtNum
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

    function applyFinish() {
      const f = finish();
      els.shell.setAttribute('data-finish', f.id);
      els.stage.setAttribute('data-finish', f.id);
      const s = els.stage.style;
      s.setProperty('--rc-bg', rgba(f.bg, 1));
      s.setProperty('--rc-fg', rgba(f.fg, 1));
      s.setProperty('--rc-fg-2', rgba(f.fg, f.light ? 0.74 : 0.76));
      s.setProperty('--rc-fg-3', rgba(f.fg, f.light ? 0.56 : 0.56));
      s.setProperty('--rc-line', rgba(f.fg, f.light ? 0.16 : 0.16));
      const cs = getComputedStyle(els.stage);
      st.fonts = {
        sans: cs.fontFamily || FALLBACK_SANS,
        mono: cs.getPropertyValue('--rc-mono').trim() || FALLBACK_MONO
      };
    }

    function syncBarLabels() {
      els.emptyTitle.textContent = t('dashboard.recap.emptyTitle');
      els.emptyBody.textContent = t('dashboard.recap.emptyBody');
      /** @param {HTMLElement | null} btn @param {string} label @param {string} [key] */
      const labelIcon = (btn, label, key) => {
        if (!btn) return;
        btn.setAttribute('aria-label', key ? `${label} (${key})` : label);
      };
      const obsBtn = els.finishSeg.querySelector('[data-finish="obsidian"]');
      const papBtn = els.finishSeg.querySelector('[data-finish="paper"]');
      obsBtn.textContent = t('dashboard.recap.finishObsidian');
      obsBtn.setAttribute('aria-pressed', String(st.finish === 'obsidian'));
      papBtn.textContent = t('dashboard.recap.finishPaper');
      papBtn.setAttribute('aria-pressed', String(st.finish === 'paper'));
      els.hideProjBtn.textContent = t('dashboard.recap.hideProjects');
      els.hideProjBtn.setAttribute('aria-pressed', String(st.hideProjects));
      labelIcon(els.prevBtn, t('dashboard.recap.prev'), '←');
      labelIcon(els.nextBtn, t('dashboard.recap.next'), '→');
      els.pauseBtn.innerHTML = st.paused ? ICON_PLAY : ICON_PAUSE;
      labelIcon(els.pauseBtn, t(st.paused ? 'dashboard.recap.resume' : 'dashboard.recap.pause'), 'Space');
      els.skipFinaleBtn.textContent = t('dashboard.recap.skipToCard');
      els.replayBtn.textContent = t('dashboard.recap.replay');
      els.copyBtn.textContent = t('dashboard.recap.copyPng');
      els.saveBtn.textContent = t('dashboard.recap.exportPng');
      els.ratioSeg.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.ratio === st.ratio));
      });
    }

    function renderRangeSeg() {
      els.rangeSeg.innerHTML = '';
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
          rebuildSnapshot(true, false);
        };
        els.rangeSeg.appendChild(b);
      }
    }

    function buildChaptersDom() {
      const snap = st.snapshot;
      counterMap.clear();
      els.chapters.innerHTML = '';
      els.stBars.innerHTML = '';
      if (!snap?.hasData) return;
      const f = finish();
      const ids = getChapterIds(snap);
      st.finaleContent = buildFinaleContent(snap);
      for (const id of ids) {
        const built = buildChapter(id, snap, f);
        if (!built) continue;
        els.chapters.appendChild(built.node);
        counterMap.set(id, built.counters);
      }
      ids.forEach((id, i) => {
        const segBtn = document.createElement('button');
        segBtn.type = 'button';
        segBtn.className = 'recap-st-seg';
        segBtn.dataset.idx = String(i);
        segBtn.setAttribute('aria-label', t(CHAPTER_TITLES[/** @type {keyof typeof CHAPTER_TITLES} */ (id)] || 'dashboard.recap.chap.finale'));
        segBtn.appendChild(document.createElement('i'));
        segBtn.onclick = (e) => { e.stopPropagation(); setChapter(i, false); };
        els.stBars.appendChild(segBtn);
      });
    }

    /** Settle every counter on its final value. @param {string} id */
    function settleCounters(id) {
      for (const counter of counterMap.get(id) || []) counter.el.textContent = counter.render(1);
    }

    /** @param {number} idx @param {boolean} [cold] @param {boolean} [preserveProgress] */
    function setChapter(idx, cold = false, preserveProgress = false) {
      const snap = st.snapshot;
      if (!snap?.hasData) return;
      const ids = getChapterIds(snap);
      const nextIdx = clamp(idx, 0, ids.length - 1);
      const nextId = ids[nextIdx];
      const changed = nextId !== st.chapId;
      if (st.chapId) settleCounters(st.chapId);
      st.prevChapId = changed && !cold ? st.chapId : '';
      st.prevCam = st.cam;
      st.chap = nextIdx;
      st.chapId = nextId;
      if (!preserveProgress) {
        // Every chapter opens on its own camera with the city rising afresh.
        st.cam = null;
        st.orbitYaw = 0;
        st.orbitPitch = 0;
        st.spinYaw = 0;
        st.spinPitch = 0;
        skyState.clear();
      }
      setHover(null);
      if (!preserveProgress) {
        st.chapElapsedMs = 0;
        // A cold open shows the chapter already settled.
        st.chapEnterAt = cold ? performance.now() - 60_000 : performance.now();
      }
      const isFinale = nextId === 'finale';
      if (isFinale) markRangeSeen(snap.rangeId);

      container.querySelectorAll('.recap-chap').forEach((/** @type {any} */ c) => {
        const isOn = c.dataset.chap === nextId;
        if (isOn && !preserveProgress && c.classList.contains('is-on')) {
          // Restart the entrance when the same chapter is replayed.
          c.classList.remove('is-on');
          void c.offsetWidth;
        }
        c.classList.toggle('is-on', isOn);
        c.classList.toggle('is-cold', isOn && (cold || preserveProgress));
      });

      els.stage.dataset.chap = nextId;
      const storyTotal = Math.max(1, ids.filter((id) => id !== 'finale').length);
      els.stTag.textContent = isFinale
        ? ''
        : `${String(nextIdx + 1).padStart(2, '0')} / ${String(storyTotal).padStart(2, '0')}`;
      els.storyRail.classList.toggle('is-on', !isFinale);
      els.finaleRail.classList.toggle('is-on', isFinale);
      els.prevBtn.disabled = nextIdx <= 0;
      if (!isFinale) els.exportStatus.textContent = '';
      syncProgressBars();
    }

    function syncProgressBars() {
      const rm = isReducedMotion();
      container.querySelectorAll('.recap-st-seg').forEach((/** @type {any} */ segBtn, /** @type {number} */ i) => {
        const fill = segBtn.firstElementChild;
        segBtn.classList.toggle('is-done', i < st.chap);
        segBtn.classList.toggle('is-act', i === st.chap);
        segBtn.setAttribute('aria-current', i === st.chap ? 'step' : 'false');
        if (!fill) return;
        const amount = i < st.chap ? 1 : (i > st.chap ? 0 : (rm || st.chapId === 'finale' ? 1 : clamp(st.chapElapsedMs / STORY_CHAPTER_MS, 0, 1)));
        fill.style.transform = `scaleX(${amount})`;
      });
    }

    /** @param {boolean} [animate] @param {boolean} [cold] @param {boolean} [preserveProgress] */
    function syncView(animate = false, cold = false, preserveProgress = false) {
      const snap = st.snapshot;
      const has = Boolean(snap?.hasData);
      els.empty.classList.toggle('is-off', has);
      els.stage.classList.toggle('is-off', !has);
      els.bottomBar.classList.toggle('is-off', !has);
      applyFinish();
      syncBarLabels();
      if (!has) return;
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

    /** Show which day the pointer is on. @param {any} cell @param {number} [x] @param {number} [y] */
    function setHover(cell, x = 0, y = 0) {
      st.hovDate = cell ? cell.date : '';
      els.chip.classList.toggle('is-on', Boolean(cell));
      if (!cell) return;
      const day = shortMonthDay(cell.date, st.locale);
      els.chip.textContent = cell.active
        ? `${day} · ${fmtTok(cell.tokens)}${cell.topClientLabel ? ` · ${cell.topClientLabel}` : ''}`
        : `${day} · ${t('dashboard.recap.restDay')}`;
      els.chip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) translate(-50%, -150%)`;
    }

    /** The settled camera for a chapter, with the user's orbit applied. @param {string} id @param {number} sceneT @param {boolean} rm */
    function targetCamera(id, sceneT, rm) {
      const pose = poseFor(id, st.snapshot, sceneT, rm);
      // The model is drawn for a camera in front of it; keep the orbit there.
      return { ...pose, yaw: clamp(pose.yaw + st.orbitYaw, -1.05, 1.05), pitch: clamp(pose.pitch + st.orbitPitch, 0.16, 1.5) };
    }

    /** @param {string} id @param {number} sceneT @param {boolean} rm @param {{ cam?: any, sky?: Map<string, any> | null, dt?: number, hovDate?: string }} [live] */
    function sceneEnv(id, sceneT, rm, live = {}) {
      const f = finish();
      return {
        cam: live.cam || targetCamera(id, sceneT, rm),
        sky: live.sky || null,
        dt: live.dt,
        hovDate: live.hovDate || '',
        snap: st.snapshot,
        f,
        t: sceneT,
        accent: chapterAccent(id, st.snapshot, f),
        locale: st.locale,
        sans: st.fonts.sans,
        mono: st.fonts.mono,
        tr: t,
        fmtTok,
        fmtNum,
        hideProjects: st.hideProjects,
        rm,
        ratio: st.ratio,
        content: st.finaleContent
      };
    }

    function exportDataUrl() {
      if (!st.snapshot?.hasData) return '';
      // The card is exported from the angle it is being viewed at.
      return renderPosterPng(st.ratio, sceneEnv('finale', 60_000, true));
    }

    /** @param {HTMLCanvasElement} cv */
    function sizeCv(cv) {
      const rc = cv.getBoundingClientRect();
      const w = Math.round(rc.width);
      const h = Math.round(rc.height);
      if (w < 40 || h < 40) return null;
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
      const dt = clamp(now - st.lastTickNow, 0, 80);
      st.lastTickNow = now;
      const snap = st.snapshot;
      const rm = isReducedMotion();
      els.shell.setAttribute('data-rm', rm ? '1' : '0');

      if (snap?.hasData && st.active) {
        const cid = activeChapterId();
        const sceneT = rm ? 60_000 : now - st.chapEnterAt;
        const info = sizeCv(els.cv);
        if (info) {
          const f = finish();
          const accent = chapterAccent(cid, snap, f);
          // The floor light drifts from one chapter's colour to the next rather than cutting.
          st.field = rm || !st.field ? accent : mixRgb(st.field, accent, 1 - Math.exp(-dt / 320));
          if (isSkyline(cid)) {
            // A dragged orbit keeps a little momentum, then the camera eases to rest.
            if (!st.holding && (Math.abs(st.spinYaw) > 0.0002 || Math.abs(st.spinPitch) > 0.0002)) {
              st.orbitYaw = clamp(st.orbitYaw + st.spinYaw, -0.8, 0.8);
              st.orbitPitch = clamp(st.orbitPitch + st.spinPitch, -0.3, 0.9);
              st.spinYaw *= 0.9;
              st.spinPitch *= 0.9;
            }
            const goal = targetCamera(cid, sceneT, rm);
            const k = rm || !st.cam ? 1 : 1 - Math.exp(-dt / 140);
            st.cam = st.cam
              ? Object.fromEntries(Object.entries(goal).map(([key, v]) => [key, st.cam[key] + (v - st.cam[key]) * k]))
              : goal;
          }
          const { ctx, w, h } = info;
          ctx.globalAlpha = 1;
          drawBackdrop(ctx, 0, 0, w, h, f, st.field);
          const fadeOut = rm ? 1 : seg(sceneT, 0, SCENE_FADE_MS);
          if (st.prevChapId && fadeOut < 1) {
            ctx.globalAlpha = 1 - fadeOut;
            drawScene(ctx, w, h, st.prevChapId, sceneEnv(st.prevChapId, 60_000, true, { cam: st.prevCam }));
            ctx.globalAlpha = 1;
          }
          skyTargets = drawScene(ctx, w, h, cid, sceneEnv(cid, sceneT, rm, { cam: st.cam, sky: skyState, dt, hovDate: st.hovDate }));
        }

        const p = heroProgress(cid, sceneT, rm);
        for (const counter of counterMap.get(cid) || []) {
          const text = counter.render(p);
          if (counter.el.textContent !== text) counter.el.textContent = text;
        }

        if (cid !== 'finale' && !rm && !st.paused && !st.holding && !st.hovDate) {
          st.chapElapsedMs += dt;
          const ids = getChapterIds(snap);
          if (st.chapElapsedMs >= STORY_CHAPTER_MS) {
            if (st.chap < ids.length - 1) setChapter(st.chap + 1, false);
            else st.chapElapsedMs = STORY_CHAPTER_MS;
          }
        }
        const actFill = /** @type {HTMLElement | null} */ (els.stBars.querySelector('.recap-st-seg.is-act i'));
        if (actFill) {
          const amount = rm || cid === 'finale' ? 1 : clamp(st.chapElapsedMs / STORY_CHAPTER_MS, 0, 1);
          actFill.style.transform = `scaleX(${amount})`;
        }
      }
      st.rafId = requestAnimationFrame(tick);
    }

    // Press and hold pauses; a quick tap steps back (left third) or forward.
    // On skyline chapters a drag orbits the city and the pointer names a day.
    els.stage.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => {
      if (/** @type {HTMLElement} */ (e.target).closest('button')) return;
      st.holding = true;
      st.dragged = false;
      st.downAt = performance.now();
      st.dragX = e.clientX;
      st.dragY = e.clientY;
      st.spinYaw = 0;
      st.spinPitch = 0;
      els.stage.setPointerCapture(e.pointerId);
    });
    els.stage.addEventListener('pointermove', (/** @type {PointerEvent} */ e) => {
      const cid = activeChapterId();
      if (!isSkyline(cid) || !st.snapshot?.hasData) return;
      if (st.holding) {
        const dx = e.clientX - st.dragX;
        const dy = e.clientY - st.dragY;
        if (!st.dragged && Math.hypot(dx, dy) < 4) return;
        st.dragged = true;
        st.dragX = e.clientX;
        st.dragY = e.clientY;
        st.spinYaw = -dx * 0.003;
        st.spinPitch = dy * 0.003;
        st.orbitYaw = clamp(st.orbitYaw + st.spinYaw, -0.8, 0.8);
        st.orbitPitch = clamp(st.orbitPitch + st.spinPitch, -0.3, 0.9);
        setHover(null);
        return;
      }
      const r = els.stage.getBoundingClientRect();
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      const cell = hitTest(skyTargets, px, py);
      if ((cell?.date || '') !== st.hovDate || cell) setHover(cell, px, py);
    });
    const endHold = (/** @type {PointerEvent} */ e) => {
      const quickTap = st.holding && !st.dragged && e.type === 'pointerup' && performance.now() - st.downAt <= 260;
      st.holding = false;
      if (!quickTap || activeChapterId() === 'finale') return;
      const r = els.stage.getBoundingClientRect();
      const nx = (e.clientX - r.left) / Math.max(1, r.width);
      const ids = getChapterIds(st.snapshot);
      if (nx <= 0.3 && st.chap > 0) setChapter(st.chap - 1, false);
      else if (nx > 0.3 && st.chap < ids.length - 1) setChapter(st.chap + 1, false);
    };
    els.stage.addEventListener('pointerup', endHold);
    els.stage.addEventListener('pointercancel', endHold);
    els.stage.addEventListener('pointerleave', () => {
      st.holding = false;
      setHover(null);
    });

    container.querySelectorAll('[data-finish]').forEach((/** @type {any} */ b) => {
      if (b.tagName !== 'BUTTON') return;
      b.onclick = () => {
        st.finish = b.dataset.finish;
        st.field = null;
        applyFinish();
        buildChaptersDom();
        syncView(false, true, true);
      };
    });
    container.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        if (st.ratio === b.dataset.ratio) return;
        st.ratio = b.dataset.ratio;
        // The card re-enters in its new format instead of snapping.
        if (activeChapterId() === 'finale') st.chapEnterAt = performance.now();
        syncBarLabels();
      };
    });
    els.hideProjBtn.onclick = () => {
      st.hideProjects = !st.hideProjects;
      buildChaptersDom();
      syncView(false, true, true);
    };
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
      syncBarLabels();
      setChapter(0, false);
    };
    els.pauseBtn.onclick = () => { st.paused = !st.paused; syncBarLabels(); };
    els.prevBtn.onclick = () => { if (st.chap > 0) setChapter(st.chap - 1, false); };
    els.nextBtn.onclick = () => {
      const ids = getChapterIds(st.snapshot);
      if (st.chap < ids.length - 1) setChapter(st.chap + 1, false);
    };
    els.skipFinaleBtn.onclick = () => {
      const ids = getChapterIds(st.snapshot);
      setChapter(ids.length - 1, false);
    };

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
        setChapter(st.chap + 1, false);
      } else if (e.key === 'ArrowLeft' && st.chap > 0) {
        e.preventDefault();
        setChapter(st.chap - 1, false);
      } else if (e.key === 'Home') {
        e.preventDefault();
        els.replayBtn.click();
      } else if (e.key === 'End' && !isFinale) {
        e.preventDefault();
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
      if (snap.rangeId) st.requestedRangeId = snap.rangeId;
      preloadBrandIcons(snap);
      applyFinish();
      renderRangeSeg();
      buildChaptersDom();
      if ((!st.coldInitialized && snap?.hasData && !animateReveal) || (preserveProgress && snap?.hasData)) {
        st.coldInitialized = true;
        syncView(false, !preserveProgress && hasSeenRange(snap.rangeId), preserveProgress);
      } else {
        syncView(animateReveal, false, false);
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
        // Live usage keeps arriving while the story plays; hold it until the
        // next replay or activation so a chapter never changes mid-sentence.
        st.detailKey = payload.detailKey || '';
        st.pendingRefresh = true;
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
        } else {
          applyFinish();
        }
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
      resize: () => {},
      destroy
    };
  }

  return {
    createRecapController
  };
});
