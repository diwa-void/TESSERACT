/* ============================================================
   TESSERACT FRONTEND - STATE, UI WIDGETS & CHAT ENGINE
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
  if (!statusEl) return;
  const prev = statusEl.textContent;
  statusEl.textContent = message;
  clearTimeout(showNotice._timer);
  showNotice._timer = setTimeout(() => {
    if ($("statusText") && $("statusText").textContent === message) {
      $("statusText").textContent = prev;
    }
  }, 3200);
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

// Qwen3 occasionally emits <think> blocks even when disabled; strip them cleanly.
function stripThinkBlock(text) {
  const raw = String(text ?? "");
  if (!/<\/?think>/i.test(raw)) return raw;
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
  if (/<think>/i.test(out)) out = out.split(/<think>/i)[0];
  else if (/<\/think>/i.test(out)) out = out.split(/<\/think>/i).pop();
  out = out.trim();
  return out || "Couldn't get a clean response back. Try sending that again.";
}

function attachCopyHandlers(container, rawCodeBlocks = []) {
  container.querySelectorAll("[data-copy-btn]").forEach(btn => {
    btn.addEventListener("click", async e => {
      e.stopPropagation();
      const wrap = btn.closest(".code-block-wrap");
      const idx = Number(wrap?.dataset.codeIdx ?? -1);
      const textToCopy = (rawCodeBlocks[idx] ?? wrap?.querySelector("code")?.textContent ?? "")
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, ">")
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&");

      try {
        await navigator.clipboard.writeText(textToCopy);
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
   2. METALLIC PAINT HERO LOGO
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

  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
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
   3. VOICE PILL (TAP TO TOGGLE, HOLD TO TALK, SLIDE LEFT = CANCEL)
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
      ${o.waveform ? `<span class="voice-pill__wave">${"<i></i>".repeat(VP_BARS)}</span>` : ""}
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
  let mode = null;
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
   4. THOUGHTLINE CONTROLLER (RESPONSE TIMING & TRACE)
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
  label = "Working…",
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
  const doneText = doneLabel || (showTimer ? "Done in" : "Done");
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

  let traceEl = null;
  let stepsBox = null;
  const trace = [];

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
    trace.push(text);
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

  if (isWorking) {
    startBreath();
    interval = setInterval(() => paint(Math.floor((performance.now() - startedAt) / 100)), 100);
  } else {
    glyph.style.opacity = String(TL_GLYPH_DONE);
  }
  syncOpen();

  return {
    element: root,
    pushStep,
    getSteps: () => trace.slice(),
    getElapsed() {
      return Number(((performance.now() - startedAt) / 1000).toFixed(1));
    },
    settle(finalElapsedSec) {
      if (!isWorking) return;
      isWorking = false;
      clearInterval(interval);
      ro.disconnect();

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
   5. PROMPTBAR CONTROLLER (NO EFFORT PICKER)
   ============================================================ */
const PB_SOURCES = [
  { key: "files", name: "Photos & files", description: "Upload from this device", attach: true },
  { key: "web", name: "Web search", description: "Ground the reply in live results", prefix: "@web " }
];

