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
   1. AURORA BACKGROUND (WEBGL2 + 2D FALLBACK)
   ============================================================ */
const AURORA_VERTEX = `#version 300 es
in vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}`;

const AURORA_FRAGMENT = `#version 300 es
precision highp float;

uniform float uTime;
uniform float uAmplitude;
uniform vec3 uColorStops[3];
uniform vec2 uResolution;
uniform float uBlend;
uniform float uHeight;
uniform float uGlow;
uniform float uScale;
uniform float uBrightness;
uniform vec2 uMouse;

out vec4 fragColor;

vec3 permute(vec3 x) {
  return mod(((x * 34.0) + 1.0) * x, 289.0);
}

float snoise(vec2 v) {
  const vec4 C = vec4(
    0.211324865405187, 0.366025403784439,
    -0.577350269189626, 0.024390243902439
  );
  vec2 i  = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod(i, 289.0);

  vec3 p = permute(
    permute(i.y + vec3(0.0, i1.y, 1.0)) +
    i.x + vec3(0.0, i1.x, 1.0)
  );

  vec3 m = max(
    0.5 - vec3(
      dot(x0, x0),
      dot(x12.xy, x12.xy),
      dot(x12.zw, x12.zw)
    ),
    0.0
  );
  m = m * m;
  m = m * m;

  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);

  vec3 g;
  g.x  = a0.x  * x0.x  + h.x  * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

struct ColorStop {
  vec3 color;
  float position;
};

#define COLOR_RAMP(colors, factor, finalColor) {              \
  int index = 0;                                            \
  for (int i = 0; i < 2; i++) {                               \
     ColorStop currentColor = colors[i];                    \
     bool isInBetween = currentColor.position <= factor;    \
     index = int(mix(float(index), float(i), float(isInBetween))); \
  }                                                         \
  ColorStop currentColor = colors[index];                   \
  ColorStop nextColor = colors[index + 1];                  \
  float range = nextColor.position - currentColor.position; \
  float lerpFactor = (factor - currentColor.position) / max(range, 0.0001); \
  finalColor = mix(currentColor.color, nextColor.color, clamp(lerpFactor, 0.0, 1.0)); \
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec2 pointerOffset = (uMouse - 0.5) * vec2(0.16, 0.08);
  vec2 sampleUv = clamp(uv + pointerOffset * 0.35, 0.0, 1.0);

  ColorStop colors[3];
  colors[0] = ColorStop(uColorStops[0], 0.0);
  colors[1] = ColorStop(uColorStops[1], 0.5);
  colors[2] = ColorStop(uColorStops[2], 1.0);

  vec3 rampColor;
  COLOR_RAMP(colors, sampleUv.x, rampColor);

  float scale = max(uScale, 0.05);
  float wave = snoise(vec2((uv.x + pointerOffset.x) * 2.0 * scale + uTime * 0.1, uTime * 0.25)) * 0.5 * uAmplitude;
  wave = exp(wave);

  float topDist = 1.0 - uv.y;
  float heightScale = max(uHeight, 0.05);
  float vertical = topDist / heightScale + pointerOffset.y;
  float height = vertical * 2.0 - wave + 0.2;
  float intensity = 0.6 * height;

  float midPoint = 0.20;
  float halfBlend = max(uBlend * 0.5, 0.001);
  float auroraAlpha = smoothstep(midPoint - halfBlend, midPoint + halfBlend, intensity);

  float bandDist = abs(intensity - midPoint);
  float glowMask = exp(-bandDist * mix(6.5, 2.2, clamp(uGlow, 0.0, 1.5))) * uGlow;

  vec3 auroraColor = intensity * rampColor * uBrightness;
  auroraColor += rampColor * glowMask * 0.48 * uBrightness;

  float outAlpha = clamp(auroraAlpha + glowMask * 0.32, 0.0, 1.0);
  fragColor = vec4(auroraColor * outAlpha, outAlpha);
}`;

