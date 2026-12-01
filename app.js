import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { Renderer, Program, Mesh, Triangle, Texture } from "https://esm.sh/ogl";

/* ============================================================
   CONFIGURATION & STATE
   ============================================================ */
const FIREBASE_CONFIG = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT_ID.appspot.com",
  messagingSenderId: "YOUR_SENDER_ID",
  appId: "YOUR_APP_ID"
};

const hasFirebase = FIREBASE_CONFIG.apiKey !== "YOUR_API_KEY";
let auth = null;
let db = null;
let unsubCloud = null;

if (hasFirebase) {
  const firebaseApp = initializeApp(FIREBASE_CONFIG);
  auth = getAuth(firebaseApp);
  db = getFirestore(firebaseApp);
}

const STORAGE_KEY = "tesseract_ui_v3_sessions";
const URL_KEY = "tesseract_ui_v3_tunnel";
const MAX_FILE_CHARS = 12000;
const IMAGE_EXTS = /\.(png|jpe?g|webp)$/i;
const PDF_EXT = /\.pdf$/i;

const clampNum = (val, min, max) => Math.min(max, Math.max(min, val));
const $ = id => document.getElementById(id);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatText(raw) {
  let safe = escapeHtml(raw);
  safe = safe.replace(/```([\s\S]*?)```/g, (_, code) => `<pre><code>${code.trim()}</code></pre>`);
  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
  safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return safe.replace(/\n/g, "<br>");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const appState = {
  user: null,
  sessions: [],
  currentId: null,
  isGenerating: false,
  thinkingMode: false,
  attachedFile: null,
  voiceActive: false
};

let promptBarApi = null;
let strandsApi = null;
let recognitionInstance = null;

/* ============================================================
   1. GLOW CURSOR BACKGROUND (WEBGL2 FLUID + BLOOM)
   ============================================================ */
const GC_VERTEX = `#version 300 es
in vec2 aPosition;
uniform vec2 uTexel;
out vec2 vUv, vL, vR, vT, vB;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  vL = vUv - vec2(uTexel.x, 0.0);
  vR = vUv + vec2(uTexel.x, 0.0);
  vT = vUv + vec2(0.0, uTexel.y);
  vB = vUv - vec2(0.0, uTexel.y);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const GC_HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
`;

const GC_SPLAT = `${GC_HEAD}
uniform sampler2D uTarget;
uniform float uAspect, uRadius, uWide, uMode, uStrength;
uniform vec2 uA, uB;
uniform vec3 uValue;
float erfApprox(float x) {
  float x2 = x * x;
  float a = 0.147;
  return sign(x) * sqrt(1.0 - exp(-x2 * (1.2732395 + a * x2) / (1.0 + a * x2)));
}
float sweepLine(float along, float lengthVal, float across, float radius) {
  return exp(-across * across / (radius * radius)) * 0.5 * (erfApprox(along / radius) - erfApprox((along - lengthVal) / radius));
}
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  vec2 a = vec2(uA.x * uAspect, uA.y);
  vec2 ab = vec2(uB.x * uAspect, uB.y) - a;
  float len = length(ab);
  vec2 dir = len > 1e-6 ? ab / len : vec2(1.0, 0.0);
  vec2 ap = p - a;
  vec3 base = texture(uTarget, vUv).xyz;
  if (uMode > 1.5) {
    float along = dot(ap, dir);
    float across = dot(ap, vec2(-dir.y, dir.x));
    if (uMode > 2.5) {
      outColor = vec4(mix(base, uValue, sweepLine(along, len, across, uRadius) * uStrength), 1.0);
      return;
    }
    outColor = vec4(base + vec3(uValue.xy * sweepLine(along, len, across, uRadius), uValue.z * sweepLine(along, len, across, uWide)), 1.0);
    return;
  }
  float h = clamp(dot(ap, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
  vec2 d = ap - ab * h;
  float r2 = dot(d, d);
  float falloff = exp(-r2 / (uRadius * uRadius));
  float wide = exp(-r2 / (uWide * uWide));
  vec3 result = uMode > 0.5 ? mix(base, uValue, falloff * uStrength) : base + vec3(uValue.xy * falloff, uValue.z * wide);
  outColor = vec4(result, 1.0);
}`;

const GC_ADVECT = `${GC_HEAD}
uniform sampler2D uVelocity, uSource;
uniform vec2 uVelocityTexel;
uniform float uDt;
uniform vec4 uDecay;
void main() {
  vec2 coord = vUv - uDt * texture(uVelocity, vUv).xy * uVelocityTexel;
  outColor = texture(uSource, coord) * uDecay;
}`;

const GC_MACCORMACK = `${GC_HEAD}
uniform sampler2D uVelocity, uSource, uForward, uBack;
uniform vec2 uVelocityTexel, uSourceTexel;
uniform float uDt;
uniform vec4 uDecay;
void main() {
  vec2 coord = vUv - uDt * texture(uVelocity, vUv).xy * uVelocityTexel;
  vec4 corrected = texture(uForward, vUv) + 0.5 * (texture(uSource, vUv) - texture(uBack, vUv));
  vec2 base = (floor(coord / uSourceTexel - 0.5) + 0.5) * uSourceTexel;
  vec4 a = texture(uSource, base);
  vec4 b = texture(uSource, base + vec2(uSourceTexel.x, 0.0));
  vec4 c = texture(uSource, base + vec2(0.0, uSourceTexel.y));
  vec4 d = texture(uSource, base + uSourceTexel);
  outColor = clamp(corrected, min(min(a, b), min(c, d)), max(max(a, b), max(c, d))) * uDecay;
}`;

const GC_DIVERGENCE = `${GC_HEAD}
uniform sampler2D uVelocity;
void main() {
  float left = texture(uVelocity, vL).x;
  float right = texture(uVelocity, vR).x;
  float top = texture(uVelocity, vT).y;
  float bottom = texture(uVelocity, vB).y;
  vec2 center = texture(uVelocity, vUv).xy;
  if (vL.x < 0.0) left = -center.x;
  if (vR.x > 1.0) right = -center.x;
  if (vT.y > 1.0) top = -center.y;
  if (vB.y < 0.0) bottom = -center.y;
  outColor = vec4(0.5 * (right - left + top - bottom), 0.0, 0.0, 1.0);
}`;

const GC_SCALE = `${GC_HEAD}
uniform sampler2D uSource;
uniform float uValue;
void main() { outColor = texture(uSource, vUv) * uValue; }`;

const GC_PRESSURE = `${GC_HEAD}
uniform sampler2D uPressure, uDivergence;
void main() {
  float sum = texture(uPressure, vL).x + texture(uPressure, vR).x + texture(uPressure, vT).x + texture(uPressure, vB).x - texture(uDivergence, vUv).x;
  outColor = vec4(sum * 0.25, 0.0, 0.0, 1.0);
}`;

const GC_GRADIENT = `${GC_HEAD}
uniform sampler2D uPressure, uVelocity;
void main() {
  vec2 grad = vec2(texture(uPressure, vR).x - texture(uPressure, vL).x, texture(uPressure, vT).x - texture(uPressure, vB).x);
  outColor = vec4(texture(uVelocity, vUv).xy - grad, 0.0, 1.0);
}`;

const GC_SHADE = `
uniform vec3 uColor, uSecondary;
uniform float uIntensity, uHotspot;
vec3 shadeDye(vec3 dye) {
  float energy = max(dye.x, 0.0);
  float heat = clamp(dye.y, 0.0, energy);
  float gas = max(dye.z, 0.0);
  float fresh = heat / max(energy, 0.0001);
  vec3 tint = mix(uSecondary, uColor, fresh);
  return (tint * energy + uSecondary * gas + vec3(heat * heat * 0.3 * uHotspot)) * uIntensity;
}`;

const GC_PREFILTER = `${GC_HEAD}${GC_SHADE}
uniform sampler2D uDye;
uniform vec2 uDyeTexel;
void main() {
  vec2 o = uDyeTexel * 0.5;
  vec3 light = shadeDye(texture(uDye, vUv + vec2(-o.x, -o.y)).xyz)
             + shadeDye(texture(uDye, vUv + vec2(o.x, -o.y)).xyz)
             + shadeDye(texture(uDye, vUv + vec2(-o.x, o.y)).xyz)
             + shadeDye(texture(uDye, vUv + vec2(o.x, o.y)).xyz);
  outColor = vec4(light * 0.25, 1.0);
}`;

const GC_DOWN = `${GC_HEAD}
uniform sampler2D uSource;
uniform vec2 uSourceTexel;
void main() {
  vec2 o = uSourceTexel;
  vec3 c = texture(uSource, vUv).rgb * 4.0
         + texture(uSource, vUv + vec2(-o.x, -o.y)).rgb
         + texture(uSource, vUv + vec2(o.x, -o.y)).rgb
         + texture(uSource, vUv + vec2(-o.x, o.y)).rgb
         + texture(uSource, vUv + vec2(o.x, o.y)).rgb;
  outColor = vec4(c / 8.0, 1.0);
}`;

const GC_UP = `${GC_HEAD}
uniform sampler2D uSource;
uniform vec2 uSourceTexel;
void main() {
  vec2 o = uSourceTexel;
  vec3 c = texture(uSource, vUv + vec2(-o.x * 2.0, 0.0)).rgb
         + texture(uSource, vUv + vec2(o.x * 2.0, 0.0)).rgb
         + texture(uSource, vUv + vec2(0.0, -o.y * 2.0)).rgb
         + texture(uSource, vUv + vec2(0.0, o.y * 2.0)).rgb
         + (texture(uSource, vUv + vec2(-o.x, -o.y)).rgb
          + texture(uSource, vUv + vec2(o.x, -o.y)).rgb
          + texture(uSource, vUv + vec2(-o.x, o.y)).rgb
          + texture(uSource, vUv + vec2(o.x, o.y)).rgb) * 2.0;
  outColor = vec4(c / 12.0, 1.0);
}`;

const GC_DISPLAY = `${GC_HEAD}${GC_SHADE}
uniform sampler2D uDye, uBloom;
uniform float uGlow, uGrain, uTime;
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
void main() {
  vec3 dye = texture(uDye, vUv).xyz;
  vec3 light = shadeDye(dye);
  vec3 bloom = texture(uBloom, vUv).rgb * uGlow;
  float edge = smoothstep(0.0, 0.02, min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y)));
  float grain = 1.0 + (hash21(gl_FragCoord.xy + fract(uTime * 13.7) * 97.0) - 0.5) * uGrain * 2.0;
  vec3 color = (1.0 - exp(-(light + bloom) * grain)) * edge;
  outColor = vec4(color, max(color.r, max(color.g, color.b)));
}`;

const GC_QUALITY = {
  low: { sim: 96, dye: 384 },
  medium: { sim: 128, dye: 576 },
  high: { sim: 160, dye: 768 }
};

function mountGlowCursor(container, opts = {}) {
  if (!container) return () => {};
  const canvas = document.createElement("canvas");
  canvas.className = "glow-cursor__canvas";
  canvas.style.mixBlendMode = opts.blendMode ?? "screen";
  canvas.setAttribute("aria-hidden", "true");
  container.appendChild(canvas);

  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false
  });
  if (!gl || !gl.getExtension("EXT_color_buffer_float")) {
    canvas.remove();
    return () => {};
  }

  const compileShader = (type, source) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return sh;
    gl.deleteShader(sh);
    return null;
  };

  const vs = compileShader(gl, gl.VERTEX_SHADER, GC_VERTEX);
  if (!vs) return () => {};

  const buildPass = fragSrc => {
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
    const prog = gl.createProgram();
    if (!fs || !prog) return null;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, "aPosition");
    gl.linkProgram(prog);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    const uniforms = {};
    const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(prog, i);
      if (info) uniforms[info.name] = gl.getUniformLocation(prog, info.name);
    }
    return { program: prog, uniforms };
  };

  const passes = {
    splat: buildPass(GC_SPLAT),
    advect: buildPass(GC_ADVECT),
    maccormack: buildPass(GC_MACCORMACK),
    divergence: buildPass(GC_DIVERGENCE),
    scale: buildPass(GC_SCALE),
    pressure: buildPass(GC_PRESSURE),
    gradient: buildPass(GC_GRADIENT),
    prefilter: buildPass(GC_PREFILTER),
    down: buildPass(GC_DOWN),
    up: buildPass(GC_UP),
    display: buildPass(GC_DISPLAY)
  };
  if (Object.values(passes).some(p => !p)) return () => {};

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const probe = document.createElement("canvas");
  probe.width = 1;
  probe.height = 1;
  const probeCtx = probe.getContext("2d", { willReadFrequently: true });
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

  const settings = {
    color: String(opts.color ?? "#38bdf8"),
    secondaryColor: opts.secondaryColor ? String(opts.secondaryColor) : "#818cf8",
    intensity: Math.max(0, opts.intensity ?? 1.35),
    trailWidth: clampNum(opts.trailWidth ?? 3.5, 0.5, 40),
    linger: clampNum(opts.linger ?? 1.5, 0.1, 10),
    glow: Math.max(0, opts.glow ?? 1.25),
    hotspot: Math.max(0, opts.hotspot ?? 0.85),
    followSpeed: clampNum(opts.followSpeed ?? 0.65, 0, 1),
    grain: Math.max(0, opts.grain ?? 0),
    clickBurst: opts.clickBurst ?? true,
    quality: GC_QUALITY[opts.quality] ? opts.quality : "high",
    maxDevicePixelRatio: opts.maxDevicePixelRatio ?? 2,
    enabled: opts.enabled ?? true
  };

  const sim = {
    width: 1,
    height: 1,
    ratio: 1,
    colorKey: "",
    color: [0.22, 0.74, 0.97],
    secondary: [0.5, 0.55, 0.97],
    pointer: { x: 0, y: 0, inside: false },
    emitter: { x: 0, y: 0, vx: 0, vy: 0, px: 0, py: 0 },
    ready: false,
    bursts: [],
    active: -Infinity,
    time: 0,
    allocated: "",
    targets: null
  };

  let rafId = 0;
  let lastNow = 0;
  let alive = true;
  let visible = true;
  let resizePending = false;

  const toRgb = (value, fallback) => {
    if (!probeCtx || !value) return fallback;
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = "#000000";
    probeCtx.fillStyle = value;
    probeCtx.fillRect(0, 0, 1, 1);
    const [r, g, b] = probeCtx.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255];
  };

  const resolveColors = () => {
    const key = `${settings.color}|${settings.secondaryColor}`;
    if (key === sim.colorKey) return;
    sim.colorKey = key;
    sim.color = toRgb(settings.color, [0.22, 0.74, 0.97]);
    sim.secondary = toRgb(settings.secondaryColor, sim.color);
  };

  const createTarget = (w, h, internalFormat, format, filter) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, gl.HALF_FLOAT, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { texture: tex, fbo, width: w, height: h, texel: [1 / w, 1 / h] };
  };

  const createPair = (w, h, internalFormat, format, filter) => {
    let read = createTarget(w, h, internalFormat, format, filter);
    let write = createTarget(w, h, internalFormat, format, filter);
    return {
      get read() { return read; },
      get write() { return write; },
      swap() { const tmp = read; read = write; write = tmp; },
      targets() { return [read, write]; }
    };
  };

  const release = () => {
    if (!sim.targets) return;
    [
      ...sim.targets.velocity.targets(),
      ...sim.targets.dye.targets(),
      ...sim.targets.pressure.targets(),
      sim.targets.divergence,
      sim.targets.forward,
      sim.targets.back,
      ...sim.targets.bloom
    ].forEach(t => {
      gl.deleteTexture(t.texture);
      gl.deleteFramebuffer(t.fbo);
    });
    sim.targets = null;
  };

  const clearTargets = () => {
    if (!sim.targets) return;
    gl.clearColor(0, 0, 0, 0);
    [...sim.targets.velocity.targets(), ...sim.targets.dye.targets(), ...sim.targets.pressure.targets()].forEach(t => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      gl.clear(gl.COLOR_BUFFER_BIT);
    });
  };

  const allocate = () => {
    const key = `${settings.quality}|${sim.width}|${sim.height}|${canvas.width}|${canvas.height}`;
    if (key === sim.allocated && sim.targets) return;
    release();
    sim.allocated = key;
    const preset = GC_QUALITY[settings.quality];
    const aspect = sim.width / sim.height;
    const dims = base => (aspect >= 1 ? [Math.round(base * aspect), base] : [base, Math.round(base / aspect)]);
    const [simW, simH] = dims(preset.sim);
    let [dyeW, dyeH] = dims(preset.dye);
    const shrink = Math.min(1, canvas.width / dyeW, canvas.height / dyeH);
    dyeW = Math.max(2, Math.round(dyeW * shrink));
    dyeH = Math.max(2, Math.round(dyeH * shrink));
    const bloom = [];
    let bw = dyeW >> 1;
    let bh = dyeH >> 1;
    for (let i = 0; i < 5; i++) {
      bloom.push(createTarget(Math.max(1, bw), Math.max(1, bh), gl.RGBA16F, gl.RGBA, gl.LINEAR));
      bw >>= 1;
      bh >>= 1;
    }
    sim.targets = {
      velocity: createPair(simW, simH, gl.RG16F, gl.RG, gl.LINEAR),
      dye: createPair(dyeW, dyeH, gl.RGBA16F, gl.RGBA, gl.LINEAR),
      forward: createTarget(dyeW, dyeH, gl.RGBA16F, gl.RGBA, gl.LINEAR),
      back: createTarget(dyeW, dyeH, gl.RGBA16F, gl.RGBA, gl.LINEAR),
      pressure: createPair(simW, simH, gl.R16F, gl.RED, gl.NEAREST),
      divergence: createTarget(simW, simH, gl.R16F, gl.RED, gl.NEAREST),
      bloom
    };
  };

  const applyResize = () => {
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const ratio = Math.min(window.devicePixelRatio || 1, Math.max(0.5, settings.maxDevicePixelRatio));
    const pw = Math.max(1, Math.round(w * ratio));
    const ph = Math.max(1, Math.round(h * ratio));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    sim.width = w;
    sim.height = h;
    sim.ratio = ratio;
    allocate();
  };

  const drawPass = target => {
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.width, target.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const usePass = (pass, texel) => {
    gl.useProgram(pass.program);
    if (pass.uniforms.uTexel) gl.uniform2f(pass.uniforms.uTexel, texel[0], texel[1]);
    return pass.uniforms;
  };

  const bindTex = (unit, target) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    return unit;
  };

  const splatStroke = (pair, ax, ay, bx, by, radius, value, mode, strength, wide = radius) => {
    const u = usePass(passes.splat, pair.read.texel);
    gl.uniform1i(u.uTarget, bindTex(0, pair.read));
    gl.uniform1f(u.uAspect, sim.width / sim.height);
    gl.uniform2f(u.uA, ax / sim.width, 1 - ay / sim.height);
    gl.uniform2f(u.uB, bx / sim.width, 1 - by / sim.height);
    gl.uniform1f(u.uRadius, radius / sim.height);
    gl.uniform1f(u.uWide, wide / sim.height);
    gl.uniform3f(u.uValue, value[0], value[1], value[2]);
    gl.uniform1f(u.uMode, mode);
    gl.uniform1f(u.uStrength, strength);
    drawPass(pair.write);
    pair.swap();
  };

  const toVelGrid = (vx, vy) => {
    const { velocity } = sim.targets;
    return [(vx * velocity.read.width) / sim.width, (-vy * velocity.read.height) / sim.height];
  };

  const getRadius = () => Math.max(settings.trailWidth * 0.5, (sim.height / sim.targets.dye.read.height) * 0.9);

  const emitTrail = (dt, now) => {
    const { emitter, pointer } = sim;
    const { velocity, dye } = sim.targets;
    emitter.px = emitter.x;
    emitter.py = emitter.y;
    if (reduce || settings.followSpeed >= 1) {
      emitter.x = pointer.x;
      emitter.y = pointer.y;
    } else {
      const omega = 10 + settings.followSpeed * 50;
      const steps = Math.max(1, Math.ceil(dt / 0.004));
      const h = dt / steps;
      for (let k = 0; k < steps; k++) {
        emitter.vx += (omega * omega * (pointer.x - emitter.x) - 2 * omega * emitter.vx) * h;
        emitter.vy += (omega * omega * (pointer.y - emitter.y) - 2 * omega * emitter.vy) * h;
        emitter.x += emitter.vx * h;
        emitter.y += emitter.vy * h;
      }
    }
    const dx = emitter.x - emitter.px;
    const dy = emitter.y - emitter.py;
    if (Math.hypot(dx, dy) < 0.05 || !settings.enabled) return;
    const radius = getRadius();
    if (!reduce) {
      const vg = toVelGrid(dx / Math.max(dt, 1e-3), dy / Math.max(dt, 1e-3));
      splatStroke(velocity, emitter.px, emitter.py, emitter.x, emitter.y, radius * 4 + 18, [vg[0], vg[1], 0], 3, 0.45);
    }
    splatStroke(dye, emitter.px, emitter.py, emitter.x, emitter.y, radius, [5.6, 5.6, 0.7], 2, 1, radius * 5 + 6);
    sim.active = now;
  };

  const emitBurst = (x, y, now) => {
    const { velocity, dye } = sim.targets;
    const radius = getRadius();
    const baseAngle = Math.random() * Math.PI * 2;
    for (let k = 0; k < 6; k++) {
      const ang = baseAngle + (k / 6) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
      const cx = Math.cos(ang);
      const cy = Math.sin(ang);
      const reach = 20 + Math.random() * 14;
      const ax = x + cx * 3;
      const ay = y + cy * 3;
      const bx = x + cx * reach;
      const by = y + cy * reach;
      if (!reduce) {
        const vg = toVelGrid(Math.cos(ang + 0.6) * 760, Math.sin(ang + 0.6) * 760);
        splatStroke(velocity, ax, ay, bx, by, 18, [vg[0], vg[1], 0], 1, 0.9);
      }
      splatStroke(dye, ax, ay, bx, by, radius * 1.1, [2.4, 2.4, 0.3], 0, 1, radius * 5 + 6);
    }
    splatStroke(dye, x, y, x + 0.01, y, radius * 2.2, [1.8, 1.8, 0.4], 0, 1, radius * 7 + 10);
    sim.active = now;
  };

  const stepFluid = dt => {
    const { velocity, dye, pressure, divergence, forward, back } = sim.targets;
    if (!reduce) {
      let u = usePass(passes.divergence, velocity.read.texel);
      gl.uniform1i(u.uVelocity, bindTex(0, velocity.read));
      drawPass(divergence);

      u = usePass(passes.scale, pressure.read.texel);
      gl.uniform1i(u.uSource, bindTex(0, pressure.read));
      gl.uniform1f(u.uValue, 0.8);
      drawPass(pressure.write);
      pressure.swap();

      u = usePass(passes.pressure, pressure.read.texel);
      gl.uniform1i(u.uDivergence, bindTex(1, divergence));
      for (let i = 0; i < 20; i++) {
        gl.uniform1i(u.uPressure, bindTex(0, pressure.read));
        drawPass(pressure.write);
        pressure.swap();
      }

      u = usePass(passes.gradient, velocity.read.texel);
      gl.uniform1i(u.uPressure, bindTex(0, pressure.read));
      gl.uniform1i(u.uVelocity, bindTex(1, velocity.read));
      drawPass(velocity.write);
      velocity.swap();

      u = usePass(passes.advect, velocity.read.texel);
      gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
      gl.uniform1i(u.uVelocity, bindTex(0, velocity.read));
      gl.uniform1i(u.uSource, bindTex(0, velocity.read));
      gl.uniform1f(u.uDt, dt);
      const calm = Math.exp(-dt * 1.2);
      gl.uniform4f(u.uDecay, calm, calm, 1, 1);
      drawPass(velocity.write);
      velocity.swap();
    }

    const decay = [
      Math.exp((-dt * 4.6) / (settings.linger * 0.8)),
      Math.exp((-dt * 4.6) / (settings.linger * 0.2)),
      Math.exp((-dt * 4.6) / (settings.linger * 1.2)),
      1
    ];

    if (reduce) {
      const u = usePass(passes.advect, dye.read.texel);
      gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
      gl.uniform1i(u.uVelocity, bindTex(0, velocity.read));
      gl.uniform1i(u.uSource, bindTex(1, dye.read));
      gl.uniform1f(u.uDt, 0);
      gl.uniform4f(u.uDecay, decay[0], decay[1], decay[2], decay[3]);
      drawPass(dye.write);
      dye.swap();
      return;
    }

    let u = usePass(passes.advect, dye.read.texel);
    gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
    gl.uniform1i(u.uVelocity, bindTex(0, velocity.read));
    gl.uniform1i(u.uSource, bindTex(1, dye.read));
    gl.uniform1f(u.uDt, dt);
    gl.uniform4f(u.uDecay, 1, 1, 1, 1);
    drawPass(forward);

    gl.uniform1i(u.uSource, bindTex(1, forward));
    gl.uniform1f(u.uDt, -dt);
    drawPass(back);

    u = usePass(passes.maccormack, dye.read.texel);
    gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
    gl.uniform2f(u.uSourceTexel, dye.read.texel[0], dye.read.texel[1]);
    gl.uniform1i(u.uVelocity, bindTex(0, velocity.read));
    gl.uniform1i(u.uSource, bindTex(1, dye.read));
    gl.uniform1i(u.uForward, bindTex(2, forward));
    gl.uniform1i(u.uBack, bindTex(3, back));
    gl.uniform1f(u.uDt, dt);
    gl.uniform4f(u.uDecay, decay[0], decay[1], decay[2], decay[3]);
    drawPass(dye.write);
    dye.swap();
  };

  const applyShadeUniforms = u => {
    gl.uniform3f(u.uColor, sim.color[0], sim.color[1], sim.color[2]);
    gl.uniform3f(u.uSecondary, sim.secondary[0], sim.secondary[1], sim.secondary[2]);
    gl.uniform1f(u.uIntensity, settings.intensity);
    gl.uniform1f(u.uHotspot, settings.hotspot);
  };

  const renderGlow = () => {
    const { dye, bloom } = sim.targets;
    if (settings.glow > 0) {
      let u = usePass(passes.prefilter, bloom[0].texel);
      gl.uniform1i(u.uDye, bindTex(0, dye.read));
      gl.uniform2f(u.uDyeTexel, dye.read.texel[0], dye.read.texel[1]);
      applyShadeUniforms(u);
      drawPass(bloom[0]);

      u = usePass(passes.down, bloom[0].texel);
      for (let i = 1; i < bloom.length; i++) {
        gl.uniform1i(u.uSource, bindTex(0, bloom[i - 1]));
        gl.uniform2f(u.uSourceTexel, bloom[i - 1].texel[0], bloom[i - 1].texel[1]);
        drawPass(bloom[i]);
      }

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      u = usePass(passes.up, bloom[0].texel);
      for (let i = bloom.length - 1; i > 0; i--) {
        gl.uniform1i(u.uSource, bindTex(0, bloom[i]));
        gl.uniform2f(u.uSourceTexel, bloom[i].texel[0], bloom[i].texel[1]);
        drawPass(bloom[i - 1]);
      }
      gl.disable(gl.BLEND);
    }

    const u = usePass(passes.display, [1 / canvas.width, 1 / canvas.height]);
    gl.uniform1i(u.uDye, bindTex(0, dye.read));
    gl.uniform1i(u.uBloom, bindTex(1, bloom[0]));
    applyShadeUniforms(u);
    gl.uniform1f(u.uGlow, settings.glow > 0 ? (settings.glow * 1.4) / 5 : 0);
    gl.uniform1f(u.uGrain, settings.grain);
    gl.uniform1f(u.uTime, sim.time);
    drawPass(null);
  };

  const blankCanvas = () => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  };

  const wake = () => {
    if (!rafId && alive && visible && !document.hidden) {
      rafId = requestAnimationFrame(frame);
    }
  };

  function frame(now) {
    rafId = 0;
    if (resizePending) {
      resizePending = false;
      applyResize();
    }
    if (!alive || !visible || document.hidden) return;
    const dt = lastNow ? Math.min(1 / 30, (now - lastNow) / 1000) : 1 / 60;
    lastNow = now;
    sim.time += dt;
    const wantedRatio = Math.min(window.devicePixelRatio || 1, Math.max(0.5, settings.maxDevicePixelRatio));
    if (Math.abs(wantedRatio - sim.ratio) > 0.01) applyResize();
    allocate();
    resolveColors();
    gl.bindVertexArray(vao);
    gl.disable(gl.BLEND);

    if (sim.ready) emitTrail(dt, now);
    while (sim.bursts.length) {
      const [bx, by] = sim.bursts.shift();
      emitBurst(bx, by, now);
    }
    stepFluid(dt);
    renderGlow();

    const quiet = now - sim.active > settings.linger * 1200 + 900;
    const resting = Math.hypot(sim.emitter.vx, sim.emitter.vy) < 1;
    if (quiet && resting) {
      clearTargets();
      blankCanvas();
      lastNow = 0;
      return;
    }
    rafId = requestAnimationFrame(frame);
  }

  const onPointerMove = e => {
    const r = container.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const inside = x >= 0 && y >= 0 && x <= r.width && y <= r.height;
    if (!inside) {
      if (sim.pointer.inside) {
        sim.pointer.inside = false;
        sim.ready = false;
        wake();
      }
      return;
    }
    if (!sim.ready) {
      sim.emitter.x = x;
      sim.emitter.y = y;
      sim.emitter.px = x;
      sim.emitter.py = y;
      sim.emitter.vx = 0;
      sim.emitter.vy = 0;
      sim.ready = true;
    }
    sim.pointer.x = x;
    sim.pointer.y = y;
    sim.pointer.inside = true;
    wake();
  };

  const onPointerDown = e => {
    if (!settings.clickBurst || !settings.enabled) return;
    const r = container.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (x < 0 || y < 0 || x > r.width || y > r.height) return;
    sim.bursts.push([x, y]);
    wake();
  };

  const onPointerLeave = () => {
    sim.pointer.inside = false;
    sim.ready = false;
    wake();
  };

  const onVisibility = () => {
    lastNow = 0;
    wake();
  };

  const ro = new ResizeObserver(() => {
    resizePending = true;
    wake();
  });
  ro.observe(container);

  const io = new IntersectionObserver(entries => {
    visible = entries.some(en => en.isIntersecting);
    if (visible) {
      lastNow = 0;
      wake();
    }
  });
  io.observe(container);

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerdown", onPointerDown, { passive: true });
  document.documentElement.addEventListener("pointerleave", onPointerLeave);
  document.addEventListener("visibilitychange", onVisibility);

  applyResize();
  blankCanvas();

  return () => {
    alive = false;
    cancelAnimationFrame(rafId);
    ro.disconnect();
    io.disconnect();
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerdown", onPointerDown);
    document.documentElement.removeEventListener("pointerleave", onPointerLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    release();
    Object.values(passes).forEach(p => gl.deleteProgram(p.program));
    gl.deleteShader(vs);
    gl.deleteBuffer(vbo);
    gl.deleteVertexArray(vao);
    canvas.remove();
  };
}

