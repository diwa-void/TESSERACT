/* ============================================================
   CONFIGURATION & HELPERS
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
let fbMod = null;

const STORAGE_KEY = "tesseract_ui_v3_sessions";
const URL_KEY = "tesseract_ui_v3_tunnel";
const MAX_FILE_CHARS = 12000;
const IMAGE_EXTS = /\.(png|jpe?g|webp)$/i;
const PDF_EXT = /\.pdf$/i;

const clampNum = (val, min, max) => Math.min(max, Math.max(min, val));
const $ = id => document.getElementById(id);

function showNotice(message) {
  if (!message) return;
  const statusEl = $("statusText");
  if (statusEl) {
    const prev = statusEl.textContent;
    statusEl.textContent = message;
    clearTimeout(showNotice._timer);
    showNotice._timer = setTimeout(() => {
      if ($("statusText") && $("statusText").textContent === message) {
        $("statusText").textContent = prev;
      }
    }, 3200);
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatText(raw) {
  let safe = escapeHtml(String(raw ?? ""));
  const codeBlocks = [];

  safe = safe.replace(/```([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(code.replace(/^\n+|\n+$/g, ""));
    return `@@CODEBLOCK_${idx}@@`;
  });

  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
  safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\n/g, "<br>");

  safe = safe.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idxStr) => {
    const idx = Number(idxStr);
    const codeContent = codeBlocks[idx] ?? "";
    return `
      <div class="code-block-wrap" data-code-idx="${idx}">
        <button type="button" class="btn-copy-code" data-copy-btn>Copy</button>
        <pre><code>${codeContent}</code></pre>
      </div>
    `;
  });

  return { html: safe, rawCodeBlocks: codeBlocks };
}

function attachCopyHandlers(container, rawCodeBlocks = []) {
  container.querySelectorAll("[data-copy-btn]").forEach(btn => {
    btn.addEventListener("click", async e => {
      e.stopPropagation();
      const wrap = btn.closest(".code-block-wrap");
      const idx = Number(wrap?.dataset.codeIdx ?? -1);
      const unescapedText = (rawCodeBlocks[idx] ?? wrap?.querySelector("code")?.textContent ?? "")
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, ">")
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&");

      try {
        await navigator.clipboard.writeText(unescapedText);
        btn.textContent = "Copied!";
        btn.classList.add("copied");
        setTimeout(() => {
          btn.textContent = "Copy";
          btn.classList.remove("copied");
        }, 1600);
      } catch {
        btn.textContent = "Failed";
        setTimeout(() => {
          btn.textContent = "Copy";
        }, 1400);
      }
    });
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function safeCreateShader(gl, type, source) {
  if (!gl || (type !== gl.VERTEX_SHADER && type !== gl.FRAGMENT_SHADER)) return null;
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return sh;
  gl.deleteShader(sh);
  return null;
}

const appState = {
  user: null,
  sessions: [],
  currentId: null,
  isGenerating: false,
  thinkingMode: false,
  attachedFile: null,
  voiceActive: false,
  deployedTunnelUrl: ""
};

let promptBarApi = null;
let strandsApi = null;
let recognitionInstance = null;
let activeAbortController = null;

/* ============================================================
   1. GLOW CURSOR BACKGROUND (WEBGL2 + 2D FALLBACK)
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

function mountGlowCursor2DFallback(container, canvas) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  const trail = [];
  let raf = 0;

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(container.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(container.clientHeight * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const addPoint = (x, y, burst = false) => {
    const now = performance.now();
    trail.push({ x, y, born: now, radius: burst ? 95 : 55 });
    if (trail.length > 48) trail.shift();
    if (!raf) raf = requestAnimationFrame(render);
  };

  function render(now) {
    raf = 0;
    ctx.clearRect(0, 0, container.clientWidth, container.clientHeight);
    for (let i = trail.length - 1; i >= 0; i--) {
      const p = trail[i];
      const age = (now - p.born) / 1000;
      if (age > 1.2) {
        trail.splice(i, 1);
        continue;
      }
      const alpha = (1 - age / 1.2) * 0.45;
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.radius * (1 + age * 0.5));
      g.addColorStop(0, `rgba(56, 189, 248, ${alpha})`);
      g.addColorStop(0.5, `rgba(129, 140, 248, ${alpha * 0.45})`);
      g.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius * (1 + age * 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    if (trail.length) raf = requestAnimationFrame(render);
  }

  const onMove = e => addPoint(e.clientX, e.clientY, false);
  const onDown = e => addPoint(e.clientX, e.clientY, true);
  const onTouch = e => {
    if (e.touches?.length) addPoint(e.touches[0].clientX, e.touches[0].clientY, e.type === "touchstart");
  };

  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", onMove, { passive: true });
  window.addEventListener("pointerdown", onDown, { passive: true });
  window.addEventListener("touchmove", onTouch, { passive: true });
  window.addEventListener("touchstart", onTouch, { passive: true });
  resize();

  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", resize);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerdown", onDown);
    window.removeEventListener("touchmove", onTouch);
    window.removeEventListener("touchstart", onTouch);
    canvas.remove();
  };
}

function mountGlowCursor(container, opts = {}) {
  if (!container) return () => {};
  const canvas = document.createElement("canvas");
  canvas.className = "glow-cursor__canvas";
  canvas.style.mixBlendMode = opts.blendMode ?? "screen";
  canvas.setAttribute("aria-hidden", "true");
  container.appendChild(canvas);

  let fallbackCleanup = null;
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false
  });
  if (!gl || !gl.getExtension("EXT_color_buffer_float")) {
    return mountGlowCursor2DFallback(container, canvas);
  }

  const onContextLost = e => {
    e.preventDefault();
    cancelAnimationFrame(rafId);
    lastNow = 0;
    if (!fallbackCleanup) {
      fallbackCleanup = mountGlowCursor2DFallback(container, canvas);
    }
  };
  canvas.addEventListener("webglcontextlost", onContextLost, false);

  const vs = safeCreateShader(gl, gl.VERTEX_SHADER, GC_VERTEX);
  if (!vs) return mountGlowCursor2DFallback(container, canvas);

  const buildPass = fragSrc => {
    const fs = safeCreateShader(gl, gl.FRAGMENT_SHADER, fragSrc);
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
  if (Object.values(passes).some(p => !p)) {
    return mountGlowCursor2DFallback(container, canvas);
  }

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
    intensity: Math.max(0, opts.intensity ?? 1.5),
    trailWidth: clampNum(opts.trailWidth ?? 5, 0.5, 40),
    linger: clampNum(opts.linger ?? 1.6, 0.1, 10),
    glow: Math.max(0, opts.glow ?? 1.4),
    hotspot: Math.max(0, opts.hotspot ?? 0.95),
    followSpeed: clampNum(opts.followSpeed ?? 0.78, 0, 1),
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

  const getRadius = () => Math.max(settings.trailWidth * 0.7, (sim.height / sim.targets.dye.read.height) * 1.2);

  const emitTrail = (dt, now) => {
    const { emitter, pointer } = sim;
    const { velocity, dye } = sim.targets;
    emitter.px = emitter.x;
    emitter.py = emitter.y;
    if (reduce || settings.followSpeed >= 1) {
      emitter.x = pointer.x;
      emitter.y = pointer.y;
    } else {
      const omega = 14 + settings.followSpeed * 55;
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
      splatStroke(velocity, emitter.px, emitter.py, emitter.x, emitter.y, radius * 4.2 + 20, [vg[0], vg[1], 0], 3, 0.55);
    }
    splatStroke(dye, emitter.px, emitter.py, emitter.x, emitter.y, radius, [6.5, 6.5, 0.85], 2, 1, radius * 5.8 + 8);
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
      const reach = 22 + Math.random() * 16;
      const ax = x + cx * 3;
      const ay = y + cy * 3;
      const bx = x + cx * reach;
      const by = y + cy * reach;
      if (!reduce) {
        const vg = toVelGrid(Math.cos(ang + 0.6) * 800, Math.sin(ang + 0.6) * 800);
        splatStroke(velocity, ax, ay, bx, by, 20, [vg[0], vg[1], 0], 1, 0.9);
      }
      splatStroke(dye, ax, ay, bx, by, radius * 1.15, [2.6, 2.6, 0.35], 0, 1, radius * 5.5 + 8);
    }
    splatStroke(dye, x, y, x + 0.01, y, radius * 2.4, [2.0, 2.0, 0.45], 0, 1, radius * 7.5 + 10);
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
    if (!rafId && alive && visible && !document.hidden && !fallbackCleanup) {
      rafId = requestAnimationFrame(frame);
    }
  };

  function frame(now) {
    rafId = 0;
    if (resizePending) {
      resizePending = false;
      applyResize();
    }
    if (!alive || !visible || document.hidden || fallbackCleanup) return;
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

  const updateTouchPosition = (clientX, clientY, isBurst = false) => {
    if (fallbackCleanup) return;
    const r = container.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top;
    if (x < 0 || y < 0 || x > r.width || y > r.height) return;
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
    if (isBurst && settings.clickBurst && settings.enabled) {
      sim.bursts.push([x, y]);
    }
    wake();
  };

  const onPointerMove = e => {
    if (!settings.enabled) return;
    updateTouchPosition(e.clientX, e.clientY, false);
  };

  const onPointerDown = e => {
    if (!settings.enabled) return;
    updateTouchPosition(e.clientX, e.clientY, true);
  };

  const onTouchMove = e => {
    if (!settings.enabled || !e.touches?.length) return;
    const t = e.touches[0];
    updateTouchPosition(t.clientX, t.clientY, false);
  };

  const onTouchStart = e => {
    if (!settings.enabled || !e.touches?.length) return;
    const t = e.touches[0];
    updateTouchPosition(t.clientX, t.clientY, true);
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
  window.addEventListener("touchmove", onTouchMove, { passive: true });
  window.addEventListener("touchstart", onTouchStart, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);

  applyResize();
  blankCanvas();

  return () => {
    alive = false;
    cancelAnimationFrame(rafId);
    ro.disconnect();
    io.disconnect();
    canvas.removeEventListener("webglcontextlost", onContextLost);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("touchmove", onTouchMove);
    window.removeEventListener("touchstart", onTouchStart);
    document.removeEventListener("visibilitychange", onVisibility);
    if (fallbackCleanup) {
      fallbackCleanup();
    } else {
      release();
      Object.values(passes).forEach(p => gl.deleteProgram(p.program));
      gl.deleteShader(vs);
      gl.deleteBuffer(vbo);
      gl.deleteVertexArray(vao);
      canvas.remove();
    }
  };
}

/* ============================================================
   2. METALLIC PAINT HERO LOGO (FIXED SMOOTHSTEP & AUTO-KEY)
   ============================================================ */
