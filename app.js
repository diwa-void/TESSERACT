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

/* Qwen3 can emit its internal reasoning inside <think>…</think>. Show only
   the final answer, even if the server did not strip it. */
function stripThinkBlock(text) {
  const raw = String(text ?? "");
  if (!/<\/?think>/i.test(raw)) return raw;
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
  if (/<think>/i.test(out)) out = out.split(/<think>/i)[0];
  else if (/<\/think>/i.test(out)) out = out.split(/<\/think>/i).pop();
  out = out.trim();
  return out || "I ran out of room while thinking. Please try a shorter question, or turn Think off.";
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
let voicePillApi = null;
let voiceTranscript = "";
let voiceDiscard = false;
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
   3. VOICE PILL (vanilla port, simulated reactive level)
   Tap = toggle recording, hold = push-to-talk, slide left = cancel.
   ============================================================ */
const VP_MIC = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/></svg>`;
const VP_STOP = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>`;
const VP_BARS = 12;

function vpSimulatedEnergy(t) {
  const phrase = clampNum((0.6 * Math.sin(t * 2.7) + 0.5 * Math.sin(t * 1.53 + 1.2) + 0.8) / 0.5, 0, 1);
  const s = phrase * phrase * (3 - 2 * phrase);
  return clampNum(
    s * (0.35 + 0.65 * Math.max(0, Math.sin(t * 17 + 1.6 * Math.sin(t * 5.3)))) * (0.85 + 0.4 * Math.sin(t * 3.7 + 0.7)),
    0,
    1
  );
}

function mountVoicePill(container, opts = {}) {
  if (!container) return null;
  const o = {
    accentColor: "#f5f5f5",
    iconColor: "#a1a1aa",
    background: "#27272a",
    size: 28,
    shape: "pill",
    reach: 8,
    showTime: true,
    waveform: true,
    slideToCancel: true,
    cancelDistance: 64,
    attack: 40,
    release: 240,
    sensitivity: 1,
    floor: 0.1,
    openDuration: 200,
    pressScale: 0.95,
    mode: "auto",
    holdAfter: 300,
    reactive: "simulated",
    onStart: null,
    onStop: null,
    ...opts
  };

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "voice-pill";
  btn.dataset.shape = o.shape;
  btn.setAttribute("aria-label", "Start voice input");
  btn.setAttribute("aria-pressed", "false");
  btn.style.setProperty("--vp-bg", o.background);
  btn.style.setProperty("--vp-accent", o.accentColor);
  btn.style.setProperty("--vp-icon", o.iconColor);
  btn.style.setProperty("--vp-size", `${o.size}px`);
  btn.style.setProperty("--vp-open", `${o.openDuration}ms`);
  btn.style.setProperty("--vp-reach", `${o.reach}px`);
  btn.style.setProperty("--vp-press", String(o.pressScale));

  btn.innerHTML = `
    <span class="voice-pill__icon" aria-hidden="true">
      <span class="voice-pill__mic">${VP_MIC}</span>
      <span class="voice-pill__stop">${VP_STOP}</span>
    </span>
    <span class="voice-pill__body" aria-hidden="true">
      ${o.waveform ? `<span class="voice-pill__wave">${'<i></i>'.repeat(VP_BARS)}</span>` : ""}
      ${o.showTime ? `<span class="voice-pill__time">0:00</span>` : ""}
      <span class="voice-pill__hint"></span>
    </span>
    <span class="voice-pill__sr" role="status"></span>
  `;
  container.appendChild(btn);

  const bars = [...btn.querySelectorAll(".voice-pill__wave i")];
  const timeEl = btn.querySelector(".voice-pill__time");
  const hintEl = btn.querySelector(".voice-pill__hint");
  const srEl = btn.querySelector(".voice-pill__sr");

  let active = false;
  let mode = null; // "hold" | "toggle"
  let startedAt = 0;
  let raf = 0;
  let last = 0;
  let simT = 0;
  let level = 0;
  let pointerId = null;
  let downX = 0;
  let cancelArmed = false;

  const fmtTime = ms => {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };

  const updateHint = () => {
    if (!hintEl) return;
    if (mode === "toggle") hintEl.textContent = "Tap to stop";
    else if (cancelArmed) hintEl.textContent = "Release to cancel";
    else hintEl.textContent = o.slideToCancel ? "‹ Slide to cancel" : "Release to send";
  };

  const setMode = m => {
    mode = m;
    if (m) btn.dataset.mode = m;
    else btn.removeAttribute("data-mode");
    updateHint();
  };

  const paintBars = () => {
    bars.forEach((b, i) => {
      const wob = 0.5 + 0.5 * Math.sin(simT * 7 + i * 0.85);
      const h = 0.16 + 0.84 * clampNum(level * (0.4 + 0.6 * wob), 0, 1);
      b.style.transform = `scaleY(${h.toFixed(3)})`;
    });
  };

  const frame = now => {
    raf = requestAnimationFrame(frame);
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    last = now;
    simT += dt;
    const raw = vpSimulatedEnergy(simT);
    const target = clampNum(((raw - o.floor) / Math.max(0.01, 1 - o.floor)) * o.sensitivity, 0, 1);
    const tau = Math.max(1, target > level ? o.attack : o.release) / 1000;
    level += (target - level) * (1 - Math.exp(-dt / tau));
    btn.style.setProperty("--vp-level", level.toFixed(3));
    paintBars();
    if (timeEl) timeEl.textContent = fmtTime(performance.now() - startedAt);
  };

  const start = source => {
    if (active) return false;
    if (o.onStart?.({ source }) === false) return false;
    active = true;
    startedAt = performance.now();
    last = 0;
    simT = 0;
    level = 0;
    cancelArmed = false;
    setMode(null);
    btn.setAttribute("data-open", "");
    btn.setAttribute("aria-pressed", "true");
    btn.setAttribute("aria-label", "Stop voice input");
    if (srEl) srEl.textContent = "Recording";
    if (timeEl) timeEl.textContent = "0:00";
    raf = requestAnimationFrame(frame);
    return true;
  };

  const finish = (reason, silent = false) => {
    if (!active) return;
    active = false;
    cancelAnimationFrame(raf);
    const duration = (performance.now() - startedAt) / 1000;
    btn.removeAttribute("data-open");
    btn.removeAttribute("data-cancel");
    btn.removeAttribute("data-pressed");
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", "Start voice input");
    btn.style.setProperty("--vp-dx", "0");
    btn.style.setProperty("--vp-level", "0");
    level = 0;
    paintBars();
    setMode(null);
    cancelArmed = false;
    if (srEl) srEl.textContent = reason === "cancel" ? "Recording cancelled" : "Recording stopped";
    if (!silent) o.onStop?.({ reason, duration });
  };

  const releasePointer = () => {
    if (pointerId === null) return;
    try { if (btn.hasPointerCapture(pointerId)) btn.releasePointerCapture(pointerId); } catch {}
    pointerId = null;
  };

  btn.addEventListener("pointerdown", e => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    btn.setAttribute("data-pressed", "");
    btn.style.setProperty("--vp-s", String(o.pressScale));
    if (active) {
      // already recording in toggle mode: a tap stops it
      finish("tap");
      return;
    }
    pointerId = e.pointerId;
    try { btn.setPointerCapture(pointerId); } catch {}
    downX = e.clientX;
    if (!start("pointer")) {
      releasePointer();
      return;
    }
    setMode(o.mode === "toggle" ? "toggle" : "hold");
  });

  btn.addEventListener("pointermove", e => {
    if (e.pointerId !== pointerId || !active || mode !== "hold" || !o.slideToCancel) return;
    const dx = Math.min(0, e.clientX - downX);
    btn.style.setProperty("--vp-dx", String(Math.max(dx, -o.cancelDistance) * 0.6));
    const armed = dx <= -o.cancelDistance;
    if (armed !== cancelArmed) {
      cancelArmed = armed;
      btn.toggleAttribute("data-cancel", armed);
      updateHint();
    }
  });

  const onPointerEnd = (e, cancelled) => {
    btn.removeAttribute("data-pressed");
    btn.style.setProperty("--vp-s", "1");
    if (e.pointerId !== pointerId) return;
    releasePointer();
    btn.style.setProperty("--vp-dx", "0");
    if (!active) return;
    if (cancelled || cancelArmed) {
      finish("cancel");
      return;
    }
    const heldMs = performance.now() - startedAt;
    const toToggle = o.mode === "toggle" || (o.mode === "auto" && heldMs < o.holdAfter);
    if (toToggle) setMode("toggle");
    else finish("release");
  };
  btn.addEventListener("pointerup", e => onPointerEnd(e, false));
  btn.addEventListener("pointercancel", e => onPointerEnd(e, true));

  btn.addEventListener("keydown", e => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      if (active) finish("keyboard");
      else if (start("keyboard")) setMode("toggle");
    }
  });
  btn.addEventListener("keyup", e => { if (e.key === " ") e.preventDefault(); });
  btn.addEventListener("click", e => e.preventDefault());
  btn.addEventListener("contextmenu", e => e.preventDefault());

  const onDocKey = e => {
    if (e.key === "Escape" && active) finish("cancel");
  };
  document.addEventListener("keydown", onDocKey);

  return {
    element: btn,
    isActive: () => active,
    start(source = "api") {
      if (start(source)) setMode("toggle");
    },
    stop(reason = "api", { silent = false } = {}) {
      finish(reason, silent);
    },
    destroy() {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onDocKey);
      btn.remove();
    }
  };
}

