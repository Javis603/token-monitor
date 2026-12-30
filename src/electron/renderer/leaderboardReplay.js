// @ts-check
'use strict';

(function exposeReplay(root) {
  /** @typedef {{id:number, login:string, name?:string, live?:string, history:[string, number, number|null, number|null][]}} Person */
  const colors = ['#73caff', '#f4ac81', '#a59aff', '#6ed7cd', '#f18caf', '#f1cc70', '#82a4ff', '#b3da84', '#cf93ef', '#91b6cc'];

  // Vertical slots show relative order within the selection. Labels retain the global rank.
  /** @param {Person[]} rows */
  function timeline(rows) {
    const days = [...new Set(rows.flatMap(row => row.history.map(([day]) => day)))].sort();
    return days.map(day => {
      const entries = rows.map(row => row.history.find(([date]) => date === day));
      const order = entries.flatMap(entry => entry ? [entry[1]] : []).sort((a, b) => a - b);
      const points = entries.map(entry => {
        if (!entry) return null;
        const [, rank, tokens = null, cost = null] = entry;
        return { rank, slot: order.indexOf(rank), tokens, cost };
      });
      return { day, points };
    });
  }

  // Animate only between known daily totals. Seeking and pausing always use a recorded value.
  /** @param {number|null} from @param {number|null|undefined} to @param {number} progress */
  function amountAt(from, to, progress) {
    return from === null || to == null ? from : from + (to - from) * progress;
  }

  // Sample from the newest end, keeping both sides of any break in the series.
  // A paused or scrubbed day is always an exact stop, even on narrow screens.
  /** @param {ReturnType<typeof timeline>} frames @param {number} width @param {number} anchor */
  function replayStops(frames, width, anchor) {
    const last = frames.length - 1;
    const stride = Math.max(1, Math.ceil(last * (width < 200 ? 30 : 44) / Math.max(width, 1)));
    const stops = new Set([0, anchor]);
    for (let i = last; i > 0; i--) {
      if ((last - i) % stride === 0) stops.add(i);
      const previous = frames[i - 1];
      if (Date.parse(frames[i].day) - Date.parse(previous.day) !== 86400000 ||
          frames[i].points.some((point, j) => {
            const before = previous.points[j];
            return Boolean(point) !== Boolean(before) || (point?.tokens === null) !== (before?.tokens === null);
          })) {
        stops.add(i - 1);
        stops.add(i);
      }
    }
    return [...stops].sort((a, b) => a - b);
  }

  /** @param {number} u */
  const ease = u => .5 - .5 * Math.cos(Math.PI * u);

  /**
   * @param {HTMLElement} host
   * @param {number[]} ids
   * @param {string} initial
   * @param {(ids:number[], sort:string) => Promise<{rows:Person[]}>} read
   * @param {(key:string) => string} t
   * @param {(person:Person) => HTMLElement} makeRow
   * @param {(value:number) => string} formatTokens
   * @param {(value:number) => string} formatCost
   * @param {{compact?: boolean, beforeReveal?: () => void}} [options]
   */
  function openReplay(host, ids, initial, read, t, makeRow, formatTokens, formatCost, { compact = false, beforeReveal } = {}) {
    /** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [text] */
    function el(tag, text = '') {
      const node = document.createElement(tag);
      node.textContent = text;
      return node;
    }
    /** @param {string} label @param {() => void} run */
    function button(label, run) {
      const node = el('button', label);
      node.type = 'button';
      node.onclick = run;
      return node;
    }
    const title = t('leaderboard.replay');
    const panel = el('section');
    panel.className = compact ? 'rank-replay is-compact' : 'rank-replay';
    panel.classList.add('is-opening');
    panel.setAttribute('aria-label', title);
    const axis = el('div');
    axis.className = 'rank-axis';
    const toggleMetric = () => void load(metric === 'tokens' ? 'cost' : 'tokens');
    const change = compact ? null : button('', toggleMetric);
    const date = el('time');
    const content = el('div');
    const controls = el('div');
    controls.className = 'rank-ticks';
    axis.append(controls, el('span', compact ? 'UTC' : t('leaderboard.replayGroup')));
    if (change) axis.append(change);
    panel.append(axis, content);
    host.replaceChildren(panel);

    let metric = '';
    let generation = 0;
    let paused = false;
    let stop = () => {};
    let dispose = () => {};
    /** @type {Map<string, Promise<{rows:Person[]}>>} */
    const cache = new Map();
    function pause() {
      paused = true;
      stop();
    }
    const visibility = () => { if (document.hidden) pause(); };
    document.addEventListener('visibilitychange', visibility);
    function close() {
      dispose();
      document.removeEventListener('visibilitychange', visibility);
      panel.remove();
    }

    function reveal() {
      if (!panel.classList.contains('is-opening')) return;
      beforeReveal?.();
      panel.classList.remove('is-opening');
    }

    /** @param {string} sort */
    async function load(sort) {
      dispose();
      const turn = ++generation;
      metric = sort;
      if (change) {
        change.textContent = t('leaderboard.sort.' + sort);
        const next = sort === 'tokens' ? 'cost' : 'tokens';
        change.setAttribute('aria-label', change.textContent + ' · ' + t('leaderboard.sort') + ' ' + t('leaderboard.sort.' + next));
      }
      controls.replaceChildren();
      content.replaceChildren(el('p', '…'));
      try {
        const request = cache.get(sort) ?? read(ids, sort);
        cache.set(sort, request);
        const { rows } = await request;
        if (!panel.isConnected || turn !== generation) return;
        reveal();
        const selected = ids.flatMap(id => rows.filter(row => row.id === id && row.history?.length));
        const frames = timeline(selected);
        if (frames.length < 2) content.replaceChildren(el('p', t('leaderboard.replayEmpty')));
        else render(selected, frames);
      } catch {
        cache.delete(sort);
        if (!panel.isConnected || turn !== generation) return;
        reveal();
        content.replaceChildren(button(t('leaderboard.retry'), () => void load(sort)));
      }
    }

    /** @param {Person[]} rows @param {ReturnType<typeof timeline>} frames */
    function render(rows, frames) {
      const last = frames.length - 1;
      const chart = el('div');
      chart.className = 'rank-plot';
      chart.style.setProperty('--rows', String(rows.length));
      const plot = el('div');
      plot.className = 'rank-lines';
      const canvas = el('canvas');
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas unavailable');
      const pen = context;
      plot.append(canvas);
      chart.append(plot);
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
      let focus = -1;
      const adjacent = frames.map(({ day }, i) => i > 0 && Date.parse(day) - Date.parse(frames[i - 1].day) === 86400000);
      const tracks = rows.map((row, index) => {
        const label = makeRow(row);
        const figures = label.querySelectorAll('.lb-figure, .leaderboard-figure');
        const tokens = figures[0];
        const cost = figures[1];
        tokens.classList.toggle('is-sorted', metric === 'tokens');
        cost.classList.toggle('is-sorted', metric === 'cost');
        label.classList.add('rank-label');
        label.addEventListener('click', pause);
        const rank = /** @type {HTMLElement} */ (label.firstElementChild);
        chart.append(label);
        const me = label.classList.contains('is-me');
        const color = me ? '#7fb0ff' : label.style.getPropertyValue('--c') ||
          label.style.getPropertyValue('--leaderboard-tool') || colors[index % colors.length];
        label.onmouseenter = () => { focus = index; if (!request) draw(); };
        label.onmouseleave = () => { focus = -1; if (!request) draw(); };
        const points = frames.map(frame => frame.points[index]);
        return { label, rank, tokens, cost, points, color, me, index, live: row.live, slot: 0, shift: 0, opacity: 1 };
      });
      // Draw the local user's trace last so it stays visible through crossings.
      tracks.sort((a, b) => Number(a.me) - Number(b.me));

      function seekBar() {
        const input = el('input');
        input.type = 'range';
        input.min = '0';
        input.max = String(last);
        input.setAttribute('aria-label', title);
        input.oninput = () => {
          position = Math.round(Number(input.value));
          pause();
        };
        return input;
      }
      const slider = seekBar();
      const bar = compact ? seekBar() : null;
      if (bar) {
        // Keep direct chart scrubbing, with just one keyboard and screen reader control.
        slider.tabIndex = -1;
        slider.setAttribute('aria-hidden', 'true');
      }
      let position = last;
      let request = 0;
      let started = 0;
      let width = 0, pitch = 0, step = 0, offset = 0;
      /** @type {{node: HTMLElement, x: number}[]} */
      const ticks = [];
      const stopsFor = (/** @type {number} */ anchor) => reduced.matches
        ? frames.map((_, i) => i) : replayStops(frames, width, anchor);
      /** @type {number[]} */
      let stops = [];
      const play = button('', () => {
        if (request) return pause();
        paused = false;
        if (position >= last) position = 0;
        stops = stopsFor(position);
        started = performance.now() - position * 5200 / last;
        setPlaying(true);
        request = requestAnimationFrame(tick);
        draw();
      });
      /** @param {boolean} playing */
      function setPlaying(playing) {
        const label = t(playing ? 'leaderboard.replayPause' : 'leaderboard.replayPlay');
        play.classList.toggle('is-playing', playing);
        if (bar) {
          play.setAttribute('aria-label', label);
          // Let the thumb glide between samples, then step by recorded day when paused.
          bar.step = playing ? 'any' : '1';
        } else play.textContent = label;
      }
      if (bar) controls.replaceChildren(play, bar, date);
      else controls.replaceChildren(play, date);
      plot.append(slider);
      content.replaceChildren(chart);
      const shortDate = (/** @type {number} */ i) => frames[i].day.slice(5).replace('-', '/');
      function resize() {
        width = plot.clientWidth;
        const height = plot.clientHeight;
        if (!width || !height) return;
        const scale = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        pen.setTransform(scale, 0, 0, scale, 0, 0);
        pitch = height / tracks.length;
        step = (width - Math.min(46, width * .18)) / last;
        slider.style.width = step * last + 'px';
        if (!bar) {
          controls.replaceChildren(play, date);
          offset = play.offsetWidth + 38;
          ticks.length = 0;
          for (let i = last; i > 0 && step * i > offset; i -= Math.ceil(66 / step)) {
            const tick = el('span', shortDate(i));
            tick.style.left = step * i + 'px';
            ticks.push({ node: tick, x: step * i });
            controls.append(tick);
          }
        }
        stops = stopsFor(request ? 0 : position);
        draw();
      }

      /** @param {boolean} me @param {boolean} hot @param {number} strength @param {number} opacity */
      function stroke(me, hot, strength, opacity) {
        if (me && !reduced.matches) {
          pen.globalAlpha = .18 * opacity;
          pen.lineWidth = 9;
          pen.stroke();
        }
        pen.globalAlpha = strength * opacity;
        pen.lineWidth = hot ? 3 : 1.8;
        pen.stroke();
      }

      /** @param {typeof tracks[number]} track @param {number} time @param {number} now @param {number} anchor */
      function trace(track, time, now, anchor) {
        const { points, me, color, index, slot } = track;
        const hot = focus === index || me;
        pen.strokeStyle = pen.fillStyle = color;
        pen.beginPath();
        let start = 0;
        for (let k = 0; k < stops.length; k++) {
          const i = stops[k];
          const point = points[i];
          const j = stops[k - 1];
          const before = points[j];
          if (point && before && adjacent[i]) {
            // The partial curve and moving label use exactly the same cosine easing.
            const end = Math.min(i, time);
            const y = (before.slot + .5) * pitch;
            const dy = (point.slot - before.slot) * pitch;
            for (let x = j + .125; x < end; x += .125) pen.lineTo(x * step, y + dy * ease((x - j) / (i - j)));
            pen.lineTo(end * step, y + dy * ease((end - j) / (i - j)));
          } else if (point && i <= time) {
            start = i;
            pen.moveTo(i * step, (point.slot + .5) * pitch);
          }
          if (i >= time) break;
        }
        const visible = !track.label.hidden;
        const y = (slot + .5) * pitch;
        const resting = hot ? 1 : focus >= 0 ? .18 : .13;
        const strength = hot || focus >= 0 || !visible ? resting : slot < 3.5 ? .8 : .5;
        // Only the leader and endpoint fade away. Keep recorded segments at their
        // resting strength between appearances, including the reader's glow.
        if (track.opacity < 1) {
          const fading = anchor > time ? 0 : track.opacity;
          stroke(me, hot, resting + (strength - resting) * fading, 1);
          if (!visible) return;
          pen.beginPath();
          start = anchor;
          pen.moveTo(anchor * step, y);
        }
        if (visible) pen.lineTo(width - 4, y);
        stroke(me, hot, strength, track.opacity);
        if (!visible) return;
        pen.globalAlpha = (hot || focus < 0 ? 1 : .4) * track.opacity;
        pen.beginPath();
        pen.arc(width - 4, y, 3, 0, Math.PI * 2);
        pen.fill();
        if (track.live && now && !reduced.matches && time > start) {
          const u = (now / 2600 + index * .618) % 1;
          const x = time - (time - start) * .28 * (1 - u);
          const k = stops.findIndex(i => i >= x);
          const a = stops[k - 1], b = stops[k];
          const from = points[a], to = points[b];
          if (!from || !to) return;
          const cy = (from.slot + .5 + (to.slot - from.slot) * ease((x - a) / (b - a))) * pitch;
          const glow = pen.createRadialGradient(x * step, cy, 0, x * step, cy, 7);
          glow.addColorStop(0, 'white');
          glow.addColorStop(1, 'rgba(255,255,255,0)');
          pen.globalAlpha *= Math.sin(Math.PI * u);
          pen.fillStyle = glow;
          pen.fillRect(x * step - 7, cy - 7, 14, 14);
        }
      }

      let painted = -1;
      function draw(now = 0) {
        if (!width) return;
        const time = reduced.matches ? Math.floor(position) : position;
        const i = Math.floor(time);
        const next = stops.findIndex(n => n > time);
        const a = next < 0 ? last : stops[next - 1];
        const b = next < 0 ? last : stops[next];
        const progress = b !== a && adjacent[b] ? (time - a) / (b - a) : 0;
        const u = ease(progress);
        const x = time * step;
        if (bar) {
          bar.value = String(time);
          bar.style.setProperty('--progress', time / last * 100 + '%');
        } else {
          const tip = Math.max(offset, x);
          date.style.left = tip + 'px';
          for (const tick of ticks) tick.node.hidden = time < last && Math.abs(tick.x - tip) < 52;
        }
        chart.classList.toggle('is-history', time < last);
        controls.classList.toggle('is-history', time < last);
        if (i !== painted) {
          slider.value = String(i);
          date.textContent = shortDate(i);
          date.dateTime = frames[i].day;
          (bar ?? slider).setAttribute('aria-valuetext', frames[i].day);
        }
        pen.clearRect(0, 0, width, canvas.height);
        pen.lineJoin = 'round';
        if (time < last) {
          pen.globalAlpha = 1;
          pen.fillStyle = 'rgba(155,174,198,.5)';
          pen.fillRect(x, 0, 1, canvas.height);
        }
        // Give departing and arriving rows separate halves of the same transition.
        // At a pause, seek or reduced-motion stop, progress is zero.
        const fadeOut = ease(Math.max(0, 1 - progress * 2));
        const fadeIn = ease(Math.max(0, progress * 2 - 1));
        for (const track of tracks) {
          const { label, rank, tokens, cost, points } = track;
          const to = points[b];
          const entering = !points[a] && to && fadeIn > 0;
          const from = entering ? to : points[a];
          track.opacity = entering ? fadeIn : from && !to ? fadeOut : 1;
          label.hidden = !from || !track.opacity;
          track.shift = from && to ? to.slot - from.slot : 0;
          track.slot = (from?.slot ?? 0) + track.shift * u;
          trace(track, time, now, entering ? b : a);
          if (!from) continue;
          label.style.transform = `translateY(${track.slot * 100}%)`;
          const shownRank = String(Math.round(from.rank + ((to?.rank ?? from.rank) - from.rank) * u));
          if (rank.textContent !== shownRank || !rank.dataset.rank) {
            rank.textContent = shownRank;
            rank.dataset.rank = shownRank;
          }
          const usage = amountAt(from.tokens, to?.tokens, progress);
          const spent = amountAt(from.cost, to?.cost, progress);
          const amount = usage === null ? '—' : formatTokens(Math.round(usage));
          const price = spent === null ? '—' : formatCost(spent);
          if (tokens.textContent !== amount) tokens.textContent = amount;
          if (cost.textContent !== price) cost.textContent = price;
        }
        // Let the rising row pass in front instead of superimposing two names and totals.
        for (const track of tracks) {
          let opacity = track.opacity;
          for (const other of tracks) {
            if (other.label.hidden || other.opacity < 1) continue;
            if (track.opacity === 1 && other.shift >= track.shift) continue;
            opacity = Math.min(opacity, Math.max(0, (Math.abs(other.slot - track.slot) - .32) * 1.8));
          }
          track.label.style.opacity = String(opacity);
          track.label.style.pointerEvents = opacity < .5 ? 'none' : '';
        }
        painted = i;
      }
      /** @param {number} now */
      function tick(now) {
        if (!panel.isConnected || document.hidden) return stop();
        position = Math.max(0, Math.min(last, (now - started) * last / 5200));
        if (position >= last) return stop();
        if (!reduced.matches || Math.floor(position) !== painted) draw(now);
        request = requestAnimationFrame(tick);
      }
      stop = () => {
        cancelAnimationFrame(request);
        request = 0;
        position = Math.floor(position);
        stops = stopsFor(position);
        setPlaying(false);
        draw();
      };
      const observer = new ResizeObserver(resize);
      observer.observe(plot);
      reduced.addEventListener('change', stop);
      dispose = () => {
        observer.disconnect();
        reduced.removeEventListener('change', stop);
        cancelAnimationFrame(request);
        request = 0;
        stop = () => {};
      };
      setPlaying(false);
      resize();
      if (!paused && !reduced.matches && !document.hidden) play.click();
    }
    void load(initial);
    return { close, pause, toggleMetric, get metric() { return metric; } };
  }

  const api = { openReplay, timeline, amountAt, replayStops };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorLeaderboardReplay = api;
})(typeof window !== 'undefined' ? window : null);