const MP_WORKING_SIZE = 512;
const MP_MAX_SIDE = 2048;
const MP_MAX_PIXELS = 2560 * 1600 * 2;
const MP_STRIP_PIXELS = 1 << 18;
const MP_RELAX_BUDGET = 1 << 21;

const MP_VERTEX = `#version 300 es
layout(location = 0) in vec2 a_position;
uniform vec2 u_resolution;
uniform float u_imageAspect;
uniform float u_scale;
uniform float u_rotation;
out vec2 v_imageUV;

void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  vec2 uv = a_position * 0.5;
  float r = u_rotation * 3.14159265358979323846 / 180.0;
  mat2 turn = mat2(cos(r), sin(r), -sin(r), cos(r));
  vec2 imageBox;
  imageBox.x = min(u_resolution.x / u_imageAspect, u_resolution.y) * u_imageAspect;
  imageBox.y = imageBox.x / u_imageAspect;
  v_imageUV = uv * (u_resolution / imageBox) / u_scale;
  v_imageUV.x *= u_imageAspect;
  v_imageUV = turn * v_imageUV;
  v_imageUV.x /= u_imageAspect;
  v_imageUV += 0.5;
  v_imageUV.y = 1.0 - v_imageUV.y;
}`;

const MP_FRAGMENT = `#version 300 es
precision highp float;

uniform sampler2D u_image;
uniform vec2 u_resolution;
uniform float u_time;
uniform vec4 u_colorBack;
uniform vec4 u_colorTint;
uniform float u_softness;
uniform float u_repetition;
uniform float u_shiftRed;
uniform float u_shiftBlue;
uniform float u_distortion;
uniform float u_contour;
uniform float u_angle;
uniform vec2 u_tilt;
uniform float u_reveal;
uniform float u_light;

in vec2 v_imageUV;
out vec4 fragColor;

#define PI 3.14159265358979323846

vec2 rotate2D(vec2 uv, float th) {
  return mat2(cos(th), sin(th), -sin(th), cos(th)) * uv;
}

vec3 permute3(vec3 x) { return mod(((x * 34.0) + 1.0) * x, 289.0); }

float snoise2(vec2 v) {
  const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod(i, 289.0);
  vec3 p = permute3(permute3(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

float getColorChanges(float c1, float c2, float stripe, vec3 w, float blur, float bump, float tint) {
  float ch = mix(c2, c1, smoothstep(0.0, 2.0 * blur, stripe));
  float border = w[0];
  ch = mix(ch, c2, smoothstep(border, border + 2.0 * blur, stripe));
  bump = smoothstep(0.2, 0.8, bump);
  border = w[0] + 0.4 * (1.0 - bump) * w[1];
  ch = mix(ch, c1, smoothstep(border, border + 2.0 * blur, stripe));
  border = w[0] + 0.5 * (1.0 - bump) * w[1];
  ch = mix(ch, c2, smoothstep(border, border + 2.0 * blur, stripe));
  border = w[0] + w[1];
  ch = mix(ch, c1, smoothstep(border, border + 2.0 * blur, stripe));
  float gradientT = (stripe - w[0] - w[1]) / w[2];
  float gradient = mix(c1, c2, smoothstep(0.0, 1.0, gradientT));
  ch = mix(ch, gradient, smoothstep(border, border + 0.5 * blur, stripe));
  ch = mix(ch, 1.0 - min(1.0, (1.0 - ch) / max(tint, 0.0001)), u_colorTint.a);
  return ch;
}

float getImgFrame(vec2 uv, float th) {
  float frame = 1.0;
  frame *= smoothstep(0.0, th, uv.y);
  frame *= 1.0 - smoothstep(1.0 - th, 1.0, uv.y);
  frame *= smoothstep(0.0, th, uv.x);
  frame *= 1.0 - smoothstep(1.0 - th, 1.0, uv.x);
  return frame;
}

float blurEdge3x3(sampler2D tex, vec2 uv, vec2 dudx, vec2 dudy, float radius, float centerSample) {
  vec2 texel = 1.0 / vec2(textureSize(tex, 0));
  vec2 r = radius * texel;
  float sum = 4.0 * centerSample;
  sum += 2.0 * textureGrad(tex, uv + vec2(0.0, -r.y), dudx, dudy).r;
  sum += 2.0 * textureGrad(tex, uv + vec2(0.0, r.y), dudx, dudy).r;
  sum += 2.0 * textureGrad(tex, uv + vec2(-r.x, 0.0), dudx, dudy).r;
  sum += 2.0 * textureGrad(tex, uv + vec2(r.x, 0.0), dudx, dudy).r;
  sum += textureGrad(tex, uv + vec2(-r.x, -r.y), dudx, dudy).r;
  sum += textureGrad(tex, uv + vec2(r.x, -r.y), dudx, dudy).r;
  sum += textureGrad(tex, uv + vec2(-r.x, r.y), dudx, dudy).r;
  sum += textureGrad(tex, uv + vec2(r.x, r.y), dudx, dudy).r;
  return sum / 16.0;
}

void main() {
  const float firstFrameOffset = 2.8;
  float t = 0.3 * (u_time + firstFrameOffset);

  vec2 uv = v_imageUV;
  vec2 dudx = dFdx(v_imageUV);
  vec2 dudy = dFdy(v_imageUV);
  vec4 img = textureGrad(u_image, uv, dudx, dudy);

  float cycleWidth = u_repetition;

  vec2 rotatedUV = uv - vec2(0.5);
  float angle = (-u_angle + 70.0) * PI / 180.0;
  float cosA = cos(angle);
  float sinA = sin(angle);
  rotatedUV = vec2(rotatedUV.x * cosA - rotatedUV.y * sinA, rotatedUV.x * sinA + rotatedUV.y * cosA) + vec2(0.5);

  float edge = blurEdge3x3(u_image, uv, dudx, dudy, 6.0, img.r);
  edge = pow(edge, 1.6);
  edge *= smoothstep(0.0, 0.4, u_contour);

  float opacity = img.g * getImgFrame(v_imageUV, 0.002);
  float depth = img.r;

  float diagBLtoTR = rotatedUV.x - rotatedUV.y;
  float diagTLtoBR = rotatedUV.x + rotatedUV.y;

  vec3 color1 = mix(vec3(0.98, 0.98, 1.0), vec3(0.9, 0.9, 0.93), u_light);
  vec3 color2 = vec3(0.1, 0.1, 0.1 + 0.1 * smoothstep(0.7, 1.3, diagTLtoBR));

  vec2 gradUV = uv - 0.5 - u_tilt * vec2(0.18, -0.12);
  float dist = length(gradUV + vec2(0.0, 0.2 * diagBLtoTR));
  gradUV = rotate2D(gradUV, (0.25 - 0.2 * diagBLtoTR) * PI);
  float direction = gradUV.x;

  float bump = pow(1.8 * dist, 1.2);
  bump = 1.0 - bump;
  bump *= pow(max(uv.y, 0.0001), 0.3);

  float thinStrip1 = 0.12 / cycleWidth * (1.0 - 0.4 * bump);
  float thinStrip2 = 0.07 / cycleWidth * (1.0 + 0.4 * bump);
  float wideStrip = 1.0 - thinStrip1 - thinStrip2;

  float noise = snoise2(uv - t);
  edge += (1.0 - edge) * u_distortion * noise;

  direction += diagBLtoTR;
  direction -= 2.0 * noise * diagBLtoTR * (smoothstep(0.0, 1.0, edge) * (1.0 - smoothstep(0.0, 1.0, edge)));
  direction *= mix(1.0, 1.0 - edge, smoothstep(0.5, 1.0, u_contour));
  direction -= 1.7 * edge * smoothstep(0.5, 1.0, u_contour);
  direction += 0.2 * pow(u_contour, 4.0) * (1.0 - smoothstep(0.0, 1.0, edge));

  bump *= clamp(pow(max(uv.y, 0.0001), 0.1), 0.3, 1.0);
  direction *= 0.1 + (1.1 - edge) * bump;
  direction *= 0.4 + 0.6 * (1.0 - smoothstep(0.5, 1.0, edge));
  direction += 0.18 * (smoothstep(0.1, 0.2, uv.y) * (1.0 - smoothstep(0.2, 0.4, uv.y)));
  direction += 0.03 * (smoothstep(0.1, 0.2, 1.0 - uv.y) * (1.0 - smoothstep(0.2, 0.4, 1.0 - uv.y)));
  direction *= 0.5 + 0.5 * pow(uv.y, 2.0);
  direction *= cycleWidth;
  direction -= t + dot(u_tilt, vec2(0.35, 0.2));

  float colorDispersion = clamp(1.0 - bump, 0.0, 1.0);
  float dispersionRed = colorDispersion;
  dispersionRed += 0.03 * bump * noise;
  dispersionRed += 5.0 * (smoothstep(-0.1, 0.2, uv.y) * (1.0 - smoothstep(0.1, 0.5, uv.y))) * (smoothstep(0.4, 0.6, bump) * (1.0 - smoothstep(0.4, 1.0, bump)));
  dispersionRed -= diagBLtoTR;

  float dispersionBlue = colorDispersion * 1.3;
  dispersionBlue += (smoothstep(0.0, 0.4, uv.y) * (1.0 - smoothstep(0.1, 0.8, uv.y))) * (smoothstep(0.4, 0.6, bump) * (1.0 - smoothstep(0.4, 0.8, bump)));
  dispersionBlue -= 0.2 * edge;

  dispersionRed *= u_shiftRed / 20.0;
  dispersionBlue *= u_shiftBlue / 20.0;

  float softness = 0.05 * u_softness;
  float blur = softness + 0.5 * smoothstep(1.0, 10.0, u_repetition) * smoothstep(0.0, 1.0, edge);
  float smallCanvas = 1.0 - smoothstep(100.0, 500.0, min(u_resolution.x, u_resolution.y));
  blur += smallCanvas * smoothstep(0.0, 1.0, edge);
  float rExtraBlur = softness * (0.05 + 0.1 * (u_shiftRed / 20.0) * bump);
  float gExtraBlur = softness * 0.05 / max(0.001, abs(1.0 - diagBLtoTR));

  vec3 w = vec3(thinStrip1 * cycleWidth, thinStrip2 * cycleWidth, wideStrip);
  w[1] -= 0.02 * smoothstep(0.0, 1.0, edge + bump);
  float stripeR = fract(direction + dispersionRed);
  float r = getColorChanges(color1.r, color2.r, stripeR, w, blur + fwidth(stripeR) + rExtraBlur, bump, u_colorTint.r);
  float stripeG = fract(direction);
  float g = getColorChanges(color1.g, color2.g, stripeG, w, blur + fwidth(stripeG) + gExtraBlur, bump, u_colorTint.g);
  float stripeB = fract(direction - dispersionBlue);
  float b = getColorChanges(color1.b, color2.b, stripeB, w, blur + fwidth(stripeB), bump, u_colorTint.b);

  vec3 sheen = mix(vec3(1.0), u_colorTint.rgb, 0.45 * u_colorTint.a);
  r *= sheen.r;
  g *= sheen.g;
  b *= sheen.b;

  float rim = smoothstep(0.78, 1.0, depth) * u_light;
  r *= 1.0 - rim * 0.62;
  g *= 1.0 - rim * 0.62;
  b *= 1.0 - rim * 0.58;

  float pour = u_reveal * 1.25 - 0.1;
  opacity *= smoothstep(1.0 - pour, 1.15 - pour, depth) * smoothstep(0.0, 0.25, u_reveal);

  vec3 color = vec3(r, g, b) * opacity;
  vec3 back = u_colorBack.rgb * u_colorBack.a;
  color += back * (1.0 - opacity);
  opacity += u_colorBack.a * (1.0 - opacity);
  color += 1.0 / 256.0 * (fract(sin(dot(0.014 * gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453123) - 0.5);
  fragColor = vec4(color, opacity);
}`;

