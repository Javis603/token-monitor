// @ts-check
'use strict';

// Time, camera and pointer around the particle engine. The stage never cuts: a
// new formation starts from wherever the particles and the camera are.
(function exposeRecapStage(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(
    isNode ? require('./engine') : win?.TokenMonitorRecapEngine,
    isNode ? require('./formations') : win?.TokenMonitorRecapFormations
  );
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapStage = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null, /** @param {any} engineApi @param {any} formationsApi */ function createRecapStageApi(engineApi, formationsApi) {
  const { ease, lerp, clamp } = formationsApi;
  const CAMERA_SECONDS = 2.5;
  // A tunnel is left by racing ahead, then out through its side and round to face
  // it: seen from there the lanes are a stream, which settles into the next picture.
  const RUSH_SECONDS = 1.35;
  // By then every particle has reached its lane, and lanes can change colour.
  const LANES_SETTLED = 3.6;
  const RUSH_SPEED = 13;
  const SWING_SECONDS = 2.4;
  // What names the next picture waits this much longer for it to take shape.
  const NAMED_LATE = 1.4;
  // How long one frame stays exposed at speed.
  const SHUTTER = 0.035;
  const SMEAR_FROM = 4;
  // The camera drifts, slows, and stops; a still picture costs no GPU time.
  const DRIFT_SECONDS = 20;
  const DRIFT_TAIL = 12;
  const MAX_DPR = 2;
  const SETTLED = 1e6;
  // How long a stage out of sight keeps its full-size buffers, for whoever comes straight back.
  const REST_AFTER_MS = 4000;
  // The Dashboard's header and the recap's own bar, in pixels.
  const HEADER = 48;
  const BAR = 52;
  // A box so far below nothing that it touches no particle.
  const NO_ROOM = [0, 0, -0.4, -0.4];

  /** @param {number} t */
  function drift(t) {
    if (t <= DRIFT_SECONDS) return t;
    const u = clamp((t - DRIFT_SECONDS) / DRIFT_TAIL);
    return DRIFT_SECONDS + (DRIFT_TAIL / 2) * (2 * u - u * u);
  }

  /** @param {any} a @param {any} b @param {number} k */
  function mixCamera(a, b, k) {
    if (!a || k >= 1) return b;
    /** @param {number[]} p @param {number[]} q */
    const mix = (p, q) => p.map((v, i) => lerp(v, q[i], k));
    return {
      eye: mix(a.eye, b.eye), look: mix(a.look, b.look), shift: mix(a.shift, b.shift), roll: lerp(a.roll, b.roll, k), fov: lerp(a.fov, b.fov, k),
      focus: lerp(a.focus, b.focus, k), aperture: lerp(a.aperture, b.aperture, k), fog: lerp(a.fog, b.fog, k)
    };
  }

  /** Speed through a tunnel, `x` of the way into the rush. @param {number} from @param {number} x */
  const rushSpeed = (from, x) => lerp(from, RUSH_SPEED, (Math.exp(3.2 * clamp(x)) - 1) / (Math.exp(3.2) - 1));

  /** Which way a camera faces and how far off it looks. @param {any} cam */
  function facing(cam) {
    const [x, y, z] = [0, 1, 2].map((i) => cam.look[i] - cam.eye[i]);
    const far = Math.hypot(x, y, z);
    return { yaw: Math.atan2(-x, -z), pitch: Math.asin(y / far), far };
  }

  /**
   * Where a tunnel lies once it is turned to run along x behind the next picture,
   * with its near end out of sight, and the camera turned with it.
   * @param {any} cam @param {any} next @param {any} flow @param {number} aspect
   */
  function turnOut(cam, next, flow, aspect) {
    const goal = next.camera(0);
    // Far enough ahead that the way there is forwards, with the far end still out of the picture.
    const { far } = facing(goal);
    const left = goal.eye[0] - goal.look[0] + far * Math.tan(goal.fov / 2) * aspect * (1 + goal.shift[0]);
    const ahead = Math.min(far * 1.6, flow.length - 1.5 - left);
    const at = [goal.eye[0] + ahead - cam.eye[2], goal.look[1], goal.look[2]];
    /** @param {number[]} p */
    const turned = (p) => [p[2] + at[0], p[1] + at[1], at[2] - p[0]];
    return { at, shape: engineApi.outline(next), loop: [flow.near + at[0], flow.length, RUSH_SPEED], camera: { ...cam, eye: turned(cam.eye), look: turned(cam.look) } };
  }

  /**
   * Out through the side first and round last, so the camera never backs away.
   * @param {any} a @param {any} b @param {number} t
   */
  function swing(a, b, t) {
    const u = clamp(t / SWING_SECONDS);
    if (u >= 1) return b;
    const [from, to] = [facing(a), facing(b)];
    const round = ease((u - 0.03) / 0.91);
    const yaw = lerp(from.yaw, to.yaw, round);
    const pitch = lerp(from.pitch, to.pitch, round);
    const far = lerp(from.far, to.far, round);
    const eye = [lerp(a.eye[0], b.eye[0], ease(u / 0.85)), lerp(a.eye[1], b.eye[1], ease(u)), lerp(a.eye[2], b.eye[2], ease(u / 0.6))];
    return {
      ...mixCamera(a, b, round), eye,
      look: [eye[0] - Math.sin(yaw) * Math.cos(pitch) * far, eye[1] + Math.sin(pitch) * far, eye[2] - Math.cos(yaw) * Math.cos(pitch) * far]
    };
  }

  /** Circles a camera around what it looks at. @param {any} cam @param {number} yaw @param {number} pitch */
  function turn(cam, yaw, pitch) {
    const dx = cam.eye[0] - cam.look[0];
    const dy = cam.eye[1] - cam.look[1];
    const dz = cam.eye[2] - cam.look[2];
    const r = Math.hypot(dx, dy, dz);
    const y = Math.atan2(dx, dz) + yaw;
    const p = clamp(Math.asin(dy / r) + pitch, -1.35, 1.35);
    return { ...cam, eye: [cam.look[0] + Math.sin(y) * Math.cos(p) * r, cam.look[1] + Math.sin(p) * r, cam.look[2] + Math.cos(y) * Math.cos(p) * r] };
  }

  /** @param {any} maker @param {any} field @param {any} shape @param {any} o */
  function drawStill(maker, field, shape, o) {
    maker.deal(field);
    maker.aim(shape, undefined);
    maker.render({
      t: SETTLED, flowT: 0, swirl: 0, width: o.width, height: o.height, camera: shape.camera(0), pointer: [0, 0, 0], quiet: [0, 0, -9, -9], edge: [-1, -1],
      light: o.light, ink: o.ink, gain: maker.kind === 'gpu' ? (o.light ? 1.45 : 1.15) : 1, glow: o.light ? 0.05 : 0.16, minPx: 1.3, lineFade: 1, mirrorFade: 1
    });
  }

  /**
   * `onFrame` places the words and returns the room they need; `onDrawn` runs
   * once the frame is out and may change the formation.
   * @param {{ canvas: HTMLCanvasElement, reduceMotion: () => boolean, onFrame: (view: any) => any[], onDrawn: () => void, busy?: () => boolean, edgePadding?: [number, number], targetFps?: number }} options
   */
  function createStage({ canvas, reduceMotion, onFrame, onDrawn, busy = () => false, edgePadding = [HEADER, BAR], targetFps }) {
    const slowFrame = typeof targetFps === 'number' && Number.isFinite(targetFps) && targetFps > 0
      ? Math.max(0.027, 1.35 / targetFps)
      : 0.027;
    /** @type {any} */
    let engine = null;
    // The GPU has dropped the picture and may yet give it back.
    let lost = false;
    /** @type {any} */
    let field = null;
    /** @type {any} */
    let formation = null;
    /** @type {any} */
    let fromCamera = null;
    // Set while racing out of a tunnel: what comes after it, and how far along.
    /** @type {{ next: any, x: number, from: number, tinted: boolean } | null} */
    let rush = null;
    // The lanes just left, until something else is on.
    /** @type {any} */
    let out = null;
    let speed = 0;
    let t = 0;
    let flowT = 0;
    // Hairlines outlast a formation when the next one is the same picture further on.
    let lineT = 0;
    let raf = 0;
    /** @type {any} */
    let resting = 0;
    let last = 0;
    let active = false;
    let width = 0;
    let height = 0;
    let quality = 1;
    /** @type {number[]} */
    let costs = [];
    let look = { light: false, ink: [0.88, 0.92, 1] };
    // The room kept clear for the copy, and the room it is on its way to.
    let quiet = NO_ROOM;
    let quietTo = NO_ROOM;
    // The camera leans after the pointer; the light stays right under it.
    const pointer = { x: 0, y: 0, on: 0, want: 0, sx: 0, sy: 0, at: [0, 0] };
    const spin = { yaw: 0, pitch: 0, vy: 0, vp: 0, held: false };

    let warming = 0;
    function boot() {
      clearTimeout(warming);
      engine = engineApi.createEngine(canvas);
      if (field) engine?.deal(field);
    }
    canvas.addEventListener('webglcontextlost', (event) => {
      // The 2D picture has a canvas of its own, which this leaves alone.
      if (engine && engine.canvas !== canvas) return;
      event.preventDefault();
      engine = null;
      lost = true;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      lost = false;
      boot();
      if (formation) { engine.aim(formation, undefined); t = SETTLED; lineT = SETTLED; wake(); }
    });

    function cameraNow() {
      const goal = formation.camera(reduceMotion() ? 3 : drift(t), rush ? ease(rush.x) : 0);
      const cam = out ? swing(fromCamera, goal, t) : mixCamera(fromCamera, goal, ease(1 - (1 - clamp(t / CAMERA_SECONDS)) ** 1.6));
      const free = formation.flow || formation.progress ? 0.35 : 1;
      return turn(cam, (spin.yaw + pointer.sx * -0.07) * free, (spin.pitch + pointer.sy * 0.045) * free);
    }

    function frameState() {
      const dpr = Math.min(MAX_DPR, globalThis.devicePixelRatio || 1) * quality;
      const gpu = engine.kind === 'gpu';
      const flare = rush ? 0 : formation.flare?.(t) || 0;
      return {
        t, flowT, swirl: 0.34, out,
        tint: rush?.tinted ? ease(rush.x / 0.85) : 0,
        width: Math.max(2, Math.round(width * dpr)), height: Math.max(2, Math.round(height * dpr)),
        camera: cameraNow(), pointer: [...pointer.at, pointer.on],
        light: look.light, ink: look.ink, quiet, edge: [(edgePadding[0] * 2) / height, (edgePadding[1] * 2) / height],
        gain: (gpu ? (look.light ? 1.45 : 1.15) : 1) * (1 + flare * 0.9), glow: (look.light ? 0.05 : 0.16) * (1 + flare), minPx: 1.15 * Math.max(1, dpr * 0.8),
        // Several draws a frame, so only where frames have been easy so far.
        smear: speed > SMEAR_FROM && quality === 1 ? (1 - SMEAR_FROM / speed) * SHUTTER : 0, flowRate: formation.flow ? speed / formation.flow.speed : 0,
        lineFade: ease((lineT - 0.7) / 1.4), mirrorFade: ease((t - 0.8) / 1.6)
      };
    }

    /** @param {number} now */
    function tick(now) {
      raf = 0;
      if (!active || !engine || !formation || !width) return;
      const elapsed = last ? (now - last) / 1000 : 0.016;
      const dt = Math.min(0.05, elapsed);
      last = now;
      t += dt;
      lineT += dt;
      const toRoom = 1 - Math.exp(-dt * 7);
      quiet = quiet.map((v, i) => lerp(v, quietTo[i], toRoom));
      const calm = clamp(1 - (t - DRIFT_SECONDS) / DRIFT_TAIL);
      if (rush) {
        rush.x += dt / RUSH_SECONDS;
        speed = rushSpeed(rush.from, rush.x);
        flowT += (dt * speed) / formation.flow.speed;
        if (rush.x >= 1) arrive(rush.next);
      } else if (formation.flow) {
        speed = formation.flow.speed * formation.flow.pace(t) * calm;
        flowT += (dt * speed) / formation.flow.speed;
      } else speed = out ? RUSH_SPEED * (1 - clamp(t / SWING_SECONDS) ** 2) : 0;
      pointer.on += (pointer.want - pointer.on) * Math.min(1, dt * 7);
      pointer.sx += (pointer.x - pointer.sx) * Math.min(1, dt * 5);
      pointer.sy += (pointer.y - pointer.sy) * Math.min(1, dt * 5);
      if (!spin.held) {
        spin.yaw += spin.vy * dt;
        spin.pitch += spin.vp * dt;
        const drag = Math.exp(-dt * 3.2);
        spin.vy *= drag;
        spin.vp *= drag;
      }
      draw();
      // Sustained slow frames trade detail for motion, never the other way round.
      // One long gap is a window that was covered; most of them long is a slow machine.
      if (speed <= SMEAR_FROM) costs.push(elapsed);
      if (costs.length >= 45 || (costs.length >= 6 && costs.reduce((sum, v) => sum + v, 0) > 1)) {
        const sorted = costs.sort((a, b) => a - b);
        if (sorted[Math.floor(sorted.length * 0.6)] > slowFrame && !engine.thin?.() && quality > (engine.kind === 'gpu' ? 0.5 : 0.8)) quality *= 0.8;
        costs = [];
      }
      const moving = busy() || calm > 0 || rush !== null || quiet.some((v, i) => Math.abs(v - quietTo[i]) > 0.004) || spin.held || Math.abs(spin.vy) + Math.abs(spin.vp) > 0.004
        || Math.abs(pointer.want - pointer.on) > 0.01 || Math.abs(pointer.x - pointer.sx) + Math.abs(pointer.y - pointer.sy) > 0.002;
      // Playback may have moved the story on while drawing, and asked for a frame.
      if (moving && !reduceMotion()) raf ||= requestAnimationFrame(tick);
      else last = 0;
    }

    function draw() {
      const frame = frameState();
      const matrix = engineApi.cameraMatrix(frame.camera, width / height);
      const plates = onFrame({ t: rush ? 0 : t, late: out ? NAMED_LATE : 0, width, height, project: (/** @type {number[]} */ p) => engineApi.project(matrix, p, width, height) });
      engine.render({ ...frame, plates: plates.map((p) => ({ x: p.x / width, y: p.y / height, w: p.w / width, h: p.h / height, on: p.on })) });
      onDrawn();
    }

    /** Out of the tunnel and on to what comes after it. @param {any} next */
    function arrive(next) {
      const left = turnOut(cameraNow(), next, formation.flow, width / height);
      engine.aim(next, frameState(), left.at);
      out = left;
      fromCamera = left.camera;
      formation = next;
      rush = null;
      lineT = -NAMED_LATE;
      settle();
    }

    function settle() {
      Object.assign(spin, { yaw: 0, pitch: 0, vy: 0, vp: 0 });
      t = 0;
    }

    function wake() {
      if (!raf && active) { last = 0; raf = requestAnimationFrame(tick); }
    }

    return {
      // Let the tab paint and compile shaders while the worker builds the opening.
      warm() {
        if (engine || lost) return;
        clearTimeout(warming);
        warming = window.setTimeout(() => { if (active && !lost) boot(); }, 0);
      },
      /** @param {any} layout */
      preload(layout) {
        if (active && !rush) engine?.preload?.(layout);
      },
      /** @param {any} next */
      setField(next) {
        if (!engine && !lost) boot();
        field = next;
        formation = null;
        rush = null;
        engine?.deal(field);
      },
      /** Nothing to show, until the next field. */
      clear() { formation = null; rush = null; },
      wake,
      /** @param {any} next */
      setLook(next) { look = next; wake(); },
      /** Where the copy sits, in stage pixels. @param {{ left: number, top: number, right: number, bottom: number } | null} box */
      setQuiet(box) {
        const was = quietTo;
        quietTo = box && width ? [((box.left + box.right) / width) - 1, 1 - (box.top + box.bottom) / height, (box.right - box.left) / width, (box.bottom - box.top) / height] : [was[0], was[1], NO_ROOM[2], NO_ROOM[3]];
        // Room opens where the words will be, not on the way there from elsewhere.
        if (was[2] < 0) quiet = [quietTo[0], quietTo[1], quiet[2], quiet[3]];
        if (reduceMotion()) quiet = quietTo;
      },
      /**
       * Flies to a formation. `hold` swaps it under the running shot instead:
       * the same chapter redrawn for a new size, theme or figure. `onward` leaves
       * a tunnel by its far end first. Returns the seconds until the flight begins.
       * @param {any} next @param {boolean} [hold] @param {boolean} [onward]
       */
      show(next, hold, onward) {
        if (!engine) {
          // What a restored picture comes back to.
          formation = next;
          rush = null;
          return 0;
        }
        const still = reduceMotion();
        if (rush && !still) {
          // Asked for something else already: that is what the tunnel opens on.
          if (!hold) arrive(next);
          else { rush.next = next; if (rush.tinted) engine.tint(next); }
          return 0;
        }
        if (onward && formation?.tunnel && !hold && !still && t > 1.2) {
          rush = { next, x: 0, from: speed, tinted: t > LANES_SETTLED };
          if (rush.tinted) engine.tint(next);
          wake();
          return RUSH_SECONDS;
        }
        // Taken while the shot is still what it was: it may be coming out of a tunnel.
        const leaving = formation && !still && !hold ? { camera: cameraNow(), frame: frameState() } : null;
        rush = null;
        out = null;
        fromCamera = leaving?.camera || null;
        engine.aim(next, leaving ? leaving.frame : still || hold ? undefined : null);
        if (!hold) {
          if (!next.cast || next.cast !== formation?.cast) lineT = 0;
          settle();
        }
        if (still) { t = SETTLED; lineT = SETTLED; }
        formation = next;
        wake();
        return 0;
      },
      /** @param {number} w @param {number} h */
      resize(w, h) {
        if (w === width && h === height) return false;
        width = w;
        height = h;
        wake();
        return true;
      },
      /** @param {boolean} next */
      setActive(next) {
        if (active === next) return;
        active = next;
        clearTimeout(resting);
        if (active) { wake(); return; }
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        resting = setTimeout(() => engine?.rest(), REST_AFTER_MS);
      },
      /** @param {number} x @param {number} y Stage pixels. */
      point(x, y) {
        pointer.x = (x / width) * 2 - 1;
        pointer.y = 1 - (y / height) * 2;
        pointer.at = [pointer.x, pointer.y];
        pointer.want = 1;
        wake();
      },
      leave() { pointer.want = 0; pointer.x = 0; pointer.y = 0; wake(); },
      hold() { spin.held = true; spin.vy = 0; spin.vp = 0; },
      /** @param {number} dx @param {number} dy @param {number} dt */
      drag(dx, dy, dt) {
        const yaw = -dx * 0.0052;
        const pitch = dy * 0.0042;
        spin.yaw += yaw;
        spin.pitch = clamp(spin.pitch + pitch, -1.1, 1.1);
        const k = 1 / Math.max(0.008, dt);
        spin.vy = lerp(spin.vy, yaw * k, 0.35);
        spin.vp = lerp(spin.vp, pitch * k, 0.35);
        wake();
      },
      release() { spin.held = false; wake(); },
      /**
       * One finished picture at an exact size, drawn beside whatever is on stage.
       * @param {any} shape @param {{ width: number, height: number, light: boolean, ink: number[] }} o @returns {HTMLCanvasElement | null}
       */
      still(shape, o) {
        const sheet = document.createElement('canvas');
        const maker = engineApi.createEngine(sheet);
        if (!maker) return null;
        drawStill(maker, field, shape, o);
        const copy = document.createElement('canvas');
        copy.width = o.width;
        copy.height = o.height;
        copy.getContext('2d')?.drawImage(maker.canvas, 0, 0);
        maker.dispose();
        return copy;
      },
      get time() { return rush ? 0 : t; },
      get size() { return { width, height }; }
    };
  }

  return { createStage, drawStill, drift, mixCamera, turn, facing, swing, turnOut, rushSpeed, RUSH_SPEED, SWING_SECONDS };
});