function parseHexRgb(hex) {
  let h = String(hex || "").trim().replace("#", "");
  if (h.length === 3) h = h.replace(/./g, c => c + c);
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0.32, 0.15, 1.0];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function mountAurora2DFallback(container, canvas, settings) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  let raf = 0;
  let pointerX = 0.5;

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(container.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(container.clientHeight * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const render = now => {
    const t = now * 0.001 * settings.speed;
    const w = container.clientWidth;
    const h = container.clientHeight;
    ctx.clearRect(0, 0, w, h);

    const shift = Math.sin(t * 0.4) * 0.12 + (pointerX - 0.5) * 0.15;
    const bandH = h * Math.min(1, settings.height * 1.45);
    const grad = ctx.createLinearGradient(w * (0.1 + shift), 0, w * (0.9 + shift), bandH);
    grad.addColorStop(0, settings.colorStops[0] || "#5227FF");
    grad.addColorStop(0.5, settings.colorStops[1] || "#3b82f6");
    grad.addColorStop(1, settings.colorStops[2] || "#5227FF");

    const vMask = ctx.createLinearGradient(0, 0, 0, bandH);
    vMask.addColorStop(0, `rgba(255,255,255,${Math.min(0.85, 0.65 * settings.brightness)})`);
    vMask.addColorStop(0.65, "rgba(255,255,255,0.25)");
    vMask.addColorStop(1, "rgba(255,255,255,0)");

    ctx.save();
    ctx.globalAlpha = Math.min(0.9, 0.62 * settings.brightness);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, bandH);
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillStyle = vMask;
    ctx.fillRect(0, 0, w, bandH);
    ctx.restore();

    raf = requestAnimationFrame(render);
  };

  const onMove = e => {
    const r = container.getBoundingClientRect();
    if (!r.width || !r.height) return;
    pointerX = clampNum((e.clientX - r.left) / r.width, 0, 1);
  };

  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", onMove, { passive: true });
  resize();
  raf = requestAnimationFrame(render);

  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", resize);
    window.removeEventListener("pointermove", onMove);
    canvas.remove();
  };
}

function mountAurora(container, opts = {}) {
  if (!container) return () => {};
  const settings = {
    colorStops: Array.isArray(opts.colorStops) && opts.colorStops.length >= 3
      ? opts.colorStops.slice(0, 3)
      : ["#5227FF", "#3b82f6", "#5227FF"],
    amplitude: opts.amplitude ?? 1.3,
    blend: opts.blend ?? 0.53,
    height: opts.height ?? 0.54,
    speed: opts.speed ?? 1,
    glow: opts.glow ?? 0.7,
    scale: opts.scale ?? 1.1,
    brightness: opts.brightness ?? 1.1
  };

  const canvas = document.createElement("canvas");
  canvas.className = "aurora-bg__canvas";
  canvas.setAttribute("aria-hidden", "true");
  container.appendChild(canvas);

  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    depth: false,
    stencil: false
  });
  if (!gl) {
    return mountAurora2DFallback(container, canvas, settings);
  }

  const vs = safeCreateShader(gl, gl.VERTEX_SHADER, AURORA_VERTEX);
  const fs = safeCreateShader(gl, gl.FRAGMENT_SHADER, AURORA_FRAGMENT);
  const program = gl.createProgram();
  if (!vs || !fs || !program) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    if (program) gl.deleteProgram(program);
    return mountAurora2DFallback(container, canvas, settings);
  }

  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.bindAttribLocation(program, 0, "position");
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return mountAurora2DFallback(container, canvas, settings);
  }

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);

  const loc = {
    uTime: gl.getUniformLocation(program, "uTime"),
    uAmplitude: gl.getUniformLocation(program, "uAmplitude"),
    uColorStops: gl.getUniformLocation(program, "uColorStops"),
    uResolution: gl.getUniformLocation(program, "uResolution"),
    uBlend: gl.getUniformLocation(program, "uBlend"),
    uHeight: gl.getUniformLocation(program, "uHeight"),
    uGlow: gl.getUniformLocation(program, "uGlow"),
    uScale: gl.getUniformLocation(program, "uScale"),
    uBrightness: gl.getUniformLocation(program, "uBrightness"),
    uMouse: gl.getUniformLocation(program, "uMouse")
  };

  const colorStopsArray = new Float32Array(
    settings.colorStops.flatMap(hex => parseHexRgb(hex))
  );

  let width = 1;
  let height = 1;
  let rafId = 0;
  let alive = true;
  let targetMouseX = 0.5;
  let targetMouseY = 0.5;
  let smoothMouseX = 0.5;
  let smoothMouseY = 0.5;

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(container.clientWidth * dpr));
    const h = Math.max(1, Math.round(container.clientHeight * dpr));
    if (w !== width || h !== height) {
      width = w;
      height = h;
      canvas.width = w;
      canvas.height = h;
    }
  };

  const updatePointer = (clientX, clientY) => {
    const r = container.getBoundingClientRect();
    if (!r.width || !r.height) return;
    targetMouseX = clampNum((clientX - r.left) / r.width, 0, 1);
    targetMouseY = clampNum(1 - (clientY - r.top) / r.height, 0, 1);
  };

  const onPointerMove = e => updatePointer(e.clientX, e.clientY);
  const onTouchMove = e => {
    if (e.touches?.length) updatePointer(e.touches[0].clientX, e.touches[0].clientY);
  };

  const ro = new ResizeObserver(resize);
  ro.observe(container);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("touchmove", onTouchMove, { passive: true });

  resize();

  const render = now => {
    rafId = 0;
    if (!alive) return;

    smoothMouseX += (targetMouseX - smoothMouseX) * 0.06;
    smoothMouseY += (targetMouseY - smoothMouseY) * 0.06;

    gl.viewport(0, 0, width, height);
    gl.useProgram(program);
    gl.bindVertexArray(vao);

    gl.uniform1f(loc.uTime, now * 0.01 * settings.speed * 0.1);
    gl.uniform1f(loc.uAmplitude, settings.amplitude);
    gl.uniform3fv(loc.uColorStops, colorStopsArray);
    gl.uniform2f(loc.uResolution, width, height);
    gl.uniform1f(loc.uBlend, settings.blend);
    gl.uniform1f(loc.uHeight, settings.height);
    gl.uniform1f(loc.uGlow, settings.glow);
    gl.uniform1f(loc.uScale, settings.scale);
    gl.uniform1f(loc.uBrightness, settings.brightness);
    gl.uniform2f(loc.uMouse, smoothMouseX, smoothMouseY);

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    rafId = requestAnimationFrame(render);
  };

  rafId = requestAnimationFrame(render);

  return () => {
    alive = false;
    cancelAnimationFrame(rafId);
    ro.disconnect();
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("touchmove", onTouchMove);
    gl.deleteBuffer(vbo);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    canvas.remove();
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
    const base = settings.dpr ?? Math.min(window.devicePixelRatio || 1, 2);
    let ratio = Math.max(base, 2);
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
  if (appState.user && db && fbMod) {
    await fbMod.setDoc(fbMod.doc(db, "users", appState.user.uid, "threads", session.id), session);
  }
}