const mpParseColor = (() => {
  let ctx = null;
  return (value, fallback) => {
    if (typeof document === "undefined") return fallback;
    ctx ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!ctx) return fallback;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = String(value);
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
  };
})();

function createFallbackHypercubeCanvas() {
  const cnv = document.createElement("canvas");
  cnv.width = 512;
  cnv.height = 512;
  const ctx = cnv.getContext("2d");
  ctx.clearRect(0, 0, 512, 512);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 22;
  ctx.lineJoin = "round";
  ctx.strokeRect(104, 104, 304, 304);
  ctx.strokeRect(176, 176, 160, 160);
  ctx.beginPath();
  ctx.moveTo(104, 104); ctx.lineTo(176, 176);
  ctx.moveTo(408, 104); ctx.lineTo(336, 176);
  ctx.moveTo(104, 408); ctx.lineTo(176, 336);
  ctx.moveTo(408, 408); ctx.lineTo(336, 336);
  ctx.stroke();
  return cnv;
}

const mpLoadImage = src =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("MetallicPaint: failed to load image"));
    img.src = src;
  });

const mpDrawImageSource = async src => {
  try {
    const img = await mpLoadImage(src);
    let width = img.naturalWidth || img.width || MP_MAX_SIDE;
    let height = img.naturalHeight || img.height || MP_MAX_SIDE;
    const longest = Math.max(width, height);
    const fit = clampNum(1024 / longest, 1, MP_MAX_SIDE / longest);
    width = Math.max(1, Math.round(width * fit));
    height = Math.max(1, Math.round(height * fit));
    const cnv = document.createElement("canvas");
    cnv.width = width;
    cnv.height = height;
    const ctx = cnv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height);

    let transparentCount = 0;
    for (let i = 3; i < data.data.length; i += 4) {
      if (data.data[i] < 245) transparentCount++;
    }

    if (transparentCount < width * height * 0.02) {
      let br = 0, bg = 0, bb = 0, n = 0;
      const sample = idx => {
        br += data.data[idx * 4];
        bg += data.data[idx * 4 + 1];
        bb += data.data[idx * 4 + 2];
        n++;
      };
      for (let x = 0; x < width; x++) {
        sample(x);
        sample((height - 1) * width + x);
      }
      for (let y = 0; y < height; y++) {
        sample(y * width);
        sample(y * width + width - 1);
      }
      br /= n; bg /= n; bb /= n;
      for (let i = 0; i < data.data.length; i += 4) {
        const diff = Math.max(
          Math.abs(data.data[i] - br),
          Math.abs(data.data[i + 1] - bg),
          Math.abs(data.data[i + 2] - bb)
        );
        data.data[i + 3] = Math.round(clampNum((diff - 22) / 48, 0, 1) * 255);
      }
      ctx.putImageData(data, 0, 0);
    }
    return cnv;
  } catch {
    return createFallbackHypercubeCanvas();
  }
};

const mpNextTask = () =>
  new Promise(resolve => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });

const mpPreparePoisson = (mask, width, height) => {
  const interior = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!mask[i]) continue;
      const boundary =
        x === 0 || y === 0 || x === width - 1 || y === height - 1 ||
        !mask[i - 1] || !mask[i + 1] || !mask[i - width] || !mask[i + width] ||
        !mask[i - width - 1] || !mask[i - width + 1] || !mask[i + width - 1] || !mask[i + width + 1];
      if (!boundary) interior.push(i);
    }
  }
  const field = new Float32Array(width * height);
  const red = [];
  const black = [];
  interior.forEach(i => (((i % width) + Math.floor(i / width)) % 2 === 0 ? red.push(i) : black.push(i)));
  const relax = list => {
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      const sum = field[i + 1] + field[i - 1] + field[i - width] + field[i + width];
      field[i] = 1.9 * ((0.01 + sum) / 4) - 0.9 * field[i];
    }
  };
  const peak = () => {
    let top = 0;
    interior.forEach(i => {
      if (field[i] > top) top = field[i];
    });
    return top || 1;
  };
  return { field, red, black, relax, peak };
};

const mpSolvePoisson = async (mask, width, height, live) => {
  const { field, red, black, relax, peak } = mpPreparePoisson(mask, width, height);
  await mpNextTask();
  if (!live()) return null;
  const batch = clampNum(Math.floor(MP_RELAX_BUDGET / Math.max(1, red.length + black.length)), 1, 8);
  for (let iteration = 0; iteration < 40; iteration++) {
    relax(red);
    relax(black);
    if (iteration % batch === batch - 1 && iteration < 39) {
      await mpNextTask();
      if (!live()) return null;
    }
  }
  return { field, peak: peak() };
};