/* ============================================================
   2. ELECTRIC LOGO (OGL + WEBGL2 TRACING ./logo.png)
   ============================================================ */
const EL_RASTER = 560;
const EL_CELL = 4;
const EL_FAR = 1e20;
const EL_ARCS = 5;
const EL_PULSES = 3;

const hexToRgb = hex => {
  let h = String(hex || "").replace("#", "");
  if (h.length === 3) h = h.replace(/./g, c => c + c);
  const n = parseInt(h.slice(0, 6), 16);
  return Number.isNaN(n) ? [1, 1, 1] : [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

const elTransformLine = (f, d, v, z, n) => {
  let k = 0;
  v[0] = 0;
  z[0] = -EL_FAR;
  z[1] = EL_FAR;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = EL_FAR;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
  }
};

const elTransformGrid = (grid, w, h) => {
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
    elTransformLine(f, d, v, z, h);
    for (let y = 0; y < h; y++) grid[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = grid[y * w + x];
    elTransformLine(f, d, v, z, w);
    for (let x = 0; x < w; x++) grid[y * w + x] = d[x];
  }
};

const elBlurLine = (src, dst, offset, stride, n, r) => {
  const scale = 1 / (2 * r + 1);
  let sum = 0;
  for (let i = 0; i <= r && i < n; i++) sum += src[offset + i * stride];
  for (let i = 0; i < n; i++) {
    dst[offset + i * stride] = sum * scale;
    if (i + r + 1 < n) sum += src[offset + (i + r + 1) * stride];
    if (i - r >= 0) sum -= src[offset + (i - r) * stride];
  }
};

const elBlurGrid = (grid, w, h, r) => {
  const tmp = new Float32Array(w * h);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) elBlurLine(grid, tmp, y * w, 1, w, r);
    for (let x = 0; x < w; x++) elBlurLine(tmp, grid, x, w, h, r);
  }
};