/* ============================================================
   4. THOUGHTLINE CONTROLLER (vanilla port of ThoughtLine)
   ============================================================ */
const TL_EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const TL_EASE_IN_OUT = "cubic-bezier(0.77, 0, 0.175, 1)";
const TL_GLYPH_DONE = 0.55;
const TL_CHECK = `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 12.5 10 17.5 19 7.5"/></svg>`;
const tlFmt = ds => (ds < 600 ? `${(ds / 10).toFixed(1)}s` : `${Math.floor(ds / 600)}m ${((ds % 600) / 10).toFixed(1)}s`);
const tlSpoken = ds =>
  ds < 600
    ? `${(ds / 10).toFixed(1)} seconds`
    : `${Math.floor(ds / 600)} minutes ${((ds % 600) / 10).toFixed(1)} seconds`;

function createThoughtLineElement({
  label = "Thinking…",
  doneLabel = "",
  steps = [],
  working = true,
  elapsedSec = 0,
  showTimer = true,
  collapsible = true,
  collapseOnSettle = true,
  shimmer = true,
  breathPeriod = 1.6,
  breathDepth = 0.45,
  settleDuration = 350,
  settleBlur = 2,
  shimmerDuration = 1.8
} = {}) {
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const doneText = doneLabel || (showTimer ? "Thought for" : "Done thinking");
  const depth = reduce ? Math.min(breathDepth, 0.2) : breathDepth;
  const period = reduce ? breathPeriod * 1.5 : breathPeriod;
  const trough = 1 - depth;
  const sheen = shimmer && !reduce;

  let isWorking = !!working;
  let open = isWorking;
  let hasTrace = false;
  let ds = Math.round(Number(elapsedSec || 0) * 10);
  let interval = 0;
  let anims = [];
  let pending = [];
  const stepTimers = [];
  const startedAt = performance.now();

  const root = document.createElement("div");
  root.className = "thought-line";
  root.style.setProperty("--tl-settle", `${settleDuration}ms`);
  root.style.setProperty("--tl-blur", `${settleBlur}px`);
  root.style.setProperty("--tl-shimmer", `${shimmerDuration}s`);
  if (isWorking) root.setAttribute("data-working", "");

  const head = document.createElement(collapsible ? "button" : "div");
  head.className = "thought-line__head";
  if (collapsible) {
    head.type = "button";
    head.tabIndex = -1;
  }

  const glyph = document.createElement("span");
  glyph.className = "thought-line__glyph";
  glyph.setAttribute("aria-hidden", "true");
  glyph.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.8 4.6L18.4 9.4l-4.6 1.8L12 15.8l-1.8-4.6L5.6 9.4l4.6-1.8z"/></svg>`;

  const stack = document.createElement("span");
  stack.className = "thought-line__label";
  stack.setAttribute("aria-hidden", "true");

  const workText = document.createElement("span");
  workText.className = "thought-line__text";
  if (isWorking) workText.setAttribute("data-active", "");
  const breath = document.createElement("span");
  breath.className = "thought-line__breath";
  if (sheen) breath.setAttribute("data-shimmer", "");
  breath.textContent = label;
  workText.appendChild(breath);

  const doneEl = document.createElement("span");
  doneEl.className = "thought-line__text thought-line__text--done";
  if (!isWorking) doneEl.setAttribute("data-active", "");
  doneEl.textContent = doneText;
  stack.append(workText, doneEl);

  const timer = showTimer ? document.createElement("span") : null;
  if (timer) {
    timer.className = "thought-line__timer";
    timer.setAttribute("aria-hidden", "true");
    if (!isWorking) timer.setAttribute("data-done", "");
    timer.textContent = tlFmt(ds);
  }

  const chevron = collapsible ? document.createElement("span") : null;
  if (chevron) {
    chevron.className = "thought-line__chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.innerHTML = `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
  }

  const sr = document.createElement("span");
  sr.className = "thought-line__sr";
  sr.setAttribute("role", "status");
  sr.textContent = isWorking ? label : showTimer ? `${doneText} ${tlSpoken(ds)}` : doneText;

  head.append(glyph, stack);
  if (timer) head.appendChild(timer);
  if (chevron) head.appendChild(chevron);
  head.appendChild(sr);
  root.appendChild(head);

  /* ---- breathing glyph (and label when shimmer is off) ---- */
  const stopAnims = () => {
    anims.forEach(a => a.cancel());
    anims = [];
  };
  const startBreath = () => {
    stopAnims();
    if (depth <= 0 || !glyph.animate) return;
    const frames = [{ opacity: trough }, { opacity: 1 }, { opacity: trough }];
    const base = { duration: period * 1000, easing: TL_EASE_IN_OUT, iterations: Infinity, fill: "both" };
    anims.push(glyph.animate(frames, { ...base, delay: 0 }));
    if (!sheen) anims.push(breath.animate(frames, { ...base, delay: 140 }));
  };

  /* ---- timer glides next to whichever label is active ---- */
  const place = glide => {
    if (!timer) return;
    const active = isWorking ? workText : doneEl;
    const shift = active.offsetWidth - stack.offsetWidth;
    if (!glide) timer.style.transition = "none";
    timer.style.transform = `translateX(${shift}px)`;
    if (!glide) {
      void timer.offsetWidth;
      timer.style.transition = "";
    }
  };
  const ro = new ResizeObserver(() => place(false));
  ro.observe(workText);
  ro.observe(doneEl);

  const paint = value => {
    ds = value;
    if (timer) timer.textContent = tlFmt(value);
  };

  /* ---- trace (steps) ---- */
  let traceEl = null;
  let stepsBox = null;

  const syncOpen = () => {
    const show = open && hasTrace;
    root.toggleAttribute("data-open", show);
    if (traceEl) {
      traceEl.toggleAttribute("data-open", open);
      traceEl.setAttribute("aria-hidden", String(!open));
    }
    if (collapsible && hasTrace) head.setAttribute("aria-expanded", String(open));
  };

  const ensureTrace = () => {
    if (hasTrace) return;
    hasTrace = true;
    if (collapsible) {
      head.setAttribute("data-toggle", "");
      head.tabIndex = 0;
      chevron?.setAttribute("data-on", "");
    }
    traceEl = document.createElement("div");
    traceEl.className = "thought-line__trace";
    const fold = document.createElement("div");
    fold.className = "thought-line__fold";
    stepsBox = document.createElement("div");
    stepsBox.className = "thought-line__steps";
    fold.appendChild(stepsBox);
    traceEl.appendChild(fold);
    root.appendChild(traceEl);
    syncOpen();
  };

  const markDone = row => {
    row.setAttribute("data-done", "");
    const mark = row.querySelector(".thought-line__mark");
    if (mark) mark.innerHTML = TL_CHECK;
  };

  const pushStep = text => {
    ensureTrace();
    const prev = stepsBox.lastElementChild;
    if (prev && !prev.hasAttribute("data-done")) markDone(prev);
    const row = document.createElement("div");
    row.className = "thought-line__step";
    const done = !isWorking;
    if (done) row.setAttribute("data-done", "");
    row.innerHTML = `<span class="thought-line__mark" aria-hidden="true">${done ? TL_CHECK : '<i class="thought-line__pulse"></i>'}</span><span class="thought-line__step-text"></span>`;
    row.querySelector(".thought-line__step-text").textContent = text;
    stepsBox.appendChild(row);
  };

  head.addEventListener("click", () => {
    if (collapsible && hasTrace) {
      open = !open;
      syncOpen();
    }
  });

  steps.forEach(pushStep);

  /* ---- initial visual state ---- */
  if (isWorking) {
    startBreath();
    interval = setInterval(() => paint(Math.floor((performance.now() - startedAt) / 100)), 100);
  } else {
    glyph.style.opacity = String(TL_GLYPH_DONE);
  }
  syncOpen();

  return {
    element: root,
    getElapsed() {
      return Number(((performance.now() - startedAt) / 1000).toFixed(1));
    },
    addStep(text) {
      pushStep(text);
    },
    queueSteps(list, gapMs = 1100) {
      pending = list.slice();
      const next = () => {
        if (!isWorking || !pending.length) return;
        pushStep(pending.shift());
        if (pending.length) stepTimers.push(setTimeout(next, gapMs));
      };
      next();
    },
    settle(finalElapsedSec) {
      if (!isWorking) return;
      isWorking = false;
      clearInterval(interval);
      stepTimers.forEach(clearTimeout);
      while (pending.length) pushStep(pending.shift());

      if (typeof finalElapsedSec === "number" && !Number.isNaN(finalElapsedSec)) {
        paint(Math.round(finalElapsedSec * 10));
      }

      const cur = parseFloat(getComputedStyle(glyph).opacity) || 1;
      stopAnims();
      glyph.style.transition = "none";
      glyph.style.opacity = String(cur);
      void glyph.offsetWidth;
      glyph.style.transition = `opacity ${settleDuration}ms ${TL_EASE_OUT}`;
      glyph.style.opacity = String(TL_GLYPH_DONE);

      root.removeAttribute("data-working");
      workText.removeAttribute("data-active");
      doneEl.setAttribute("data-active", "");
      timer?.setAttribute("data-done", "");

      stepsBox?.querySelectorAll(".thought-line__step").forEach(markDone);
      if (collapseOnSettle) open = false;
      syncOpen();
      place(true);
      sr.textContent = showTimer ? `${doneText} ${tlSpoken(ds)}` : doneText;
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
          <span class="prompt-bar__voice" id="pbVoiceMount"></span>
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
      pbRoot.toggleAttribute("data-voice", listening);
      if (listening) closeMenu();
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
      if ($("attachmentMeta")) $("attachmentMeta").textContent = `${formatBytes(file.size)} • Preview only, this model can't read images`;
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

function startVoiceCapture() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showNotice("Voice dictation unsupported");
    return false;
  }
  try {
    const rec = new SpeechRecognition();
    rec.lang = "en-US";
    rec.continuous = true;
    rec.interimResults = false;
    voiceTranscript = "";
    voiceDiscard = false;
    rec.onresult = ev => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) voiceTranscript += `${ev.results[i][0].transcript} `;
      }
    };
    rec.onerror = ev => {
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        voiceDiscard = true;
        showNotice("Microphone blocked");
      } else if (ev.error !== "no-speech" && ev.error !== "aborted") {
        showNotice("Voice error");
      }
    };
    rec.onend = () => {
      if (recognitionInstance !== rec) return;
      recognitionInstance = null;
      appState.voiceActive = false;
      voicePillApi?.stop("end", { silent: true });
      promptBarApi?.setDictationState(false);
      const text = voiceTranscript.trim();
      voiceTranscript = "";
      if (text && !voiceDiscard) promptBarApi?.appendText(text);
    };
    recognitionInstance = rec;
    rec.start();
    appState.voiceActive = true;
    promptBarApi?.setDictationState(true);
    return true;
  } catch {
    recognitionInstance = null;
    showNotice("Microphone unavailable");
    return false;
  }
}