const mpReadMask = (source, workW, workH) => {
  const small = document.createElement("canvas");
  small.width = workW;
  small.height = workH;
  const smallCtx = small.getContext("2d", { willReadFrequently: true });
  smallCtx.drawImage(source, 0, 0, workW, workH);
  const smallData = smallCtx.getImageData(0, 0, workW, workH).data;
  const mask = new Uint8Array(workW * workH);
  for (let i = 0; i < mask.length; i++) mask[i] = smallData[i * 4 + 3] > 20 ? 1 : 0;
  return { small, smallCtx, mask };
};

const mpDrawDepth = async ({ small, smallCtx, mask }, { field, peak }, workW, workH, width, height, live) => {
  const gradient = smallCtx.createImageData(workW, workH);
  for (let i = 0; i < mask.length; i++) {
    const p = i * 4;
    const value = mask[i] ? 255 * (1 - field[i] / peak) : 255;
    gradient.data[p] = value;
    gradient.data[p + 1] = value;
    gradient.data[p + 2] = value;
    gradient.data[p + 3] = mask[i] ? 255 : 0;
  }
  smallCtx.putImageData(gradient, 0, 0);

  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  const outCtx = out.getContext("2d", { willReadFrequently: true });
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = "high";
  if (width <= workW || height <= workH) {
    outCtx.drawImage(small, 0, 0, workW, workH, 0, 0, width, height);
    return outCtx.getImageData(0, 0, width, height);
  }
  const image = outCtx.createImageData(width, height);
  const rows = Math.max(1, Math.floor(MP_STRIP_PIXELS / width));
  for (let y = 0; y < height; y += rows) {
    const strip = Math.min(rows, height - y);
    outCtx.save();
    outCtx.beginPath();
    outCtx.rect(0, y, width, strip);
    outCtx.clip();
    outCtx.drawImage(small, 0, 0, workW, workH, 0, 0, width, height);
    outCtx.restore();
    image.data.set(outCtx.getImageData(0, y, width, strip).data, y * width * 4);
    if (y + strip < height) {
      await mpNextTask();
      if (!live()) return null;
    }
  }
  return image;
};

const mpPackChannels = async (result, source, width, height, live) => {
  const original = source.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height).data;
  const bounds = [width, height, -1, -1];
  const rows = Math.max(1, Math.floor(MP_STRIP_PIXELS / width));
  for (let y = 0, i = 0; y < height; y++) {
    if (y && y % rows === 0) {
      await mpNextTask();
      if (!live()) return null;
    }
    for (let x = 0; x < width; x++, i += 4) {
      const alpha = original[i + 3];
      if (alpha === 0) {
        result.data[i] = 255;
        result.data[i + 1] = 0;
      } else {
        result.data[i] = result.data[i + 3] === 0 ? 0 : result.data[i];
        result.data[i + 1] = alpha;
        if (x < bounds[0]) bounds[0] = x;
        if (x > bounds[2]) bounds[2] = x;
        if (y < bounds[1]) bounds[1] = y;
        bounds[3] = y;
      }
      result.data[i + 2] = 255;
      result.data[i + 3] = 255;
    }
  }
  return bounds;
};

const mpProcessShape = async (source, live) => {
  await mpNextTask();
  if (!live()) return null;
  const width = source.width;
  const height = source.height;
  const fit = MP_WORKING_SIZE / Math.min(width, height);
  const workW = Math.max(2, Math.round(width * fit));
  const workH = Math.max(2, Math.round(height * fit));
  const work = mpReadMask(source, workW, workH);
  await mpNextTask();
  if (!live()) return null;
  const solved = await mpSolvePoisson(work.mask, workW, workH, live);
  if (!solved) return null;
  await mpNextTask();
  if (!live()) return null;
  const image = await mpDrawDepth(work, solved, workW, workH, width, height, live);
  if (!image) return null;
  await mpNextTask();
  if (!live()) return null;
  const bounds = await mpPackChannels(image, source, width, height, live);
  if (!bounds) return null;
  return { image, bounds };
};