const elReadCoverage = (data, w, h) => {
  const coverage = new Float32Array(w * h);
  let clear = 0;
  for (let i = 0; i < w * h; i++) if (data[i * 4 + 3] < 250) clear++;
  if (clear > w * h * 0.01) {
    for (let i = 0; i < w * h; i++) coverage[i] = data[i * 4 + 3] / 255;
    return coverage;
  }
  let r = 0, g = 0, b = 0, n = 0;
  const sample = i => { r += data[i * 4]; g += data[i * 4 + 1]; b += data[i * 4 + 2]; n++; };
  for (let x = 0; x < w; x++) { sample(x); sample((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { sample(y * w); sample(y * w + w - 1); }
  r /= n; g /= n; b /= n;
  for (let i = 0; i < w * h; i++) {
    const diff = Math.max(Math.abs(data[i * 4] - r), Math.abs(data[i * 4 + 1] - g), Math.abs(data[i * 4 + 2] - b));
    coverage[i] = clampNum((diff - 24) / 48, 0, 1);
  }
  return coverage;
};

const elSampleField = (shape, x, y) => {
  const { field, width, height } = shape;
  const cx = clampNum(x, 0.5, width - 0.5);
  const cy = clampNum(y, 0.5, height - 0.5);
  const x0 = Math.min(Math.floor(cx - 0.5), width - 2);
  const y0 = Math.min(Math.floor(cy - 0.5), height - 2);
  const tx = cx - 0.5 - x0;
  const ty = cy - 0.5 - y0;
  const i = y0 * width + x0;
  const top = field[i] + (field[i + 1] - field[i]) * tx;
  const bottom = field[i + width] + (field[i + width + 1] - field[i + width]) * tx;
  return top + (bottom - top) * ty + Math.hypot(x - cx, y - cy);
};

const elTraceShape = image => {
  const iw = image.naturalWidth || image.width;
  const ih = image.naturalHeight || image.height;
  if (!iw || !ih) return null;
  const fit = EL_RASTER / Math.max(iw, ih);
  const w = Math.max(2, Math.round(iw * fit));
  const h = Math.max(2, Math.round(ih * fit));
  const cnv = document.createElement("canvas");
  cnv.width = w;
  cnv.height = h;
  const ctx = cnv.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, w, h);
  const coverage = elReadCoverage(ctx.getImageData(0, 0, w, h).data, w, h);

  let left = w, top = h, right = -1, bottom = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (coverage[y * w + x] <= 0.01) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;

  const logoWidth = right - left + 1;
  const logoHeight = bottom - top + 1;
  const pad = Math.ceil(Math.max(logoWidth, logoHeight) * 0.25) + 2;
  const width = logoWidth + pad * 2;
  const height = logoHeight + pad * 2;
  const outer = new Float32Array(width * height);
  const inner = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = x - pad + left;
      const sy = y - pad + top;
      const a = sx >= 0 && sy >= 0 && sx < w && sy < h ? coverage[sy * w + sx] : 0;
      const i = y * width + x;
      if (a >= 1) { outer[i] = 0; inner[i] = EL_FAR; }
      else if (a <= 0) { outer[i] = EL_FAR; inner[i] = 0; }
      else { const e = 0.5 - a; outer[i] = e > 0 ? e * e : 0; inner[i] = e < 0 ? e * e : 0; }
    }
  }
  elTransformGrid(outer, width, height);
  elTransformGrid(inner, width, height);

  const field = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) field[i] = Math.sqrt(outer[i]) - Math.sqrt(inner[i]);

  const points = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const d = field[i];
      if (d > 0) continue;
      if (field[i - 1] <= 0 && field[i + 1] <= 0 && field[i - width] <= 0 && field[i + width] <= 0) continue;
      const gx = field[i + 1] - field[i - 1];
      const gy = field[i + width] - field[i - width];
      const len = Math.hypot(gx, gy) || 1;
      points.push(x + 0.5 - (d * gx) / len, y + 0.5 - (d * gy) / len);
    }
  }
  const stride = Math.max(1, Math.ceil(points.length / 2 / 3000)) * 2;
  const edges = [];
  for (let i = 0; i < points.length; i += stride) edges.push(points[i], points[i + 1]);

  const size = Math.max(logoWidth, logoHeight);
  const glowPad = Math.ceil((size * 0.7) / EL_CELL);
  const glowWidth = Math.ceil(logoWidth / EL_CELL) + glowPad * 2;
  const glowHeight = Math.ceil(logoHeight / EL_CELL) + glowPad * 2;
  const tight = new Float32Array(glowWidth * glowHeight);
  for (let y = 0; y < height; y++) {
    const gy = Math.floor((y - pad) / EL_CELL) + glowPad;
    for (let x = 0; x < width; x++) {
      tight[gy * glowWidth + Math.floor((x - pad) / EL_CELL) + glowPad] += Math.exp(-Math.abs(field[y * width + x]) / 1.5) / (EL_CELL * EL_CELL);
    }
  }
  const wide = tight.slice();
  const tightRadius = Math.max(1, Math.round((size * 0.035) / EL_CELL));
  const wideRadius = Math.max(2, Math.round((size * 0.13) / EL_CELL));
  elBlurGrid(tight, glowWidth, glowHeight, tightRadius);
  elBlurGrid(wide, glowWidth, glowHeight, wideRadius);
  const tightNorm = (Math.sqrt(2 * Math.PI * (tightRadius * tightRadius + tightRadius)) * EL_CELL) / 3;
  const wideNorm = (Math.sqrt(2 * Math.PI * (wideRadius * wideRadius + wideRadius)) * EL_CELL) / 3;
  const glow = new Float32Array(glowWidth * glowHeight * 2);
  for (let i = 0; i < glowWidth * glowHeight; i++) {
    glow[i * 2] = tight[i] * tightNorm;
    glow[i * 2 + 1] = wide[i] * wideNorm;
  }

  return {
    field, edges, width, height, pad, logoWidth, logoHeight,
    glow, glowWidth, glowHeight, glowOffset: pad - glowPad * EL_CELL
  };
};

const elSpawnArc = (shape, time, focus) => {
  const { edges, logoWidth, logoHeight } = shape;
  const count = edges.length / 2;
  if (count < 2) return null;
  const size = Math.max(logoWidth, logoHeight);
  let i = Math.floor(Math.random() * count);
  if (focus) {
    let found = false;
    for (let attempt = 0; attempt < 40 && !found; attempt++) {
      const j = Math.floor(Math.random() * count);
      if (Math.hypot(edges[j * 2] - focus.x, edges[j * 2 + 1] - focus.y) < focus.radius) {
        i = j;
        found = true;
      }
    }
    if (!found) return null;
  }
  const ax = edges[i * 2];
  const ay = edges[i * 2 + 1];
  for (let attempt = 0; attempt < 24; attempt++) {
    const j = Math.floor(Math.random() * count);
    const bx = edges[j * 2];
    const by = edges[j * 2 + 1];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < size * 0.08 || len > size * 0.3) continue;
    const nx = -(by - ay) / len;
    const ny = (bx - ax) / len;
    const bow = len * (0.2 + Math.random() * 0.3);
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const left = elSampleField(shape, mx + nx * bow, my + ny * bow);
    const right = elSampleField(shape, mx - nx * bow, my - ny * bow);
    if (Math.max(left, right) <= 0) continue;
    return {
      ax, ay, bx, by,
      bow: left >= right ? bow : -bow,
      seed: 1 + Math.random() * 60,
      born: time,
      life: 0.35 + Math.random() * 0.45
    };
  }
  return null;
};

const EL_VERTEX = `#version 300 es
in vec2 position, uv;
out vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position, 0.0, 1.0); }`;

const EL_FRAGMENT = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D tFieldFrom, tGlowFrom, tFieldTo, tGlowTo;
uniform vec4 uMapFrom, uSizeFrom, uMapTo, uSizeTo;
uniform float uMorph, uUnit, uTime, uPresence, uHoverRadius, uPulseBoost, uFlash, uIntensity, uGlow, uThickness, uStrands, uBend, uCrackle, uFlicker, uFill, uInk;
uniform vec2 uResolution; uniform vec3 uHover, uColor, uGlowColor;
uniform vec4 uPulses[${EL_PULSES}], uArcEnds[${EL_ARCS}], uArcShape[${EL_ARCS}];
in vec2 vUv; out vec4 fragColor;