function mountPromptBar(mountEl, { onSend, onStop, onAttach }) {
  if (!mountEl) return null;
  mountEl.innerHTML = `
    <div class="prompt-bar" id="pbRoot">
      <div class="prompt-bar__menu" id="pbMenu" role="listbox" style="display:none;"></div>
      <div class="prompt-bar__field" id="pbField">
        <textarea class="prompt-bar__input" id="pbInput" rows="1" placeholder="Ask anything (@ for sources)" aria-label="Prompt"></textarea>
        <div class="prompt-bar__bar">
          <button type="button" class="prompt-bar__tool" id="pbPlusBtn" aria-label="Add files and sources" title="Sources & Files">+</button>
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
  const pbSendBtn = mountEl.querySelector("#pbSendBtn");
  const pbGlyphPath = mountEl.querySelector("#pbGlyphPath");

  let menuOpen = false;
  let activeIdx = 0;
  let lastIndex = 0;
  let busy = false;
  let hasAttachment = false;
  let listening = false;
  let dismissed = false;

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
    menuOpen = false;
    pbMenu.style.display = "none";
    pbMenu.innerHTML = "";
    pbPlusBtn.removeAttribute("data-on");
  };

  const parseToken = text => {
    const m = /(^|\s)@([\w-]*)$/.exec(text);
    if (!m) return null;
    return { query: m[2].toLowerCase(), start: m.index + m[1].length };
  };

  const glideToIndex = idx => {
    const rows = [...pbMenu.querySelectorAll(".prompt-bar__row")];
    const indicator = pbMenu.querySelector(".prompt-bar__glide-indicator");
    if (!rows.length || !indicator) return;
    activeIdx = clampNum(idx, 0, rows.length - 1);
    lastIndex = activeIdx;
    rows.forEach((r, i) => r.setAttribute("data-active", String(i === activeIdx)));
    const targetRow = rows[activeIdx];
    indicator.style.transform = `translateY(${targetRow.offsetTop - 6}px)`;
    indicator.style.height = `${targetRow.offsetHeight}px`;
  };

  const renderMenu = (queryStr = "") => {
    menuOpen = true;
    pbMenu.style.display = "block";
    pbPlusBtn.setAttribute("data-on", "");

    const items = PB_SOURCES.filter(s => s.name.toLowerCase().includes(queryStr));

    if (!items.length) {
      pbMenu.innerHTML = `<div class="prompt-bar__empty">No matches for “${escapeHtml(queryStr)}”</div>`;
      return;
    }

    const startIdx = Math.min(lastIndex, items.length - 1);

    pbMenu.innerHTML = `
      <div class="prompt-bar__glide-indicator" aria-hidden="true"></div>
      ${items.map((row, idx) => `
        <button type="button" class="prompt-bar__row" role="option" data-idx="${idx}" data-active="${idx === startIdx}">
          <span class="prompt-bar__row-name">${escapeHtml(row.name)}</span>
          ${row.description ? `<span class="prompt-bar__row-tag">${escapeHtml(row.description)}</span>` : ""}
        </button>
      `).join("")}
    `;

    glideToIndex(startIdx);

    pbMenu.querySelectorAll(".prompt-bar__row").forEach((btn, idx) => {
      btn.addEventListener("pointerenter", () => glideToIndex(idx));
      btn.addEventListener("click", () => {
        const chosen = items[idx];
        const tok = parseToken(pbInput.value);
        const head = tok ? pbInput.value.slice(0, tok.start) : pbInput.value;
        lastIndex = idx;
        pbInput.value = chosen.attach ? head : `${head}${chosen.prefix}`;
        closeMenu();
        if (chosen.attach) onAttach?.();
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
    onSend?.(text, { model: { key: "moondream2", name: "Moondream2" } });
    pbInput.value = "";
    autoResizeInput();
    dismissed = false;
    closeMenu();
    updateSendState();
  };

  pbInput.addEventListener("input", () => {
    dismissed = false;
    autoResizeInput();
    updateSendState();
    const tok = dismissed ? null : parseToken(pbInput.value);
    if (tok) renderMenu(tok.query);
    else if (menuOpen) closeMenu();
  });

  pbInput.addEventListener("keydown", e => {
    if (menuOpen) {
      const rows = pbMenu.querySelectorAll(".prompt-bar__row");
      if (e.key === "ArrowDown" && rows.length) {
        e.preventDefault();
        glideToIndex((activeIdx + 1) % rows.length);
        return;
      }
      if (e.key === "ArrowUp" && rows.length) {
        e.preventDefault();
        glideToIndex((activeIdx - 1 + rows.length) % rows.length);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && rows[activeIdx]) {
        e.preventDefault();
        rows[activeIdx].click();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        dismissed = true;
        closeMenu();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); triggerSend(); }
  });

  pbPlusBtn.addEventListener("click", () => (menuOpen ? closeMenu() : renderMenu("")));
  pbSendBtn.addEventListener("click", triggerSend);
  pbField.addEventListener("click", e => { if (e.target === pbField) pbInput.focus(); });
  document.addEventListener("pointerdown", e => { if (!pbRoot.contains(e.target)) closeMenu(); });

  return {
    getCurrentMeta() {
      return { model: { key: "moondream2", name: "Moondream2" } };
    },
    setBusy(val) { busy = !!val; updateSendState(); },
    setHasAttachment(val) { hasAttachment = !!val; updateSendState(); },
    setDictationState(val) {
      listening = !!val;
      pbRoot.toggleAttribute("data-voice", listening);
      if (listening) closeMenu();
      pbInput.placeholder = listening ? "Listening…" : "Ask anything (@ for sources)";
    },
    appendText(txt) {
      pbInput.value = pbInput.value.trim() ? `${pbInput.value.trimEnd()} ${txt}` : txt;
      autoResizeInput();
      updateSendState();
      pbInput.focus();
    },
    destroy() { closeMenu(); }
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
    showNotice(`File exceeds ${formatBytes(maxSize)} limit`);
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
      if ($("attachmentMeta")) $("attachmentMeta").textContent = `${formatBytes(file.size)} • Vision ready (Moondream2)`;
    } else if (isPdf) {
      const rawText = await file.text();
      const extracted = rawText.replace(/[^\x20-\x7E\n\r]/g, " ").replace(/\s+/g, " ").trim();
      const hasReadable = extracted.length > 40;
      appState.attachedFile = {
        name: file.name,
        size: file.size,
        kind: "pdf",
        content: hasReadable ? extracted.slice(0, MAX_FILE_CHARS) : ""
      };
      $("attachmentThumb")?.classList.remove("visible");
      if ($("attachmentDocIcon")) $("attachmentDocIcon").style.display = "block";
      if ($("attachmentName")) $("attachmentName").textContent = file.name;
      if ($("attachmentMeta")) {
        $("attachmentMeta").textContent = hasReadable
          ? `${formatBytes(file.size)} • PDF text extracted`
          : `${formatBytes(file.size)} • PDF attached (scanned/no text layer)`;
      }
    } else {
      let content = await file.text();
      let truncated = false;
      if (content.length > MAX_FILE_CHARS) {
        content = content.slice(0, MAX_FILE_CHARS);
        truncated = true;
      }
      appState.attachedFile = { name: file.name, size: file.size, kind: "text", content };
      $("attachmentThumb")?.classList.remove("visible");
      if ($("attachmentDocIcon")) $("attachmentDocIcon").style.display = "block";
      if ($("attachmentName")) $("attachmentName").textContent = file.name;
      if ($("attachmentMeta")) {
        $("attachmentMeta").textContent = `${formatBytes(file.size)}${truncated ? " • trimmed to 12k chars" : ""}`;
      }
    }

    $("attachmentTray")?.classList.add("open");
    promptBarApi?.setHasAttachment(true);
  } catch {
    showNotice("Unable to read that file");
    clearAttachedFile();
  }
}

function startVoiceCapture() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showNotice("Speech recognition isn't supported here");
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
        showNotice("Microphone permission denied");
      } else if (ev.error !== "no-speech" && ev.error !== "aborted") {
        showNotice("Voice capture ran into an issue");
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
    showNotice("Couldn't start microphone");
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
  $("menuToggleBtn")?.setAttribute("aria-expanded", "true");
}

function closeDrawer() {
  $("sidebar")?.classList.remove("open");
  $("drawerBackdrop")?.classList.remove("open");
  $("menuToggleBtn")?.setAttribute("aria-expanded", "false");
}

const isDockWide = () => window.matchMedia("(min-width: 900px)").matches;

function setSidebarCollapsed(collapsed) {
  $("sidebar")?.classList.remove("open");
  $("drawerBackdrop")?.classList.remove("open");
  document.querySelector(".app-shell")?.classList.toggle("sidebar-collapsed", collapsed);
  $("menuToggleBtn")?.setAttribute("aria-expanded", String(!collapsed));
}

function saveLocalSessions() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.sessions));
  } catch {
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
    console.warn("Firebase unavailable, falling back to local storage:", err);
    loadLocal();
  }
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function searchWeb(base, query, limit = 4) {
  const res = await fetchWithTimeout(`${base}/search?q=${encodeURIComponent(query)}&limit=${limit}`, 12000);
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) detail = String(body.detail);
    } catch {}
    throw new Error(detail);
  }
  const data = await res.json();
  const list = Array.isArray(data?.results) ? data.results : [];
  return list
    .filter(r => r && r.url && r.title)
    .slice(0, limit)
    .map(r => ({
      title: String(r.title).slice(0, 120),
      url: String(r.url),
      snippet: String(r.snippet || "").slice(0, 500),
      domain: domainOf(r.url)
    }));
}

function groundWithSources(prompt, sources) {
  const block = sources
    .map((s, i) => `[${i + 1}] ${s.title} (${s.domain || s.url})\n${s.snippet || "(no excerpt)"}\n${s.url}`)
    .join("\n\n");
  return `${prompt}\n\n--- Web search results ---\n${block}\n--- end of results ---`;
}

function fetchWithTimeout(url, ms = 5000) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return fetch(url, { signal: AbortSignal.timeout(ms) });
  }
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(id));
}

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
    setBackendStatus(true, "Online");
    return true;
  } catch (err) {
    if (seq !== healthSeq) return false;
    setBackendStatus(false, err?.name === "AbortError" || err?.name === "TimeoutError" ? "Timed out" : "Offline");
    return false;
  }
}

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
  return await checkBackendHealth(url);
}

async function deployTunnelSignal() {
  const inputEl = $("tunnelUrl");
  const raw = (inputEl?.value || "").trim();
  if (!raw) {
    inputEl?.focus();
    showNotice("Paste a tunnel URL first");
    return false;
  }
  if (!normalizeTunnelUrl(raw)) {
    inputEl?.focus();
    showNotice("That URL doesn't look valid");
    return false;
  }
  return await connectTunnel(raw, { rewriteInput: true });
}

function attachSources(group, sources) {
  if (!Array.isArray(sources) || !sources.length) return;
  const wrap = document.createElement("div");
  wrap.className = "msg-sources";
  sources.forEach(s => {
    const link = document.createElement("a");
    link.className = "msg-source";
    link.href = s.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = s.domain || s.title || "source";
    link.title = s.title || s.url;
    wrap.appendChild(link);
  });
  group.appendChild(wrap);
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
        label: "Working…",
        doneLabel: "Done in",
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

    if (m.role === "assistant") attachSources(group, m.sources);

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

const CHAT_TYPES = [
  { label: "Debug", re: /\b(debug|bug|error|exception|traceback|stack ?trace|not working|doesn'?t work|crash|fix|fails?|undefined|segfault|syntax)\b/i },
  { label: "SQL", re: /\b(sql|mysql|query|select\s.+\sfrom|database|joins?|schema|postgres|sqlite)\b/i },
  { label: "Code", re: /(```|\b(code|function|script|python|javascript|java|c\+\+|html|css|react|node|api|algorithm|regex|class|loop|array|compile|program)\b)/i },
  { label: "ML", re: /\b(machine learning|ml|ai|neural|deep learning|model|dataset|training|regression|classification|nlp|llm|pandas|numpy|data science)\b/i },
  { label: "Math", re: /\b(math|solve|equation|integral|derivative|matrix|probability|calculate|proof|theorem)\b|[0-9]\s*[+\-*/^=]\s*[0-9]/i },
  { label: "Study", re: /\b(explain|what is|what are|how does|difference between|summari[sz]e|notes|exam|unit|syllabus|topic|concept|theory|define)\b/i },
  { label: "Draft", re: /\b(write|draft|email|essay|letter|report|resume|cv|rewrite|paraphrase|proofread|caption|story|poem)\b/i },
  { label: "Plan", re: /\b(plan|schedule|roadmap|timetable|itinerary|ideas?|brainstorm|suggest|recommend)\b/i }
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
  const raw = (rawText || "").trim();
  const webToken = /(^|\s)@web\b\s*/i;
  const wantsWeb = webToken.test(raw);
  const trimmed = (wantsWeb ? raw.replace(webToken, "$1") : raw).replace(/[ \t]{2,}/g, " ").trim();
  const webQuery = wantsWeb ? trimmed : "";
  const file = appState.attachedFile;
  const sess = getActiveSession();
  if (wantsWeb && !trimmed) {
    showNotice("Add what you want to search for");
    return;
  }
  if ((!trimmed && !file && !payloadOverride) || appState.isGenerating || !sess) return;

  const userPrompt = trimmed || `Analyze this attached file (${file.name}).`;
  let payloadContent = payloadOverride || userPrompt;

  if (!payloadOverride && file) {
    if (file.kind === "image") {
      payloadContent = userPrompt;
    } else if (file.kind === "pdf") {
      payloadContent = file.content
        ? `${userPrompt}\n\n--- Attached PDF Text: ${file.name} ---\n\`\`\`\n${file.content}\n\`\`\``
        : `${userPrompt}\n\n[Attached PDF: ${file.name} (${formatBytes(file.size)}) — no extractable text layer]`;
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

  const feed = $("chatFeed");
  const streamGroup = document.createElement("div");
  streamGroup.className = "msg-group assistant";
  streamGroup.id = "typingNode";

  const thought = createThoughtLineElement({
    label: "Working…",
    doneLabel: "Done in",
    steps: [],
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

  let sources = [];
  try {
    const base = normalizeTunnelUrl(appState.deployedTunnelUrl || $("tunnelUrl")?.value);
    if (!base) throw new Error("No tunnel URL connected");

    if (wantsWeb) {
      thought.pushStep(`Searching the web for “${webQuery}”`);
      try {
        sources = await searchWeb(base, webQuery);
        thought.pushStep(sources.length ? `Read ${sources.length} results` : "Search returned nothing");
        if (sources.length) payloadContent = groundWithSources(payloadContent, sources);
      } catch (err) {
        thought.pushStep(`Search unavailable (${err.message})`);
      }
    }

    const apiMessages = sess.messages.map((m, i) => ({
      role: m.role,
      content: i === sess.messages.length - 1 && m.role === "user" ? payloadContent : (m.payloadOverride || m.content)
    }));

    const bodyPayload = {
      app_name: "default",
      model: "moondream2",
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
      thought: { elapsedSec: finalElapsed, steps: thought.getSteps() },
      sources: sources.length ? sources : undefined
    });
    await persistSession(sess);
  } catch (err) {
    const elapsed = thought.getElapsed();
    thought.settle(elapsed);
    const isAborted = err.name === "AbortError";
    const fallbackMsg = isAborted
      ? (accumulatedReply ? `${accumulatedReply}\n\n*(Stopped)*` : "Stopped response.")
      : `Couldn't reach the backend (${err.message}). Check your Colab tunnel URL in the sidebar and click Connect.`;

    sess.messages.push({
      role: "assistant",
      content: fallbackMsg,
      thought: { elapsedSec: elapsed }
    });
    await persistSession(sess);
  } finally {
    $("typingNode")?.remove();
    activeAbortController = null;
    appState.isGenerating = false;
    promptBarApi?.setBusy(false);
    renderMessages();
  }
}

function bindEvents() {
  if ($("menuToggleBtn")) {
    $("menuToggleBtn").onclick = () => {
      if (isDockWide()) {
        setSidebarCollapsed(false);
        return;
      }
      if ($("sidebar")?.classList.contains("open")) closeDrawer();
      else openDrawer();
    };
  }
  if ($("closeDrawerBtn")) {
    $("closeDrawerBtn").onclick = () => {
      if (isDockWide()) {
        setSidebarCollapsed(true);
        return;
      }
      closeDrawer();
    };
  }
  if ($("drawerBackdrop")) $("drawerBackdrop").onclick = closeDrawer;
  if ($("newChatBtn")) $("newChatBtn").onclick = createNewSession;

  if ($("fileInput")) $("fileInput").onchange = e => handleFileSelected(e.target.files?.[0]);
  if ($("removeFileBtn")) $("removeFileBtn").onclick = clearAttachedFile;

  let tunnelTimer = 0;
  $("tunnelUrl")?.addEventListener("input", e => {
    clearTimeout(tunnelTimer);
    if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop") {
      connectTunnel(e.target.value, { rewriteInput: true });
      return;
    }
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

  if ($("deployTunnelBtn")) {
    $("deployTunnelBtn").onclick = async () => {
      const btn = $("deployTunnelBtn");
      btn.disabled = true;
      btn.textContent = "Connecting…";
      try {
        const ok = await deployTunnelSignal();
        btn.textContent = ok ? "Connected" : "Connect";
      } finally {
        btn.disabled = false;
      }
    };
  }

  document.querySelectorAll(".suggestion-pill").forEach(pill => {
    pill.onclick = () => sendMessage(pill.dataset.prompt, promptBarApi?.getCurrentMeta() || {});
  });

  if ($("authActionBtn")) {
    $("authActionBtn").onclick = () => {
      if (appState.user && auth && fbMod) fbMod.signOut(auth);
      else $("authModal")?.classList.add("open");
    };
  }
  if ($("closeAuthModal")) $("closeAuthModal").onclick = () => $("authModal")?.classList.remove("open");

  if ($("loginBtn")) {
    $("loginBtn").onclick = async () => {
      if (!auth || !fbMod) return ($("authError").textContent = "Firebase config isn't set up yet.");
      try { await fbMod.signInWithEmailAndPassword(auth, $("authEmail").value.trim(), $("authPassword").value); }
      catch (err) { $("authError").textContent = err.message; }
    };
  }
  if ($("signupBtn")) {
    $("signupBtn").onclick = async () => {
      if (!auth || !fbMod) return ($("authError").textContent = "Firebase config isn't set up yet.");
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
      onAttach: () => $("fileInput")?.click()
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
      onStart: () => startVoiceCapture(),
      onStop: ({ reason }) => stopVoiceCapture(reason)
    });
  } catch (err) {
    console.warn("VoicePill skipped:", err);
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

  if (appState.deployedTunnelUrl) checkBackendHealth(appState.deployedTunnelUrl);
}

init();