function mountMetallicPaint(container, opts = {}) {
  if (!container) return () => {};
  container.classList.add("metallic-paint");
  const canvas = document.createElement("canvas");
  canvas.className = "metallic-paint-canvas";
  container.appendChild(canvas);

  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false });
  if (!gl) {
    canvas.remove();
    return () => {};
  }

  const onContextLost = e => {
    e.preventDefault();
    mpState.alive = false;
    cancelAnimationFrame(mpState.raf);
  };
  canvas.addEventListener("webglcontextlost", onContextLost, false);

  const vs = safeCreateShader(gl, gl.VERTEX_SHADER, MP_VERTEX);
  const fs = safeCreateShader(gl, gl.FRAGMENT_SHADER, MP_FRAGMENT);
  const program = gl.createProgram();
  if (!vs || !fs || !program) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    if (program) gl.deleteProgram(program);
    canvas.remove();
    return () => {};
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    canvas.remove();
    return () => {};
  }

  gl.useProgram(program);
  const uniforms = {};
  const uCount = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < uCount; i++) {
    const info = gl.getActiveUniform(program, i);
    if (info) uniforms[info.name] = gl.getUniformLocation(program, info.name);
  }
  gl.uniform1i(uniforms.u_image, 0);

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 0, 255, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const settings = {
    imageSrc: opts.imageSrc ?? "./logo.png",
    tint: mpParseColor(opts.color ?? "#bae6fd", [0.73, 0.9, 0.99, 1]),
    back: mpParseColor(opts.backgroundColor ?? "transparent", [0, 0, 0, 0]),
    density: clampNum(opts.density ?? 2.2, 0.5, 12),
    softness: clampNum(opts.softness ?? 0.12, 0, 1),
    dispersion: clampNum(opts.dispersion ?? 0.35, -1, 1),
    distortion: clampNum(opts.distortion ?? 0.08, 0, 1),
    edgeBend: clampNum(opts.edgeBend ?? 0.65, 0, 1),
    angle: opts.angle ?? 70,
    speed: opts.speed ?? 1.2,
    scale: Math.max(0.05, opts.scale ?? 0.95),
    rotation: opts.rotation ?? 0,
    mouseTilt: clampNum(opts.mouseTilt ?? 0.65, 0, 1.5),
    lightMode: opts.lightMode ?? false,
    intro: opts.intro ?? true,
    paused: opts.paused ?? false,
    dpr: opts.dpr
  };

  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const mpState = {
    raf: 0,
    last: 0,
    time: 0,
    visible: true,
    pending: false,
    hasImage: false,
    imageAspect: 1,
    imageWidth: 1,
    imageHeight: 1,
    bounds: null,
    width: 0,
    height: 0,
    revealStart: -1,
    reveal: settings.intro && !reduce ? 0 : 1,
    tiltX: 0,
    tiltY: 0,
    velocityX: 0,
    velocityY: 0,
    targetX: 0,
    targetY: 0,
    alive: true
  };

  const resize = () => {
    const rect = container.getBoundingClientRect();
    let ratio = Math.min(settings.dpr ?? window.devicePixelRatio ?? 1, 2);
    const pixels = rect.width * rect.height * ratio * ratio;
    if (pixels > MP_MAX_PIXELS) ratio *= Math.sqrt(MP_MAX_PIXELS / pixels);
    const w = Math.max(1, Math.round(rect.width * ratio));
    const h = Math.max(1, Math.round(rect.height * ratio));
    if (w === mpState.width && h === mpState.height) return;
    mpState.width = w;
    mpState.height = h;
    canvas.width = w;
    canvas.height = h;
    gl.viewport(0, 0, w, h);
  };

  const draw = () => {
    if (mpState.pending || !mpState.hasImage) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    gl.useProgram(program);
    gl.uniform2f(uniforms.u_resolution, mpState.width, mpState.height);
    gl.uniform1f(uniforms.u_time, mpState.time);
    gl.uniform1f(uniforms.u_imageAspect, mpState.imageAspect);
    gl.uniform1f(uniforms.u_scale, settings.scale);
    gl.uniform1f(uniforms.u_rotation, settings.rotation);
    gl.uniform4f(uniforms.u_colorBack, settings.back[0], settings.back[1], settings.back[2], settings.back[3]);
    gl.uniform4f(uniforms.u_colorTint, settings.tint[0], settings.tint[1], settings.tint[2], settings.tint[3]);
    gl.uniform1f(uniforms.u_softness, settings.softness);
    gl.uniform1f(uniforms.u_repetition, settings.density);
    gl.uniform1f(uniforms.u_shiftRed, settings.dispersion);
    gl.uniform1f(uniforms.u_shiftBlue, settings.dispersion);
    gl.uniform1f(uniforms.u_distortion, settings.distortion);
    gl.uniform1f(uniforms.u_contour, settings.edgeBend);
    gl.uniform1f(uniforms.u_angle, settings.angle);
    gl.uniform2f(uniforms.u_tilt, mpState.tiltX, mpState.tiltY);
    gl.uniform1f(uniforms.u_reveal, mpState.reveal);
    gl.uniform1f(uniforms.u_light, settings.lightMode ? 1 : 0);

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindVertexArray(vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const wake = () => {
    if (!mpState.raf && mpState.alive && mpState.visible) {
      mpState.raf = requestAnimationFrame(frame);
    }
  };

  function frame(now) {
    mpState.raf = 0;
    if (!mpState.alive) return;
    const dt = mpState.last ? Math.min(0.05, (now - mpState.last) / 1000) : 1 / 60;
    mpState.last = now;
    const moving = !settings.paused && !reduce && settings.speed !== 0;
    if (moving) mpState.time += dt * settings.speed;

    let busy = moving;
    if (mpState.reveal < 1 && !mpState.pending) {
      if (mpState.revealStart < 0) mpState.revealStart = now;
      const progress = clampNum((now - mpState.revealStart) / 1600, 0, 1);
      mpState.reveal = 1 - (1 - progress) ** 3;
      if (moving) mpState.time += dt * 2.4 * (1 - progress) ** 2;
      busy = true;
    }

    const stiffness = 60;
    const damping = 14;
    const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      mpState.velocityX += (stiffness * (mpState.targetX * settings.mouseTilt - mpState.tiltX) - damping * mpState.velocityX) * h;
      mpState.velocityY += (stiffness * (mpState.targetY * settings.mouseTilt - mpState.tiltY) - damping * mpState.velocityY) * h;
      mpState.tiltX += mpState.velocityX * h;
      mpState.tiltY += mpState.velocityY * h;
    }
    if (
      Math.abs(mpState.targetX * settings.mouseTilt - mpState.tiltX) > 0.0005 ||
      Math.abs(mpState.targetY * settings.mouseTilt - mpState.tiltY) > 0.0005 ||
      Math.abs(mpState.velocityX) + Math.abs(mpState.velocityY) > 0.0005
    ) {
      busy = true;
    }

    draw();
    if (busy && mpState.visible) mpState.raf = requestAnimationFrame(frame);
    else mpState.last = 0;
  }

  const uploadShape = shape => {
    mpState.pending = false;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (shape && shape.bounds[2] >= shape.bounds[0]) {
      const data = shape.image;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      mpState.imageAspect = data.width / data.height;
      mpState.imageWidth = data.width;
      mpState.imageHeight = data.height;
      mpState.bounds = shape.bounds;
      mpState.hasImage = true;
    } else {
      mpState.hasImage = false;
    }
    draw();
    wake();
  };

  const updateTiltFromClient = (clientX, clientY) => {
    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    mpState.targetX = clampNum(((clientX - rect.left) / rect.width) * 2 - 1, -1.2, 1.2);
    mpState.targetY = clampNum(((clientY - rect.top) / rect.height) * 2 - 1, -1.2, 1.2);
    wake();
  };

  const onPointerMove = e => updateTiltFromClient(e.clientX, e.clientY);
  const onTouchMove = e => {
    if (e.touches?.length) updateTiltFromClient(e.touches[0].clientX, e.touches[0].clientY);
  };

  const ro = new ResizeObserver(() => {
    resize();
    draw();
    wake();
  });
  ro.observe(container);

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("touchmove", onTouchMove, { passive: true });

  resize();
  draw();

  if (settings.imageSrc) {
    mpState.pending = true;
    mpDrawImageSource(settings.imageSrc)
      .then(cnv => (mpState.alive && cnv ? mpProcessShape(cnv, () => mpState.alive) : null))
      .then(async shape => {
        if (!mpState.alive) return;
        if (shape && shape.bounds[2] >= shape.bounds[0]) {
          uploadShape(shape);
        } else {
          const fallback = await mpProcessShape(createFallbackHypercubeCanvas(), () => mpState.alive);
          if (mpState.alive) uploadShape(fallback);
        }
      })
      .catch(async () => {
        if (!mpState.alive) return;
        const fallback = await mpProcessShape(createFallbackHypercubeCanvas(), () => mpState.alive);
        if (mpState.alive) uploadShape(fallback);
      });
  }

  return () => {
    mpState.alive = false;
    cancelAnimationFrame(mpState.raf);
    ro.disconnect();
    canvas.removeEventListener("webglcontextlost", onContextLost);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("touchmove", onTouchMove);
    gl.deleteTexture(texture);
    gl.deleteBuffer(vbo);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
    canvas.remove();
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
  if (!gl) {
    canvas.remove();
    return { setListening: () => {}, destroy: () => {} };
  }
  container.appendChild(canvas);

  const vs = safeCreateShader(gl, gl.VERTEX_SHADER, ST_VERT);
  const fs = safeCreateShader(gl, gl.FRAGMENT_SHADER, ST_FRAG);
  const prog = gl.createProgram();
  if (!vs || !fs || !prog) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    if (prog) gl.deleteProgram(prog);
    canvas.remove();
    return { setListening: () => {}, destroy: () => {} };
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.bindAttribLocation(prog, 0, "position");
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    canvas.remove();
    return { setListening: () => {}, destroy: () => {} };
  }

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(prog); gl.disable(gl.BLEND); gl.clearColor(0, 0, 0, 0);

  const loc = Object.fromEntries(
    ["uResolution", "uMotion", "uLevel", "uColors", "uCount", "uAmplitude", "uWaviness", "uThickness", "uGlow", "uTaper", "uSpread", "uHueShift", "uIntensity", "uSaturation", "uScale", "uIntro", "uOpacity", "uLean"]
      .map(k => [k, gl.getUniformLocation(prog, k)])
  );

  const hexToRgb = hex => {
    let h = String(hex || "").replace("#", "");
    if (h.length === 3) h = h.replace(/./g, c => c + c);
    const n = parseInt(h.slice(0, 6), 16);
    return Number.isNaN(n) ? [1, 1, 1] : [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  };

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
    destroy: () => { st.alive = false; cancelAnimationFrame(st.raf); ro.disconnect(); gl.deleteProgram(prog); gl.deleteBuffer(buf); gl.getExtension("WEBGL_lose_context")?.loseContext(); canvas.remove(); }
  };
}

/* ============================================================
   4. THOUGHTLINE CONTROLLER
   ============================================================ */