uint scramble(uint x) { x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; x ^= x >> 16u; return x; }
float fieldAt(sampler2D tex, vec4 map, vec4 size, vec2 p) { vec2 f = (p - map.xy) / map.z, c = clamp(f, vec2(0.5), size.xy - 0.5); return (textureLod(tex, c / size.xy, 0.0).r + length(f - c)) * map.z; }
vec2 glowAt(sampler2D tex, vec4 map, vec4 size, vec2 p) { vec2 f = (p - map.xy) / map.z - map.w; return textureLod(tex, f / (size.zw * ${EL_CELL}.0), 0.0).rg; }
float shape(vec2 p, float k) { float to = fieldAt(tFieldTo, uMapTo, uSizeTo, p); return k >= 1.0 ? to : mix(fieldAt(tFieldFrom, uMapFrom, uSizeFrom, p), to, k); }
vec2 aura(vec2 p, float k) { vec2 to = glowAt(tGlowTo, uMapTo, uSizeTo, p); return k >= 1.0 ? to : mix(glowAt(tGlowFrom, uMapFrom, uSizeFrom, p), to, k); }
vec4 corner(ivec2 c, uint seed) { uint h = scramble(uint(c.x) * 0x8da6b343u + uint(c.y) * 0xd8163841u + seed * 0xcb1ab31fu); return vec4(uvec4(h, h >> 8u, h >> 16u, h >> 24u) & 255u) / 127.5 - 1.0; }
vec2 drift(vec2 p, uint seed, out mat2 jac) {
  vec2 i = floor(p), f = p - i, u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0), du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  ivec2 c = ivec2(i);
  vec4 ga = corner(c, seed), gb = corner(c + ivec2(1, 0), seed), gc = corner(c + ivec2(0, 1), seed), gd = corner(c + ivec2(1, 1), seed);
  vec2 fb = f - vec2(1.0, 0.0), fc = f - vec2(0.0, 1.0), fd = f - vec2(1.0);
  vec2 va = vec2(dot(ga.xy, f), dot(ga.zw, f)), vb = vec2(dot(gb.xy, fb), dot(gb.zw, fb)), vc = vec2(dot(gc.xy, fc), dot(gc.zw, fc)), vd = vec2(dot(gd.xy, fd), dot(gd.zw, fd));
  vec2 k = va - vb - vc + vd;
  vec4 g = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd);
  jac = mat2(g.xy + du * (u.yx * k.x + vec2(vb.x - va.x, vc.x - va.x)), g.zw + du * (u.yx * k.y + vec2(vb.y - va.y, vc.y - va.y)));
  return va + u.x * (vb - va) + u.y * (vc - va) + u.x * u.y * k;
}
float wobble(vec2 p, uint seed) { mat2 jac; return drift(p, seed, jac).x; }
vec2 ripple(vec2 p, out float surge) {
  vec2 push = vec2(0.0); surge = 0.0; float width = uUnit * 10.0;
  for (int i = 0; i < ${EL_PULSES}; i++) {
    vec4 pulse = uPulses[i]; if (pulse.w <= 0.0) continue;
    vec2 d = p - pulse.xy; float dist = length(d), front = (dist - pulse.z * uUnit * 150.0) / width;
    float env = exp(-front * front) * pulse.w * exp(-pulse.z * 1.7) * smoothstep(0.0, uUnit * 8.0, dist);
    push += d / max(dist, 1.0) * env * cos(front * 2.2) * uUnit * 7.5; surge += env;
  }
  return push;
}
vec2 wander(vec2 p, float t, uint seed, float reachScale, out mat2 jac, out vec2 sway) {
  vec2 q = p / uUnit; mat2 ja, jb, jc, jd;
  vec2 a = drift(q * 0.028 + vec2(t * 0.29, t * 0.21), seed, ja), b = drift(q * 0.085 + a * 0.4 + vec2(t * 0.83, -t * 0.61) + 17.0, seed + 1u, jb);
  vec2 c = drift(p / 9.0 + b * 0.6 + vec2(t * 1.9, t * 1.3) + 5.0, seed + 2u, jc), d = drift(p / 4.1 + vec2(-t * 2.7, t * 2.2) + 11.0, seed + 3u, jd);
  float bendAmp = uBend * 8.0 * reachScale, rippleAmp = uBend * 3.2 * reachScale, crinkleAmp = uCrackle * 1.5 * reachScale;
  jac = ja * (0.028 * bendAmp) + jb * (0.085 * rippleAmp) + jc * (crinkleAmp / 9.0) + jd * (crinkleAmp * 0.35 / 4.1);
  sway = (a * bendAmp + b * rippleAmp) * uUnit; return sway + (c + d * 0.35) * crinkleAmp;
}
vec2 glowShape(float line, float spread, float w) { float x = abs(line), y = abs(spread); return vec2(exp(-x * x / (w * w * 0.5)) + exp(-y / (w * 2.2)) * 0.6, exp(-y / (w * 4.5)) * 0.5); }
void addArc(vec2 p, vec4 ends, vec4 info, float t, inout vec3 light, inout float energy, inout float hot) {
  if (info.y < 0.002) return;
  vec2 ab = ends.zw - ends.xy; float len = max(length(ab), 1.0); vec2 dir = ab / len, rel = p - ends.xy;
  float s = dot(rel, dir), h = dot(rel, vec2(-dir.y, dir.x)), margin = abs(info.x) + uCrackle * (2.0 + len * 0.08) + uThickness * 12.0 + 10.0;
  if (s < -margin || s > len + margin || abs(h) > margin) return;
  float u = clamp(s / len, 0.0, 1.0), taper = sin(3.14159265 * u), bendSlope = s > 0.0 && s < len ? 3.14159265 / len * cos(3.14159265 * u) : 0.0, beyond = max(-s, 0.0) + max(s - len, 0.0);
  for (int c = 0; c < 2; c++) {
    uint seed = uint(info.z * 131.0) + uint(c) * 29u + 7u; float jag = 0.0, jagSlope = 0.0, wave = max(len * 0.3, 14.0), weight = uCrackle * (1.5 + len * 0.05) * (c == 0 ? 1.0 : 1.5);
    for (int o = 0; o < 3; o++) { mat2 jac; float n = drift(vec2(s / wave + info.z * 3.0, t * (1.4 + float(o) * 1.1)), seed + uint(o), jac).x; jag += n * weight; jagSlope += jac[0].x * weight / wave; wave *= 0.42; weight *= 0.4; }
    float offset = (info.x + jag) * taper, offsetSlope = (info.x + jag) * bendSlope + jagSlope * taper, across = (h - offset) / sqrt(1.0 + offsetSlope * offsetSlope);
    float gap = length(vec2(beyond, across)), w = uThickness * (c == 0 ? 0.9 : 0.6); vec2 g = glowShape(gap, gap, w); float k = info.y * (c == 0 ? 1.0 : 0.45);
    light += (uColor * g.x + uGlowColor * g.y * uGlow) * k; energy += (g.x + g.y * uGlow) * k; hot += exp(-gap * gap / (w * w * 0.16)) * k * (c == 0 ? 1.0 : 0.0);
  }
}

