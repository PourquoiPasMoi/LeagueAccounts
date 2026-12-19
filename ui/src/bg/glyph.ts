// Glyph: a field of random characters, lit by drifting glows, a trail that follows the pointer and expanding
// ripple waves where you click. The glow is the app's text colour, the ripples its accent. WebGL 1; the glyphs
// are drawn once into an atlas and the fragment shader picks one per cell.

import { compile, loseContext, unit } from "./gl";
import type { Effect, Palette } from "./types";

const CHARACTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const FONT_SIZE = 10;
const FONT = "Consolas, Menlo, ui-monospace, SFMono-Regular, monospace";
const MAX_WAVES = 12;
const TRAIL = 12;
const TRAIL_LIFE = 700; // ms
const WAVE_LIFE = 4; // s
const WAVE_GAP = 0.3; // s
const WAVE_SPEED = 560;
const WAVE_SLOWDOWN = 0.66;
const WAVE_EDGE = 10;
const WAVE_TAIL = 30;
const DRIFT = [-30, 12] as const;
const ACTIVITY_DECAY = 900; // ms

const VERTEX = `
attribute vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const FRAGMENT = `
precision highp float;
uniform sampler2D atlas;
uniform vec2 size;
uniform vec2 cell;
uniform float dpr;
uniform float count;
uniform float time;
uniform float rest;
uniform float haze;
uniform float hoverInk;
uniform float activity;
uniform vec2 drift;
uniform vec3 color;
uniform vec3 accent;
uniform vec4 waves[${MAX_WAVES * 2}];
uniform vec4 trail[${TRAIL}];

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float smoothNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float outline(float kind, float angle, float phase) {
  if (kind < 0.5) return 1.0;
  if (kind < 1.5) {
    float s = sin(angle);
    float c = cos(angle);
    return (2.0 - 2.0 * s + s * sqrt(abs(c)) / (s + 1.4)) * 0.42;
  }
  return 1.0 + 0.14 * sin(3.0 * angle + phase) + 0.08 * sin(5.0 * angle - phase * 1.3);
}

