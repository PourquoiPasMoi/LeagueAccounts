// ASCII field: characters that only exist where the pointer has just been. Moving the mouse paints a trail that
// flows and fades like liquid (a small paint texture that remembers where the pointer went and how fast, pushed
// along its own flow by a blurred copy); wherever the trail is, a slowly drifting light shows through as text.
// With the mouse still, a slow invisible cursor wanders the field; one sweep of characters crosses it on start.
// WebGL 2 (half-float render targets). The trail colours come from the app's accent.

import { compile, loseContext, mix3, unit } from "./gl";
import type { Effect, Palette } from "./types";

const INTRO = 2.4;
const IDLE_AFTER = 1800;
const CHARACTERS = " .:-+x*#%@";
const CELL = 10; // width of a character cell in CSS pixels; cells are 1.6 times as tall
const FONT = "Consolas, ui-monospace, SFMono-Regular, Menlo, monospace";

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const head = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
`;

const COPY = `${head}
uniform sampler2D uTexture;
void main() { o = texture(uTexture, vUv); }`;

const BLUR = `${head}
uniform sampler2D uTexture;
uniform vec2 uDelta;
void main() {
  vec4 c = texture(uTexture, vUv) * 0.1633;
  vec2 d = uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.1531; d += uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.12245; d += uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.0918; d += uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.051;
  o = c;
}`;

const PAINT = `${head}
uniform sampler2D uLow, uPrev;
uniform vec2 uTexel;
uniform vec4 uFrom, uTo; // xy: pixels, z: radius, w: weight
uniform float uPush;
uniform vec3 uFade; // velocity, weight 1, weight 2
uniform vec2 uVel;
vec2 segment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return vec2(length(pa - ba * h), h);
}
void main() {
  vec2 s = segment(gl_FragCoord.xy, uFrom.xy, uTo.xy);
  vec2 rw = mix(uFrom.zw, uTo.zw, s.y);
  float d = (1.0 - smoothstep(-0.01, max(rw.x, 1e-4), s.x)) * step(1e-4, rw.x);
  vec2 push = (0.5 - texture(uLow, vUv).xy) * uPush;
  vec4 data = texture(uPrev, vUv + push * uTexel);
  data.xy -= 0.5;
  vec4 delta = (uFade.xxyz - 1.0) * data;
  delta += vec4(uVel * d, rw.yy * d);
  delta.zw = sign(delta.zw) * max(vec2(0.004), abs(delta.zw));
  data += delta;
  data.xy += 0.5;
  o = clamp(data, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec2 uCell;
uniform float uTime;
uniform sampler2D uPaint;
uniform sampler2D uLow;
uniform sampler2D uAtlas;
uniform float uCount;
uniform vec3 uC0;
uniform vec3 uC1;
uniform vec3 uC2;
out vec4 outColor;

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { v += a * noise(p); p *= 2.02; a *= 0.5; }
  return v;
}

void main() {
  vec2 fc = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 cell = floor(fc / uCell);
  vec2 local = fract(fc / uCell);
  vec2 centre = (cell + 0.5) * uCell / uRes;
  vec2 uv = vec2(centre.x, 1.0 - centre.y);

  vec4 paint = texture(uPaint, uv);
  float weight = (paint.z + paint.w) * 0.5;
  float reveal = smoothstep(0.003, 0.05, weight);
  if (reveal < 0.02) discard;
  vec4 low = texture(uLow, uv);
  vec2 flow = (0.5 - low.xy) * 2.0 * (low.z + low.w) * 0.5;
  float age = clamp(low.z - low.w, 0.0, 1.0);

  vec2 q = (centre - flow * vec2(0.08, -0.08)) * vec2(uRes.x / uRes.y, 1.0) * 2.6;
  float light = fbm(q + vec2(uTime * 0.04, -uTime * 0.03) + age * 0.8 + fbm(q * 1.4 - uTime * 0.02));
  light = smoothstep(0.2, 0.85, light);

  float tick = floor(uTime * 1.5 + hash(cell) * 7.0);
  float jitter = hash(cell + tick * 17.31) - 0.5;
  float blank = step(hash(cell * 1.7 + tick * 3.13), 0.22);
  float level = clamp(light * 0.8 + reveal * 0.35 + jitter * 0.3, 0.0, 0.999);
  float glyph = texture(uAtlas, vec2((floor(level * uCount) + local.x) / uCount, local.y)).a;

  vec3 ink = mix(uC0, uC1, smoothstep(0.2, 0.6, level));
  ink = mix(ink, uC2, smoothstep(0.65, 0.95, level));
  float a = glyph * (1.0 - blank) * reveal * (0.25 + 0.55 * light);
  outColor = vec4(ink * a, a);
}
`;

type Target = { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number };
type Prog = { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> };

export function createAscii(canvas: HTMLCanvasElement, palette: Palette): Effect | null {
  const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
  if (!gl || gl.isContextLost() || !gl.getExtension("EXT_color_buffer_float")) return null;

  const vs = compile(gl, gl.VERTEX_SHADER, VERT);
  if (!vs) return null;
  const shaders: WebGLShader[] = [vs];
  const build = (src: string): Prog | null => {
    const fs = compile(gl, gl.FRAGMENT_SHADER, src);
    if (!fs) return null;
    shaders.push(fs);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    const u: Record<string, WebGLUniformLocation | null> = {};
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
    for (let k = 0; k < n; k++) {
      const name = gl.getActiveUniform(prog, k)!.name;
      u[name] = gl.getUniformLocation(prog, name);
    }
    return { p: prog, u };
  };
  const copy = build(COPY), blur = build(BLUR), paint = build(PAINT), text = build(FRAG);
  if (!copy || !blur || !paint || !text) { loseContext(gl); return null; }
  const programs = [copy, blur, paint, text];

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const setColors = (p: Palette) => {
    // Faintest characters a deeper accent, the middle one the accent, the densest a pale tint of the text colour.
    const c1 = unit(mix3(p.accent, p.text, 0.12));
    const c0 = unit(mix3(p.accent, p.bg, 0.3));
    const c2 = unit(mix3(p.accent, p.text, 0.72));
    gl.useProgram(text.p);
    gl.uniform3f(text.u.uC0, ...c0);
    gl.uniform3f(text.u.uC1, ...c1);
    gl.uniform3f(text.u.uC2, ...c2);
  };
  gl.useProgram(text.p);
  gl.uniform1f(text.u.uCount, CHARACTERS.length);
  setColors(palette);

  const made: Target[] = [];
  // Paint targets start still: velocity 0.5, no weight.
  const target = (w: number, h: number): Target => {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.5, 0.5, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const t = { tex, fbo, w, h };
    made.push(t);
    return t;
  };
  const freeTargets = () => {
    made.forEach((t) => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); });
    made.length = 0;
  };
  const draw = (dest: Target | null) => {
    if (dest) {
      gl.viewport(0, 0, dest.w, dest.h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fbo);
    } else {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const bind = (unitIndex: number, tex: WebGLTexture) => {
    gl.activeTexture(gl.TEXTURE0 + unitIndex);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    return unitIndex;
  };

  const atlas = gl.createTexture()!;
  let W = 1, H = 1;
  let curr: Target | null = null, prevT: Target | null = null, low: Target | null = null, lowTmp: Target | null = null;

  // The brush, in CSS pixels from the canvas's corner: the real pointer, the opening sweep or the wandering cursor.
  const brush = { x: 0, y: 0, px: 0, py: 0 };
  const from = [0, 0, 0, 0];
  const to = [0, 0, 0, 0];
  const vel = [0, 0];
  let lifted = true;
  let idle = 0;
  let source = "";
  const pointer = { x: 0, y: 0, on: false, movedAt: -Infinity };
  const auto = { level: 0 };
  let busyUntil = 0;

  const resize = (w: number, h: number) => {
    W = Math.max(1, w);
    H = Math.max(1, h);
    const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    gl.useProgram(text.p);
    gl.uniform2f(text.u.uRes, canvas.width, canvas.height);
    gl.uniform2f(text.u.uCell, CELL * dpr, CELL * 1.6 * dpr);
    // The characters, white on clear, one per cell; the shader colours them.
    const cw = Math.round(CELL * dpr * 2);
    const ch = Math.round(CELL * 1.6 * dpr * 2);
    const strip = document.createElement("canvas");
    strip.width = cw * CHARACTERS.length;
    strip.height = ch;
    const sctx = strip.getContext("2d")!;
    sctx.fillStyle = "#fff";
    sctx.font = `500 ${ch * 0.62}px ${FONT}`;
    sctx.textAlign = "center";
    sctx.textBaseline = "middle";
    [...CHARACTERS].forEach((c, k) => sctx.fillText(c, k * cw + cw / 2, ch / 2));
    gl.bindTexture(gl.TEXTURE_2D, atlas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, strip);
    // The paint at a quarter of the size, its blurred copy at an eighth.
    freeTargets();
    curr = target(Math.max(16, Math.round(W / 4)), Math.max(16, Math.round(H / 4)));
    prevT = target(curr.w, curr.h);
    low = target(Math.max(8, Math.round(W / 8)), Math.max(8, Math.round(H / 8)));
    lowTmp = target(low.w, low.h);
    vel[0] = vel[1] = 0;
    lifted = true;
  };

  // One step of the paint: the brush grows with speed, the trail fades faster once it rests, and a blurred copy
  // steers the next step. `least` is a smallest radius and `linger` stretches the fades, both for the slow sweep and
  // wander; the real pointer uses the original settings.
  const step = (dt: number, down: boolean, least: number, linger: number) => {
    if (!curr || !prevT || !low || !lowTmp) return;
    const f = dt * 60;
    const moved = Math.hypot(brush.x - brush.px, brush.y - brush.py);
    idle = moved > 0.5 ? 0 : idle + dt;
    let radius = down ? Math.max(70 * Math.min(moved / 90, 1), least) : 0;
    radius = (radius / H) * curr.h;
    const fade = Math.min(Math.max((idle - 0.25) * 2, 0), 1);
    const keep = 1 / linger;
    from[0] = to[0]; from[1] = to[1]; from[2] = to[2]; from[3] = to[3];
    to[0] = (brush.x / W) * curr.w;
    to[1] = (1 - brush.y / H) * curr.h;
    to[2] = radius;
    to[3] = 1;
    if (lifted && down) {
      // A fresh stroke starts where the brush is, not where it was last.
      from[0] = to[0]; from[1] = to[1]; from[2] = to[2]; from[3] = to[3];
      lifted = false;
    }
    if (!down) lifted = true;
    const damp = Math.pow(0.8, f);
    vel[0] = vel[0] * damp + (to[0] - from[0]) * dt * 0.8;
    vel[1] = vel[1] * damp + (to[1] - from[1]) * dt * 0.8;
    brush.px = brush.x;
    brush.py = brush.y;

    [curr, prevT] = [prevT, curr];
    gl.disable(gl.BLEND);
    gl.useProgram(paint.p);
    const u = paint.u;
    gl.uniform1i(u.uPrev, bind(0, prevT.tex));
    gl.uniform1i(u.uLow, bind(1, low.tex));
    gl.uniform2f(u.uTexel, 1 / curr.w, 1 / curr.h);
    gl.uniform4f(u.uFrom, from[0], from[1], from[2], from[3]);
    gl.uniform4f(u.uTo, to[0], to[1], to[2], to[3]);
    gl.uniform1f(u.uPush, 22);
    gl.uniform3f(u.uFade, Math.pow(0.96 - fade * 0.06, f), Math.pow(0.92 - fade * 0.1, f * keep), Math.pow(0.75 - fade * 0.1, f * keep));
    gl.uniform2f(u.uVel, vel[0], vel[1]);
    draw(curr);
    gl.useProgram(copy.p);
    gl.uniform1i(copy.u.uTexture, bind(0, curr.tex));
    draw(low);
    gl.useProgram(blur.p);
    for (let k = 0; k < 2; k++) {
      gl.uniform1i(blur.u.uTexture, bind(0, low.tex));
      gl.uniform2f(blur.u.uDelta, 1 / low.w, 0);
      draw(lowTmp);
      gl.uniform1i(blur.u.uTexture, bind(0, lowTmp.tex));
      gl.uniform2f(blur.u.uDelta, 0, 1 / low.h);
      draw(low);
    }
  };

  const show = (t: number) => {
    if (!curr || !low) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.useProgram(text.p);
    gl.uniform1f(text.u.uTime, t);
    gl.uniform1i(text.u.uPaint, bind(0, curr.tex));
    gl.uniform1i(text.u.uLow, bind(1, low.tex));
    gl.uniform1i(text.u.uAtlas, bind(2, atlas));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  /** One frame at running time `t` (seconds). `now` is the wall clock in ms, for how long the pointer has rested. */
  const tick = (t: number, dtRaw: number, now: number) => {
    const dt = Math.min(1 / 20, Math.max(1 / 240, dtRaw));
    // Which brush is down this frame.
    let down = false, least = 0, linger = 1, next = "";
    const active = pointer.on && now - pointer.movedAt < IDLE_AFTER;
    if (active) {
      [brush.x, brush.y, down, next] = [pointer.x, pointer.y, true, "mouse"];
    } else if (t < INTRO) {
      // The entrance: one sweep of characters crosses from left to right.
      const k = t / INTRO;
      const e = 1 - (1 - k) ** 2;
      [brush.x, brush.y] = [W * (-0.1 + 1.2 * e), H * (0.42 + 0.1 * Math.sin(k * Math.PI * 2))];
      [down, least, linger, next] = [t > 0.05, 40, 3, "sweep"];
    } else {
      // A slow invisible cursor takes over while the real one is still, fading in and out gently.
      auto.level += ((now - pointer.movedAt > IDLE_AFTER ? 1 : 0) - auto.level) * (1 - Math.exp(-dt * 0.8));
      const tw = t * 2.2;
      [brush.x, brush.y] = [W * (0.5 + 0.42 * Math.sin(tw * 0.21) * Math.cos(tw * 0.07)), H * (0.5 + 0.34 * Math.sin(tw * 0.29 + 1.3))];
      [down, least, linger, next] = [auto.level > 0.05, 34 * auto.level, 3, "wander"];
    }
    // The real pointer takes over at once; the wander eases back in after it has rested.
    if (active) auto.level = 0;
    if (next !== source) {
      // A new source lifts the brush and puts it down where it is.
      lifted = true;
      brush.px = brush.x;
      brush.py = brush.y;
      source = next;
    }
    if (down) busyUntil = now + 3000;
    // The trail steps until it has faded, then the field clears.
    if (now < busyUntil) {
      step(dt, down, least, linger);
      show(t);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  };

  return {
    fps: 30,
    resize(w, h) { resize(w, h); },
    frame(clock, dt) {
      tick(clock, dt, performance.now());
    },
    still() {
      // A frozen frame: run the opening sweep quickly and keep where it ends.
      if (!curr) return;
      let now = performance.now();
      busyUntil = now + 1e6;
      for (let t = 0; t <= 1.7; t += 1 / 30) { now += 33; tick(t, 1 / 30, now); }
      busyUntil = 0;
    },
    pointer(x, y, inside) {
      pointer.on = inside;
      if (inside) {
        pointer.x = x;
        pointer.y = y;
        pointer.movedAt = performance.now();
      }
    },
    press() { /* the trail follows the pointer; clicks add nothing */ },
    recolor(p) { setColors(p); },
    dispose() {
      freeTargets();
      gl.deleteTexture(atlas);
      gl.deleteBuffer(buf);
      gl.deleteVertexArray(vao);
      programs.forEach((prog) => gl.deleteProgram(prog.p));
      shaders.forEach((sh) => gl.deleteShader(sh));
      loseContext(gl);
    },
  };
}
