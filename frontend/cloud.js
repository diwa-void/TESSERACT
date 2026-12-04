// TESSERACT cloud sync helpers.
//
// Pure functions only: no DOM, no network, no Firebase import. app.js uses them
// and test_cloud_units.mjs checks them, so a config paste or an auth failure is
// covered without a browser or a real project.

export const CONFIG_KEY = "tesseract_firebase_config_v1";
export const MIGRATION_KEY = "tesseract_cloud_migrated_v1";

// The four keys the web SDK refuses to start without.
export const REQUIRED_KEYS = ["apiKey", "authDomain", "projectId", "appId"];

// Keys the SDK understands; anything else in the pasted object is dropped.
const KNOWN_KEYS = [
  "apiKey",
  "authDomain",
  "projectId",
  "storageBucket",
  "messagingSenderId",
  "appId",
  "measurementId"
];

const PLACEHOLDER_RE = /YOUR_|<[^>]*>|\.\.\./;

/** True when a config is missing or still the shipped placeholder. */
export function isPlaceholderConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return true;
  const apiKey = String(cfg.apiKey ?? "").trim();
  if (!apiKey) return true;
  return apiKey === "YOUR_API_KEY" || PLACEHOLDER_RE.test(apiKey);
}

/**
 * Turn whatever the Firebase console showed into a config object.
 *
 * Accepts the whole snippet (`const firebaseConfig = {...};`), the bare object,
 * or JSON pasted from anywhere. Unquoted keys, single quotes, trailing commas
 * and comments are all tolerated because that is what the console prints.
 */
