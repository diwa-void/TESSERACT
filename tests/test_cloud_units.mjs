// Unit tests for cloud.js (Firebase config parsing, auth messages, migration).
//
//   bun tests/test_cloud_units.mjs        (or: node tests/test_cloud_units.mjs)

import assert from "node:assert/strict";
import {
  authErrorMessage,
  configModuleSource,
  describeConfig,
  isPlaceholderConfig,
  parseFirebaseConfig,
  profilePayload,
  threadsToUpload,
  validateCredentials
} from "../frontend/cloud.js";

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

const GOOD = {
  apiKey: "AIzaSyD-example-key-value",
  authDomain: "tess-123.firebaseapp.com",
  projectId: "tess-123",
  appId: "1:123456:web:abc123"
};

// ---------------------------------------------------------------- config parse

test("reads the console snippet with const and a trailing semicolon", () => {
  const config = parseFirebaseConfig(`
    const firebaseConfig = {
      apiKey: "AIzaSyD-example-key-value",
      authDomain: "tess-123.firebaseapp.com",
      projectId: "tess-123",
      storageBucket: "tess-123.appspot.com",
      messagingSenderId: "123456",
      appId: "1:123456:web:abc123"
    };
  `);
  assert.deepEqual(config, { ...GOOD, storageBucket: "tess-123.appspot.com", messagingSenderId: "123456" });
});

test("reads plain JSON", () => {
  assert.deepEqual(parseFirebaseConfig(JSON.stringify(GOOD)), GOOD);
});

test("tolerates single quotes, unquoted keys, comments and trailing commas", () => {
  const config = parseFirebaseConfig(`{
    // from the console
    apiKey: 'AIzaSyD-example-key-value',
    authDomain: 'tess-123.firebaseapp.com',
    projectId: 'tess-123',
    appId: '1:123456:web:abc123',
  }`);
  assert.equal(config.apiKey, GOOD.apiKey);
  assert.equal(config.projectId, "tess-123");
});

test("drops keys the SDK does not use", () => {
  const config = parseFirebaseConfig(JSON.stringify({ ...GOOD, databaseURL: "https://x.firebaseio.com" }));
  assert.equal(config.databaseURL, undefined);
});

test("fills authDomain from projectId", () => {
  const config = parseFirebaseConfig(JSON.stringify({ apiKey: GOOD.apiKey, projectId: "tess-123", appId: GOOD.appId }));
  assert.equal(config.authDomain, "tess-123.firebaseapp.com");
});

test("rejects an empty paste", () => {
  assert.throws(() => parseFirebaseConfig("   "), /Paste the firebaseConfig/);
});

test("rejects text that is not an object", () => {
  assert.throws(() => parseFirebaseConfig("hello there"), /braces/);
});

test("rejects a config with missing keys", () => {
  assert.throws(() => parseFirebaseConfig(JSON.stringify({ apiKey: GOOD.apiKey })), /missing authDomain, projectId, appId/);
});

test("rejects the shipped placeholder values", () => {
  assert.throws(
    () => parseFirebaseConfig(JSON.stringify({ ...GOOD, apiKey: "YOUR_API_KEY" })),
    /missing apiKey/
  );
});

test("rejects a nonsense projectId", () => {
  assert.throws(() => parseFirebaseConfig(JSON.stringify({ ...GOOD, projectId: "my project!" })), /projectId/);
});

test("a placeholder config means sync stays off", () => {
  assert.equal(isPlaceholderConfig({ apiKey: "YOUR_API_KEY" }), true);
  assert.equal(isPlaceholderConfig({ apiKey: "AIza-real" }), false);
  assert.equal(isPlaceholderConfig(null), true);
  assert.equal(isPlaceholderConfig({}), true);
});

test("describes the project it points at", () => {
  assert.equal(describeConfig(GOOD), "tess-123");
  assert.equal(describeConfig(null), "");
});

// ------------------------------------------------------- sharing the config

