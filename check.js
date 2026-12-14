/*
 * TUSDIO push checker  (runs on GitHub Actions every ~5 minutes, free)
 *
 * Looks for NEW activity since the last run and sends one push per event to
 * your saved owner devices (owner_push_tokens):
 *   - client signs in / new client account
 *   - freebie page sign-in
 *   - client chat message (your own replies are ignored)
 *
 * Privacy: this repo may be public, so the logs only ever print COUNTS,
 * never names, e-mails or message text.
 */
"use strict";

const admin = require("firebase-admin");

const OWNER_URL = "/Nav%20Bar/auth/owner/owner.html";
const OVERLAP_MS = 2 * 60 * 1000;     // re-look 2 min back to never miss a write
const LOGIN_GAP_MS = 5 * 60 * 1000;   // max one login alert per person per 5 min
const MAX_PUSHES = 8;                 // safety cap per run
const SENT_KEEP = 300;                // remembered event keys
const QUERY_LIMIT = 50;
const DEAD_TOKEN_CODES = ["registration-token-not-registered", "invalid-registration-token"];

/* ---------------- small helpers ---------------- */
function toMs(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v === "number") return v;
  if (typeof v === "string") return Date.parse(v) || 0;
  return 0;
}
function pick(obj, keys) {
  for (const k of keys) {
    const v = obj && obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}
function nameOf(doc, fallback) {
  return pick(doc, ["name", "fullName", "displayName", "clientName"]) || pick(doc, ["email"]) || fallback;
}
function loginMs(doc) {
  return Math.max(toMs(doc && doc.lastLoginAt), toMs(doc && doc.lastLogin), toMs(doc && doc.lastSignIn));
}
function isOwnerMessage(msg) {
  return String((msg && (msg.sender || msg.role || msg.from)) || "").toLowerCase() === "owner";
}
function clip(text, max) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/* Firestore only compares values of the SAME type, and your data may hold a
   field either as a Timestamp or as an ISO string, so ask both ways. */
async function fetchNewer(makeQuery, field, sinceMs) {
  const { Timestamp } = admin.firestore;
  const found = new Map();
  for (const value of [Timestamp.fromMillis(sinceMs), new Date(sinceMs).toISOString()]) {
    const snap = await makeQuery().where(field, ">", value).limit(QUERY_LIMIT).get();
    snap.forEach((d) => found.set(d.ref.path, d));
  }
  return [...found.values()];
}

/* ---------------- gather events ---------------- */
async function collectEvents(db, sinceMs, log) {
  const events = [];
  const newClientIds = new Set();
  const loginIds = new Set();

  // 1) brand-new client accounts
  for (const d of await fetchNewer(() => db.collection("clients"), "createdAt", sinceMs)) {
    newClientIds.add(d.id);
    const data = d.data() || {};
    events.push({
      type: "newClient", id: d.id, ms: toMs(data.createdAt),
      title: "New client account", body: `${nameOf(data, "A new client")} just created an account`,
      tag: `new-client-${d.id}`
    });
  }

  // 2) client sign-ins (clients + users records)
  const loginSources = [
    ["clients", ["lastLoginAt"]],
    ["users", ["lastLoginAt", "lastLogin", "lastSignIn"]]
  ];
  for (const [coll, fields] of loginSources) {
    for (const field of fields) {
      for (const d of await fetchNewer(() => db.collection(coll), field, sinceMs)) {
        if (newClientIds.has(d.id) || loginIds.has(d.id)) continue;
        loginIds.add(d.id);
        const data = d.data() || {};
        events.push({
          type: "login", id: d.id, ms: loginMs(data),
          title: "Client signed in", body: `${nameOf(data, "A client")} just signed in`,
          tag: `login-${d.id}`
        });
      }
    }
  }

  // 3) freebie page sign-ins
  for (const d of await fetchNewer(() => db.collection("freebie_logins"), "createdAt", sinceMs)) {
    const data = d.data() || {};
    events.push({
      type: "freebie", id: d.id, ms: toMs(data.createdAt),
      title: "Freebie sign-in", body: `${nameOf(data, "Someone")} signed in to get a freebie`,
      tag: `freebie-${d.id}`
    });
  }

  // 4) chat messages from clients (needs a one-time collection-group index)
  try {
    const msgs = await fetchNewer(() => db.collectionGroup("messages"), "createdAt", sinceMs);
    for (const d of msgs) {
      if (!d.ref.path.startsWith("clients/")) continue;
      const msg = d.data() || {};
      if (isOwnerMessage(msg)) continue;
      const clientId = d.ref.parent.parent.id;
      const clientSnap = await db.collection("clients").doc(clientId).get();
      const name = nameOf(clientSnap.exists ? clientSnap.data() : {}, "A client");
      events.push({
        type: "message", id: d.id, ms: toMs(msg.createdAt),
        title: "New message", body: `${name}: ${clip(msg.text, 120) || "Sent you a message"}`,
        tag: `msg-${d.id}`
      });
    }
  } catch (err) {
    const text = String((err && err.message) || err);
    if (/index/i.test(text) || (err && err.code === 9)) {
      const link = (text.match(/https:\/\/console\.firebase\.google\.com\S+/) || [])[0] || "";
      log(`::warning title=One-time setup needed::Chat-message alerts need a Firestore index. Open this link, click Create index, wait ~2 minutes: ${link}`);
    } else {
      log(`::warning title=Message check failed::${err && err.code ? "code " + err.code : "unknown error"}`);
    }
  }

  return events;
}

/* ---------------- sending ---------------- */
async function loadTokens(db) {
  const snap = await db.collection("owner_push_tokens").get();
  const out = new Map(); // token -> doc id
  snap.forEach((doc) => {
    const data = doc.data() || {};
    const list = [...(Array.isArray(data.tokens) ? data.tokens : []), data.token];
    for (const t of list) if (typeof t === "string" && t.length > 20 && !out.has(t)) out.set(t, doc.id);
  });
  return out;
}

async function sendPush(db, messaging, tokenMap, ev) {
  const tokens = [...tokenMap.keys()];
  const res = await messaging.sendEachForMulticast({
    tokens,
    data: { title: ev.title, body: ev.body, url: OWNER_URL, tag: ev.tag || "tusdio" },
    webpush: { headers: { Urgency: "high", TTL: "3600" } }
  });
  const dead = [];
  res.responses.forEach((r, i) => {
    const code = (!r.success && r.error && r.error.code) || "";
    if (code && DEAD_TOKEN_CODES.some((c) => code.includes(c))) dead.push(tokens[i]);
  });
  for (const t of dead) {
    const ref = db.collection("owner_push_tokens").doc(tokenMap.get(t));
    const cur = await ref.get();
    const update = { tokens: admin.firestore.FieldValue.arrayRemove(t) };
    if (cur.exists && cur.get("token") === t) update.token = admin.firestore.FieldValue.delete();
    await ref.update(update).catch(() => {});
    tokenMap.delete(t);
  }
  return { ok: res.successCount, failed: res.failureCount, removed: dead.length };
}

/* ---------------- one run ---------------- */
async function run({ db, messaging, env = {}, nowMs = Date.now(), log = console.log }) {
  const stateRef = db.collection("automation_state").doc("push_checker");
  const stateSnap = await stateRef.get();
  const state = stateSnap.exists ? stateSnap.data() : null;
  const summary = { initialized: false, found: 0, sent: 0, skipped: 0 };

  const saveState = (s) => stateRef.set({
    lastCheckedMs: nowMs,
    sent: (s.sent || []).slice(-SENT_KEEP),
    loginAlerts: s.loginAlerts || {},
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const toSend = [];
  if (String(env.TEST_PUSH) === "true") {
    toSend.push({ type: "test", id: String(nowMs), title: "TUSDIO checker", body: "Test notification: the free checker is working.", tag: "checker-test" });
  }

  if (!state) {
    // First ever run: just remember "now" so old activity doesn't flood your phone.
    summary.initialized = true;
    if (!toSend.length) {
      await saveState({ sent: [], loginAlerts: {} });
      log("First run: checker initialised. New activity from now on will be sent.");
      return summary;
    }
  }

  const since = Math.max((state ? state.lastCheckedMs : nowMs) - OVERLAP_MS, 0);
  const sentKeys = new Set(state && state.sent ? state.sent : []);
  const loginAlerts = { ...((state && state.loginAlerts) || {}) };

  if (state) {
    const events = (await collectEvents(db, since, log)).sort((a, b) => a.ms - b.ms);
    summary.found = events.length;
    for (const ev of events) {
      const key = `${ev.type}:${ev.id}:${ev.ms}`;
      if (sentKeys.has(key)) { summary.skipped++; continue; }
      if (ev.type === "login") {
        if (nowMs - (loginAlerts[ev.id] || 0) < LOGIN_GAP_MS) { sentKeys.add(key); summary.skipped++; continue; }
        loginAlerts[ev.id] = nowMs;
      }
      ev.key = key;
      toSend.push(ev);
    }
  }

  if (toSend.length) {
    const tokenMap = await loadTokens(db);
    if (!tokenMap.size) {
      log("No owner device tokens saved yet; nothing sent.");
    } else {
      let batch = toSend;
      if (toSend.length > MAX_PUSHES) {
        batch = toSend.slice(0, MAX_PUSHES - 1);
        batch.push({ type: "more", id: String(nowMs), title: "TUSDIO activity", body: `${toSend.length - batch.length} more updates. Open the owner panel.`, tag: "checker-more" });
      }
      for (const ev of batch) {
        await sendPush(db, messaging, tokenMap, ev);   // throws on network failure -> state not advanced -> retried next run
        summary.sent++;
        if (ev.key) sentKeys.add(ev.key);
      }
      for (const ev of toSend.slice(batch.length)) if (ev.key) sentKeys.add(ev.key);
    }
  }

  await saveState({ sent: [...sentKeys], loginAlerts: pruneLogins(loginAlerts, nowMs) });
  log(`Checked: ${summary.found} new events, ${summary.sent} notifications sent, ${summary.skipped} skipped.`);
  return summary;
}

function pruneLogins(map, nowMs) {
  const out = {};
  for (const [id, ms] of Object.entries(map)) if (nowMs - ms < 60 * 60 * 1000) out[id] = ms;
  return out;
}

/* ---------------- entry point ---------------- */
async function main() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    console.error("::error title=Missing secret::FIREBASE_SERVICE_ACCOUNT is not set. Add it in Settings → Secrets and variables → Actions.");
    process.exit(1);
  }
  let creds;
  try { creds = JSON.parse(raw); } catch {
    console.error("::error title=Bad secret::FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the WHOLE downloaded key file.");
    process.exit(1);
  }
  admin.initializeApp({ credential: admin.credential.cert(creds) });
  const db = admin.firestore();
  db.settings({ ignoreUndefinedProperties: true });
  await run({ db, messaging: admin.messaging(), env: process.env });
}

if (require.main === module) {
  main().catch((err) => {
    console.error("::error title=Checker failed::" + (err && err.code ? "code " + err.code : "see run log"));
    process.exit(1);
  });
}

module.exports = { run, collectEvents, fetchNewer };