function stopVoiceCapture(reason) {
  if (reason === "cancel") {
    voiceDiscard = true;
    try { recognitionInstance?.abort(); } catch {}
  } else {
    try { recognitionInstance?.stop(); } catch {}
  }
  if (!recognitionInstance) promptBarApi?.setDictationState(false);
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
    persona: "default",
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

/* Turns whatever the user pasted into a clean backend base URL, or "" if it
   can't be a valid address. Adds https:// if missing, drops query/hash and
   a trailing /chat or /health (the app appends those itself). */
function normalizeTunnelUrl(raw) {
  let v = String(raw ?? "").replace(/\s+/g, "");
  if (!v) return "";
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  try {
    const u = new URL(v);
    const host = u.hostname;
    if (host !== "localhost" && !host.includes(".")) return "";
    const path = u.pathname.replace(/\/+$/, "").replace(/\/(chat|health)$/i, "");
    return `${u.origin}${path}`;
  } catch {
    return "";
  }
}

let healthSeq = 0;

function setBackendStatus(online, text) {
  $("statusDot")?.classList.toggle("offline", !online);
  if ($("statusText")) $("statusText").textContent = text;
}

async function checkBackendHealth(explicitUrl = "") {
  const seq = ++healthSeq;
  const base = normalizeTunnelUrl(explicitUrl || appState.deployedTunnelUrl || $("tunnelUrl")?.value);
  if (!base) {
    setBackendStatus(false, "Offline");
    return false;
  }
  setBackendStatus(false, "Connecting…");
  try {
    const res = await fetchWithTimeout(`${base}/health`, 5000);
    if (seq !== healthSeq) return false;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setBackendStatus(true, appState.thinkingMode ? "Thinking" : "Online");
    return true;
  } catch (err) {
    if (seq !== healthSeq) return false;
    setBackendStatus(false, err?.name === "AbortError" || err?.name === "TimeoutError" ? "Timed out" : "Offline");
    return false;
  }
}

/* Single entry point for linking a pasted/typed tunnel URL to the chat
   engine: saves it, makes sendMessage() use it, and verifies /health. */
async function connectTunnel(raw, { rewriteInput = false } = {}) {
  const url = normalizeTunnelUrl(raw);
  if (!url) {
    healthSeq++;
    appState.deployedTunnelUrl = "";
    try { localStorage.removeItem(URL_KEY); } catch {}
    setBackendStatus(false, "Offline");
    return false;
  }
  const inputEl = $("tunnelUrl");
  if (rewriteInput && inputEl) inputEl.value = url;
  appState.deployedTunnelUrl = url;
  try { localStorage.setItem(URL_KEY, url); } catch {}
  window.dispatchEvent(new CustomEvent("tesseract:deploy-url", { detail: { url } }));
  return await checkBackendHealth(url);
}

async function deployTunnelSignal() {
  const inputEl = $("tunnelUrl");
  const raw = (inputEl?.value || "").trim();
  if (!raw) {
    inputEl?.focus();
    showNotice("Enter tunnel URL");
    return false;
  }
  if (!normalizeTunnelUrl(raw)) {
    inputEl?.focus();
    showNotice("Invalid tunnel URL");
    return false;
  }
  return await connectTunnel(raw, { rewriteInput: true });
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

/* ---- Auto chat naming: "<Type>: <topic>" from the first message ---- */
const CHAT_TYPES = [
  { label: "Debugging", re: /\b(debug|bug|error|exception|traceback|stack ?trace|not working|doesn'?t work|crash|fix|fails?|undefined|segfault|syntax)\b/i },
  { label: "SQL", re: /\b(sql|mysql|query|select\s.+\sfrom|database|joins?|schema|postgres|sqlite)\b/i },
  { label: "Code", re: /(```|\b(code|function|script|python|javascript|java|c\+\+|html|css|react|node|api|algorithm|regex|class|loop|array|compile|program)\b)/i },
  { label: "Machine Learning", re: /\b(machine learning|ml|ai|neural|deep learning|model|dataset|training|regression|classification|nlp|llm|pandas|numpy|data science)\b/i },
  { label: "Math", re: /\b(math|solve|equation|integral|derivative|matrix|probability|calculate|proof|theorem)\b|[0-9]\s*[+\-*/^=]\s*[0-9]/i },
  { label: "Study", re: /\b(explain|what is|what are|how does|difference between|summari[sz]e|notes|exam|unit|syllabus|topic|concept|theory|define)\b/i },
  { label: "Writing", re: /\b(write|draft|email|essay|letter|report|resume|cv|rewrite|paraphrase|proofread|caption|story|poem)\b/i },
  { label: "Planning", re: /\b(plan|schedule|roadmap|timetable|itinerary|ideas?|brainstorm|suggest|recommend)\b/i }
];
const TITLE_STOPWORDS = new Set((
  "a an the and or but if of to in on for with at by from as is are was were be been being do does did can could " +
  "would should will shall may might must i me my we our you your it its this that these those please pls hey hi " +
  "hello help need want like just some any about into out up down over how what why when where which who whom " +
  "give tell show make let get got using use"
).split(" "));

function generateChatTitle(text, file) {
  const raw = String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
  const fileName = file?.name || "";
  const probe = `${raw} ${fileName}`;

  let type = "Chat";
  for (const t of CHAT_TYPES) {
    if (t.re.test(probe)) { type = t.label; break; }
  }
  if (type === "Chat" && file) type = "File";

  const words = (raw || fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " "))
    .replace(/[^\w\s+#.-]/g, " ")
    .split(/\s+/)
    .filter(w => w && !TITLE_STOPWORDS.has(w.toLowerCase()));

  let topic = words.slice(0, 4).join(" ") || raw.slice(0, 20);
  topic = topic.charAt(0).toUpperCase() + topic.slice(1);

  let title = topic ? `${type}: ${topic}` : type;
  if (title.length > 30) title = title.slice(0, 29).trimEnd() + "…";
  return title;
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
      payloadContent = `${userPrompt}\n\n[Note: the user attached an image named "${file.name}" (${formatBytes(file.size)}), but you cannot view images. Do not describe or guess its contents; tell the user you can only read text, and ask them to paste the text or describe the image.]`;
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
    sess.title = generateChatTitle(trimmed, file);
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
    steps: [],
    working: true,
    showTimer: true
  });
  streamGroup.appendChild(thought.element);
  if (thoughtSteps.length) thought.queueSteps(thoughtSteps, 1100);

  const liveBubble = document.createElement("div");
  liveBubble.className = "chat-bubble";
  liveBubble.style.display = "none";
  streamGroup.appendChild(liveBubble);

  feed?.appendChild(streamGroup);
  if ($("stageScroll")) $("stageScroll").scrollTop = $("stageScroll").scrollHeight;

  let accumulatedReply = "";
  let serverLatency = null;

  try {
    const base = normalizeTunnelUrl(appState.deployedTunnelUrl || $("tunnelUrl")?.value);
    if (!base) throw new Error("No valid tunnel URL set");

    const apiMessages = sess.messages.map((m, i) => ({
      role: m.role,
      content: i === sess.messages.length - 1 && m.role === "user" ? payloadContent : (m.payloadOverride || m.content)
    }));

    const bodyPayload = {
      app_name: "default",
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

    accumulatedReply = stripThinkBlock(accumulatedReply);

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

  let tunnelTimer = 0;
  $("tunnelUrl")?.addEventListener("input", e => {
    clearTimeout(tunnelTimer);
    if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop") {
      // Pasted URL: link it to the backend right away.
      connectTunnel(e.target.value, { rewriteInput: true });
      return;
    }
    // Typed URL: wait until the user pauses, then connect.
    tunnelTimer = setTimeout(() => connectTunnel(e.target.value), 700);
  });

  $("tunnelUrl")?.addEventListener("change", e => {
    clearTimeout(tunnelTimer);
    const url = normalizeTunnelUrl(e.target.value);
    if (url && url !== appState.deployedTunnelUrl) connectTunnel(url, { rewriteInput: true });
    else if (url) e.target.value = url;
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
    const savedUrl = normalizeTunnelUrl(localStorage.getItem(URL_KEY));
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
    voicePillApi = mountVoicePill($("pbVoiceMount"), {
      accentColor: "#f5f5f5",
      iconColor: "#a1a1aa",
      background: "#27272a",
      size: 28,
      shape: "pill",
      reach: 8,
      showTime: true,
      waveform: true,
      slideToCancel: true,
      cancelDistance: 64,
      attack: 40,
      release: 240,
      sensitivity: 1,
      floor: 0.1,
      openDuration: 200,
      pressScale: 0.95,
      mode: "auto",
      holdAfter: 300,
      reactive: "simulated",
      onStart: () => startVoiceCapture(),
      onStop: ({ reason }) => stopVoiceCapture(reason)
    });
  } catch (err) {
    console.warn("VoicePill skipped:", err);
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

  initFirebaseSafely();

  // Re-verify a previously saved tunnel so the status pill is accurate on load.
  if (appState.deployedTunnelUrl) checkBackendHealth(appState.deployedTunnelUrl);
}

init();