async function removeSession(id, e) {
  e.stopPropagation();
  appState.sessions = appState.sessions.filter(s => s.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.sessions));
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
  } catch (err) {
    console.warn("Firebase unavailable, using local storage:", err);
    loadLocal();
  }
}

async function checkBackendHealth() {
  const base = (appState.deployedTunnelUrl || $("tunnelUrl")?.value || "").trim().replace(/\/+$/, "");
  if (!base) {
    $("statusDot")?.classList.add("offline");
    if ($("statusText")) $("statusText").textContent = "Offline";
    return false;
  }
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error();
    $("statusDot")?.classList.remove("offline");
    if ($("statusText")) $("statusText").textContent = appState.thinkingMode ? "Thinking" : "Online";
    return true;
  } catch {
    $("statusDot")?.classList.add("offline");
    if ($("statusText")) $("statusText").textContent = "Offline";
    return false;
  }
}

async function deployTunnelSignal() {
  const inputEl = $("tunnelUrl");
  const rawUrl = (inputEl?.value || "").trim().replace(/\/+$/, "");
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    inputEl?.focus();
    return;
  }

  inputEl.value = rawUrl;
  localStorage.setItem(URL_KEY, rawUrl);
  appState.deployedTunnelUrl = rawUrl;

  window.dispatchEvent(
    new CustomEvent("tesseract:deploy-url", { detail: { url: rawUrl } })
  );

  await checkBackendHealth();
}

function attachHoldButton(btnEl, { holdTime = 2000, releaseTime = 200, resetAfter = 1200, onComplete } = {}) {
  if (!btnEl) return;
  const TAP_MS = 220;
  const HIT_PAD = 10;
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
    setPhase("idle");
    drive(0, releaseTime, EASE_OUT);
    if (!drifted && heldMs < TAP_MS) {
      setPhase("done", inputKind);
      onComplete?.();
      resetTimer = setTimeout(() => {
        setPhase("idle");
        drive(0, releaseTime, EASE_OUT);
      }, resetAfter);
    }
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
  btnEl.addEventListener("pointerleave", e => {
    if (e.pointerType !== "touch") releasePointer(e, true);
  });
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

  $("stageScroll").scrollTop = $("stageScroll").scrollHeight;
}