test("the shareable module parses back into the same config", () => {
  const source = configModuleSource({ ...GOOD, extra: "dropped" });
  assert.match(source, /^\/\//);
  assert.match(source, /export default \{/);
  assert.deepEqual(parseFirebaseConfig(source), GOOD);
});

test("the shareable module carries no secret and no junk keys", () => {
  const source = configModuleSource({ ...GOOD, measurementId: "G-1", password: "nope" });
  assert.equal(source.includes("nope"), false);
  assert.equal(source.includes("password"), false);
  assert.equal(source.includes("G-1"), true);
});

test("an empty config still yields a readable file", () => {
  assert.match(configModuleSource(null), /export default \{\}/);
});

// ------------------------------------------------------------- auth messages

test("turns firebase codes into readable sentences", () => {
  const cases = [
    ["auth/wrong-password", /incorrect/i],
    ["auth/invalid-credential", /incorrect/i],
    ["auth/user-not-found", /incorrect/i],
    ["auth/weak-password", /6 characters/],
    ["auth/email-already-in-use", /Sign in/],
    ["auth/too-many-requests", /Wait a minute/],
    ["auth/network-request-failed", /connection/i],
    ["auth/unauthorized-domain", /Authorized domains/],
    ["auth/operation-not-allowed", /Sign-in method/],
    ["auth/invalid-api-key", /firebaseConfig/],
    ["permission-denied", /firestore\.rules/],
    ["auth/invalid-email", /doesn't look valid/]
  ];
  for (const [code, pattern] of cases) {
    assert.match(authErrorMessage({ code }), pattern, `code ${code}`);
  }
});

test("finds the code inside a firestore message", () => {
  const err = new Error("Missing or insufficient permissions.");
  err.code = "permission-denied";
  assert.match(authErrorMessage(err), /firestore\.rules/);
});

test("handles the code Firebase decorates with extra words", () => {
  // What a wrong project actually returns, verbatim.
  const err = { code: "auth/api-key-not-valid.-please-pass-a-valid-api-key." };
  assert.match(authErrorMessage(err), /apiKey/);
});

test("a raw Firebase message never reaches the screen", () => {
  assert.equal(authErrorMessage(new Error("Firebase: Error (auth/unknown-code).")), "Something went wrong. Try again.");
});

test("falls back to a short message, never a raw stack", () => {
  assert.equal(authErrorMessage(new Error("x".repeat(400))), "Something went wrong. Try again.");
  assert.equal(authErrorMessage({}), "Something went wrong. Try again.");
});

// ------------------------------------------------------------ credential form

test("validates the sign-in form before any request", () => {
  assert.deepEqual(validateCredentials(" me@example.com ", "secret"), { email: "me@example.com", password: "secret" });
  assert.throws(() => validateCredentials("", "x"), /email address/);
  assert.throws(() => validateCredentials("nope", "x"), /doesn't look valid/);
  assert.throws(() => validateCredentials("me@example.com", ""), /password/);
});

test("a new account needs six characters", () => {
  assert.throws(() => validateCredentials("me@example.com", "12345", { creating: true }), /6 characters/);
  assert.doesNotThrow(() => validateCredentials("me@example.com", "123456", { creating: true }));
});

// -------------------------------------------------------------- first sign-in

test("uploads chats the account has never seen", () => {
  const local = [{ id: "a", updatedAt: 10 }, { id: "b", updatedAt: 20 }];
  const out = threadsToUpload(local, new Map());
  assert.deepEqual(out.map(s => s.id), ["a", "b"]);
});

test("skips identical chats and takes the newer local copy", () => {
  const remote = new Map([
    ["a", { id: "a", updatedAt: 10 }],
    ["b", { id: "b", updatedAt: 5 }]
  ]);
  const local = [{ id: "a", updatedAt: 10 }, { id: "b", updatedAt: 20 }];
  assert.deepEqual(threadsToUpload(local, remote).map(s => s.id), ["b"]);
});

test("never rolls back a newer cloud copy", () => {
  const remote = new Map([["a", { id: "a", updatedAt: 99 }]]);
  assert.deepEqual(threadsToUpload([{ id: "a", updatedAt: 1 }], remote), []);
});

test("ignores junk local entries and duplicates", () => {
  const out = threadsToUpload([null, { id: "" }, { id: "a", updatedAt: 1 }, { id: "a", updatedAt: 2 }], new Map());
  assert.deepEqual(out.map(s => s.id), ["a"]);
  assert.deepEqual(threadsToUpload(null, new Map()), []);
});

// ------------------------------------------------------------ account document

test("the account document holds the uid, and never a password", () => {
  const payload = profilePayload({ uid: "u1", email: "me@example.com", emailVerified: true }, { created: true, now: 42 });
  assert.deepEqual(payload, {
    uid: "u1",
    email: "me@example.com",
    emailVerified: true,
    lastSeenAt: 42,
    createdAt: 42
  });
  assert.equal("password" in payload, false);
});

test("signing in again does not reset createdAt", () => {
  const payload = profilePayload({ uid: "u1", email: "me@example.com" }, { now: 7 });
  assert.equal("createdAt" in payload, false);
  assert.equal(payload.lastSeenAt, 7);
});

if (failures.length) {
  for (const failure of failures) console.error(`\u2717 ${failure}`);
  console.error(`\n${passed} passed, ${failures.length} failed`);
  process.exit(1);
}
console.log(`${passed} tests passed`);