void main() {
  vec2 p = vec2(vUv.x, 1.0 - vUv.y) * uResolution; float t = uTime; vec3 light = vec3(0.0); float energy = 0.0, hot = 0.0;
  float surge; vec2 pr = p - ripple(p, surge);
  float k = uMorph >= 1.0 ? 1.0 : smoothstep(0.0, 1.0, clamp(uMorph * 1.7 - 0.35 + 0.35 * wobble(p / uUnit * 0.018, 41u), 0.0, 1.0));
  float transit = uMorph >= 1.0 ? 0.0 : sin(3.14159265 * uMorph); float base = shape(pr, k);
  vec2 toHover = p - uHover.xy;
  float heat = min(uHover.z * exp(-dot(toHover, toHover) / (uHoverRadius * uHoverRadius)) + surge * 1.4 + transit * 0.5, 2.0);
  float heatCap = min(uHover.z + uPulseBoost * 1.4 + transit * 0.5, 2.0);
  float breath = 1.0 + uFlicker * 0.6 * wobble(vec2(t * 2.1, 7.0), 3u);
  float grow = uPresence, edge = abs(base); vec2 halo = aura(pr, k); float ink = uInk;
  float bloom = (halo.x * 0.16 + halo.y * 0.08) * (1.0 - ink * 0.65) * uGlow * (1.0 + heat * 1.2);
  float body = smoothstep(0.75, -0.75, base) * uFill * (0.06 + 1.2 * min(halo.x, 1.0)) * (1.0 + heat * 0.5);
  light += uGlowColor * bloom * grow * grow; energy += bloom * grow * grow;
  float reachScale = mix(0.15, 1.0, grow) * (1.0 + heat * 0.9), reach = (uUnit * uBend * 16.0 + uCrackle * 3.0) * (1.0 + heatCap * 0.9) + uThickness * 20.0 + 8.0;
  if (edge < reach && grow > 0.0) {
    float fade = smoothstep(reach, reach * 0.55, edge); vec2 q = pr / uUnit;
    float count = min(uStrands + heat * 2.5, 6.0), limit = min(uStrands + heatCap * 2.5, 6.0);
    for (int i = 0; i < 6; i++) {
      float fi = float(i); if (fi >= limit) break; float present = clamp(count - fi, 0.0, 1.0); if (present <= 0.0) continue;
      uint seed = uint(i) * 7u + 3u; mat2 jac; vec2 sway; float lead = i == 0 ? 1.0 : 0.0;
      vec2 warped = pr + wander(pr, t * (1.0 + fi * 0.19), seed, reachScale * mix(0.6 + fi * 0.2, 0.7, lead), jac, sway);
      float dw = shape(warped, k); vec2 slope = vec2(shape(warped + vec2(1.0, 0.0), k), shape(warped + vec2(0.0, 1.0), k)) - dw;
      float d = dw / max(length(slope + jac * slope), 0.3), spread = shape(pr + sway, k);
      float swell = 0.5 + 0.5 * wobble(q * 0.06 + vec2(t * 0.9, fi * 5.1 - t * 0.6), seed + 8u);
      float w = uThickness * mix(0.5, 1.0, lead) * (0.5 + swell);
      float vis = mix(0.3 + 0.45 * smoothstep(-0.25, 0.2, wobble(q * 0.035 + vec2(t * 0.21, fi * 3.7), seed + 5u)), 1.0, lead);
      float spark = 1.0 - uFlicker * 0.3 * (0.5 + 0.5 * wobble(vec2(t * 6.0, fi * 2.3), seed + 6u));
      float weight = max(vis, heat * 0.85) * spark * fade * present * (0.7 + 0.6 * swell);
      vec2 g = glowShape(d, spread, w) * weight; float soft = mix(1.0, mix(0.5, 1.0, lead), ink);
      vec3 stroke = mix(uColor, uGlowColor, ink * (1.0 - lead) * 0.65); float haze = uGlow * (1.0 + heat) * (1.0 - ink * 0.7);
      light += stroke * g.x * soft + uGlowColor * g.y * haze; energy += g.x * soft + g.y * haze; hot += exp(-d * d / (w * w * 0.16)) * lead * weight;
    }
    light *= grow; energy *= grow;
  }
  for (int i = 0; i < ${EL_ARCS}; i++) addArc(pr, uArcEnds[i], uArcShape[i], t, light, energy, hot);
  float gain = uIntensity * breath * (1.0 + heat * 0.45) * (1.0 + uFlash * 0.3) * 1.4, alpha = 1.0 - exp(-energy * gain);
  vec3 color = mix(1.0 - exp(-light * gain), alpha * light / max(energy, 1e-4), ink);
  color = mix(color, vec3(alpha), clamp(hot * grow, 0.0, 1.0) * ink * 0.85);
  float tint = (1.0 - exp(-body * gain * 1.2)) * grow * grow * (1.0 - ink * 0.82);
  color += uGlowColor * tint * (1.0 - alpha); alpha += tint * (1.0 - alpha);
  float grain = (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  alpha = clamp(alpha + grain, 0.0, 1.0); fragColor = vec4(clamp(color + grain, 0.0, alpha), alpha);
}`;

function mountElectricLogo(container, opts) {
  if (!container) return () => {};
  const settings = {
    src: "./logo.png",
    color: "#ecc7ff",
    glowColor: "#558fe7",
    scale: 0.7,
    intensity: 1,
    glow: 1,
    thickness: 1.5,
    strands: 4,
    bend: 0.6,
    crackle: 1.5,
    arcs: 1,
    flicker: 0.6,
    fill: 0,
    speed: 2.5,
    interactive: true,
    cursorIntensity: 0.75,
    cursorRadius: 100,
    theme: "dark",
    ...opts
  };

  let currentShape = null;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.decoding = "async";
  img.onload = () => {
    try {
      const traced = elTraceShape(img);
      if (traced) currentShape = traced;
    } catch {
      currentShape = null;
    }
  };
  img.src = settings.src;

  const renderer = new Renderer({
    dpr: Math.min(window.devicePixelRatio || 1, 2),
    alpha: true,
    premultipliedAlpha: true,
    antialias: false
  });
  const gl = renderer.gl;
  if (!renderer.isWebgl2) {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return () => {};
  }
  gl.clearColor(0, 0, 0, 0);
  const canvas = gl.canvas;
  canvas.style.display = "block";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  container.appendChild(canvas);

  const makeSlot = () => ({
    shape: null,
    field: new Texture(gl, {
      image: new Float32Array([1000]), width: 1, height: 1,
      internalFormat: gl.R16F, format: gl.RED, type: gl.FLOAT,
      minFilter: gl.LINEAR, magFilter: gl.LINEAR, generateMipmaps: false, flipY: false, unpackAlignment: 1
    }),
    glow: new Texture(gl, {
      image: new Float32Array([0, 0]), width: 1, height: 1,
      internalFormat: gl.RG16F, format: gl.RG, type: gl.FLOAT,
      minFilter: gl.LINEAR, magFilter: gl.LINEAR, generateMipmaps: false, flipY: false, unpackAlignment: 1
    })
  });
  const slots = [makeSlot(), makeSlot()];
  const arcEnds = Array.from({ length: EL_ARCS * 4 }, () => 0);
  const arcShape = Array.from({ length: EL_ARCS * 4 }, () => 0);
  const pulseData = Array.from({ length: EL_PULSES * 4 }, () => 0);

  const uniforms = {
    tFieldFrom: { value: slots[1].field }, tGlowFrom: { value: slots[1].glow },
    tFieldTo: { value: slots[0].field }, tGlowTo: { value: slots[0].glow },
    uMapFrom: { value: [0, 0, 1, 0] }, uSizeFrom: { value: [1, 1, 1, 1] },
    uMapTo: { value: [0, 0, 1, 0] }, uSizeTo: { value: [1, 1, 1, 1] },
    uMorph: { value: 1 }, uResolution: { value: [1, 1] }, uUnit: { value: 1 },
    uTime: { value: 0 }, uPresence: { value: 0 }, uHover: { value: [0, 0, 0] },
    uHoverRadius: { value: 120 }, uPulses: { value: pulseData },
    uPulseBoost: { value: 0 }, uFlash: { value: 0 },
    uColor: { value: [1, 1, 1] }, uGlowColor: { value: [0.33, 0.56, 0.9] },
    uIntensity: { value: 1 }, uGlow: { value: 1 }, uThickness: { value: 1.5 },
    uStrands: { value: 4 }, uBend: { value: 0.6 }, uCrackle: { value: 1.5 },
    uFlicker: { value: 0.6 }, uFill: { value: 0 }, uInk: { value: 0 },
    uArcEnds: { value: arcEnds }, uArcShape: { value: arcShape }
  };

  const mesh = new Mesh(gl, {
    geometry: new Triangle(gl),
    program: new Program(gl, { vertex: EL_VERTEX, fragment: EL_FRAGMENT, uniforms, depthTest: false, depthWrite: false })
  });

  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const pointer = { x: 0, y: 0, over: false };
  const hover = { x: 0, y: 0, vx: 0, vy: 0, power: 0 };
  const sparks = [];
  const pulses = [];
  let target = 0, pending = null, morph = 1, burst = null, progress = 0, ink = 0;
  const hues = [[1, 1, 1], [1, 1, 1]];
  let settled = false, time = 0, width = 1, height = 1, raf = 0, last = performance.now(), visible = true, resizePending = false;

  const loadSlot = (slot, next) => {
    slot.shape = next;
    slot.field.image = next.field; slot.field.width = next.width; slot.field.height = next.height; slot.field.needsUpdate = true;
    slot.glow.image = next.glow; slot.glow.width = next.glowWidth; slot.glow.height = next.glowHeight; slot.glow.needsUpdate = true;
  };

  const placeLogo = (shape, s) => {
    const fit = Math.max(1e-4, Math.min((width * s.scale) / shape.logoWidth, (height * s.scale) / shape.logoHeight));
    return {
      fit,
      ox: width / 2 - (shape.pad + shape.logoWidth / 2) * fit,
      oy: height / 2 - (shape.pad + shape.logoHeight / 2) * fit,
      unit: (Math.max(shape.logoWidth, shape.logoHeight) * fit) / 100
    };
  };

  const applyResize = () => {
    width = Math.max(1, container.clientWidth);
    height = Math.max(1, container.clientHeight);
    renderer.dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(4e6 / (width * height)));
    renderer.setSize(width, height);
    uniforms.uResolution.value = [width, height];
  };

  const startLoop = () => {
    if (raf || !visible) return;
    last = performance.now();
    raf = requestAnimationFrame(renderFrame);
  };

  function renderFrame(now) {
    raf = 0;
    if (resizePending) { resizePending = false; applyResize(); }
    const s = settings;
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;

    if (currentShape && currentShape !== slots[target].shape) pending = currentShape;
    if (pending && morph >= 1) {
      if (slots[target].shape) { target = 1 - target; morph = 0; sparks.length = 0; }
      loadSlot(slots[target], pending);
      pending = null;
    }
    if (morph < 1) morph = Math.min(1, morph + dt / (pending ? 0.3 : 1.6));

    const to = slots[target].shape;
    const from = morph < 1 ? slots[1 - target].shape : null;
    if (to) progress = Math.min(1, progress + dt / 1.4);
    const presence = progress * progress * (3 - 2 * progress);

    if (to) {
      const near = placeLogo(to, s);
      const far = from ? placeLogo(from, s) : near;
      const blend = morph * morph * (3 - 2 * morph);
      const unit = far.unit + (near.unit - far.unit) * blend;

      const engaged = s.interactive && pointer.over;
      if (engaged && hover.power < 0.01) {
        hover.x = pointer.x; hover.y = pointer.y; hover.vx = 0; hover.vy = 0;
      }
      hover.vx += ((pointer.x - hover.x) * 120 - hover.vx * 19) * dt;
      hover.vy += ((pointer.y - hover.y) * 120 - hover.vy * 19) * dt;
      hover.x += hover.vx * dt; hover.y += hover.vy * dt;
      hover.power += ((engaged ? 1 : 0) - hover.power) * (1 - Math.exp(-dt / (engaged ? 0.3 : 0.55)));

      time += dt * s.speed * (reducedMotion ? 0.2 : 1);
      for (let i = sparks.length - 1; i >= 0; i--) {
        if (time - sparks[i].born > sparks[i].life) sparks.splice(i, 1);
      }

      const focus = spot => ({
        x: (spot.x - near.ox) / near.fit,
        y: (spot.y - near.oy) / near.fit,
        radius: Math.max(1, s.cursorRadius) / near.fit
      });

      if (burst && morph >= 1 && s.arcs > 0) {
        for (let i = 0; i < 3 && sparks.length < EL_ARCS; i++) {
          const sp = elSpawnArc(to, time, focus(burst));
          if (sp) sparks.push(sp);
        }
      }
      burst = null;

      if (!reducedMotion && presence > 0.8 && morph >= 1 && sparks.length < EL_ARCS) {
        const chance = dt * s.speed * s.arcs;
        if (Math.random() < chance * 6 * hover.power * s.cursorIntensity) {
          const sp = elSpawnArc(to, time, focus(hover));
          if (sp) sparks.push(sp);
        } else if (Math.random() < chance * 2.2) {
          const sp = elSpawnArc(to, time, null);
          if (sp) sparks.push(sp);
        }
      }

      for (let i = 0; i < EL_ARCS; i++) {
        const o = i * 4;
        const sp = sparks[i];
        if (!sp) { arcShape[o + 1] = 0; continue; }
        const k = (time - sp.born) / sp.life;
        arcEnds[o] = near.ox + sp.ax * near.fit;
        arcEnds[o + 1] = near.oy + sp.ay * near.fit;
        arcEnds[o + 2] = near.ox + sp.bx * near.fit;
        arcEnds[o + 3] = near.oy + sp.by * near.fit;
        arcShape[o] = sp.bow * near.fit;
        arcShape[o + 1] = Math.sin(Math.PI * clampNum(k, 0, 1)) * presence;
        arcShape[o + 2] = sp.seed;
      }

      let boost = 0, flash = 0;
      for (let i = pulses.length - 1; i >= 0; i--) {
        if ((now - pulses[i].born) / 1000 > 2) pulses.splice(i, 1);
      }
      for (let i = 0; i < EL_PULSES; i++) {
        const o = i * 4;
        const p = pulses[i];
        if (!p) { pulseData[o + 3] = 0; continue; }
        const age = (now - p.born) / 1000;
        pulseData[o] = p.x; pulseData[o + 1] = p.y; pulseData[o + 2] = age; pulseData[o + 3] = 1;
        boost = Math.max(boost, Math.exp(-age * 1.7));
        flash += Math.exp(-age * 7);
      }

      const fromSlot = slots[1 - target];
      uniforms.tFieldTo.value = slots[target].field; uniforms.tGlowTo.value = slots[target].glow;
      uniforms.tFieldFrom.value = fromSlot.field; uniforms.tGlowFrom.value = fromSlot.glow;
      uniforms.uMapTo.value = [near.ox, near.oy, near.fit, to.glowOffset];
      uniforms.uSizeTo.value = [to.width, to.height, to.glowWidth, to.glowHeight];
      if (from) {
        uniforms.uMapFrom.value = [far.ox, far.oy, far.fit, from.glowOffset];
        uniforms.uSizeFrom.value = [from.width, from.height, from.glowWidth, from.glowHeight];
      }
      uniforms.uMorph.value = morph; uniforms.uUnit.value = unit; uniforms.uTime.value = time;
      uniforms.uPresence.value = presence;
      uniforms.uHover.value = [hover.x, hover.y, hover.power * Math.max(0, s.cursorIntensity)];
      uniforms.uHoverRadius.value = Math.max(1, s.cursorRadius);
      uniforms.uPulseBoost.value = boost; uniforms.uFlash.value = flash;

      const targets = [hexToRgb(s.color), hexToRgb(s.glowColor)];
      const shift = settled ? 1 - Math.exp(-dt / 0.35) : 1;
      settled = true;
      for (let i = 0; i < 2; i++) for (let c = 0; c < 3; c++) hues[i][c] += (targets[i][c] - hues[i][c]) * shift;

      uniforms.uColor.value = hues[0].slice(); uniforms.uGlowColor.value = hues[1].slice();
      uniforms.uIntensity.value = s.intensity; uniforms.uGlow.value = s.glow;
      uniforms.uThickness.value = s.thickness;
      uniforms.uStrands.value = clampNum(Math.round(s.strands), 1, 6);
      uniforms.uBend.value = s.bend; uniforms.uCrackle.value = s.crackle;
      uniforms.uFlicker.value = reducedMotion ? 0 : s.flicker;
      ink += ((s.theme === "light" ? 1 : 0) - ink) * (1 - Math.exp(-dt / 0.25));
      uniforms.uFill.value = s.fill; uniforms.uInk.value = ink;
      renderer.render({ scene: mesh });
    }
    if (visible) raf = requestAnimationFrame(renderFrame);
  }

  const onMove = e => {
    const r = container.getBoundingClientRect();
    pointer.x = e.clientX - r.left; pointer.y = e.clientY - r.top; pointer.over = true;
  };
  const onDown = e => {
    onMove(e);
    if (!settings.interactive || reducedMotion) return;
    pulses.push({ x: pointer.x, y: pointer.y, born: performance.now() });
    if (pulses.length > EL_PULSES) pulses.shift();
    burst = { x: pointer.x, y: pointer.y };
  };
  const onLeave = () => { pointer.over = false; };

  container.addEventListener("pointermove", onMove);
  container.addEventListener("pointerdown", onDown);
  container.addEventListener("pointerleave", onLeave);
  container.addEventListener("pointercancel", onLeave);

  const ro = new ResizeObserver(() => { resizePending = true; startLoop(); });
  ro.observe(container);
  const io = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; startLoop(); });
  io.observe(container);

  applyResize();
  startLoop();

  return () => {
    visible = false;
    cancelAnimationFrame(raf);
    ro.disconnect(); io.disconnect();
    container.removeEventListener("pointermove", onMove);
    container.removeEventListener("pointerdown", onDown);
    container.removeEventListener("pointerleave", onLeave);
    container.removeEventListener("pointercancel", onLeave);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
  };
}

/* ============================================================
   3. STRANDS VOICE VISUALIZER (WEBGL2)
   ============================================================ */
const ST_VERT = `#version 300 es
in vec2 position;
void main() { gl_Position = vec4(position, 0.0, 1.0); }`;

const ST_FRAG = `#version 300 es
precision highp float;
uniform vec2 uResolution, uLean;
uniform vec3 uMotion, uColors[8];
uniform int uCount;
uniform float uLevel, uAmplitude, uWaviness, uThickness, uGlow, uTaper, uSpread, uHueShift, uIntensity, uSaturation, uScale, uIntro, uOpacity;
out vec4 fragColor;

const float PI = 3.14159265;
vec3 hueRotate(vec3 c, float a) {
  const mat3 toYiq = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  const mat3 toRgb = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  vec3 yiq = toYiq * c; float ca = cos(a), sa = sin(a);
  yiq.yz = mat2(ca, sa, -sa, ca) * yiq.yz;
  return max(toRgb * yiq, 0.0);
}
vec3 grade(vec3 c) {
  float g = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return hueRotate(clamp(mix(vec3(g), c, 1.5 * uSaturation), 0.0, 1.0), uHueShift * 6.2831853);
}
float sstep(float a, float b, float x) {
  float t = clamp((x - a) / (b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float erfa(float x) {
  float a = abs(x), t = 1.0 / (1.0 + 0.3275911 * a);
  float y = 1.0 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-a * a);
  return x < 0.0 ? -y : y;
}
vec3 grad4(vec3 c0, vec3 c1, vec3 c2, vec3 c3, float p1, float p2, float f) {
  return mix(mix(mix(c0, c1, sstep(0.0, p1, f)), c2, sstep(p1, p2, f)), c3, sstep(p2, 1.0, f));
}
vec2 sheetW(float tt, float H, float sig, float sigB, float ridges) {
  float ew = 0.04 * uThickness, res0 = 0.0, res1 = 0.0;
  for (int pass = 0; pass < 2; pass++) {
    float sg = pass == 0 ? sig : sigB;
    float fill = 0.5 * (erfa(tt / sg) - erfa((tt - H) / sg)) / H;
    float se = sqrt(sg * sg + 0.25 * ew * ew * H * H);
    float de = (tt - H + 0.5 * ew * H) / se, eg = exp(-de * de) / (se * 1.7724539);
    float rgw = sqrt(sg * sg + 0.0025 * H * H);
    float d1 = (tt - 0.45 * H) / rgw, d2 = (tt - 0.241 * H) / rgw;
    float rid = 0.04 * (exp(-d1 * d1) * step(1.5, ridges) + 0.7 * exp(-d2 * d2) * step(2.5, ridges)) / (rgw * 1.7724539);
    float v = 0.6 * fill + (1.6 * ew * 0.886 * eg + rid);
    if (pass == 0) res0 = v; else res1 = v;
  }
  return vec2(res0, res1);
}
float axis(float x) {
  float a = uAmplitude;
  return -0.2318 + uLean.y * 0.06 + (-0.2394 + uLean.x * 0.1) * x + 0.2815 * a * x * x + 0.3368 * a * x * x * x;
}
float softp(float z) { return 0.03 * log(1.0 + exp(clamp(z / 0.03, -60.0, 60.0))); }

vec3 light(vec2 u, float fp, float bend, float level, out float halo) {
  float amp = level < 0.65 ? mix(0.25, 1.0, sstep(0.0, 0.65, level)) : mix(1.0, 1.12, (level - 0.65) / 0.35);
  float grow = clamp((amp - 0.25) / 0.75, 0.0, 1.25);
  float x = u.x / uScale, uy = u.y, ya = axis(x), taper = max(uTaper, 0.05);
  float bx = 0.0437 + uMotion.z + uLean.x * 0.08;
  float bump = exp(-pow((x - bx) / (0.6879 * taper), 2.0));
  float hW = 0.02 + softp(-0.12 + 0.5324 * uAmplitude * grow * uMotion.y * bump - 0.02);
  float k = 1.0 * uWaviness, cphi = cos(0.5 * PI + k * (x + 0.0664) + uMotion.x);
  float envC = (0.0886 + 0.3 * exp(-pow((x - 0.0634) / 0.6873, 2.0))) * uSpread * grow;
  float hC = -envC * tanh(cphi / 0.6);
  float th = 0.051 * uThickness * exp(-pow(cphi / 0.5, 2.0));
  float sig = sqrt(pow(0.005 + 0.05 * bend, 2.0) + fp * fp + th * th);
  float sigB = sqrt(0.0064 * max(uGlow, 0.05) * max(uGlow, 0.05) + fp * fp + th * th);
  float mend = exp(-pow(abs((x + 0.0421) / (0.4235 * taper)), 2.2689));
  vec3 red = uColors[0], orange = uColors[1], amber = uColors[2], warmWhite = uColors[3], cyan = uColors[4], blue = uColors[5], deep = uColors[6];
  vec3 orangeEdge = orange * vec3(1.0, 0.85, 0.77), coolCore = mix(warmWhite, vec3(1.0, 1.0, 0.7), 0.6);
  vec3 mint = clamp(mix(cyan, warmWhite, 0.35) * vec3(0.92, 1.05, 0.95), 0.0, 1.0);
  float ridges = float(uCount), glow = max(uGlow, 0.0);
  vec3 L = vec3(0.0), Lb = vec3(0.0);
  {
    float H = max(abs(hW), 1e-4), tt = uy - ya; vec2 w = sheetW(tt, H, sig, sigB, ridges);
    vec3 c = grad4(warmWhite, amber, orange, orangeEdge, 0.2351, 0.5643, clamp(tt / H, 0.0, 1.0));
    vec3 mean = (grad4(warmWhite, amber, orange, orangeEdge, 0.2351, 0.5643, 0.1) + grad4(warmWhite, amber, orange, orangeEdge, 0.2351, 0.5643, 0.35) + grad4(warmWhite, amber, orange, orangeEdge, 0.2351, 0.5643, 0.6) + grad4(warmWhite, amber, orange, orangeEdge, 0.2351, 0.5643, 0.9)) * 0.25;
    L += mix(c, mean, sstep(0.3, 1.2, sig / H)) * (w.x * 0.2101 * mend);
    Lb += mix(c, mean, sstep(0.3, 1.2, sigB / H)) * (w.y * 0.2101 * mend);
  }
  {
    float H = max(abs(hC), 1e-4), tt = (uy - ya) * (hC >= 0.0 ? 1.0 : -1.0); vec2 w = sheetW(tt, H, sig, sigB, 1.0);
    vec3 c = grad4(coolCore, cyan, blue, deep, 0.15, 0.7931, clamp(tt / H, 0.0, 1.0));
    vec3 mean = (grad4(coolCore, cyan, blue, deep, 0.15, 0.7931, 0.1) + grad4(coolCore, cyan, blue, deep, 0.15, 0.7931, 0.35) + grad4(coolCore, cyan, blue, deep, 0.15, 0.7931, 0.6) + grad4(coolCore, cyan, blue, deep, 0.15, 0.7931, 0.9)) * 0.25;
    L += mix(c, mean, sstep(0.3, 1.2, sig / H)) * (w.x * 0.28 * mend);
    Lb += mix(c, mean, sstep(0.3, 1.2, sigB / H)) * (w.y * 0.28 * mend);
  }
  vec3 G = vec3(0.0);
  float wh = sqrt(0.0256 + envC * envC * cphi * cphi), dg = (uy - ya) / wh;
  G += vec3(1.0, 0.97, 0.92) * (exp(-dg * dg) * 0.0315 / wh * mend * glow);
  float nx = -0.0664 - uMotion.x / k + 0.2168;
  float bxx = (x - nx) / 0.1849, byy = (uy - axis(nx) - 0.0333) / (0.0544 * mix(0.7, 1.0, min(amp, 1.0)));
  G += mint * (exp(-bxx * bxx - byy * byy) * 1.4 * glow * sstep(0.0, 0.6, amp));
  float hb = (uy - ya - 0.3 * hW) / (0.07 + 0.45 * hW + 0.3 * envC);
  halo = exp(-hb * hb) * mend * smoothstep(0.0, 0.3, uIntro);
  return (L + 0.16 * glow * Lb + 1.16 * G) * 2.4 * uIntensity * smoothstep(0.0, 0.3, uIntro) * sstep(uIntro * 1.6, uIntro * 1.6 - 0.5, abs(x));
}

void main() {
  vec2 res = uResolution, p = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
  float level = clamp(uLevel, 0.0, 1.0), appear = smoothstep(0.0, 0.35, uIntro);
  float span = 0.5 * res.x / min(res.x, res.y);
  vec2 u = p * (0.78 / span) + vec2(0.0, -0.15);
  float fp = 0.5 * max(length(dFdx(u)), length(dFdy(u))), halo, fade = sstep(0.82, 0.55, abs(u.x));
  vec3 col = grade(1.0 - exp(-light(u, fp, 0.0, level, halo) * fade)) * appear;
  fragColor = vec4(col, max(max(col.r, col.g), col.b)) * uOpacity;
}`;

const ST_DEFAULT_COLORS = ["#d95b56", "#ba5046", "#ffa24c", "#ffe0b3", "#93f1ff", "#3569fa", "#193d9b"];
const speechEnergy = t => {
  const phrase = clampNum((0.6 * Math.sin(t * 2.7) + 0.5 * Math.sin(t * 1.53 + 1.2) + 0.8) / 0.5, 0, 1);
  const s = phrase * phrase * (3 - 2 * phrase);
  return s * (0.35 + 0.65 * Math.max(0, Math.sin(t * 17 + 1.6 * Math.sin(t * 5.3)))) * (0.85 + 0.4 * Math.sin(t * 3.7 + 0.7));
};

function mountStrands(container, opts = {}) {
  if (!container) return { setListening: () => {}, destroy: () => {} };
  const props = {
    colors: ST_DEFAULT_COLORS, count: 3, speed: 1, amplitude: 1, waviness: 1, thickness: 1,
    glow: 1, taper: 1, spread: 1, hueShift: 0, intensity: 1, saturation: 1, opacity: 1,
    scale: 1, energy: 0.65, listening: false, intro: true, maxDevicePixelRatio: 2, ...opts
  };

  const canvas = document.createElement("canvas");
  canvas.style.display = "block"; canvas.style.width = "100%"; canvas.style.height = "100%";
  canvas.setAttribute("aria-hidden", "true");
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false });
  if (!gl) return { setListening: () => {}, destroy: () => {} };
  container.appendChild(canvas);

  const compileSh = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); return sh; };
  const prog = gl.createProgram();
  gl.attachShader(prog, compileSh(gl.VERTEX_SHADER, ST_VERT));
  gl.attachShader(prog, compileSh(gl.FRAGMENT_SHADER, ST_FRAG));
  gl.bindAttribLocation(prog, 0, "position");
  gl.linkProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(prog); gl.disable(gl.BLEND); gl.clearColor(0, 0, 0, 0);

  const loc = Object.fromEntries(
    ["uResolution", "uMotion", "uLevel", "uColors", "uCount", "uAmplitude", "uWaviness", "uThickness", "uGlow", "uTaper", "uSpread", "uHueShift", "uIntensity", "uSaturation", "uScale", "uIntro", "uOpacity", "uLean"]
      .map(k => [k, gl.getUniformLocation(prog, k)])
  );

  const rgb = props.colors.slice(0, 8).map(hexToRgb);
  const flat = new Float32Array(24);
  for (let i = 0; i < 7; i++) {
    const t = rgb.length > 1 ? (i / 6) * (rgb.length - 1) : 0;
    const a = Math.floor(t);
    const b = Math.min(a + 1, rgb.length - 1);
    const f = t - a;
    flat.set(rgb[a].map((c, k) => c + (rgb[b][k] - c) * f), i * 3);
  }

  const st = { clock: 0, pace: 0, activity: 0, introStart: -1, intro: props.intro ? 0 : 1, raf: 0, last: 0, width: 0, height: 0, speechT: 0, alive: true };
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, props.maxDevicePixelRatio);
    const w = Math.max(1, Math.round(container.clientWidth * dpr));
    const h = Math.max(1, Math.round(container.clientHeight * dpr));
    if (w !== st.width || h !== st.height) { st.width = w; st.height = h; canvas.width = w; canvas.height = h; }
  };

  const draw = () => {
    gl.viewport(0, 0, st.width, st.height);
    gl.uniform2f(loc.uResolution, st.width, st.height);
    const c = st.clock, sway = 0.75 + 0.45 * st.pace;
    gl.uniform3f(loc.uMotion, (0.26 * Math.sin(0.53 * c) + 0.1 * Math.sin(1.19 * c + 1.3)) * sway, 1 + (0.06 * Math.sin(0.71 * c) + 0.035 * Math.sin(1.37 * c + 0.4)) * sway, 0.06 * Math.sin(0.41 * c + 2) * sway);
    gl.uniform1f(loc.uLevel, clampNum(st.activity, 0, 1));
    gl.uniform3fv(loc.uColors, flat);
    gl.uniform1i(loc.uCount, clampNum(Math.round(props.count), 1, 3));
    gl.uniform1f(loc.uAmplitude, props.amplitude); gl.uniform1f(loc.uWaviness, props.waviness); gl.uniform1f(loc.uThickness, props.thickness);
    gl.uniform1f(loc.uGlow, props.glow); gl.uniform1f(loc.uTaper, Math.max(0.05, props.taper)); gl.uniform1f(loc.uSpread, props.spread);
    gl.uniform1f(loc.uHueShift, props.hueShift); gl.uniform1f(loc.uIntensity, props.intensity); gl.uniform1f(loc.uSaturation, props.saturation);
    gl.uniform1f(loc.uScale, Math.max(0.05, props.scale)); gl.uniform1f(loc.uIntro, st.intro); gl.uniform1f(loc.uOpacity, props.opacity);
    gl.uniform2f(loc.uLean, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const frame = now => {
    st.raf = 0;
    if (!st.alive) return;
    const dt = st.last ? clampNum((now - st.last) / 1000, 0, 0.05) : 0;
    st.last = now;
    if (st.introStart < 0) st.introStart = now;
    st.intro = props.intro ? 1 - Math.pow(1 - clampNum((now - st.introStart) / 1400, 0, 1), 3) : 1;
    if (props.listening) st.speechT += dt;
    const voice = props.listening ? speechEnergy(st.speechT) : 0;
    const target = Math.min(1.2, Math.max(clampNum(props.energy, 0, 1), voice));
    st.activity += (target - st.activity) * (1 - Math.exp(-dt / (target > st.activity ? 0.12 : 0.4)));
    st.pace += (Math.min(1, st.activity) - st.pace) * (1 - Math.exp(-dt / 0.8));
    st.clock += dt * props.speed * (0.6 + 1.6 * st.pace);
    draw();
    st.raf = requestAnimationFrame(frame);
  };

  const wake = () => { if (!st.raf && st.alive) { st.last = 0; st.raf = requestAnimationFrame(frame); } };
  const ro = new ResizeObserver(() => { resize(); draw(); }); ro.observe(container);
  resize(); wake();

  return {
    setListening: val => { props.listening = !!val; if (val) st.introStart = performance.now(); wake(); },
    destroy: () => { st.alive = false; cancelAnimationFrame(raf); ro.disconnect(); gl.deleteProgram(prog); gl.deleteBuffer(buf); gl.getExtension("WEBGL_lose_context")?.loseContext(); canvas.remove(); }
  };
}

/* ============================================================
   4. THOUGHTLINE CONTROLLER
   ============================================================ */
function createThoughtLineElement({ label = "Thinking…", doneLabel = "Thought for", steps = [], working = true, showTimer = true }) {
  const root = document.createElement("div");
  root.className = "thought-line";
  if (working) root.setAttribute("data-working", "");
  const hasTrace = steps.length > 0;
  let open = true;
  if (hasTrace && open) root.setAttribute("data-open", "");

  const head = document.createElement(hasTrace ? "button" : "div");
  head.className = "thought-line__head";
  if (hasTrace) { head.type = "button"; head.setAttribute("data-toggle", ""); head.setAttribute("aria-expanded", "true"); }

  const glyph = document.createElement("span");
  glyph.className = "thought-line__glyph";
  glyph.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 3l1.8 4.6L18.4 9.4l-4.6 1.8L12 15.8l-1.8-4.6L5.6 9.4l4.6-1.8z"/></svg>`;

  const labelWrap = document.createElement("span");
  labelWrap.className = "thought-line__label";

  const workText = document.createElement("span");
  workText.className = "thought-line__text";
  if (working) workText.setAttribute("data-active", "");
  const breath = document.createElement("span");
  breath.className = "thought-line__breath";
  breath.setAttribute("data-shimmer", "");
  breath.textContent = label;
  workText.appendChild(breath);

  const doneText = document.createElement("span");
  doneText.className = "thought-line__text thought-line__text--done";
  if (!working) doneText.setAttribute("data-active", "");
  doneText.textContent = doneLabel;

  labelWrap.append(workText, doneText);

  const timer = document.createElement("span");
  timer.className = "thought-line__timer";
  timer.textContent = "0.0s";

  head.append(glyph, labelWrap);
  if (showTimer) head.appendChild(timer);

  let chevron = null;
  if (hasTrace) {
    chevron = document.createElement("span");
    chevron.className = "thought-line__chevron";
    chevron.setAttribute("data-on", "");
    chevron.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
    head.appendChild(chevron);
  }

  root.appendChild(head);

  let traceEl = null;
  if (hasTrace) {
    traceEl = document.createElement("div");
    traceEl.className = "thought-line__trace";
    traceEl.setAttribute("data-open", "");
    const fold = document.createElement("div");
    fold.className = "thought-line__fold";
    const stepsBox = document.createElement("div");
    stepsBox.className = "thought-line__steps";
    steps.forEach((sText, idx) => {
      const stepRow = document.createElement("div");
      stepRow.className = "thought-line__step";
      const isStepDone = !working || idx < steps.length - 1;
      if (isStepDone) stepRow.setAttribute("data-done", "");
      stepRow.innerHTML = `<span class="thought-line__mark">${isStepDone ? "✓" : '<i class="thought-line__pulse"></i>'}</span><span class="thought-line__step-text">${escapeHtml(sText)}</span>`;
      stepsBox.appendChild(stepRow);
    });
    fold.appendChild(stepsBox);
    traceEl.appendChild(fold);
    root.appendChild(traceEl);

    head.addEventListener("click", () => {
      open = !open;
      head.setAttribute("aria-expanded", String(open));
      if (open) { root.setAttribute("data-open", ""); traceEl.setAttribute("data-open", ""); }
      else { root.removeAttribute("data-open"); traceEl.removeAttribute("data-open"); }
    });
  }

  const startedAt = performance.now();
  const interval = setInterval(() => {
    const ds = Math.floor((performance.now() - startedAt) / 100);
    timer.textContent = ds < 600 ? `${(ds / 10).toFixed(1)}s` : `${Math.floor(ds / 600)}m ${((ds % 600) / 10).toFixed(1)}s`;
  }, 100);

  return {
    element: root,
    settle(finalElapsedSec) {
      clearInterval(interval);
      root.removeAttribute("data-working");
      workText.removeAttribute("data-active");
      doneText.setAttribute("data-active", "");
      timer.setAttribute("data-done", "");
      if (typeof finalElapsedSec === "number") {
        timer.textContent = `${finalElapsedSec.toFixed(1)}s`;
      }
      if (traceEl) {
        open = false;
        head.setAttribute("aria-expanded", "false");
        root.removeAttribute("data-open");
        traceEl.removeAttribute("data-open");
        traceEl.querySelectorAll(".thought-line__step").forEach(el => {
          el.setAttribute("data-done", "");
          const mark = el.querySelector(".thought-line__mark");
          if (mark) mark.textContent = "✓";
        });
      }
    }
  };
}

/* ============================================================
   5. PROMPTBAR CONTROLLER
   ============================================================ */
const PB_SOURCES = [
  { key: "files", name: "Photos & files", description: "Upload from this device", attach: true },
  { key: "web", name: "Web search", description: "Live results", prefix: "Search and summarize: " },
  { key: "docs", name: "Documents", description: "Specs, notes, briefs", prefix: "Analyze notes/specs for: " },
  { key: "mail", name: "Mail", description: "Read and draft mail", prefix: "Draft a clear message about: " },
  { key: "calendar", name: "Calendar", description: "Events and schedule", prefix: "Plan a schedule for: " }
];
const PB_COMMANDS = [
  { key: "summarize", name: "/summarize", description: "Digest the thread so far" },
  { key: "compare", name: "/compare", description: "Two options side by side" },
  { key: "draft", name: "/draft", description: "Write a first version" },
  { key: "explain", name: "/explain", description: "A plain-language walkthrough" },
  { key: "tasks", name: "/tasks", description: "Turn this into a to-do list" }
];
const PB_MODELS = [
  { key: "qwen3-1.7b", name: "Qwen3 1.7B", tag: "Colab T4" },
  { key: "qwen3-0.6b", name: "Qwen3 0.6B", tag: "Fast" }
];
const PB_EFFORTS = ["Low", "Medium", "High", "Extra", "Max"];

function mountPromptBar(mountEl, { onSend, onStop, onAttach, onDictate, onEffortChange }) {
  mountEl.innerHTML = `
    <div class="prompt-bar" id="pbRoot">
      <div class="prompt-bar__menu" id="pbMenu" style="display:none;"></div>
      <div class="prompt-bar__field" id="pbField">
        <canvas class="prompt-bar__sparks" id="pbSparks"></canvas>
        <textarea class="prompt-bar__input" id="pbInput" rows="1" placeholder="Ask anything (@ sources, / commands)" aria-label="Prompt"></textarea>
        <div class="prompt-bar__bar">
          <button type="button" class="prompt-bar__tool" id="pbPlusBtn" aria-label="Add files and sources" title="Sources & Files">+</button>
          <button type="button" class="prompt-bar__pick" id="pbModelBtn" aria-label="Choose model">
            <span id="pbModelLabel">Qwen3 1.7B</span>
            <span style="font-size:10px;">▾</span>
          </button>
          <button type="button" class="prompt-bar__pick" id="pbEffortBtn" aria-label="Choose effort">
            <span>✦</span>
            <span id="pbEffortLabel">High</span>
          </button>
          <span class="prompt-bar__spacer"></span>
          <button type="button" class="prompt-bar__tool" id="pbMicBtn" aria-label="Dictate" title="Voice Dictation">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line></svg>
          </button>
          <button type="button" class="prompt-bar__send" id="pbSendBtn" disabled aria-label="Send">
            <svg class="prompt-bar__glyph" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
              <path id="pbGlyphPath" d="M12 4.5L18.5 11L14.25 11L14.25 19.5L9.75 19.5L9.75 11L5.5 11Z" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  `;

  const pbRoot = mountEl.querySelector("#pbRoot");
  const pbMenu = mountEl.querySelector("#pbMenu");
  const pbField = mountEl.querySelector("#pbField");
  const pbInput = mountEl.querySelector("#pbInput");
  const pbPlusBtn = mountEl.querySelector("#pbPlusBtn");
  const pbModelBtn = mountEl.querySelector("#pbModelBtn");
  const pbModelLabel = mountEl.querySelector("#pbModelLabel");
  const pbEffortBtn = mountEl.querySelector("#pbEffortBtn");
  const pbEffortLabel = mountEl.querySelector("#pbEffortLabel");
  const pbMicBtn = mountEl.querySelector("#pbMicBtn");
  const pbSendBtn = mountEl.querySelector("#pbSendBtn");
  const pbGlyphPath = mountEl.querySelector("#pbGlyphPath");
  const pbSparks = mountEl.querySelector("#pbSparks");

  let menuKind = null;
  let modelIdx = 0;
  let effortIdx = 2;
  let busy = false;
  let hasAttachment = false;
  let listening = false;
  let dismissed = false;
  let sparkEnergy = 0;

  const isMax = () => effortIdx === PB_EFFORTS.length - 1;
  const syncMaxState = () => {
    const maxed = isMax();
    pbRoot.toggleAttribute("data-max", maxed);
    pbField.toggleAttribute("data-max", maxed);
    pbEffortBtn.toggleAttribute("data-max", maxed);
  };
  syncMaxState();

  const updateSendState = () => {
    const armed = busy || pbInput.value.trim().length > 0 || hasAttachment;
    pbSendBtn.disabled = !armed;
    pbSendBtn.toggleAttribute("data-armed", armed);
    pbRoot.toggleAttribute("data-busy", busy);
    pbSendBtn.setAttribute("aria-label", busy ? "Stop" : "Send");
    pbGlyphPath.setAttribute(
      "d",
      busy ? "M6 6L18 6L18 18L6 18Z" : "M12 4.5L18.5 11L14.25 11L14.25 19.5L9.75 19.5L9.75 11L5.5 11Z"
    );
  };

  const closeMenu = () => {
    menuKind = null;
    pbMenu.style.display = "none";
    pbMenu.innerHTML = "";
    pbPlusBtn.removeAttribute("data-on");
    pbModelBtn.removeAttribute("data-on");
    pbEffortBtn.removeAttribute("data-on");
  };

  const parseToken = text => {
    const m = /(^|\s)([@/])([\w-]*)$/.exec(text);
    if (!m) return null;
    return { kind: m[2] === "@" ? "at" : "slash", query: m[3].toLowerCase(), start: m.index + m[1].length };
  };

  const renderMenu = (kind, queryStr = "") => {
    menuKind = kind;
    pbMenu.style.display = "block";
    pbMenu.setAttribute("data-kind", kind);
    pbPlusBtn.toggleAttribute("data-on", kind === "at");
    pbModelBtn.toggleAttribute("data-on", kind === "model");
    pbEffortBtn.toggleAttribute("data-on", kind === "effort");

    if (kind === "effort") {
      const level = PB_EFFORTS[effortIdx];
      const pct = (effortIdx / (PB_EFFORTS.length - 1)) * 100;
      pbMenu.innerHTML = `
        <div class="prompt-bar__effort-head">
          <span class="prompt-bar__effort-title">Effort</span>
          <span class="prompt-bar__effort-level">${level}</span>
        </div>
        <div class="prompt-bar__effort-ends"><span>Faster</span><span>Smarter</span></div>
        <div class="prompt-bar__effort-track" id="pbEffortTrack" style="--pb-effort-x:${pct}%; --pb-effort-fill:${pct}%;">
          <span class="prompt-bar__effort-fill"></span>
          <span class="prompt-bar__effort-thumb"></span>
        </div>
      `;
      const track = pbMenu.querySelector("#pbEffortTrack");
      track.addEventListener("pointerdown", e => {
        const rect = track.getBoundingClientRect();
        const k = clampNum((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
        effortIdx = Math.round(k * (PB_EFFORTS.length - 1));
        pbEffortLabel.textContent = PB_EFFORTS[effortIdx];
        syncMaxState();
        onEffortChange?.(PB_EFFORTS[effortIdx]);
        renderMenu("effort");
      });
      return;
    }

    const items = kind === "at"
      ? PB_SOURCES.filter(s => s.name.toLowerCase().includes(queryStr))
      : kind === "slash"
        ? PB_COMMANDS.filter(c => c.name.replace(/^\//, "").toLowerCase().startsWith(queryStr))
        : PB_MODELS;

    if (!items.length) {
      pbMenu.innerHTML = `<div class="prompt-bar__empty">No matches for “${escapeHtml(queryStr)}”</div>`;
      return;
    }

    pbMenu.innerHTML = items.map((row, idx) => `
      <button type="button" class="prompt-bar__row" data-idx="${idx}">
        ${kind === "at" ? `<span class="prompt-bar__row-icon">📎</span>` : ""}
        <span class="prompt-bar__row-name">${escapeHtml(row.name)}</span>
        ${row.description ? `<span class="prompt-bar__row-desc">${escapeHtml(row.description)}</span>` : ""}
        ${kind === "model" ? `<span class="prompt-bar__row-tag">${escapeHtml(row.tag)}</span><span class="prompt-bar__row-check" ${idx === modelIdx ? "data-on" : ""}>✓</span>` : ""}
      </button>
    `).join("");

    pbMenu.querySelectorAll(".prompt-bar__row").forEach((btn, idx) => {
      btn.addEventListener("click", () => {
        const chosen = items[idx];
        const tok = parseToken(pbInput.value);
        const head = tok ? pbInput.value.slice(0, tok.start) : pbInput.value;
        if (kind === "model") {
          modelIdx = idx;
          pbModelLabel.textContent = chosen.name;
          closeMenu();
        } else if (chosen.attach) {
          pbInput.value = head;
          closeMenu();
          onAttach?.();
        } else if (kind === "at") {
          pbInput.value = `${head}${chosen.prefix || `@${chosen.name} `}`;
          closeMenu();
        } else {
          pbInput.value = `${head}${chosen.name} `;
          closeMenu();
        }
        autoResizeInput();
        updateSendState();
        pbInput.focus();
      });
    });
  };

  const autoResizeInput = () => {
    pbInput.style.height = "0px";
    pbInput.style.height = `${Math.min(pbInput.scrollHeight, 22 * 5)}px`;
  };

  const triggerSend = () => {
    if (busy) { onStop?.(); return; }
    const text = pbInput.value.trim();
    if (!text && !hasAttachment) return;
    onSend?.(text, { model: PB_MODELS[modelIdx], effort: PB_EFFORTS[effortIdx] });
    pbInput.value = "";
    autoResizeInput();
    dismissed = false;
    closeMenu();
    updateSendState();
  };

  pbInput.addEventListener("input", () => {
    sparkEnergy = Math.min(1.6, sparkEnergy + 0.22);
    dismissed = false;
    autoResizeInput();
    updateSendState();
    const tok = !dismissed ? parseToken(pbInput.value) : null;
    if (tok) renderMenu(tok.kind, tok.query);
    else if (menuKind === "at" || menuKind === "slash") closeMenu();
  });

  pbInput.addEventListener("keydown", e => {
    if (e.key === "Escape" && menuKind) { e.preventDefault(); dismissed = true; closeMenu(); return; }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); triggerSend(); }
  });

  pbPlusBtn.addEventListener("click", () => (menuKind === "at" ? closeMenu() : renderMenu("at", "")));
  pbModelBtn.addEventListener("click", () => (menuKind === "model" ? closeMenu() : renderMenu("model", "")));
  pbEffortBtn.addEventListener("click", () => (menuKind === "effort" ? closeMenu() : renderMenu("effort", "")));
  pbMicBtn.addEventListener("click", () => {
    listening = !listening;
    pbMicBtn.toggleAttribute("data-on", listening);
    pbInput.placeholder = listening ? "Listening…" : "Ask anything (@ sources, / commands)";
    onDictate?.(listening);
  });
  pbSendBtn.addEventListener("click", triggerSend);
  pbField.addEventListener("click", e => { if (e.target === pbField || e.target === pbSparks) pbInput.focus(); });
  document.addEventListener("pointerdown", e => { if (!pbRoot.contains(e.target)) closeMenu(); });

  let sparkRaf = 0;
  let lastT = performance.now();
  const parts = [];
  const tickSparks = now => {
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;
    const rect = pbSparks.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.max(1, Math.round(rect.width * dpr));
    const ph = Math.max(1, Math.round(rect.height * dpr));
    if (pbSparks.width !== pw || pbSparks.height !== ph) {
      pbSparks.width = pw;
      pbSparks.height = ph;
    }
    const ctx = pbSparks.getContext("2d");
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, rect.width, rect.height);
      if (isMax()) {
        sparkEnergy *= Math.exp(-dt / 0.8);
        if (parts.length < 24 && Math.random() < dt * 8) {
          parts.push({ x: Math.random() * rect.width, y: rect.height + 2, vy: -(8 + Math.random() * 10), life: 0, span: 2 + Math.random() * 2 });
        }
        ctx.fillStyle = "#7dd3fc";
        for (let i = parts.length - 1; i >= 0; i--) {
          const p = parts[i];
          p.life += dt;
          p.y += p.vy * dt * (1 + sparkEnergy * 2);
          if (p.life > p.span || p.y < -4) { parts.splice(i, 1); continue; }
          ctx.globalAlpha = Math.sin((p.life / p.span) * Math.PI) * 0.75;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 1.3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    sparkRaf = requestAnimationFrame(tickSparks);
  };
  sparkRaf = requestAnimationFrame(tickSparks);

  return {
    setBusy(val) { busy = !!val; updateSendState(); },
    setHasAttachment(val) { hasAttachment = !!val; updateSendState(); },
    setDictationState(val) {
      listening = !!val;
      pbMicBtn.toggleAttribute("data-on", listening);
      pbInput.placeholder = listening ? "Listening…" : "Ask anything (@ sources, / commands)";
    },
    appendText(txt) {
      pbInput.value = pbInput.value.trim() ? `${pbInput.value.trimEnd()} ${txt}` : txt;
      autoResizeInput();
      updateSendState();
      pbInput.focus();
    },
    destroy() { cancelAnimationFrame(sparkRaf); }
  };
}

/* ============================================================
   6. APP STATE, FILE HANDLING & CHAT ENGINE
   ============================================================ */
if (hasFirebase && !auth) {
  const fallbackApp = initializeApp(FIREBASE_CONFIG);
  auth = getAuth(fallbackApp);
  db = getFirestore(fallbackApp);
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function clearAttachedFile() {
  appState.attachedFile = null;
  $("fileInput").value = "";
  $("attachmentTray").classList.remove("open");
  $("attachmentThumb").src = "";
  $("attachmentThumb").classList.remove("visible");
  $("attachmentDocIcon").style.display = "block";
  $("attachmentName").textContent = "";
  $("attachmentMeta").textContent = "";
  promptBarApi?.setHasAttachment(false);
}

async function handleFileSelected(file) {
  if (!file) return;
  const isImage = file.type.startsWith("image/") || IMAGE_EXTS.test(file.name);
  const isPdf = file.type === "application/pdf" || PDF_EXT.test(file.name);
  const maxSize = isImage ? 6 * 1024 * 1024 : 4 * 1024 * 1024;
  if (file.size > maxSize) {
    alert(`Please choose a file under ${formatBytes(maxSize)}.`);
    $("fileInput").value = "";
    return;
  }

  try {
    if (isImage) {
      const dataUrl = await readAsDataUrl(file);
      appState.attachedFile = { name: file.name, size: file.size, kind: "image", dataUrl };
      $("attachmentThumb").src = dataUrl;
      $("attachmentThumb").classList.add("visible");
      $("attachmentDocIcon").style.display = "none";
      $("attachmentName").textContent = file.name;
      $("attachmentMeta").textContent = `${formatBytes(file.size)} • Image preview ready`;
    } else if (isPdf) {
      const rawText = await file.text();
      const extracted = rawText.replace(/[^\x20-\x7E\n\r]/g, " ").replace(/\s+/g, " ").trim();
      const hasReadable = extracted.length > 40;
      appState.attachedFile = {
        name: file.name,
        size: file.size,
        kind: "pdf",
        content: hasReadable ? extracted.slice(0, MAX_FILE_CHARS) : "",
        truncated: extracted.length > MAX_FILE_CHARS
      };
      $("attachmentThumb").classList.remove("visible");
      $("attachmentDocIcon").style.display = "block";
      $("attachmentName").textContent = file.name;
      $("attachmentMeta").textContent = hasReadable
        ? `${formatBytes(file.size)} • PDF attached`
        : `${formatBytes(file.size)} • PDF attached (scanned/binary)`;
    } else {
      let content = await file.text();
      let truncated = false;
      if (content.length > MAX_FILE_CHARS) {
        content = content.slice(0, MAX_FILE_CHARS);
        truncated = true;
      }
      appState.attachedFile = { name: file.name, size: file.size, kind: "text", content, truncated };
      $("attachmentThumb").classList.remove("visible");
      $("attachmentDocIcon").style.display = "block";
      $("attachmentName").textContent = file.name;
      $("attachmentMeta").textContent = `${formatBytes(file.size)}${truncated ? " • trimmed to fit context" : ""}`;
    }

    $("attachmentTray").classList.add("open");
    promptBarApi?.setHasAttachment(true);
  } catch {
    alert("Could not read that file. Please try another image, PDF, or text file.");
    clearAttachedFile();
  }
}

function setVoiceStrandsActive(active, label = "Voice active") {
  appState.voiceActive = !!active;
  $("voiceStrandsBar").classList.toggle("active", appState.voiceActive);
  $("voiceStrandsLabel").textContent = label;
  strandsApi?.setListening(appState.voiceActive);
  promptBarApi?.setDictationState(appState.voiceActive);
}

function toggleDictation(forceState) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    alert("Voice recognition not supported in this browser.");
    promptBarApi?.setDictationState(false);
    return;
  }
  const shouldStart = typeof forceState === "boolean" ? forceState : !appState.voiceActive;
  if (!shouldStart) {
    recognitionInstance?.stop();
    setVoiceStrandsActive(false);
    return;
  }
  const rec = new SpeechRecognition();
  recognitionInstance = rec;
  rec.lang = "en-US";
  setVoiceStrandsActive(true, "Listening…");
  rec.onresult = event => {
    const transcript = event.results[0][0].transcript;
    promptBarApi?.appendText(transcript);
  };
  rec.onerror = () => setVoiceStrandsActive(false);
  rec.onend = () => setVoiceStrandsActive(false);
  rec.start();
}

function getActiveSession() {
  return appState.sessions.find(s => s.id === appState.currentId);
}

function openDrawer() {
  $("sidebar").classList.add("open");
  $("drawerBackdrop").classList.add("open");
  $("menuToggleBtn").classList.remove("collapsed");
}

function closeDrawer() {
  $("sidebar").classList.remove("open");
  $("drawerBackdrop").classList.remove("open");
  $("menuToggleBtn").classList.add("collapsed");
}

async function persistSession(session) {
  session.updatedAt = Date.now();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.sessions));
  if (appState.user && db) {
    await setDoc(doc(db, "users", appState.user.uid, "threads", session.id), session);
  }
}

async function removeSession(id, e) {
  e.stopPropagation();
  appState.sessions = appState.sessions.filter(s => s.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.sessions));
  if (appState.user && db) {
    await deleteDoc(doc(db, "users", appState.user.uid, "threads", id));
  }
  if (appState.currentId === id) {
    appState.currentId = appState.sessions[0]?.id || null;
  }
  if (!appState.currentId) createNewSession();
  else {
    renderHistory();
    renderMessages();
  }
}

function createNewSession() {
  if (appState.isGenerating) return;
  const newSess = {
    id: "thread_" + Date.now(),
    title: "New Chat",
    persona: $("personaSelect").value,
    updatedAt: Date.now(),
    messages: []
  };
  appState.sessions.unshift(newSess);
  appState.currentId = newSess.id;
  persistSession(newSess);
  renderHistory();
  renderMessages();
  closeDrawer();
}

function loadLocal() {
  try {
    appState.sessions = JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
  } catch {
    appState.sessions = [];
  }
  if (appState.sessions.length === 0) createNewSession();
  else {
    appState.currentId = appState.sessions[0].id;
    renderHistory();
    renderMessages();
  }
}

function listenToFirestore(uid) {
  const q = query(collection(db, "users", uid, "threads"), orderBy("updatedAt", "desc"));
  unsubCloud = onSnapshot(q, snapshot => {
    appState.sessions = snapshot.docs.map(d => d.data());
    if (appState.sessions.length === 0) createNewSession();
    else {
      if (!appState.sessions.find(s => s.id === appState.currentId)) {
        appState.currentId = appState.sessions[0].id;
      }
      renderHistory();
      renderMessages();
    }
  });
}

async function checkBackendHealth() {
  const base = $("tunnelUrl").value.trim().replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error();
    $("statusDot").classList.remove("offline");
    $("statusText").textContent = appState.thinkingMode ? "Thinking" : "Online";
  } catch {
    $("statusDot").classList.add("offline");
    $("statusText").textContent = "Offline";
  }
}

