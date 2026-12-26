// @ts-check
'use strict';

// Draws one field of particles in flight between two formations. A particle's
// position is a pure function of the time since the last change, so nothing is
// integrated per frame: the same moment always renders the same picture.
(function exposeRecapEngine(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory();
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapEngine = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null, function createRecapEngineApi() {
  const FLIGHT_SECONDS = 1.9;
  const STAGGER_SECONDS = 0.95;
  // Out of a tunnel: the shortest way a particle runs on for and the longest it takes
  // to stop. Half of them go around once more, so the stream thins out over its places
  // and never tears.
  const RUN_ON = 8;
  const RUN_SECONDS = 3.2;
  // A picture that runs along x is a stream from the start: this is when it fills the
  // outline. Into any other the lanes bend over the last stretch of their way.
  const SHAPED = [0.6, 1.9];
  const BEND = 5;
  // Its own light comes last.
  const LIT = [1.3, 3];
  const OUTLINE = 48;
  // Half the height of the thinnest stream, or its light burns out.
  const THIN = 0.035;
  const BLOOM_LEVELS = 6;
  const SMEAR_PARTS = 6;
  // Labels the picture makes room for, at most.
  const PLATES = 12;

  /** @param {number} a @param {number} b @param {number} v */
  const smooth = (a, b, v) => { const x = Math.min(1, Math.max(0, (v - a) / (b - a))); return x * x * (3 - 2 * x); };

  // ---- camera: column-major, the way the shaders read it
  /** @param {any} cam @param {number} aspect */
  function cameraMatrix(cam, aspect) {
    const [ex, ey, ez] = cam.eye;
    let fx = cam.look[0] - ex;
    let fy = cam.look[1] - ey;
    let fz = cam.look[2] - ez;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    // right = forward x up, then roll around the view axis
    let rx = -fz;
    let rz = fx;
    const rl = Math.hypot(rx, rz) || 1;
    rx /= rl; rz /= rl;
    const ux0 = -rz * fy;
    const uy0 = rz * fx - rx * fz;
    const uz0 = rx * fy;
    const c = Math.cos(cam.roll);
    const s = Math.sin(cam.roll);
    const r = [rx * c + ux0 * s, uy0 * s, rz * c + uz0 * s];
    const u = [ux0 * c - rx * s, uy0 * c, uz0 * c - rz * s];
    const f = 1 / Math.tan(cam.fov / 2);
    const near = 0.02;
    const [sx, sy] = cam.shift;
    const tr = -(r[0] * ex + r[1] * ey + r[2] * ez);
    const tu = -(u[0] * ex + u[1] * ey + u[2] * ez);
    const tf = -(fx * ex + fy * ey + fz * ez);
    const kx = f / aspect;
    // clip = (kx*x + sx*w, f*y + sy*w, w - 2*near, w), w = distance ahead
    return new Float32Array([
      kx * r[0] + sx * fx, f * u[0] + sy * fx, fx, fx,
      kx * r[1] + sx * fy, f * u[1] + sy * fy, fy, fy,
      kx * r[2] + sx * fz, f * u[2] + sy * fz, fz, fz,
      kx * tr + sx * tf, f * tu + sy * tf, tf - 2 * near, tf
    ]);
  }

  /** @param {Float32Array} m @param {number[]} p @param {number} width @param {number} height */
  function project(m, p, width, height) {
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w;
    const y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w;
    return { x: (x * 0.5 + 0.5) * width, y: (0.5 - y * 0.5) * height, depth: w };
  }

  /** Lanes run at their own speed. @param {number} x @param {number} y */
  const pace = (x, y) => { const v = x * 7.3 + y * 3.1; return 0.75 + 0.5 * (v - Math.floor(v)); };

  /**
   * How far along its lane a particle is, `t` seconds after its tunnel was left:
   * it keeps its speed, runs around the loop as before, and brakes into its place.
   * Returns where it is and how far it still has to go. The shader below does the same.
   * @param {number} x @param {number} place @param {number} speed @param {number} seed @param {number[]} loop Its near end and length. @param {number} t
   */
  function runOn(x, place, speed, seed, [near, length], t) {
    let way = place - x;
    way += (Math.ceil(Math.max(0, RUN_ON - way) / length) + (seed * 57 % 1 < 0.5 ? 0 : 1)) * length;
    const took = Math.min(RUN_SECONDS, (3 * way) / speed);
    const u = Math.min(1, t / took);
    const left = way * (1 - u * u * (3 - 2 * u)) - speed * took * u * (1 - u) * (1 - u);
    const behind = near - place + left;
    return [near - (behind - Math.floor(behind / length) * length), left];
  }

  /**
   * How low and how high a picture reaches along x, for a stream to run within.
   * Only one that runs along x itself has such an outline.
   * @param {any} formation
   */
  function outline({ pos, col, stream }) {
    if (!stream) return null;
    const step = Math.max(4, Math.floor(pos.length / 4 / 24_000) * 4);
    let [from, to] = [Infinity, -Infinity];
    for (let j = 0; j < pos.length; j += step) if (col[j + 3] > 0.02) { from = Math.min(from, pos[j]); to = Math.max(to, pos[j]); }
    const width = Math.max(1e-3, to - from);
    const edges = new Float32Array(OUTLINE * 2);
    for (let k = 0; k < OUTLINE; k += 1) { edges[k * 2] = Infinity; edges[k * 2 + 1] = -Infinity; }
    for (let j = 0; j < pos.length; j += step) {
      if (col[j + 3] <= 0.02) continue;
      const k = Math.round(((pos[j] - from) / width) * (OUTLINE - 1)) * 2;
      edges[k] = Math.min(edges[k], pos[j + 1]);
      edges[k + 1] = Math.max(edges[k + 1], pos[j + 1]);
    }
    // Where the picture is empty it is as it was just before.
    for (let k = 0; k < OUTLINE * 2; k += 2) if (edges[k] > edges[k + 1]) { edges[k] = k ? edges[k - 2] : 0; edges[k + 1] = k ? edges[k - 1] : 0; }
    return { edges, from, width };
  }

  /** The outline's middle and half its height at x. @param {any} shape @param {number} x */
  function within({ edges, from, width }, x) {
    const at = Math.min(OUTLINE - 1, Math.max(0, ((x - from) / width) * (OUTLINE - 1)));
    const k = Math.min(OUTLINE - 2, Math.floor(at));
    const low = edges[k * 2] + (edges[k * 2 + 2] - edges[k * 2]) * (at - k);
    const high = edges[k * 2 + 1] + (edges[k * 2 + 3] - edges[k * 2 + 1]) * (at - k);
    return [(low + high) / 2, Math.max(THIN, (high - low) / 2)];
  }

  const FLIGHT = `
    layout(location=0) in vec4 aFrom; layout(location=1) in vec4 aFromCol;
    layout(location=2) in vec4 aTo; layout(location=3) in vec4 aToCol;
    layout(location=4) in float aDelay; layout(location=5) in vec4 aSeed;
    uniform float uT, uSwirl, uTint, uFlowT; uniform vec3 uFlow, uOut, uAt; uniform vec2 uEdges[${OUTLINE}], uSpan;
    float pace(vec2 lane) { return .75 + .5 * fract(lane.x * 7.3 + lane.y * 3.1); }
    vec2 within(float x) {
      float at = clamp((x - uSpan.x) / uSpan.y, 0., 1.) * ${(OUTLINE - 1).toFixed(1)};
      int k = min(int(at), ${OUTLINE - 2});
      vec2 edge = mix(uEdges[k], uEdges[k + 1], at - float(k));
      return vec2(edge.x + edge.y, max(${(THIN * 2).toFixed(2)}, edge.y - edge.x)) * .5;
    }
    void flight(out vec4 p, out vec4 c) {
      float life = clamp((uT - aDelay * ${STAGGER_SECONDS.toFixed(2)}) / (${FLIGHT_SECONDS.toFixed(2)} * (.82 + .36 * aSeed.x)), 0., 1.);
      // Leaves promptly, lands softly.
      life = 1. - pow(1. - life, 1.8);
      float e = life * life * life * (life * (life * 6. - 15.) + 10.);
      vec4 to = aTo;
      if (uFlow.y > 0.) to.z = uFlow.x - uFlow.y + mod(aTo.z + uFlowT * uFlow.z * pace(aTo.xy) - uFlow.x, uFlow.y);
      float mid = 4. * e * (1. - e);
      c = mix(aFromCol, aToCol, e);
      if (uOut.y > 0.) {
        // Out of a tunnel the lanes stream on, now along x and within the outline of
        // the next picture, and settle in their places as they slow.
        float speed = uOut.z * pace(vec2(uAt.z - aFrom.z, aFrom.y - uAt.y));
        float way = to.x - aFrom.x;
        way += (ceil(max(0., ${RUN_ON.toFixed(1)} - way) / uOut.y) + step(.5, fract(aSeed.z * 57.))) * uOut.y;
        float took = min(${RUN_SECONDS.toFixed(1)}, 3. * way / speed);
        float u = min(uT / took, 1.);
        float left = way * (1. - u * u * (3. - 2. * u)) - speed * took * u * (1. - u) * (1. - u);
        float x = uOut.x - mod(uOut.x - to.x + left, uOut.y);
        float shaped = 1. - smoothstep(0., ${BEND.toFixed(1)}, left);
        if (uSpan.y > 0.) {
          vec2 there = within(to.x), here = within(x);
          to.y = here.x + (to.y - there.x) / there.y * here.y;
          shaped = smoothstep(${SHAPED.map((v) => v.toFixed(1)).join(', ')}, uT);
        }
        p = mix(aFrom, to, shaped);
        p.x = x;
        c = mix(aFromCol, aToCol, smoothstep(${LIT.map((v) => v.toFixed(1)).join(', ')}, uT));
        return;
      }
      // Racing out, the lanes take on the colours of what comes next.
      if (uTint > 0.) { p = to; c = vec4(mix(aToCol.rgb, aFromCol.rgb, uTint), aToCol.a); return; }
      p = mix(aFrom, to, e);
      float reach = min(1., distance(aFrom.xyz, to.xyz) * .7);
      // No component depends on its own axis, so the drift neither bunches nor thins the field.
      vec3 q = p.xyz * 1.35 + aSeed.y * .35;
      vec3 drift = vec3(sin(q.y * 1.7 + 1.3) + cos(q.z * 1.3), sin(q.z * 1.6 + 4.1) + cos(q.x * 1.4 + .7), sin(q.x * 1.5 + 2.2) + cos(q.y * 1.2 + 5.));
      p.xyz += drift * mid * reach * uSwirl * (.55 + .9 * aSeed.z);
      c.a *= 1. + mid * .35;
    }`;
  const CAPTURE_VS = `#version 300 es
    precision highp float; ${FLIGHT}
    uniform vec4 uTurn; out vec4 vPos; out vec4 vCol;
    void main() { flight(vPos, vCol); if (uTurn.w > 0.) vPos.xyz = vec3(vPos.z, vPos.y, -vPos.x) + uTurn.xyz; }`;
  const DRAW_VS = `#version 300 es
    precision highp float; ${FLIGHT}
    uniform mat4 uCam; uniform vec2 uView; uniform vec4 uLens, uPointer, uQuiet; uniform vec2 uEdge; uniform float uMirror, uMinPx, uPart;
    out vec4 vCol; out float vSoft;
    void main() {
      vec4 p, c; flight(p, c);
      if (uMirror > 0.) { c.a *= uMirror * exp(-p.y * 3.4); p.y = -p.y - .012; }
      vec4 clip = uCam * vec4(p.xyz, 1.);
      float w = clip.w;
      // uLens: pixels per unit at distance one, focus distance, aperture, fog
      float sharp = p.w * uLens.x / max(w, .05);
      float blur = abs(w - uLens.y) / max(w, .05) * uLens.z * uLens.x * .34;
      float px = min(sharp + blur, 96.);
      float shown = max(px, uMinPx);
      c.a *= (sharp * sharp) / (shown * shown) * exp(-max(0., w - .4) * uLens.w) * smoothstep(.04, .3, w);
      vec2 ndc = clip.xy / w;
      vec2 away = (ndc - uPointer.xy) * vec2(uView.x / uView.y, 1.);
      float near = exp(-dot(away, away) * 26.) * uPointer.z;
      // Parted in proportion, so nothing is torn open right under the pointer.
      clip.xy += away * near * .06 * w / vec2(uView.x / uView.y, 1.);
      c.a *= 1. + near * .9;
      // The field thins out behind the words, so copy never fights the picture.
      vec2 past = max(abs(ndc - uQuiet.xy) - uQuiet.zw, 0.) * vec2(uView.x / uView.y, 1.);
      c.a *= mix(.1, 1., smoothstep(0., .3, length(past)));
      c.a *= uPart * mix(.22, 1., smoothstep(0., .08, 1. - uEdge.x - ndc.y) * smoothstep(0., .08, ndc.y + 1. - uEdge.y));
      gl_Position = c.a < .0004 ? vec4(2., 2., 2., 1.) : clip;
      gl_PointSize = shown;
      vSoft = clamp(blur / max(px, .001), 0., 1.);
      vCol = vec4(c.rgb, c.a);
    }`;
  const DRAW_FS = `#version 300 es
    precision highp float; in vec4 vCol; in float vSoft; out vec4 o;
    void main() {
      float d = length(gl_PointCoord - .5) * 2.;
      float a = vCol.a * mix(1.7 * smoothstep(1., .1, d), smoothstep(1., .82, d) * (.82 + .3 * d * d), vSoft);
      o = vec4(vCol.rgb * a, a);
    }`;
  const LINE_VS = `#version 300 es
    precision highp float; layout(location=0) in vec4 aPos; uniform mat4 uCam; uniform float uFade; out float vA;
    void main() { gl_Position = uCam * vec4(aPos.xyz, 1.); vA = aPos.w * uFade; }`;
  const LINE_FS = `#version 300 es
    precision highp float; in float vA; uniform vec3 uInk; uniform vec2 uView; uniform vec4 uQuiet; out vec4 o;
    void main() {
      // No line runs through the words.
      vec2 past = max(abs(gl_FragCoord.xy / uView * 2. - 1. - uQuiet.xy) - uQuiet.zw, 0.) * vec2(uView.x / uView.y, 1.);
      float a = vA * smoothstep(.02, .08, length(past));
      o = vec4(uInk * a, a);
    }`;
  const QUAD_VS = `#version 300 es
    out vec2 uv; void main() { uv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.; gl_Position = vec4(uv * 2. - 1., 0., 1.); }`;
  const DOWN_FS = `#version 300 es
    precision highp float; in vec2 uv; uniform sampler2D uTex; uniform vec2 uPx; out vec4 o;
    void main() {
      o = texture(uTex, uv) * .25 + (texture(uTex, uv + uPx) + texture(uTex, uv - uPx) + texture(uTex, uv + vec2(uPx.x, -uPx.y)) + texture(uTex, uv + vec2(-uPx.x, uPx.y))) * .1875;
    }`;
  const UP_FS = `#version 300 es
    precision highp float; in vec2 uv; uniform sampler2D uTex; uniform vec2 uPx; uniform float uGain; out vec4 o;
    void main() {
      vec4 s = texture(uTex, uv) * 4.;
      s += (texture(uTex, uv + vec2(uPx.x, 0.)) + texture(uTex, uv - vec2(uPx.x, 0.)) + texture(uTex, uv + vec2(0., uPx.y)) + texture(uTex, uv - vec2(0., uPx.y))) * 2.;
      s += texture(uTex, uv + uPx) + texture(uTex, uv - uPx) + texture(uTex, uv + vec2(uPx.x, -uPx.y)) + texture(uTex, uv + vec2(-uPx.x, uPx.y));
      o = s / 16. * uGain;
    }`;
  // On a dark surface particles add light; on a light one they lay down ink.
  const FINAL_FS = `#version 300 es
    precision highp float; in vec2 uv; uniform sampler2D uTex, uBloom; uniform float uLight, uGain, uGlow; out vec4 o;
    float noise(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    // How much of the picture stays behind the labels. The page behind the
    // canvas can be glass, so there is no colour to paint over it with.
    uniform vec4 uPlate[${PLATES}]; uniform float uPlateOn[${PLATES}]; uniform float uAspect;
    float room() {
      float left = 1.;
      for (int i = 0; i < ${PLATES}; i++) {
        vec2 past = max(abs(uv - uPlate[i].xy) - uPlate[i].zw, 0.) * vec2(uAspect, 1.);
        left *= 1. - .84 * uPlateOn[i] * (1. - smoothstep(0., .02, length(past)));
      }
      return left;
    }
    void main() {
      vec4 s = texture(uTex, uv); vec4 b = texture(uBloom, uv);
      float n = (noise(gl_FragCoord.xy) - .5) / 255.;
      if (uLight > .5) {
        vec4 ink = s + b * uGlow;
        float cover = clamp(1. - exp(-ink.a * uGain) + n * 1.6, 0., 1.);
        o = vec4(ink.rgb / max(ink.a, 1e-5) * cover, cover);
      } else {
        vec3 light = 1. - exp(-(s.rgb + b.rgb * uGlow) * uGain);
        float a = max(light.r, max(light.g, light.b));
        o = vec4(max(light + n * 1.4 * step(.001, a), 0.), a);
      }
      o *= room();
    }`;

  /** @param {HTMLCanvasElement | OffscreenCanvas} canvas @returns {any} */
  function createGpuEngine(canvas) {
    const gl = /** @type {WebGL2RenderingContext | null} */ (canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, failIfMajorPerformanceCaveat: true, powerPreference: 'default'
    }));
    if (!gl || !gl.getExtension('EXT_color_buffer_float')) return null;

    /** @param {string} vs @param {string} fs @param {string[]} [varyings] */
    function program(vs, fs, varyings) {
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      const p = /** @type {WebGLProgram} */ (g.createProgram());
      for (const [type, source] of /** @type {Array<[number, string]>} */ ([[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]])) {
        const shader = /** @type {WebGLShader} */ (g.createShader(type));
        g.shaderSource(shader, source.trim());
        g.compileShader(shader);
        g.attachShader(p, shader);
        g.deleteShader(shader);
      }
      if (varyings) g.transformFeedbackVaryings(p, varyings, g.SEPARATE_ATTRIBS);
      g.linkProgram(p);
      return p;
    }

    /** @param {WebGLProgram} p */
    function uniforms(p) {
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      if (!g.getProgramParameter(p, g.LINK_STATUS) && !g.isContextLost()) throw new Error(`Recap shader: ${g.getProgramInfoLog(p) || (g.getAttachedShaders(p) || []).map((s) => g.getShaderInfoLog(s)).join(' ')}`);
      /** @type {Record<string, WebGLUniformLocation | null>} */
      const at = {};
      const count = g.getProgramParameter(p, g.ACTIVE_UNIFORMS);
      for (let i = 0; i < count; i += 1) {
        const info = g.getActiveUniform(p, i);
        if (info) at[info.name] = g.getUniformLocation(p, info.name);
      }
      return { p, at };
    }
    // Submit all six links before the first synchronous status query.
    const [capture, draw, line, down, up, final] = [
      program(CAPTURE_VS, '#version 300 es\nprecision lowp float; void main() {}', ['vPos', 'vCol']),
      program(DRAW_VS, DRAW_FS), program(LINE_VS, LINE_FS),
      program(QUAD_VS, DOWN_FS), program(QUAD_VS, UP_FS), program(QUAD_VS, FINAL_FS)
    ].map(uniforms);
    const emptyVao = gl.createVertexArray();
    const feedback = gl.createTransformFeedback();

    let count = 0;
    /** @type {any} */
    let field = null;
    /** @type {any} */
    let aimed = null;
    /** @type {Array<{ tex: WebGLTexture | null, fb: WebGLFramebuffer | null, w: number, h: number }>} */
    let targets = [];

    /** @param {Float32Array | number} data @param {number} usage */
    function buffer(data, usage) {
      const b = gl?.createBuffer() || null;
      if (!b) return null;
      gl?.bindBuffer(gl.ARRAY_BUFFER, b);
      gl?.bufferData(gl.ARRAY_BUFFER, /** @type {any} */ (data), usage);
      return b;
    }
    /** @param {any[]} parts Six buffers in attribute order. */
    function vertexArray(parts) {
      if (parts.includes(null)) return null;
      const vao = gl?.createVertexArray() || null;
      if (!vao) return null;
      gl?.bindVertexArray(vao);
      parts.forEach((b, i) => {
        gl?.bindBuffer(gl.ARRAY_BUFFER, b);
        gl?.enableVertexAttribArray(i);
        gl?.vertexAttribPointer(i, i === 4 ? 1 : 4, gl.FLOAT, false, 0, 0);
      });
      gl?.bindVertexArray(null);
      return vao;
    }

    /** @param {{ n: number, seed: Float32Array }} next */
    function deal(next) {
      if (field) {
        dropDestination(field.current);
        if (field.spare) dropDestination(field.spare);
        for (const b of field.from.flat()) gl?.deleteBuffer(b);
        gl?.deleteBuffer(field.seed);
      }
      count = next.n;
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      const size = count * 16;
      const from = [0, 1].map(() => [buffer(size, g.DYNAMIC_COPY), buffer(size, g.DYNAMIC_COPY)]);
      const seed = buffer(next.seed, g.STATIC_DRAW);
      field = { from, seed, side: 0, spare: null, preloadFailed: false };
      field.current = destination();
      aimed = null;
    }

    // Two sets of destinations share the same pair of transform feedback
    // sources. Allocate the spare only when a predicted layout actually arrives.
    function destination() {
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      const to = [buffer(count * 16, g.DYNAMIC_DRAW), buffer(count * 16, g.DYNAMIC_DRAW), buffer(count * 4, g.DYNAMIC_DRAW)];
      const vaos = field.from.map((/** @type {any[]} */ pair) => vertexArray([...pair, ...to, field.seed]));
      return { to, vaos };
    }

    /** @param {ReturnType<typeof destination>} dest */
    function dropDestination(dest) {
      for (const vao of dest.vaos) gl?.deleteVertexArray(vao);
      for (const b of dest.to) gl?.deleteBuffer(b);
    }

    /** @param {any} dest @param {any} formation */
    function upload(dest, formation) {
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      [formation.pos, formation.col, formation.delay].forEach((data, i) => {
        g.bindBuffer(g.ARRAY_BUFFER, dest.to[i]);
        g.bufferSubData(g.ARRAY_BUFFER, 0, data);
      });
    }

    /** @param {any} layout */
    function preload(layout) {
      if (!gl || field.preloadFailed) return;
      field.prepared = null;
      const spare = field.spare ||= destination();
      if (spare.vaos.every(Boolean)) {
        upload(spare, layout);
        // WebGL reports failed allocations and writes through its error flag.
        // Check the whole batch once at idle, never in aim() or render().
        if (gl.getError() === gl.NO_ERROR) {
          field.prepared = layout.pos;
          return;
        }
      }
      dropDestination(spare);
      field.spare = null;
      field.preloadFailed = true;
    }

    /** @param {any} at @param {any} frame */
    function flightUniforms(at, frame) {
      gl?.uniform1f(at.uT, frame.t);
      gl?.uniform1f(at.uSwirl, frame.swirl);
      gl?.uniform3fv(at.uOut, frame.out?.loop || [0, 0, 0]);
      if (frame.out) {
        gl?.uniform3fv(at.uAt, frame.out.at);
        const { shape } = frame.out;
        if (shape) gl?.uniform2fv(at['uEdges[0]'], shape.edges);
        gl?.uniform2f(at.uSpan, shape?.from || 0, shape?.width || 0);
      }
      gl?.uniform1f(at.uTint, frame.tint);
      gl?.uniform1f(at.uFlowT, frame.flowT);
      const flow = aimed?.flow;
      gl?.uniform3f(at.uFlow, flow ? flow.near : 0, flow ? flow.length : 0, flow ? flow.speed : 0);
    }

    /**
     * Sets off for a new formation from wherever every particle is right now.
     * @param {any} formation @param {any} frame The moment being left, or null to start there.
     * @param {number[]} [at] Turns a tunnel being left to run along x through here, to meet a camera turned with it.
     */
    function aim(formation, frame, at) {
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      if (aimed && frame) {
        const other = field.from[1 - field.side];
        g.useProgram(capture.p);
        flightUniforms(capture.at, frame);
        g.uniform4f(capture.at.uTurn, at?.[0] || 0, at?.[1] || 0, at?.[2] || 0, at ? 1 : 0);
        g.bindVertexArray(field.current.vaos[field.side]);
        g.bindTransformFeedback(g.TRANSFORM_FEEDBACK, feedback);
        g.bindBuffer(g.ARRAY_BUFFER, null);
        g.bindBufferBase(g.TRANSFORM_FEEDBACK_BUFFER, 0, other[0]);
        g.bindBufferBase(g.TRANSFORM_FEEDBACK_BUFFER, 1, other[1]);
        g.enable(g.RASTERIZER_DISCARD);
        g.beginTransformFeedback(g.POINTS);
        g.drawArrays(g.POINTS, 0, count);
        g.endTransformFeedback();
        g.disable(g.RASTERIZER_DISCARD);
        g.bindBufferBase(g.TRANSFORM_FEEDBACK_BUFFER, 0, null);
        g.bindBufferBase(g.TRANSFORM_FEEDBACK_BUFFER, 1, null);
        g.bindTransformFeedback(g.TRANSFORM_FEEDBACK, null);
        g.bindVertexArray(null);
        field.side = 1 - field.side;
      } else {
        const fromOrigin = frame === null && formation.origin;
        g.bindBuffer(g.ARRAY_BUFFER, field.from[field.side][0]);
        g.bufferSubData(g.ARRAY_BUFFER, 0, fromOrigin ? formation.origin : formation.pos);
        g.bindBuffer(g.ARRAY_BUFFER, field.from[field.side][1]);
        g.bufferSubData(g.ARRAY_BUFFER, 0, fromOrigin && formation.originCol ? formation.originCol : formation.col);
      }
      // Capture the outgoing flight with the old VAO before switching.
      if (field.prepared === formation.pos) {
        [field.current, field.spare] = [field.spare, field.current];
      } else upload(field.current, formation);
      field.prepared = null;
      const lines = formation.lines?.length ? buffer(formation.lines, g.STATIC_DRAW) : null;
      if (aimed?.lines) g.deleteBuffer(aimed.lines);
      aimed = { flow: formation.flow || null, lines, lineCount: lines ? formation.lines.length / 4 : 0, mirror: formation.mirror || 0 };
    }

    /** Lends a settled formation the colours of the next one. @param {any} next */
    function tint(next) {
      gl?.bindBuffer(gl.ARRAY_BUFFER, field.from[field.side][1]);
      gl?.bufferSubData(gl.ARRAY_BUFFER, 0, next.col);
    }

    function dropTargets() {
      for (const target of targets) { gl?.deleteTexture(target.tex); gl?.deleteFramebuffer(target.fb); }
      targets = [];
    }

    /** @param {number} w @param {number} h */
    function ensureTargets(w, h) {
      if (targets[0]?.w === w && targets[0]?.h === h) return;
      const g = /** @type {WebGL2RenderingContext} */ (gl);
      dropTargets();
      for (let i = 0, tw = w, th = h; i <= BLOOM_LEVELS && tw > 2 && th > 2; i += 1, tw = Math.ceil(tw / 2), th = Math.ceil(th / 2)) {
        const tex = g.createTexture();
        g.bindTexture(g.TEXTURE_2D, tex);
        g.texStorage2D(g.TEXTURE_2D, 1, g.RGBA16F, tw, th);
        for (const [key, value] of [[g.TEXTURE_MIN_FILTER, g.LINEAR], [g.TEXTURE_MAG_FILTER, g.LINEAR], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, key, value);
        const fb = g.createFramebuffer();
        g.bindFramebuffer(g.FRAMEBUFFER, fb);
        g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
        targets.push({ tex, fb, w: tw, h: th });
      }
    }

    /** @param {any} pass @param {WebGLTexture | null} tex @param {number} w @param {number} h */
    function quad(pass, tex, w, h) {
      gl?.useProgram(pass.p);
      gl?.activeTexture(gl.TEXTURE0);
      gl?.bindTexture(gl.TEXTURE_2D, tex);
      gl?.uniform1i(pass.at.uTex, 0);
      if (pass.at.uPx) gl?.uniform2f(pass.at.uPx, 1 / w, 1 / h);
    }

    /** @param {any} frame */
    function render(frame) {
      if (!aimed || !gl || gl.isContextLost()) return;
      const { width, height } = frame;
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      ensureTargets(width, height);
      const cam = frame.camera;
      const matrix = cameraMatrix(cam, width / height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets[0].fb);
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      if (aimed.lines && frame.lineFade > 0) {
        gl.useProgram(line.p);
        gl.uniformMatrix4fv(line.at.uCam, false, matrix);
        gl.uniform1f(line.at.uFade, frame.lineFade);
        gl.uniform3fv(line.at.uInk, frame.ink);
        gl.uniform2f(line.at.uView, width, height);
        gl.uniform4fv(line.at.uQuiet, frame.quiet);
        gl.bindVertexArray(emptyVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, aimed.lines);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.LINES, 0, aimed.lineCount);
        gl.disableVertexAttribArray(0);
      }
      gl.useProgram(draw.p);
      flightUniforms(draw.at, frame);
      gl.uniformMatrix4fv(draw.at.uCam, false, matrix);
      gl.uniform2f(draw.at.uView, width, height);
      gl.uniform4f(draw.at.uLens, height / 2 / Math.tan(cam.fov / 2), cam.focus, cam.aperture, cam.fog);
      gl.uniform4f(draw.at.uPointer, frame.pointer[0], frame.pointer[1], frame.pointer[2], 0);
      gl.uniform4fv(draw.at.uQuiet, frame.quiet);
      gl.uniform2fv(draw.at.uEdge, frame.edge);
      gl.uniform1f(draw.at.uMinPx, frame.minPx);
      gl.bindVertexArray(field.current.vaos[field.side]);
      gl.uniform1f(draw.at.uMirror, 0);
      // At speed, a frame also shows where everything was a moment ago.
      const parts = frame.smear > 0.002 ? SMEAR_PARTS : 1;
      gl.uniform1f(draw.at.uPart, parts > 1 ? 1.5 / parts : 1);
      for (let i = parts - 1; i >= 0; i -= 1) {
        const ago = parts > 1 ? (frame.smear * i) / (parts - 1) : 0;
        gl.uniform1f(draw.at.uT, frame.t - ago);
        gl.uniform1f(draw.at.uFlowT, frame.flowT - ago * frame.flowRate);
        gl.drawArrays(gl.POINTS, 0, count);
      }
      if (aimed.mirror * frame.mirrorFade > 0.01) {
        gl.uniform1f(draw.at.uMirror, aimed.mirror * frame.mirrorFade);
        gl.drawArrays(gl.POINTS, 0, count);
      }
      gl.bindVertexArray(emptyVao);

      gl.disable(gl.BLEND);
      for (let i = 1; i < targets.length; i += 1) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets[i].fb);
        gl.viewport(0, 0, targets[i].w, targets[i].h);
        quad(down, targets[i - 1].tex, targets[i - 1].w, targets[i - 1].h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.enable(gl.BLEND);
      for (let i = targets.length - 1; i > 1; i -= 1) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets[i - 1].fb);
        gl.viewport(0, 0, targets[i - 1].w, targets[i - 1].h);
        quad(up, targets[i].tex, targets[i].w, targets[i].h);
        gl.uniform1f(up.at.uGain, 0.9);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      quad(final, targets[0].tex, width, height);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, targets[1].tex);
      gl.uniform1i(final.at.uBloom, 1);
      gl.uniform1f(final.at.uLight, frame.light ? 1 : 0);
      gl.uniform1f(final.at.uGain, frame.gain);
      gl.uniform1f(final.at.uGlow, frame.glow);
      gl.uniform1f(final.at.uAspect, width / height);
      const rooms = new Float32Array(PLATES * 4);
      const on = new Float32Array(PLATES);
      (frame.plates || []).slice(0, PLATES).forEach((/** @type {any} */ plate, /** @type {number} */ i) => {
        rooms.set([plate.x + plate.w / 2, 1 - plate.y - plate.h / 2, plate.w / 2, plate.h / 2], i * 4);
        on[i] = plate.on;
      });
      gl.uniform4fv(final.at['uPlate[0]'], rooms);
      gl.uniform1fv(final.at['uPlateOn[0]'], on);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    }

    return {
      kind: 'gpu', canvas, deal, aim, tint, render, preload,
      /** Gives up what only a picture on screen needs; the next render takes it back. */
      rest() { dropTargets(); canvas.width = 1; canvas.height = 1; },
      dispose() { gl.getExtension('WEBGL_lose_context')?.loseContext(); }
    };
  }

  /**
   * The same picture without a GPU: fewer, plainer marks on a 2D canvas.
   * @param {HTMLCanvasElement} canvas @returns {any}
   */
  function createFlatEngine(canvas) {
    const LARGE = 0.014;
    const FEWEST = 5000;
    const PLATE_SHEETS = 12;
    let budget = 14_000;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    let seed = new Float32Array(0);
    let count = 0;
    let stride = 1;
    /** @type {number[]} */
    let picks = [];
    /** @type {any} */
    let from = null;
    /** @type {any} */
    let to = null;

    /** @param {any} next */
    function deal(next) {
      seed = next.seed;
      count = next.n;
      stride = Math.max(1, Math.round(count / budget));
      from = null;
      to = null;
    }

    /** @param {number} i @param {any} frame @param {Float32Array} out */
    function flight(i, frame, out) {
      const j = i * 4;
      const life = 1 - (1 - Math.min(1, Math.max(0, (frame.t - to.delay[i] * STAGGER_SECONDS) / (FLIGHT_SECONDS * (0.82 + 0.36 * seed[j]))))) ** 1.8;
      const e = life * life * life * (life * (life * 6 - 15) + 10);
      for (let k = 0; k < 4; k += 1) {
        out[k] = from.pos[j + k] + (to.pos[j + k] - from.pos[j + k]) * e;
        out[4 + k] = from.col[j + k] + (to.col[j + k] - from.col[j + k]) * e;
      }
      if (to.flow) {
        const lanes = to.flow;
        const z = to.pos[j + 2] + frame.flowT * lanes.speed * pace(to.pos[j], to.pos[j + 1]) - lanes.near;
        const wrapped = lanes.near - lanes.length + (((z % lanes.length) + lanes.length) % lanes.length);
        out[2] = from.pos[j + 2] + (wrapped - from.pos[j + 2]) * e;
      }
      if (frame.out) {
        const { loop, at, shape } = frame.out;
        const [x, left] = runOn(from.pos[j], to.pos[j], loop[2] * pace(at[2] - from.pos[j + 2], from.pos[j + 1] - at[1]), seed[j + 2], loop, frame.t);
        const share = shape ? smooth(SHAPED[0], SHAPED[1], frame.t) : 1 - smooth(0, BEND, left);
        const lit = smooth(LIT[0], LIT[1], frame.t);
        for (let k = 0; k < 4; k += 1) {
          out[k] = from.pos[j + k] + (to.pos[j + k] - from.pos[j + k]) * share;
          out[4 + k] = from.col[j + k] + (to.col[j + k] - from.col[j + k]) * lit;
        }
        out[0] = x;
        if (shape) {
          const [there, here] = [within(shape, to.pos[j]), within(shape, x)];
          out[1] += (here[0] + ((to.pos[j + 1] - there[0]) / there[1]) * here[1] - to.pos[j + 1]) * share;
        }
      } else if (frame.tint > 0) for (let k = 0; k < 3; k += 1) out[4 + k] = to.col[j + k] + (from.col[j + k] - to.col[j + k]) * frame.tint;
    }

    /** @param {any} formation @param {any} frame @param {number[]} [at] */
    function aim(formation, frame, at) {
      if (to && frame) {
        const pos = new Float32Array(count * 4);
        const col = new Float32Array(count * 4);
        const out = new Float32Array(8);
        for (let i = 0; i < count; i += 1) {
          flight(i, frame, out);
          if (at) out.set([out[2] + at[0], out[1] + at[1], at[2] - out[0]]);
          pos.set(out.subarray(0, 4), i * 4);
          col.set(out.subarray(4, 8), i * 4);
        }
        from = { pos, col };
      } else {
        const fromOrigin = frame === null && formation.origin;
        from = {
          pos: fromOrigin ? formation.origin : formation.pos,
          col: fromOrigin && formation.originCol ? formation.originCol : formation.col
        };
      }
      to = formation;
      choose();
    }

    // Large dots are few and each one counts. Of the rest one in every stride
    // is drawn, off the beat, so a regular lattice does not turn into stripes.
    function choose() {
      picks = [];
      for (let i = 0; i < count; i += 1) {
        const lead = i - (i % stride);
        if (to.pos[i * 4 + 3] > LARGE || i === lead + Math.floor(seed[lead * 4 + 1] * Math.min(stride, count - lead))) picks.push(i);
      }
    }

    // Marks go straight into a picture: asking the canvas for them one by one
    // spends most of a frame on parsing colours.
    /** @type {ImageData | null} */
    let sheet = null;
    /**
     * A small square or a round dot, blended where it lands.
     * @param {Uint8ClampedArray} data @param {number} width @param {number} height @param {number} x @param {number} y @param {number} size
     * @param {Float32Array} c Colour in 4 to 6. @param {number} alpha @param {boolean} light Ink covers on a light surface; light adds on a dark one.
     */
    function stamp(data, width, height, x, y, size, c, alpha, light) {
      const r = size / 2;
      const round = size >= 4;
      const [red, green, blue] = [c[4] * 255, c[5] * 255, c[6] * 255];
      const left = Math.max(0, Math.floor(x - r));
      const right = Math.min(width - 1, Math.ceil(x + r) - 1);
      const bottom = Math.min(height - 1, Math.ceil(y + r) - 1);
      for (let py = Math.max(0, Math.floor(y - r)); py <= bottom; py += 1) {
        const dy = py + 0.5 - y;
        const tall = round ? 1 : Math.min(y + r, py + 1) - Math.max(y - r, py);
        for (let px = left; px <= right; px += 1) {
          const dx = px + 0.5 - x;
          const cover = round ? Math.min(1, r + 0.5 - Math.sqrt(dx * dx + dy * dy)) : tall * (Math.min(x + r, px + 1) - Math.max(x - r, px));
          const add = alpha * cover;
          if (add <= 0) continue;
          const j = (py * width + px) * 4;
          const kept = (data[j + 3] / 255) * (light ? 1 - add : 1);
          const sum = Math.min(1, kept + add);
          data[j] = (data[j] * kept + red * add) / sum;
          data[j + 1] = (data[j + 1] * kept + green * add) / sum;
          data[j + 2] = (data[j + 2] * kept + blue * add) / sum;
          data[j + 3] = sum * 255;
        }
      }
    }

    /** @param {any} frame */
    function render(frame) {
      if (!to || !ctx) return;
      const { width, height } = frame;
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const page = sheet && sheet.width === width && sheet.height === height ? sheet : ctx.createImageData(width, height);
      sheet = page;
      const { data } = page;
      data.fill(0);
      const m = cameraMatrix(frame.camera, width / height);
      const scale = height / 2 / Math.tan(frame.camera.fov / 2);
      const grow = Math.sqrt(stride);
      const out = new Float32Array(8);
      const [qx, qy, qw, qh] = frame.quiet;
      for (const i of picks) {
        flight(i, frame, out);
        const p = project(m, /** @type {any} */ (out), width, height);
        if (p.depth < 0.1) continue;
        const size = Math.min(14, Math.max(1, ((out[3] * scale) / p.depth) * (to.pos[i * 4 + 3] > LARGE ? 1 : grow)));
        const past = Math.hypot(Math.max(0, Math.abs((p.x / width) * 2 - 1 - qx) - qw) * (width / height), Math.max(0, Math.abs(1 - (p.y / height) * 2 - qy) - qh));
        const alpha = Math.min(1, out[7] * 0.95 * Math.exp(-p.depth * frame.camera.fog) * Math.min(1, 0.1 + past * 3));
        if (alpha < 0.02) continue;
        stamp(data, width, height, p.x, p.y, size, out, alpha, frame.light);
      }
      ctx.putImageData(page, 0, 0);
      ctx.globalCompositeOperation = frame.light ? 'source-over' : 'lighter';
      if (to.lines?.length && frame.lineFade > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, width, height);
        if (qw > 0) ctx.rect((qx - qw + 1) * 0.5 * width - 12, (1 - qy - qh) * 0.5 * height - 12, qw * width + 24, qh * height + 24);
        ctx.clip('evenodd');
        ctx.lineWidth = 1;
        for (let i = 0; i < to.lines.length; i += 8) {
          const a = project(m, to.lines.subarray(i, i + 3), width, height);
          const b = project(m, to.lines.subarray(i + 4, i + 7), width, height);
          if (a.depth < 0.05 || b.depth < 0.05) continue;
          ctx.strokeStyle = `rgba(${frame.ink.map((/** @type {number} */ v) => Math.round(v * 255)).join(',')},${to.lines[i + 3] * frame.lineFade})`;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.restore();
      }
      ctx.globalCompositeOperation = 'destination-out';
      // Nested sheets that together fade like a blurred one. A blur filter looks
      // the same and costs more than every mark together.
      const reach = height * 0.011;
      for (const plate of frame.plates || []) {
        let left = 1;
        for (let i = 1; i <= PLATE_SHEETS; i += 1) {
          const e = i / PLATE_SHEETS;
          const next = 1 - 0.84 * plate.on * e * e * (3 - 2 * e);
          const edge = reach * (1 - 2 * (e - 0.5 / PLATE_SHEETS));
          ctx.fillStyle = `rgba(0,0,0,${1 - next / left})`;
          ctx.fillRect(plate.x * width - edge, plate.y * height - edge, plate.w * width + edge * 2, plate.h * height + edge * 2);
          left = next;
        }
      }
    }

    /** Fewer, larger marks for a machine that cannot keep up. False once there are as few as still make a picture. */
    function thin() {
      if (budget <= FEWEST) return false;
      budget = Math.max(FEWEST, budget * 0.7);
      stride = Math.max(1, Math.round(count / budget));
      if (to) choose();
      return true;
    }

    return {
      kind: 'flat', canvas, deal, aim, tint: (/** @type {any} */ next) => { from = { pos: to.pos, col: next.col }; }, render, thin,
      rest() { canvas.width = 1; canvas.height = 1; sheet = null; }, dispose() {} };
  }

  /**
   * The GPU where it can do all of this, else the 2D canvas. A canvas keeps the
   * first kind of context it gave out, so the second try gets a fresh one in its place.
   * @param {HTMLCanvasElement} canvas @returns {any}
   */
  function createEngine(canvas) {
    try {
      const gpu = createGpuEngine(canvas);
      if (gpu) return gpu;
    } catch (error) {
      // A driver may offer WebGL and still refuse a shader.
      console.warn('Recap is drawn without the GPU.', error);
    }
    const fresh = /** @type {HTMLCanvasElement} */ (canvas.cloneNode());
    canvas.replaceWith(fresh);
    return createFlatEngine(fresh);
  }

  return { cameraMatrix, project, outline, runOn, createEngine, createGpuEngine, createFlatEngine };
});