function extractStreamDelta(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed === "data: [DONE]") return "";
  const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
  if (!payload || payload === "[DONE]") return "";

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

  feed.appendChild(streamGroup);
  $("stageScroll").scrollTop = $("stageScroll").scrollHeight;

  let accumulatedReply = "";
  let serverLatency = null;

  try {
    const base = (appState.deployedTunnelUrl || $("tunnelUrl")?.value || "").trim().replace(/\/+$/, "");
    const apiMessages = sess.messages.map((m, i) => ({
      role: m.role,
      content: i === sess.messages.length - 1 && m.role === "user" ? payloadContent : (m.payloadOverride || m.content)
    }));

    const bodyPayload = {
      app_name: $("personaSelect").value,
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
            $("stageScroll").scrollTop = $("stageScroll").scrollHeight;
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
      : `Connection interrupted (${err.message}). Paste your Colab tunnel URL and click or hold Deploy in the sidebar.`;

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
  $("menuToggleBtn").onclick = () => {
    if ($("sidebar").classList.contains("open")) closeDrawer();
    else openDrawer();
  };
  $("closeDrawerBtn").onclick = closeDrawer;
  $("drawerBackdrop").onclick = closeDrawer;
  $("newChatBtn").onclick = createNewSession;

  $("fileInput").onchange = e => handleFileSelected(e.target.files?.[0]);
  $("removeFileBtn").onclick = clearAttachedFile;

  $("tunnelUrl").addEventListener("input", e => {
    const val = e.target.value.trim();
    localStorage.setItem(URL_KEY, val);
  });

  $("tunnelUrl").addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      deployTunnelSignal();
    }
  });

  attachHoldButton($("deployTunnelBtn"), {
    holdTime: 2000,
    releaseTime: 200,
    resetAfter: 1200,
    onComplete: () => {
      deployTunnelSignal();
    }
  });

  $("personaSelect").onchange = e => {
    const s = getActiveSession();
    if (s) { s.persona = e.target.value; persistSession(s); }
  };

  document.querySelectorAll(".suggestion-pill").forEach(pill => {
    pill.onclick = () => sendMessage(pill.dataset.prompt, promptBarApi?.getCurrentMeta() || {});
  });

  $("thinkingToggleBtn").onclick = () => {
    appState.thinkingMode = !appState.thinkingMode;
    $("thinkingToggleBtn").classList.toggle("active", appState.thinkingMode);
    $("thinkingToggleBtn").setAttribute("aria-pressed", String(appState.thinkingMode));
    $("statusText").textContent = appState.thinkingMode ? "Thinking" : "Online";
  };

  $("authActionBtn").onclick = () => {
    if (appState.user && auth && fbMod) fbMod.signOut(auth);
    else $("authModal").classList.add("open");
  };
  $("closeAuthModal").onclick = () => $("authModal").classList.remove("open");

  $("loginBtn").onclick = async () => {
    if (!auth || !fbMod) return ($("authError").textContent = "Add your Firebase config first.");
    try { await fbMod.signInWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
    catch (err) { $("authError").textContent = err.message; }
  };
  $("signupBtn").onclick = async () => {
    if (!auth || !fbMod) return ($("authError").textContent = "Add your Firebase config first.");
    try { await fbMod.createUserWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
    catch (err) { $("authError").textContent = err.message; }
  };
}

function init() {
  const tunnelEl = $("tunnelUrl");
  if (tunnelEl) {
    const savedUrl = (localStorage.getItem(URL_KEY) || "").trim().replace(/\/+$/, "");
    if (savedUrl) {
      tunnelEl.value = savedUrl;
      appState.deployedTunnelUrl = savedUrl;
    } else {
      const initialVal = tunnelEl.value.trim().replace(/\/+$/, "");
      localStorage.setItem(URL_KEY, initialVal);
      appState.deployedTunnelUrl = initialVal;
    }
  }
  closeDrawer();

  promptBarApi = mountPromptBar($("promptBarMount"), {
    onSend: (text, meta) => sendMessage(text, meta),
    onStop: () => {
      activeAbortController?.abort();
    },
    onAttach: () => $("fileInput").click(),
    onDictate: active => toggleDictation(active),
    onEffortChange: level => {
      appState.thinkingMode = level === "High" || level === "Extra" || level === "Max";
      $("thinkingToggleBtn").classList.toggle("active", appState.thinkingMode);
      $("thinkingToggleBtn").setAttribute("aria-pressed", String(appState.thinkingMode));
    }
  });

  try {
    mountAurora($("auroraMount"), {
      colorStops: ["#5227FF", "#3b82f6", "#5227FF"],
      amplitude: 1.3,
      blend: 0.53,
      height: 0.54,
      speed: 1,
      glow: 0.7,
      scale: 1.1,
      brightness: 1.1
    });
  } catch (err) {
    console.warn("Aurora skipped:", err);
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

  bindEvents();
  checkBackendHealth();
  initFirebaseSafely();
}

init();