function renderHistory() {
  const list = $("historyList");
  list.innerHTML = "";
  appState.sessions.forEach(s => {
    const item = document.createElement("div");
    item.className = `history-item ${s.id === appState.currentId ? "active" : ""}`;
    item.onclick = () => {
      appState.currentId = s.id;
      $("personaSelect").value = s.persona || "default";
      renderHistory();
      renderMessages();
      closeDrawer();
    };
    const title = document.createElement("span");
    title.textContent = s.title;
    const del = document.createElement("button");
    del.className = "btn-del-chat";
    del.innerHTML = "&times;";
    del.onclick = e => removeSession(s.id, e);
    item.append(title, del);
    list.appendChild(item);
  });
}

function renderMessages() {
  const sess = getActiveSession();
  const hero = $("heroScreen");
  const feed = $("chatFeed");

  if (!sess || sess.messages.length === 0) {
    hero.style.display = "flex";
    feed.style.display = "none";
    feed.innerHTML = "";
    return;
  }

  hero.style.display = "none";
  feed.style.display = "flex";
  feed.innerHTML = "";

  sess.messages.forEach((m, idx) => {
    const group = document.createElement("div");
    group.className = `msg-group ${m.role}`;

    if (m.role === "user" && m.fileName) {
      const tag = document.createElement("div");
      tag.className = "msg-file-tag";
      tag.innerHTML = `<span>&#128196;</span><span>${escapeHtml(m.fileName)}</span>`;
      group.appendChild(tag);
    }

    const bubble = document.createElement("div");
    bubble.className = "chat-bubble";
    bubble.innerHTML = formatText(m.content);
    group.appendChild(bubble);

    if (m.role === "assistant" && idx === sess.messages.length - 1) {
      const footer = document.createElement("div");
      footer.className = "assistant-footer";
      footer.innerHTML = `
        <button class="reaction-chip" onclick="this.classList.toggle('selected')">Helpful</button>
        <button class="reaction-chip" onclick="this.classList.toggle('selected')">Retry</button>
        ${m.meta ? `<span class="latency-pill">${escapeHtml(m.meta)}</span>` : ""}
      `;
      group.appendChild(footer);
    }

    feed.appendChild(group);
  });

  $("stageScroll").scrollTop = $("stageScroll").scrollHeight;
}