function createThoughtLineElement({ label = "Thinking…", doneLabel = "Thought for", steps = [], working = true, elapsedSec = 0, showTimer = true }) {
  const root = document.createElement("div");
  root.className = "thought-line";
  if (working) root.setAttribute("data-working", "");
  const hasTrace = steps.length > 0;
  let open = working;
  if (hasTrace && open) root.setAttribute("data-open", "");

  const head = document.createElement(hasTrace ? "button" : "div");
  head.className = "thought-line__head";
  if (hasTrace) {
    head.type = "button";
    head.setAttribute("data-toggle", "");
    head.setAttribute("aria-expanded", String(open));
  }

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
  timer.textContent = working ? "0.0s" : `${Number(elapsedSec || 0).toFixed(1)}s`;
  if (!working) timer.setAttribute("data-done", "");

  head.append(glyph, labelWrap);
  if (showTimer) head.appendChild(timer);

  if (hasTrace) {
    const chevron = document.createElement("span");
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
    if (open) traceEl.setAttribute("data-open", "");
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
  const interval = working
    ? setInterval(() => {
        const ds = Math.floor((performance.now() - startedAt) / 100);
        timer.textContent = ds < 600 ? `${(ds / 10).toFixed(1)}s` : `${Math.floor(ds / 600)}m ${((ds % 600) / 10).toFixed(1)}s`;
      }, 100)
    : null;

  return {
    element: root,
    getElapsed() {
      return Number(((performance.now() - startedAt) / 1000).toFixed(1));
    },
    settle(finalElapsedSec) {
      if (interval) clearInterval(interval);
      root.removeAttribute("data-working");
      workText.removeAttribute("data-active");
      doneText.setAttribute("data-active", "");
      timer.setAttribute("data-done", "");
      if (typeof finalElapsedSec === "number" && !Number.isNaN(finalElapsedSec)) {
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
  if (!mountEl) return null;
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
      const updateFromEvent = e => {
        const rect = track.getBoundingClientRect();
        const k = clampNum((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
        const nextIdx = Math.round(k * (PB_EFFORTS.length - 1));
        if (nextIdx !== effortIdx) {
          effortIdx = nextIdx;
          pbEffortLabel.textContent = PB_EFFORTS[effortIdx];
          syncMaxState();
          onEffortChange?.(PB_EFFORTS[effortIdx]);
          renderMenu("effort");
        }
      };
      track.addEventListener("pointerdown", e => {
        track.setPointerCapture?.(e.pointerId);
        updateFromEvent(e);
      });
      track.addEventListener("pointermove", e => {
        if (e.buttons & 1) updateFromEvent(e);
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
    if (busy) {
      onStop?.();
      return;
    }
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
    getCurrentMeta() {
      return { model: PB_MODELS[modelIdx], effort: PB_EFFORTS[effortIdx] };
    },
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
  if ($("fileInput")) $("fileInput").value = "";
  $("attachmentTray")?.classList.remove("open");
  if ($("attachmentThumb")) {
    $("attachmentThumb").src = "";
    $("attachmentThumb").classList.remove("visible");
  }
  if ($("attachmentDocIcon")) $("attachmentDocIcon").style.display = "block";
  if ($("attachmentName")) $("attachmentName").textContent = "";
  if ($("attachmentMeta")) $("attachmentMeta").textContent = "";
  promptBarApi?.setHasAttachment(false);
}

async function handleFileSelected(file) {
  if (!file) return;
  const isImage = file.type.startsWith("image/") || IMAGE_EXTS.test(file.name);
  const isPdf = file.type === "application/pdf" || PDF_EXT.test(file.name);
  const maxSize = isImage ? 6 * 1024 * 1024 : 4 * 1024 * 1024;
  if (file.size > maxSize) {
    showNotice(`File over ${formatBytes(maxSize)}`);
    if ($("fileInput")) $("fileInput").value = "";
    return;
  }

  try {
    if (isImage) {
      const dataUrl = await readAsDataUrl(file);
      appState.attachedFile = { name: file.name, size: file.size, kind: "image", dataUrl };
      if ($("attachmentThumb")) {
        $("attachmentThumb").src = dataUrl;
        $("attachmentThumb").classList.add("visible");
      }
      if ($("attachmentDocIcon")) $("attachmentDocIcon").style.display = "none";
      if ($("attachmentName")) $("attachmentName").textContent = file.name;
      if ($("attachmentMeta")) $("attachmentMeta").textContent = `${formatBytes(file.size)} • Image preview ready`;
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
      $("attachmentThumb")?.classList.remove("visible");
      if ($("attachmentDocIcon")) $("attachmentDocIcon").style.display = "block";
      if ($("attachmentName")) $("attachmentName").textContent = file.name;
      if ($("attachmentMeta")) {
        $("attachmentMeta").textContent = hasReadable
          ? `${formatBytes(file.size)} • PDF text sample`
          : `${formatBytes(file.size)} • PDF attached (no text layer)`;
      }
    } else {
      let content = await file.text();
      let truncated = false;
      if (content.length > MAX_FILE_CHARS) {
        content = content.slice(0, MAX_FILE_CHARS);
        truncated = true;
      }
      appState.attachedFile = { name: file.name, size: file.size, kind: "text", content, truncated };
      $("attachmentThumb")?.classList.remove("visible");
      if ($("attachmentDocIcon")) $("attachmentDocIcon").style.display = "block";
      if ($("attachmentName")) $("attachmentName").textContent = file.name;
      if ($("attachmentMeta")) {
        $("attachmentMeta").textContent = `${formatBytes(file.size)}${truncated ? " • trimmed to fit context" : ""}`;
      }
    }

    $("attachmentTray")?.classList.add("open");
    promptBarApi?.setHasAttachment(true);
  } catch {
    showNotice("Could not read file");
    clearAttachedFile();
  }
}

function setVoiceStrandsActive(active, label = "Voice active") {
  appState.voiceActive = !!active;
  $("voiceStrandsBar")?.classList.toggle("active", appState.voiceActive);
  if ($("voiceStrandsLabel")) $("voiceStrandsLabel").textContent = label;
  strandsApi?.setListening(appState.voiceActive);
  promptBarApi?.setDictationState(appState.voiceActive);
}

function toggleDictation(forceState) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showNotice("Voice dictation unsupported");
    promptBarApi?.setDictationState(false);
    return;
  }
  const shouldStart = typeof forceState === "boolean" ? forceState : !appState.voiceActive;
  if (!shouldStart) {
    try { recognitionInstance?.stop(); } catch {}
    setVoiceStrandsActive(false);
    return;
  }
  const rec = new SpeechRecognition();
  recognitionInstance = rec;
  rec.lang = "en-US";
  rec.onresult = event => {
    const transcript = event.results[0][0].transcript;
    promptBarApi?.appendText(transcript);
  };
  rec.onerror = () => setVoiceStrandsActive(false);
  rec.onend = () => setVoiceStrandsActive(false);
  try {
    setVoiceStrandsActive(true, "Listening…");
    rec.start();
  } catch {
    setVoiceStrandsActive(false);
    showNotice("Microphone unavailable");
  }
}

function getActiveSession() {
  return appState.sessions.find(s => s.id === appState.currentId);
}

function openDrawer() {
  $("sidebar")?.classList.add("open");
  $("drawerBackdrop")?.classList.add("open");
  $("menuToggleBtn")?.classList.remove("collapsed");
  $("menuToggleBtn")?.setAttribute("aria-expanded", "true");
}

function closeDrawer() {
  $("sidebar")?.classList.remove("open");
  $("drawerBackdrop")?.classList.remove("open");
  $("menuToggleBtn")?.classList.add("collapsed");
  $("menuToggleBtn")?.setAttribute("aria-expanded", "false");
}

function saveLocalSessions() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.sessions));
  } catch {
    // Trim oldest non-active sessions if storage quota is exceeded
    while (appState.sessions.length > 1) {
      const idx = appState.sessions.findIndex(s => s.id !== appState.currentId);
      if (idx === -1) break;
      appState.sessions.splice(idx, 1);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.sessions));
        return;
      } catch {}
    }
  }
}

async function persistSession(session) {
  session.updatedAt = Date.now();
  saveLocalSessions();
  if (appState.user && db && fbMod) {
    await fbMod.setDoc(fbMod.doc(db, "users", appState.user.uid, "threads", session.id), session);
  }
}

async function removeSession(id, e) {
  e.stopPropagation();
  appState.sessions = appState.sessions.filter(s => s.id !== id);
  saveLocalSessions();
  if (appState.user && db && fbMod) {
    await fbMod.deleteDoc(fbMod.doc(db, "users", appState.user.uid, "threads", id));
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
  const newSess = {
    id: "thread_" + Date.now(),
    title: "New Chat",
    persona: $("personaSelect")?.value || "default",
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
  if (!db || !fbMod) return;
  const q = fbMod.query(fbMod.collection(db, "users", uid, "threads"), fbMod.orderBy("updatedAt", "desc"));
  unsubCloud = fbMod.onSnapshot(q, snapshot => {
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

async function initFirebaseSafely() {
  if (!hasFirebase) {
    loadLocal();
    return;
  }
  try {
    const [appSdk, authSdk, fsSdk] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js"),
      import("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js")
    ]);
    fbMod = { ...authSdk, ...fsSdk };
    const firebaseApp = appSdk.initializeApp(FIREBASE_CONFIG);
    auth = authSdk.getAuth(firebaseApp);
    db = fsSdk.getFirestore(firebaseApp);

    authSdk.onAuthStateChanged(auth, user => {
      appState.user = user;
      if (user) {
        if ($("userEmailDisplay")) $("userEmailDisplay").textContent = user.email;
        if ($("syncStatusDisplay")) {
          $("syncStatusDisplay").textContent = "Cloud Synced";
          $("syncStatusDisplay").classList.remove("offline");
        }
        if ($("authActionBtn")) $("authActionBtn").textContent = "Logout";
        $("authModal")?.classList.remove("open");
        listenToFirestore(user.uid);
      } else {
        if (unsubCloud) unsubCloud();
        if ($("userEmailDisplay")) $("userEmailDisplay").textContent = "Guest Mode";
        if ($("syncStatusDisplay")) {
          $("syncStatusDisplay").textContent = "Local Storage";
          $("syncStatusDisplay").classList.add("offline");
        }
        if ($("authActionBtn")) $("authActionBtn").textContent = "Sync";
        loadLocal();
      }
    });
  } catch (err) {
    console.warn("Firebase unavailable, using local storage:", err);
    loadLocal();
  }
}

function fetchWithTimeout(url, ms = 5000) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return fetch(url, { signal: AbortSignal.timeout(ms) });
  }
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(id));
}