export function parseFirebaseConfig(raw) {
  let text = String(raw ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("Paste the firebaseConfig object from the Firebase console first.");
  if (text.length > 4000) throw new Error("That is too long to be a firebaseConfig object.");

  // Drop the surrounding statement and any trailing semicolon.
  text = text
    .replace(/^export\s+/i, "")
    .replace(/^(?:const|let|var)\s+[\w$]+\s*=\s*/i, "")
    .replace(/;+\s*$/, "")
    .trim();

  // Opening line of the console snippet sometimes includes the variable only.
  if (!text.startsWith("{")) {
    const brace = text.indexOf("{");
    if (brace === -1) throw new Error("That does not look like a firebaseConfig object — it needs { } braces.");
    text = text.slice(brace);
  }
  const close = text.lastIndexOf("}");
  if (close !== -1) text = text.slice(0, close + 1);

  const asJson = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
    .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, body) => `"${body.replace(/"/g, '\\"')}"`)
    .replace(/,\s*([}\]])/g, "$1");

  let parsed;
  try {
    parsed = JSON.parse(asJson);
  } catch {
    throw new Error("That firebaseConfig could not be read. Copy it again without the surrounding code.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("That firebaseConfig should be an object with apiKey, projectId and appId.");
  }

  const config = {};
  for (const key of KNOWN_KEYS) {
    const value = parsed[key];
    if (typeof value === "string" && value.trim()) config[key] = value.trim();
  }
  if (!config.authDomain && config.projectId) config.authDomain = `${config.projectId}.firebaseapp.com`;

  const missing = REQUIRED_KEYS.filter(key => !config[key] || PLACEHOLDER_RE.test(config[key]));
  if (missing.length) {
    throw new Error(`That config is missing ${missing.join(", ")} — copy the whole object from the console.`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(config.projectId)) {
    throw new Error("The projectId doesn't look right — it is the short id from the Firebase console.");
  }
  return config;
}

/** The handful of characters that make a config readable in a status line. */
export function describeConfig(cfg) {
  if (!cfg || !cfg.projectId) return "";
  return cfg.projectId;
}

/**
 * The same config as a module every device can load.
 *
 * Dropping this file next to index.html means a second device finds the project
 * by itself instead of asking for the config again. It is a public web config,
 * not a secret, so committing it is fine.
 */
export function configModuleSource(cfg) {
  const clean = {};
  for (const key of KNOWN_KEYS) {
    if (cfg && typeof cfg[key] === "string" && cfg[key]) clean[key] = cfg[key];
  }
  return (
    "// TESSERACT Firebase project.\n" +
    "// Keep this file next to index.html so every device finds the same project.\n" +
    "// It is a public web config, safe to commit; it contains no credentials.\n\n" +
    `export default ${JSON.stringify(clean, null, 2)};\n`
  );
}

function codeOf(err) {
  const code = String(err?.code ?? "").trim();
  if (code) return code.replace(/^(?:auth|firestore)\//, "").toLowerCase();
  const message = String(err?.message ?? "");
  const match = /auth\/[\w.-]+/.exec(message) || /FIRESTORE \(([\w.-]+)\)/.exec(message);
  if (match) return match[0].replace(/^(?:auth|firestore)\//, "").toLowerCase();
  return "";
}

// Firebase decorates some codes (`api-key-not-valid.-please-pass-a-valid-api-key.`),
// so these match on the part that is stable instead of the whole string.
const AUTH_MESSAGES = [
  [/api-key-not-valid|invalid-api-key/, "That apiKey doesn't belong to this project — paste the firebaseConfig from the console again."],
  [/unauthorized-domain/, "This site isn't an authorized domain. Add it under Firebase → Authentication → Settings → Authorized domains."],
  [/operation-not-allowed/, "Email/password sign-in is off. Enable it under Firebase → Authentication → Sign-in method."],
  [/email-already-in-use/, "That email already has an account — press Sign in instead."],
  [/weak-password/, "Use a password with at least 6 characters."],
  [/wrong-password|invalid-credential|user-not-found|invalid-login-credentials/, "Email or password is incorrect."],
  [/invalid-email/, "That email address doesn't look valid."],
  [/missing-password/, "Enter your password."],
  [/missing-email/, "Enter your email address."],
  [/too-many-requests/, "Too many attempts. Wait a minute and try again."],
  [/network-request-failed|unavailable|deadline-exceeded/, "Couldn't reach Firebase. Check your connection and try again."],
  [/configuration-not-found|no-app|invalid-configuration/, "That project has no Authentication or Firestore set up yet."],
  [/permission-denied/, "Firestore is blocking this account. Publish firestore.rules in the Firebase console."],
  [/unauthenticated/, "Your session expired. Sign in again."],
  [/user-disabled/, "That account has been disabled."],
  [/requires-recent-login/, "Sign in again before changing that."],
  [/popup-closed-by-user|cancelled-popup-request/, "Sign-in was cancelled."]
];

/** A signed-in person should never see a raw Firebase code. */
export function authErrorMessage(err) {
  const code = codeOf(err);
  if (code) {
    for (const [pattern, message] of AUTH_MESSAGES) {
      if (pattern.test(code)) return message;
    }
  }
  const message = String(err?.message ?? "").trim();
  if (message && message.length < 180 && !/^Firebase: /.test(message)) return message.replace(/\s+/g, " ");
  return "Something went wrong. Try again.";
}

/** Email and password checks that run before any network call. */
export function validateCredentials(rawEmail, rawPassword, { creating = false } = {}) {
  const email = String(rawEmail ?? "").trim();
  const password = String(rawPassword ?? "");
  if (!email) throw new Error("Enter your email address.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error("That email address doesn't look valid.");
  if (!password) throw new Error("Enter your password.");
  if (creating && password.length < 6) throw new Error("Use a password with at least 6 characters.");
  return { email, password };
}

/**
 * Which local chats still have to go up on first sign-in.
 *
 * A chat is uploaded when the account has never seen it, or when the local copy
 * is newer than the cloud one. A newer cloud copy always wins so a second device
 * is never rolled back.
 */
export function threadsToUpload(local, remote) {
  const cloud = remote instanceof Map ? remote : new Map(remote || []);
  const seen = new Set();
  const out = [];
  for (const session of Array.isArray(local) ? local : []) {
    if (!session || !session.id || seen.has(session.id)) continue;
    seen.add(session.id);
    const other = cloud.get(session.id);
    if (!other) {
      out.push(session);
      continue;
    }
    if ((Number(session.updatedAt) || 0) > (Number(other.updatedAt) || 0)) out.push(session);
  }
  return out;
}

/** What the account document holds. Never a password: Firebase Auth owns that. */
export function profilePayload(user, { created = false, now = Date.now() } = {}) {
  const payload = {
    uid: String(user?.uid ?? ""),
    email: String(user?.email ?? "").trim(),
    emailVerified: !!user?.emailVerified,
    lastSeenAt: now
  };
  if (user?.displayName) payload.displayName = String(user.displayName);
  if (created) payload.createdAt = now;
  return payload;
}