async function sendMessage(rawText, meta = {}) {
  const trimmed = (rawText || "").trim();
  const file = appState.attachedFile;
  const sess = getActiveSession();
  if ((!trimmed && !file) || appState.isGenerating || !sess) return;

  const userPrompt = trimmed || `Analyze this attached file (${file.name}).`;
  let payloadContent = userPrompt;

  if (file) {
    if (file.kind === "image") {
      payloadContent = `${userPrompt}\n\n[Attached image: ${file.name} (${formatBytes(file.size)})]`;
    } else if (file.kind === "pdf") {
      payloadContent = file.content
        ? `${userPrompt}\n\n--- Attached PDF Text: ${file.name} ---\n\`\`\`\n${file.content}\n\`\`\``
        : `${userPrompt}\n\n[Attached PDF: ${file.name} (${formatBytes(file.size)}) — no plain text layer detected]`;
    } else {
      payloadContent = `${userPrompt}\n\n--- Attached File: ${file.name} ---\n\`\`\`\n${file.content}\n\`\`\``;
    }
  }

  appState.isGenerating = true;
  promptBarApi?.setBusy(true);

  if (sess.messages.length === 0) {
    const titleBase = trimmed || `File: ${file.name}`;
    sess.title = titleBase.slice(0, 28) + (titleBase.length > 28 ? "..." : "");
    renderHistory();
  }

  sess.messages.push({ role: "user", content: userPrompt, fileName: file ? file.name : null });
  clearAttachedFile();
  renderMessages();

  const feed = $("chatFeed");
  const thinkingGroup = document.createElement("div");
  thinkingGroup.className = "msg-group assistant";
  thinkingGroup.id = "typingNode";
  const thought = createThoughtLineElement({
    label: appState.thinkingMode ? "Deep thinking…" : "Thinking…",
    doneLabel: "Thought for",
    steps: appState.thinkingMode ? ["Parsing context & attachments", "Reasoning step-by-step", "Composing response"] : [],
    working: true,
    showTimer: true
  });
  thinkingGroup.appendChild(thought.element);
  feed.appendChild(thinkingGroup);
  $("stageScroll").scrollTop = $("stageScroll").scrollHeight;

  try {
    const base = $("tunnelUrl").value.trim().replace(/\/+$/, "");
    const apiMessages = sess.messages.map((m, i) => ({
      role: m.role,
      content: i === sess.messages.length - 1 && m.role === "user" ? payloadContent : m.content
    }));

    const bodyPayload = {
      app_name: $("personaSelect").value,
      model: meta.model?.key || "qwen3-1.7b",
      effort: meta.effort || "High",
      thinking: appState.thinkingMode,
      max_new_tokens: 512,
      messages: apiMessages
    };

    if (file && file.kind === "image") {
      bodyPayload.image_base64 = file.dataUrl;
      bodyPayload.image_name = file.name;
    }

    const res = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload)
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    thought.settle(Number(data.latency_sec) || undefined);

    sess.messages.push({ role: "assistant", content: data.reply, meta: `${data.latency_sec}s` });
    await persistSession(sess);
  } catch (err) {
    thought.settle();
    sess.messages.push({
      role: "assistant",
      content: `Connection interrupted (${err.message}). Check your Colab tunnel URL in the sidebar.`
    });
  } finally {
    const tNode = $("typingNode");
    if (tNode) tNode.remove();
    appState.isGenerating = false;
    promptBarApi?.setBusy(false);
    renderMessages();
  }
}