async function checkBackendHealth(explicitUrl = "") {
  const base = (explicitUrl || appState.deployedTunnelUrl || $("tunnelUrl")?.value || "").trim().replace(/\/+$/, "");
  if (!base) {
    $("statusDot")?.classList.add("offline");
    if ($("statusText")) $("statusText").textContent = "Offline";
    return false;
  }
  try {
    const res = await fetchWithTimeout(`${base}/health`, 5000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    $("statusDot")?.classList.remove("offline");
    if ($("statusText")) $("statusText").textContent = appState.thinkingMode ? "Thinking" : "Online";
    return true;
  } catch (err) {
    $("statusDot")?.classList.add("offline");
    if ($("statusText")) {
      $("statusText").textContent = err?.name === "AbortError" ? "Timed out" : "Offline";
    }
    return false;
  }
}

async function deployTunnelSignal() {
  const inputEl = $("tunnelUrl");
  let rawUrl = (inputEl?.value || "").trim().replace(/\/+$/, "");
  if (!rawUrl) {
    inputEl?.focus();
    showNotice("Enter tunnel URL");
    return false;
  }
  if (!/^https?:\/\//i.test(rawUrl)) {
    rawUrl = `https://${rawUrl}`;
  }

  inputEl.value = rawUrl;
  localStorage.setItem(URL_KEY, rawUrl);
  appState.deployedTunnelUrl = rawUrl;

  window.dispatchEvent(
    new CustomEvent("tesseract:deploy-url", { detail: { url: rawUrl } })
  );

  return await checkBackendHealth(rawUrl);
}

function attachHoldButton(btnEl, { holdTime = 700, releaseTime = 200, resetAfter = 1200, onComplete } = {}) {
  if (!btnEl) return;
  const TAP_MS = 240;
  const HIT_PAD = 24;
  const EASE_OUT = t => 1 - Math.pow(1 - t, 3);

  let phase = "idle";
  let inputKind = null;
  let pointerId = null;
  let startTime = 0;
  let rect = null;
  let rafId = 0;
  let p = 0;
  let completeTimer = 0;
  let resetTimer = 0;

  const measure = () => {
    btnEl.style.setProperty("--hb-w", `${btnEl.offsetWidth}px`);
    btnEl.style.setProperty("--hb-h", `${btnEl.offsetHeight}px`);
  };
  measure();
  new ResizeObserver(measure).observe(btnEl);

  const setPhase = (next, kind = null) => {
    phase = next;
    inputKind = kind;
    btnEl.setAttribute("data-phase", next);
    if (kind) btnEl.setAttribute("data-input", kind);
    else btnEl.removeAttribute("data-input");
  };

  const clearTimers = () => {
    clearTimeout(completeTimer);
    clearTimeout(resetTimer);
  };

  const drive = (to, duration, ease, doneCb) => {
    cancelAnimationFrame(rafId);
    const from = p;
    const t0 = performance.now();
    const step = now => {
      const t = duration > 0 ? Math.min(1, (now - t0) / duration) : 1;
      p = from + (to - from) * ease(t);
      btnEl.style.setProperty("--hb-p", p.toFixed(4));
      if (t < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        rafId = 0;
        doneCb?.();
      }
    };
    rafId = requestAnimationFrame(step);
  };

  const finishHold = () => {
    if (phase !== "holding") return;
    clearTimers();
    setPhase("done", inputKind);
    drive(1, 80, EASE_OUT);
    onComplete?.();
    if (resetAfter > 0) {
      resetTimer = setTimeout(() => {
        setPhase("idle");
        drive(0, releaseTime, EASE_OUT);
      }, resetAfter);
    }
  };

  const begin = kind => {
    if (btnEl.disabled || phase !== "idle") return;
    startTime = performance.now();
    rect = btnEl.getBoundingClientRect();
    setPhase("holding", kind);
    drive(1, holdTime, t => t, finishHold);
    completeTimer = setTimeout(finishHold, holdTime + 80);
  };

  const cancelOrTap = ({ drifted = false } = {}) => {
    if (phase !== "holding") return;
    clearTimers();
    const heldMs = performance.now() - startTime;
    if (!drifted && heldMs < TAP_MS) {
      setPhase("done", inputKind);
      drive(1, 120, EASE_OUT);
      onComplete?.();
      resetTimer = setTimeout(() => {
        setPhase("idle");
        drive(0, releaseTime, EASE_OUT);
      }, resetAfter);
      return;
    }
    setPhase("idle");
    drive(0, releaseTime, EASE_OUT);
  };

  btnEl.addEventListener("pointerdown", e => {
    if (e.button !== 0 || !e.isPrimary || pointerId !== null) return;
    pointerId = e.pointerId;
    try { btnEl.setPointerCapture(pointerId); } catch {}
    begin("pointer");
  });

  const releasePointer = (e, drifted = false) => {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    try {
      if (btnEl.hasPointerCapture(e.pointerId)) btnEl.releasePointerCapture(e.pointerId);
    } catch {}
    cancelOrTap({ drifted });
  };

  btnEl.addEventListener("pointermove", e => {
    if (e.pointerId !== pointerId || !rect) return;
    const out =
      e.clientX < rect.left - HIT_PAD ||
      e.clientX > rect.right + HIT_PAD ||
      e.clientY < rect.top - HIT_PAD ||
      e.clientY > rect.bottom + HIT_PAD;
    if (out) releasePointer(e, true);
  });

  btnEl.addEventListener("pointerup", e => releasePointer(e, false));
  btnEl.addEventListener("pointercancel", e => releasePointer(e, true));
  btnEl.addEventListener("lostpointercapture", e => releasePointer(e, true));
}

function renderHistory() {
  const list = $("historyList");
  if (!list) return;
  list.innerHTML = "";
  appState.sessions.forEach(s => {
    const item = document.createElement("div");
    item.className = `history-item ${s.id === appState.currentId ? "active" : ""}`;
    item.onclick = () => {
      appState.currentId = s.id;
      if ($("personaSelect")) $("personaSelect").value = s.persona || "default";
      renderHistory();
      renderMessages();
      closeDrawer();
    };
    const title = document.createElement("span");
    title.textContent = s.title;
    const del = document.createElement("button");
    del.type = "button";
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
  if (!hero || !feed) return;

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

    if (m.role === "assistant" && m.thought) {
      const settledThought = createThoughtLineElement({
        label: "Thinking…",
        doneLabel: "Thought for",
        steps: m.thought.steps || [],
        working: false,
        elapsedSec: m.thought.elapsedSec || 0,
        showTimer: true
      });
      group.appendChild(settledThought.element);
    }

    const formatted = formatText(m.content);
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble";
    bubble.innerHTML = formatted.html;
    attachCopyHandlers(bubble, formatted.rawCodeBlocks);
    group.appendChild(bubble);

    if (m.role === "assistant" && idx === sess.messages.length - 1) {
      const footer = document.createElement("div");
      footer.className = "assistant-footer";

      const helpfulBtn = document.createElement("button");
      helpfulBtn.type = "button";
      helpfulBtn.className = "reaction-chip";
      helpfulBtn.textContent = "Helpful";
      helpfulBtn.onclick = () => helpfulBtn.classList.toggle("selected");

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "reaction-chip";
      retryBtn.textContent = "Retry";
      retryBtn.onclick = () => retryLastMessage();

      footer.append(helpfulBtn, retryBtn);
      if (m.meta) {
        const lat = document.createElement("span");
        lat.className = "latency-pill";
        lat.textContent = m.meta;
        footer.appendChild(lat);
      }
      group.appendChild(footer);
    }

    feed.appendChild(group);
  });

  if ($("stageScroll")) $("stageScroll").scrollTop = $("stageScroll").scrollHeight;
}

function extractStreamDelta(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed === "data: [DONE]") return "";
  const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
  if (!payload || payload === "[DONE]") return "";

  if (payload.startsWith("{") || payload.startsWith("[") || payload.startsWith('"')) {
    try {
      const obj = JSON.parse(payload);
      if (typeof obj === "string") return obj;
      return (
        obj.delta ??
        obj.token ??
        obj.content ??
        obj.reply ??
        obj.choices?.[0]?.delta?.content ??
        obj.choices?.[0]?.text ??
        ""
      );
    } catch {
      return payload;
    }
  }
  return payload;
}

async function retryLastMessage() {
  const sess = getActiveSession();
  if (!sess || appState.isGenerating || sess.messages.length === 0) return;
  if (sess.messages[sess.messages.length - 1].role === "assistant") {
    sess.messages.pop();
  }
  const lastUser = sess.messages[sess.messages.length - 1];
  if (!lastUser || lastUser.role !== "user") return;
  sess.messages.pop();
  await sendMessage(lastUser.content, promptBarApi?.getCurrentMeta() || {}, lastUser.payloadOverride);
}