void main() {
  vec2 pixel = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  vec2 index = floor(pixel / cell);
  vec2 point = (index + 0.5) * cell / dpr;

  float ring = 0.0;
  for (int i = 0; i < ${MAX_WAVES}; i++) {
    vec4 a = waves[i * 2];
    vec4 b = waves[i * 2 + 1];
    if (a.w <= 0.0) continue;
    vec2 v = point - a.xy;
    float angle = atan(-v.y, v.x);
    float shape = mix(1.0, outline(b.x, angle, b.z), b.y);
    shape *= 1.0 + 0.07 * sin(3.0 * angle + b.z + b.w) + 0.05 * sin(5.0 * angle - b.z * 1.7 - b.w * 1.3) + 0.03 * sin(9.0 * angle + b.w * 2.1);
    float d = length(v) - a.z * shape;
    float k = d > 0.0 ? d / ${WAVE_EDGE.toFixed(1)} : d / ${WAVE_TAIL.toFixed(1)};
    ring = max(ring, exp(-k * k) * a.w);
  }

  float hover = 0.0;
  for (int i = 0; i < ${TRAIL}; i++) {
    vec4 t = trail[i];
    if (t.w <= 0.0) continue;
    vec2 v = point - t.xy;
    hover += t.w * exp(-dot(v, v) / (2.0 * t.z * t.z));
  }
  hover = min(hover, 1.0);

  mat2 turn = mat2(0.82, 0.57, -0.57, 0.82);
  vec2 q = turn * (point - drift);
  float blob = smoothNoise(vec2(q.x / 140.0, q.y / 80.0) + vec2(time * 0.04, 0.0)) * 0.62
    + smoothNoise(vec2(q.x / 62.0, q.y / 36.0) + vec2(3.7, time * 0.06)) * 0.38;
  float grain = smoothNoise(vec2(q.x / 30.0, q.y / 14.0) + vec2(time * 0.2, 7.3));
  float cloud = blob * (0.82 + 0.24 * grain);
  float mask = pow(smoothstep(0.47 - 0.2 * activity, 0.84, cloud), 2.6);

  float seed = hash(index);
  float epoch = floor(time * 0.08 * (0.4 + seed) + seed * 97.0);
  float character = floor(hash(index + epoch * 0.137) * count);
  vec2 local = fract(pixel / cell);
  float ink = pow(texture2D(atlas, vec2((character + local.x) / count, local.y)).a, 1.7);

  float grey = ink * clamp(rest + haze * mask * (1.0 + 0.3 * activity) + hoverInk * hover * (0.6 + 0.4 * mask), 0.0, 1.0);
  float blue = ink * ring * 0.72;
  float alpha = grey + blue - grey * blue;
  vec3 tint = color * grey * (1.0 - blue) + accent * blue;
  gl_FragColor = vec4(tint, alpha);
}
`;

type Wave = { x: number; y: number; kind: number; phase: number; strength: number; start: number }; // start in ms

export function createGlyph(canvas: HTMLCanvasElement, palette: Palette): Effect | null {
  const gl = canvas.getContext("webgl", { premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
  if (!gl) return null;
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) { loseContext(gl); return null; }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { loseContext(gl); return null; }
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const at = (name: string) => gl.getUniformLocation(program, name);
  const un = {
    atlas: at("atlas"), size: at("size"), cell: at("cell"), dpr: at("dpr"), count: at("count"), time: at("time"),
    rest: at("rest"), haze: at("haze"), hoverInk: at("hoverInk"), activity: at("activity"), drift: at("drift"),
    color: at("color"), accent: at("accent"), waves: at("waves"), trail: at("trail"),
  };
  gl.uniform1i(un.atlas, 0);
  gl.uniform1f(un.count, CHARACTERS.length);
  gl.uniform1f(un.rest, 0);
  gl.uniform1f(un.haze, 0.1);
  gl.uniform1f(un.hoverInk, 0.3);
  const setColors = (p: Palette) => {
    gl.uniform3f(un.color, ...unit(p.text));
    gl.uniform3f(un.accent, ...unit(p.accent));
  };
  setColors(palette);

  let dpr = 1;
  let cell: [number, number] = [7, 13];
  let ms = 0; // running time in ms
  let hasSize = false;
  const waves: Wave[] = [];
  let trail: { x: number; y: number; t: number }[] = [];
  const energy = { value: 0, at: 0 };
  const waveData = new Float32Array(MAX_WAVES * 8);
  const trailData = new Float32Array(TRAIL * 4);

  const draw = () => {
    if (!hasSize) return;
    waveData.fill(0);
    waves.forEach((wave, i) => {
      const age = (ms - wave.start) / 1000;
      if (age <= 0) return;
      const radius = (WAVE_SPEED * age) / (1 + WAVE_SLOWDOWN * age);
      const fade = Math.min(1, age / 0.05) * Math.exp(-Math.max(0, age - 0.4) / 1.3) * Math.min(1, (WAVE_LIFE - age) / 0.5);
      waveData[i * 8] = wave.x;
      waveData[i * 8 + 1] = wave.y;
      waveData[i * 8 + 2] = radius;
      waveData[i * 8 + 3] = fade * wave.strength;
      waveData[i * 8 + 4] = wave.kind;
      waveData[i * 8 + 5] = 0.12 + 0.5 * Math.min(1, age / 2.2);
      waveData[i * 8 + 6] = wave.phase;
      waveData[i * 8 + 7] = age * 3;
    });
    trailData.fill(0);
    trail.forEach((point, i) => {
      const age = (ms - point.t) / TRAIL_LIFE;
      if (age < 0 || age >= 1) return;
      trailData[i * 4] = point.x;
      trailData[i * 4 + 1] = point.y;
      trailData[i * 4 + 2] = 40 + 25 * age;
      trailData[i * 4 + 3] = 0.3 * (1 - age) * (1 - age);
    });
    const seconds = ms / 1000;
    const activity = energy.value * Math.exp(-Math.max(0, ms - energy.at) / ACTIVITY_DECAY);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(un.size, canvas.width, canvas.height);
    gl.uniform2f(un.cell, ...cell);
    gl.uniform1f(un.dpr, dpr);
    gl.uniform1f(un.time, seconds);
    gl.uniform1f(un.activity, activity);
    gl.uniform2f(un.drift, DRIFT[0] * seconds, DRIFT[1] * seconds);
    gl.uniform4fv(un.waves, waveData);
    gl.uniform4fv(un.trail, trailData);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  return {
    fps: 30,
    resize(w, h) {
      dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 1.25));
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      const font = `${FONT_SIZE * dpr}px ${FONT}`;
      const measure = document.createElement("canvas").getContext("2d")!;
      measure.font = font;
      cell = [Math.round(measure.measureText("0").width), Math.round(FONT_SIZE * 1.25 * dpr)];
      // The characters, white on clear, one per cell.
      const atlas = document.createElement("canvas");
      atlas.width = Math.ceil(cell[0] * CHARACTERS.length);
      atlas.height = Math.ceil(cell[1]);
      const actx = atlas.getContext("2d")!;
      actx.font = font;
      actx.textAlign = "center";
      actx.textBaseline = "middle";
      actx.fillStyle = "#fff";
      for (let i = 0; i < CHARACTERS.length; i++) actx.fillText(CHARACTERS[i], (i + 0.5) * cell[0], cell[1] / 2);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
      hasSize = true;
      draw();
    },
    frame(clock) {
      ms = clock * 1000;
      for (let i = waves.length - 1; i >= 0; i--) if ((ms - waves[i].start) / 1000 >= WAVE_LIFE) waves.splice(i, 1);
      trail = trail.filter((p) => ms - p.t < TRAIL_LIFE);
      draw();
    },
    still() {
      ms = 9000;
      waves.length = 0;
      trail = [];
      energy.value = 0;
      draw();
    },
    pointer(x, y, inside) {
      if (!inside) return;
      const last = trail[trail.length - 1];
      const current = energy.value * Math.exp(-Math.max(0, ms - energy.at) / ACTIVITY_DECAY);
      energy.value = Math.min(1, current + (last ? Math.hypot(x - last.x, y - last.y) : 0) / 600);
      energy.at = ms;
      if (last && Math.hypot(x - last.x, y - last.y) < 18) return;
      trail = [...trail.filter((p) => ms - p.t < TRAIL_LIFE).slice(1 - TRAIL), { x, y, t: ms }];
    },
    press(x, y) {
      const kind = 1 + Math.floor(Math.random() * 2);
      const phase = Math.random() * Math.PI * 2;
      for (const [delay, strength] of [[0, 1], [WAVE_GAP, 0.55]] as const) {
        waves.push({ x, y, kind, phase, strength, start: ms + delay * 1000 });
      }
      while (waves.length > MAX_WAVES) waves.shift();
    },
    recolor(p) {
      setColors(p);
      draw();
    },
    dispose() {
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      loseContext(gl);
    },
  };
}