function bindEvents() {
  $("menuToggleBtn").onclick = () => {
    if ($("sidebar").classList.contains("open")) closeDrawer();
    else openDrawer();
  };
  $("closeDrawerBtn").onclick = closeDrawer;
  $("drawerBackdrop").onclick = closeDrawer;
  $("newChatBtn").onclick = createNewSession;

  $("fileInput").onchange = e => handleFileSelected(e.target.files?.[0]);
  $("removeFileBtn").onclick = clearAttachedFile;

  $("tunnelUrl").onchange = e => {
    localStorage.setItem(URL_KEY, e.target.value.trim());
    checkBackendHealth();
  };
  $("personaSelect").onchange = e => {
    const s = getActiveSession();
    if (s) { s.persona = e.target.value; persistSession(s); }
  };

  document.querySelectorAll(".suggestion-pill").forEach(pill => {
    pill.onclick = () => sendMessage(pill.dataset.prompt);
  });

  $("thinkingToggleBtn").onclick = () => {
    appState.thinkingMode = !appState.thinkingMode;
    $("thinkingToggleBtn").classList.toggle("active", appState.thinkingMode);
    $("thinkingToggleBtn").setAttribute("aria-pressed", String(appState.thinkingMode));
    $("statusText").textContent = appState.thinkingMode ? "Thinking" : "Online";
  };

  $("authActionBtn").onclick = () => {
    if (appState.user && auth) signOut(auth);
    else $("authModal").classList.add("open");
  };
  $("closeAuthModal").onclick = () => $("authModal").classList.remove("open");

  $("loginBtn").onclick = async () => {
    if (!auth) return ($("authError").textContent = "Add your Firebase config first.");
    try { await signInWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
    catch (err) { $("authError").textContent = err.message; }
  };
  $("signupBtn").onclick = async () => {
    if (!auth) return ($("authError").textContent = "Add your Firebase config first.");
    try { await createUserWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
    catch (err) { $("authError").textContent = err.message; }
  };
}

function init() {
  localStorage.setItem(URL_KEY, $("tunnelUrl").value.trim());
  closeDrawer();

  mountGlowCursor($("glowCursorMount"), {
    color: "#38bdf8",
    secondaryColor: "#818cf8",
    intensity: 1.35,
    trailWidth: 3.5,
    linger: 1.5,
    glow: 1.25,
    hotspot: 0.85,
    followSpeed: 0.65,
    grain: 0,
    clickBurst: true,
    quality: "high"
  });

  mountElectricLogo($("electricLogoMount"), {
    src: "./logo.png",
    color: "#ecc7ff",
    glowColor: "#558fe7",
    scale: 0.7,
    strands: 4,
    bend: 0.6,
    crackle: 1.5,
    arcs: 1,
    speed: 2.5,
    interactive: true
  });

  strandsApi = mountStrands($("voiceStrandsMount"), {
    colors: ["#d95b56", "#ba5046", "#ffa24c", "#ffe0b3", "#93f1ff", "#3569fa", "#193d9b"],
    count: 3,
    speed: 1.1,
    amplitude: 1.05,
    glow: 1.1,
    listening: false,
    intro: true
  });

  promptBarApi = mountPromptBar($("promptBarMount"), {
    onSend: (text, meta) => sendMessage(text, meta),
    onStop: () => {
      appState.isGenerating = false;
      promptBarApi?.setBusy(false);
      const tNode = $("typingNode");
      if (tNode) tNode.remove();
    },
    onAttach: () => $("fileInput").click(),
    onDictate: active => toggleDictation(active),
    onEffortChange: level => {
      appState.thinkingMode = level === "High" || level === "Extra" || level === "Max";
      $("thinkingToggleBtn").classList.toggle("active", appState.thinkingMode);
      $("thinkingToggleBtn").setAttribute("aria-pressed", String(appState.thinkingMode));
    }
  });

  bindEvents();
  checkBackendHealth();

  if (auth) {
    onAuthStateChanged(auth, user => {
      appState.user = user;
      if (user) {
        $("userEmailDisplay").textContent = user.email;
        $("syncStatusDisplay").textContent = "Cloud Synced";
        $("syncStatusDisplay").classList.remove("offline");
        $("authActionBtn").textContent = "Logout";
        $("authModal").classList.remove("open");
        listenToFirestore(user.uid);
      } else {
        if (unsubCloud) unsubCloud();
        $("userEmailDisplay").textContent = "Guest Mode";
        $("syncStatusDisplay").textContent = "Local Storage";
        $("syncStatusDisplay").classList.add("offline");
        $("authActionBtn").textContent = "Sync";
        loadLocal();
      }
    });
  } else {
    loadLocal();
  }
}

init();