async function sendMessage(rawText, meta = {}, payloadOverride = null) {
  const trimmed = (rawText || "").trim();
  const file = appState.attachedFile;
  const sess = getActiveSession();
  if ((!trimmed && !file && !payloadOverride) || appState.isGenerating || !sess) return;

  const userPrompt = trimmed || `Analyze this attached file (${file.name}).`;
  let payloadContent = payloadOverride || userPrompt;

  if (!payloadOverride && file) {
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
  activeAbortController = new AbortController();

  if (sess.messages.length === 0) {
    const titleBase = trimmed || `File: ${file?.name || "Attachment"}`;
    sess.title = titleBase.slice(0, 28) + (titleBase.length > 28 ? "..." : "");
    renderHistory();
  }

  sess.messages.push({
    role: "user",
    content: userPrompt,
    fileName: file ? file.name : null,
    payloadOverride: payloadContent
  });

  const attachedImage = file && file.kind === "image" ? { dataUrl: file.dataUrl, name: file.name } : null;
  clearAttachedFile();
  renderMessages();

  const thoughtSteps = appState.thinkingMode
    ? ["Parsing context & attachments", "Reasoning step-by-step", "Composing response"]
    : [];

  const feed = $("chatFeed");
  const streamGroup = document.createElement("div");
  streamGroup.className = "msg-group assistant";
  streamGroup.id = "typingNode";

  const thought = createThoughtLineElement({
    label: appState.thinkingMode ? "Deep thinking…" : "Thinking…",
    doneLabel: "Thought for",
    steps: thoughtSteps,
    working: true,
    showTimer: true
  });
  streamGroup.appendChild(thought.element);

  const liveBubble = document.createElement("div");
  liveBubble.className = "chat-bubble";
  liveBubble.style.display = "none";
  streamGroup.appendChild(liveBubble);

  feed?.appendChild(streamGroup);
  if ($("stageScroll")) $("stageScroll").scrollTop = $("stageScroll").scrollHeight;

  let accumulatedReply = "";
  let serverLatency = null;

  try {
    const base = (appState.deployedTunnelUrl || $("tunnelUrl")?.value || "").trim().replace(/\/+$/, "");
    if (!base) throw new Error("No tunnel URL deployed yet");

    const apiMessages = sess.messages.map((m, i) => ({
      role: m.role,
      content: i === sess.messages.length - 1 && m.role === "user" ? payloadContent : (m.payloadOverride || m.content)
    }));

    const bodyPayload = {
      app_name: $("personaSelect")?.value || "default",
      model: meta.model?.key || "qwen3-1.7b",
      effort: meta.effort || "High",
      thinking: appState.thinkingMode,
      stream: true,
      max_new_tokens: 512,
      messages: apiMessages
    };

    if (attachedImage) {
      bodyPayload.image_base64 = attachedImage.dataUrl;
      bodyPayload.image_name = attachedImage.name;
    }

    const res = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
      signal: activeAbortController.signal
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const contentType = res.headers.get("content-type") || "";
    if (res.body && !contentType.includes("application/json")) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const delta = extractStreamDelta(line);
          if (delta) {
            accumulatedReply += delta;
            liveBubble.style.display = "block";
            const formatted = formatText(accumulatedReply);
            liveBubble.innerHTML = formatted.html;
            attachCopyHandlers(liveBubble, formatted.rawCodeBlocks);
            if ($("stageScroll")) $("stageScroll").scrollTop = $("stageScroll").scrollHeight;
          }
        }
      }

      if (buffer.trim()) {
        const tailDelta = extractStreamDelta(buffer);
        if (tailDelta) accumulatedReply += tailDelta;
      }
    } else {
      const data = await res.json();
      accumulatedReply = data.reply ?? "";
      if (data.latency_sec != null) serverLatency = Number(data.latency_sec);
    }

    const finalElapsed = serverLatency && !Number.isNaN(serverLatency) ? serverLatency : thought.getElapsed();
    thought.settle(finalElapsed);

    sess.messages.push({
      role: "assistant",
      content: accumulatedReply || "(Empty response)",
      meta: `${finalElapsed.toFixed(1)}s`,
      thought: {
        elapsedSec: finalElapsed,
        steps: thoughtSteps
      }
    });
    await persistSession(sess);
  } catch (err) {
    const elapsed = thought.getElapsed();
    thought.settle(elapsed);
    const isAborted = err.name === "AbortError";
    const fallbackMsg = isAborted
      ? (accumulatedReply ? `${accumulatedReply}\n\n*(Stopped)*` : "Generation stopped.")
      : `Connection interrupted (${err.message}). Paste your Colab tunnel URL and hold Deploy in the sidebar.`;

    sess.messages.push({
      role: "assistant",
      content: fallbackMsg,
      thought: {
        elapsedSec: elapsed,
        steps: thoughtSteps
      }
    });
    await persistSession(sess);
  } finally {
    const tNode = $("typingNode");
    if (tNode) tNode.remove();
    activeAbortController = null;
    appState.isGenerating = false;
    promptBarApi?.setBusy(false);
    renderMessages();
  }
}

function bindEvents() {
  if ($("menuToggleBtn")) {
    $("menuToggleBtn").onclick = () => {
      if ($("sidebar")?.classList.contains("open")) closeDrawer();
      else openDrawer();
    };
  }
  if ($("closeDrawerBtn")) $("closeDrawerBtn").onclick = closeDrawer;
  if ($("drawerBackdrop")) $("drawerBackdrop").onclick = closeDrawer;
  if ($("newChatBtn")) $("newChatBtn").onclick = createNewSession;

  if ($("fileInput")) $("fileInput").onchange = e => handleFileSelected(e.target.files?.[0]);
  if ($("removeFileBtn")) $("removeFileBtn").onclick = clearAttachedFile;

  $("tunnelUrl")?.addEventListener("input", e => {
    const val = e.target.value.trim();
    appState.deployedTunnelUrl = val;
    localStorage.setItem(URL_KEY, val);
  });

  $("tunnelUrl")?.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      deployTunnelSignal();
    }
  });

  attachHoldButton($("deployTunnelBtn"), {
    holdTime: 700,
    releaseTime: 200,
    resetAfter: 1200,
    onComplete: () => {
      deployTunnelSignal();
    }
  });

  if ($("personaSelect")) {
    $("personaSelect").onchange = e => {
      const s = getActiveSession();
      if (s) { s.persona = e.target.value; persistSession(s); }
    };
  }

  document.querySelectorAll(".suggestion-pill").forEach(pill => {
    pill.onclick = () => sendMessage(pill.dataset.prompt, promptBarApi?.getCurrentMeta() || {});
  });

  if ($("thinkingToggleBtn")) {
    $("thinkingToggleBtn").onclick = () => {
      appState.thinkingMode = !appState.thinkingMode;
      $("thinkingToggleBtn").classList.toggle("active", appState.thinkingMode);
      $("thinkingToggleBtn").setAttribute("aria-pressed", String(appState.thinkingMode));
      if ($("statusText")) $("statusText").textContent = appState.thinkingMode ? "Thinking" : "Online";
    };
  }

  if ($("authActionBtn")) {
    $("authActionBtn").onclick = () => {
      if (appState.user && auth && fbMod) fbMod.signOut(auth);
      else $("authModal")?.classList.add("open");
    };
  }
  if ($("closeAuthModal")) $("closeAuthModal").onclick = () => $("authModal")?.classList.remove("open");

  if ($("loginBtn")) {
    $("loginBtn").onclick = async () => {
      if (!auth || !fbMod) return ($("authError").textContent = "Add your Firebase config first.");
      try { await fbMod.signInWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
      catch (err) { $("authError").textContent = err.message; }
    };
  }
  if ($("signupBtn")) {
    $("signupBtn").onclick = async () => {
      if (!auth || !fbMod) return ($("authError").textContent = "Add your Firebase config first.");
      try { await fbMod.createUserWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
      catch (err) { $("authError").textContent = err.message; }
    };
  }

  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && $("sidebar")?.classList.contains("open")) {
      closeDrawer();
    }
  });
}

window.tesseractUI = {
  openDrawer,
  closeDrawer,
  createNewSession,
  deployTunnelSignal,
  openAuthModal: () => $("authModal")?.classList.add("open"),
  closeAuthModal: () => $("authModal")?.classList.remove("open")
};

function init() {
  const tunnelEl = $("tunnelUrl");
  if (tunnelEl) {
    const savedUrl = (localStorage.getItem(URL_KEY) || "").trim().replace(/\/+$/, "");
    if (savedUrl) {
      tunnelEl.value = savedUrl;
      appState.deployedTunnelUrl = savedUrl;
    }
  }
  closeDrawer();
  bindEvents();

  try {
    promptBarApi = mountPromptBar($("promptBarMount"), {
      onSend: (text, meta) => sendMessage(text, meta),
      onStop: () => {
        activeAbortController?.abort();
      },
      onAttach: () => $("fileInput")?.click(),
      onDictate: active => toggleDictation(active),
      onEffortChange: level => {
        appState.thinkingMode = level === "High" || level === "Extra" || level === "Max";
        $("thinkingToggleBtn")?.classList.toggle("active", appState.thinkingMode);
        $("thinkingToggleBtn")?.setAttribute("aria-pressed", String(appState.thinkingMode));
      }
    });
  } catch (err) {
    console.warn("PromptBar skipped:", err);
  }

  try {
    mountGlowCursor($("glowCursorMount"), {
      color: "#38bdf8",
      secondaryColor: "#818cf8",
      intensity: 1.5,
      trailWidth: 5,
      linger: 1.6,
      glow: 1.4,
      hotspot: 0.95,
      followSpeed: 0.78,
      grain: 0,
      clickBurst: true,
      quality: "high"
    });
  } catch (err) {
    console.warn("GlowCursor skipped:", err);
  }

  try {
    mountMetallicPaint($("electricLogoMount"), {
      imageSrc: "./logo.png",
      color: "#bae6fd",
      backgroundColor: "transparent",
      density: 2.2,
      softness: 0.12,
      dispersion: 0.35,
      distortion: 0.08,
      edgeBend: 0.65,
      angle: 70,
      speed: 1.2,
      scale: 0.95,
      rotation: 0,
      mouseTilt: 0.65,
      intro: true
    });
  } catch (err) {
    console.warn("MetallicPaint skipped:", err);
  }

  try {
    strandsApi = mountStrands($("voiceStrandsMount"), {
      colors: ["#d95b56", "#ba5046", "#ffa24c", "#ffe0b3", "#93f1ff", "#3569fa", "#193d9b"],
      count: 3,
      speed: 1.1,
      amplitude: 1.05,
      glow: 1.1,
      listening: false,
      intro: true
    });
  } catch (err) {
    console.warn("Strands skipped:", err);
  }

  initFirebaseSafely();
}

init();