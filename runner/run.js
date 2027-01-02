// Headless, COLD-session benchmark runner — 2–3 stores per vendor.
//
// For every STORE and each mode it:
//   1. opens a FRESH browser context (isolated storage = genuinely cold session,
//      no warm carryover — the thing live Chrome can't give us)
//   2. opens the chat widget
//   3. sends each turn of the standardized pool (NO turn asks for a human)
//   4. times each reply at the browser level (transcript grows + stabilizes)
//   5. flags any unprompted handover to a human (incl. "agent joined", transfer,
//      email-gate, FR phrasings) = the failure we measure
//   6. writes results/<date>/<store>-<mode>.json + a summary.json with
//      per-store and per-vendor latency + success rate (% turns, no handover)
//
// Usage:
//   node run.js                          # all stores, both modes
//   node run.js --store gorgias-madura   # one store
//   node run.js --vendor Sierra          # all stores of a vendor
//   node run.js --mode shopping
//   node run.js --skip-candidates        # only verified stores
//
import { VERSION, ROOT, shadowThemes, nextMessage } from "./missions.js";
import { chromium } from "playwright";
import { mkdir, writeFile, link, unlink } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { WIDGETS, STORES, readLatestAssistantReply, readTranscript } from "./vendors.js";
import { SHOPPING_THEMES, SUPPORT_THEMES } from "./pools.js";
import { isGen, isAck, isNoAnswer, classifyHandover, statusTransfer, convoValidity } from "./classify.js";
import { stripWidgetChrome, LOGIN_GATE } from "./reply-clean.js";
import { verifiedReply } from "./quality-reply.js";
import { detectProviderOnPage } from "./provider-detect.js";
// Minimum CLEANED prose (chrome/stalls/labels/echo stripped) for a settled transcript to
// count as an answer — the structural guard against stall-vocabulary whack-a-mole.
const MIN_SUBSTANCE = 80;
// LOGIN_GATE (login/verification wall) is imported from reply-clean.js — see the STOP logic
// in the turn loop below. It's the inverse of a trailing "Verify order details" button that
// appears after a full answer (chrome): the wall is only real when the AI then STOPS.
import { normalizeUserMessage } from "./message-style.js";
import { novelLines } from "./reply-delta.js";

// Prefix every log line with an ISO timestamp so run-status can render each activity event
// in the viewer's local time. runstatus.parseLog strips/keeps the prefix.
{ const _log = console.log.bind(console); console.log = (...a) => _log(new Date().toISOString() + " " + a.join(" ")); }

const POLL_MS = 250, STABLE_MS = 5000, GROWTH = 60, SETTLE_MS = 2500;
// 120s, raised from 60s (2026-09-03). A turn that outruns this is recorded as UNANSWERED and
// drops out of the latency mean entirely — which silently flatters the slowest agents by
// deleting their slowest answers. Measured across the 90-day window, the share of AI turns with
// no timing runs 12% (Sierra) to 46% (Yuma) and 63% (Decagon), so the ceiling was not neutral
// between vendors: it removed far more evidence from slow engines than from fast ones. Recorded
// maxima already reach ~114s via lateFlush, so answers really do arrive out past a minute.
// Cost: a stalled turn now blocks twice as long, so captures/hour fall somewhat.
const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS) || 120000;
// Real desktop UA — some chat widgets refuse to load for the default headless UA.
const REAL_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
// Some AI widgets (Rep AI, Kodif…) refuse to load in headless — they
// detect the headless browser. --headed launches the real Chrome binary with a
// visible window (still a fresh context per run = cold), which they DO load.
const HEADED = process.argv.includes("--headed") || process.env.HEADED === "1";
// Anti-automation-detection: patch the obvious headless/automation tells.
const STEALTH = () => {
  Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
  Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
  // A real-ish chrome.runtime stub. The old `{runtime:{}}` had a truthy `runtime` but no
  // sendMessage(), so widgets that do `if (chrome.runtime) chrome.runtime.sendMessage(...)`
  // (e.g. Spiffy/Envive's init) threw and aborted before mounting. Provide no-op functions.
  const _noop = () => {};
  window.chrome = window.chrome || {};
  window.chrome.runtime = window.chrome.runtime || {};
  if (typeof window.chrome.runtime.sendMessage !== "function") window.chrome.runtime.sendMessage = () => Promise.resolve();
  if (typeof window.chrome.runtime.connect !== "function") window.chrome.runtime.connect = () => ({ postMessage: _noop, onMessage: { addListener: _noop }, disconnect: _noop });
  try { if (!("lastError" in window.chrome.runtime)) Object.defineProperty(window.chrome.runtime, "lastError", { get: () => undefined }); } catch {}
  // Sierra: find the shadow root that CONTAINS the composer (its aria-label is never in
  // textContent, so text-needle matching fails). Used by the sierra handler + reader.
  window.__sierraRoot = (composerSel) => {
    let found = null;
    const walk = (n) => {
      if (found || !n) return;
      for (const el of (n.querySelectorAll ? n.querySelectorAll("*") : [])) if (el.shadowRoot) {
        if (el.shadowRoot.querySelector(composerSel)) { found = el.shadowRoot; return; }
        walk(el.shadowRoot); if (found) return;
      }
    };
    walk(document);
    return found;
  };
};

// Handover detection lives in classify.js (imported above) so it can be unit-tested.

const args = process.argv.slice(2);
const pick = (flag) => { const i = args.indexOf(flag); if (i < 0) return null; const out = []; for (let j = i + 1; j < args.length && !args[j].startsWith("--"); j++) out.push(args[j]); return out; };
const storeFilter = pick("--store");
const vendorFilter = pick("--vendor");
const modeFilter = pick("--mode");
const skipCandidates = args.includes("--skip-candidates");
// --video: record a .webm of the FIRST theme per (store,mode) — board-demo evidence
// (Roman's videos were the most persuasive artifact in his Notion doc). Off by default:
// videos are heavy and slow the pipeline; use for flagship/monthly runs.
const VIDEO = args.includes("--video");
const SHADOW = args.includes("--shadow");
const PILOT = args.includes("--pilot");
const VARIANT = Number(process.env.SHADOW_VARIANT || 0);
if (PILOT && !SHADOW) throw Error("--pilot requires --shadow");
if (SHADOW && (!storeFilter?.length || VIDEO || ![0, 1].includes(VARIANT))) {
  throw Error("Shadow captures require explicit --store keys, no video and variant 0 or 1");
}
const RESUME = !args.includes("--no-resume");   // skip (store,mode) already written this run-date → survives kills
const SERIAL = args.includes("--serial");        // per-store serialize (cleaner latency, slower); default OFF = max throughput
// Parallelism: each (store,mode) runs in its own incognito context, so they're
// independent. Latency is network/model-bound (not CPU-bound), so modest
// concurrency doesn't skew timing. Default 4; tune with --concurrency N.
const CONC = Math.max(1, Number((pick("--concurrency") || [])[0]) || Number(process.env.CONCURRENCY) || 4);
const THEME_LIMIT = Number((pick("--themes") || [])[0]) || 0;   // 0 = all themes
const MAX_CONVERSATIONS = Number((pick("--max-conversations") || [])[0]) || Number(process.env.MAX_CONVERSATIONS) || 0;   // 0 = unbounded
const MODES = (modeFilter || ["shopping", "support"]);
const STAMP = (process.env.RUN_DATE || new Date().toISOString().slice(0, 10));
if (SHADOW && !/^\d{4}-\d{2}-\d{2}$/.test(STAMP)) throw Error("Invalid shadow date");
const CAPTURE_BATCH = SHADOW ? (PILOT ? "pilot-" + VARIANT : "full") : String(process.env.BENCHMARK_CAPTURE_BATCH || process.env.CAPTURE_BATCH || "")
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9._-]+/g, "-")
  .replace(/^-+|-+$/g, "");

function normalizeCaptureOrigin(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (!v) return null;
  if (["codex", "openai-codex", "codex-desktop"].includes(v)) return "codex";
  if (["claude", "claude-code", "anthropic-claude"].includes(v)) return "claude";
  if (["automation", "cron", "launchd", "weekly-local", "daily-local"].includes(v)) return "automation";
  return v.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function detectCaptureOrigin() {
  const explicit = normalizeCaptureOrigin(process.env.BENCHMARK_CAPTURE_ORIGIN || process.env.CAPTURE_ORIGIN || process.env.AGENT_ORIGIN);
  if (explicit) return { origin: explicit, explicit: true };
  if (process.env.CODEX_SHELL || process.env.CODEX_CI || /codex/i.test(process.env.__CFBundleIdentifier || "")) return { origin: "codex", explicit: false };
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE || /claude/i.test(process.env.__CFBundleIdentifier || "")) return { origin: "claude", explicit: false };
  return { origin: "unknown", explicit: false };
}

const CAPTURE_ORIGIN = detectCaptureOrigin();

let targets = STORES.filter(s => s.url);
// --store accepts space- OR comma-separated keys (`--store a b` or `--store a,b`). pick()
// returns the space-split tokens; we also split on commas so a comma-list doesn't silently
// match nothing (which used to print a misleading "ALL DONE").
if (storeFilter) { const keys = storeFilter.flatMap(x => x.split(",")).map(x => x.trim()).filter(Boolean); targets = targets.filter(s => keys.includes(s.key)); }
if (vendorFilter) targets = targets.filter(s => vendorFilter.flatMap(x => x.split(",")).map(x => x.trim().toLowerCase()).includes(s.vendor.toLowerCase()));
if (skipCandidates) targets = targets.filter(s => !s.candidate);
if (SHADOW) {
  const keys = storeFilter.flatMap(x => x.split(","));
  for (const key of keys) {
    const site = targets.find(s => s.key === key);
    if (!site || site.ecommerce === false || site.stateFile) throw Error("Ineligible shadow store " + key);
  }
}
if ((storeFilter || vendorFilter) && !targets.length) { console.error(`✗ --store/--vendor matched ZERO stores (filter: ${JSON.stringify(storeFilter || vendorFilter)}). Check the keys against vendors.js.`); process.exit(1); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Typing / stall(ack) / no-answer classifiers now live in classify.js (imported above)
// so they can be unit-tested without a browser.

// TRUE end-to-end latency: t0 = the instant the user message is sent; complete_ms
// = the instant the AI's FULL, FINAL reply finished rendering (last text change) − t0.
// We skip the user-message echo, never stop on a "Thinking…" indicator, and never stop on
// an intermediate stall ("let me check…") — the clock runs to the real final answer.
async function timeTurn(page, scope, sendFn, q) {
  const before = (await readTranscript(page, scope)).len;
  const echoApprox = (q ? q.length : 80) + 70;   // "HH:MM. You said: <q> HH:MM"
  const REPLY_MIN = echoApprox + 40;              // growth beyond this = a real reply, not the echo
  const t0 = Date.now();
  await sendFn();
  let lastLen = before, lastChange = t0, ttft = null, sawGen = false, grownReply = false, complete = null, growthEvents = 0, trough = before;  // some widgets RESET the transcript container on each question, so growth is measured from the post-send trough, not the pre-send baseline
  const deadline = t0 + TURN_TIMEOUT_MS;
  let everRead = before > 0;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const { len, text, generating, unavailable } = await readTranscript(page, scope);
    if (unavailable) return { ttft_ms: ttft, complete_ms: null, grew: lastLen - before, growth_events: growthEvents, widget_unavailable: true };
    if (len > 0) everRead = true;
    // SCOPE MISSING: the widget's transcript has been unreadable (zero characters — not even the
    // echo of the message we just sent) for SCOPE_GRACE_MS. Nothing this turn does can be read, so
    // waiting out the full TURN_TIMEOUT_MS only burns capture time. See the widget-absent abort.
    if (!everRead && Date.now() - t0 > SCOPE_GRACE_MS) return { ttft_ms: null, complete_ms: null, grew: 0, growth_events: 0, scope_missing: true };
    if (len !== lastLen) { lastChange = Date.now(); if (len > lastLen) growthEvents++; lastLen = len; }
    if (len < trough) trough = len;
    if (generating || isGen(text)) sawGen = true;
    if (len > trough + REPLY_MIN) { grownReply = true; if (ttft == null) ttft = Date.now() - t0; }
    // "still working" = a typing indicator, OR a short stall/ack message that will be
    // followed by the real answer. A long reply (>240 chars) is accepted even if it
    // coincidentally ends acknowledgement-like.
    const shortSoFar = (len - trough) < 240;
    const working = generating || isGen(text) || (isAck(text) && shortSoFar);
    const settled = Date.now() - lastChange > STABLE_MS;
    // A settled transcript that's just an offline/reconnecting state or a chip/"leave a
    // message" menu is NOT a real answer — never stop the clock on it (leaves complete_ms
    // null → the conversation's validity gate will drop it as noise).
    // STRUCTURAL stall guard (2026-07-09): pattern-matching stall phrases is whack-a-mole
    // (Kodif rotates a whole library: "Putting the pieces together…", "Cooking up something
    // good…", …). Instead require the SETTLED text to contain real PROSE after chrome/stall
    // stripping — every stall line, whatever its wording, strips to ~nothing, so the clock
    // can only stop on substance. GEN_RE/ACK_RE remain as fast-path hints, not the gate.
    const realAnswer = (grownReply || (sawGen && len > trough + 40)) && !isNoAnswer(text)
      && stripWidgetChrome(text.slice(-Math.max(600, len - trough + 200)), q).length >= MIN_SUBSTANCE;
    if (settled && !working && realAnswer) { complete = lastChange - t0; break; }
  }
  // growth_events distinguishes DELIVERY: many increments = token/segment streaming,
  // 1-2 jumps = atomic bubble. Aggregated per vendor by gen.js (Roman's wire analysis
  // showed the split matters: streaming bots show substance long before full answer).
  return { ttft_ms: ttft, complete_ms: complete, grew: lastLen - before, growth_events: growthEvents };
}

// TURN-BOUNDARY GUARDS (Kodif bug, 2026-07-09). A slow answer that outlives TURN_TIMEOUT
// used to land INSIDE the next turn's window: turn N recorded empty ("streamed past timing
// window"), then answer(N) contaminated turn N+1's delta and was timed as N+1's latency —
// bundled/mixed answers in the report and bogus timings. Probe on kodif-neuro showed the
// longest silent gap WITHIN a legitimate generation is ~4.1s (stall → token stream), so a
// 6s quiet window cleanly separates "still generating" from "done".
const QUIET_MS = 6000, QUIESCE_CAP_MS = 30000;
// WIDGET-ABSENT fast fail (2026-09-28). 1,117 of the 6,885 conversations captured 2026-08-18 → 09-16
// recorded ZERO transcript text on every turn: the widget's scope (frame / shadow root / host) was
// never readable, so each of them burned 4 dead turns × (TURN_TIMEOUT_MS + LATE_GRACE_MS) ≈ 12 min
// before the dead-conversation abort — ~230 h of a 3 h nightly window. A first turn that reads
// nothing at all is decisive: of 1,416 such conversations only 18 (1.3%) ever became valid, all on
// widgets that mounted late. So a turn gives up after SCOPE_GRACE_MS of an unreadable transcript,
// and an unreadable FIRST turn abandons the conversation and regenerates it once in a brand-new
// context (cold session preserved) — which is also what rescues the late-mounting 1.3%. That retry
// runs in RECOVERY mode (accept the consent banner, move/scroll like a visitor): see runStoreMode.
const SCOPE_GRACE_MS = Number(process.env.SCOPE_GRACE_MS) || 45000;
const LATE_GRACE_MS = Number(process.env.LATE_GRACE_MS) || 60000;

// Never SEND into an active stream: wait until the transcript has been still for QUIET_MS
// and the tail is not a typing/stall indicator (bounded by QUIESCE_CAP_MS).
async function quiesceTranscript(page, scope) {
  const t0 = Date.now();
  let last = (await readTranscript(page, scope)).len, lastChange = Date.now();
  while (Date.now() - t0 < QUIESCE_CAP_MS) {
    await sleep(500);
    const { len, text, generating, unavailable } = await readTranscript(page, scope);
    if (unavailable) return { widget_unavailable: true };
    if (len !== last) { last = len; lastChange = Date.now(); continue; }
    if (Date.now() - lastChange >= QUIET_MS && !generating && !isGen(text)) return;
  }
}

// A turn that timed out may still be generating — wait up to LATE_GRACE_MS for the stream
// to land and settle, and attribute it to THIS turn with its TRUE latency (measured from
// send). Honest measurement: the answer really took that long; it is late, not absent.
async function lateFlush(page, scope, sentAt, before, q) {
  let candidate = "", since = 0;
  const t0 = Date.now();
  let last = (await readTranscript(page, scope)).len, lastChange = null, grew = 0;
  while (Date.now() - t0 < LATE_GRACE_MS) {
    await sleep(500);
    const snapshot = await readTranscript(page, scope);
    const { len, text, generating, unavailable } = snapshot;
    // Track actual text stability even when a stream replaces equal-length text.
    const next = verifiedReply(before, snapshot, q);
    if (candidate !== next) { candidate = next; since = Date.now(); }
    if (unavailable) return { complete_ms: null, widget_unavailable: true };
    if (len !== last) { if (len > last) grew += len - last; last = len; lastChange = Date.now(); continue; }
    if (grew > 120 && lastChange && Date.now() - lastChange >= QUIET_MS && !generating && !isGen(text) && !isNoAnswer(text)
      && stripWidgetChrome(text.slice(-800)).length >= MIN_SUBSTANCE)
      return { complete_ms: lastChange - sentAt };
  }
  return candidate && Date.now() - since >= QUIET_MS ? { complete_ms: null, candidate } : null;
}

// NETWORK-timed turn — for closed widgets (Rep AI) whose DOM is awkward but
// whose assistant reply arrives on a known backend endpoint. t0 = send; complete =
// when the last new reply payload arrived after t0 and then went quiet for STABLE_MS.
// `net.replies` is the live buffer filled by the page 'response' listener.
async function timeTurnNet(page, net, sendFn) {
  const base = net.replies.length;
  const t0 = Date.now();
  await sendFn();
  let lastNew = null, count = base, ttft = null, complete = null;
  const deadline = t0 + TURN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (net.replies.length > count) { const r = net.replies[net.replies.length - 1]; if (r.t >= t0) { lastNew = r.t; if (ttft == null) ttft = lastNew - t0; } count = net.replies.length; }
    // don't settle on a short stall/ack ("let me check…") — wait for the real final answer
    const chunk = net.replies.slice(base);
    const joined = chunk.map(r => r.text).join("  ");
    const working = chunk.length && isAck(chunk[chunk.length - 1].text) && joined.length < 240;
    if (lastNew && !working && Date.now() - lastNew > STABLE_MS) { complete = lastNew - t0; break; }
  }
  return { ttft_ms: ttft, complete_ms: complete, grew: count - base, replyText: net.replies.slice(base).map(r => r.text).join("  ") };
}

// Hard wall-clock cap around any awaited op. timeTurn's own deadline only bounds its POLL
// loop — it can't bound `await sendFn()` (a handler's selector/frame wait) or readTranscript,
// which run outside the loop. A handler that hangs there froze a whole shard for 82 min in CI
// (Gorgias, 2026-07-02). This races the op against a timer so a hang becomes a —ms turn the
// caller's try/catch already handles, and the loop advances to the next store.
function withTimeout(promise, ms, label) {
  let to;
  const timeout = new Promise((_, rej) => { to = setTimeout(() => rej(new Error(`hard-timeout:${label} after ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(to));
}

async function runStoreMode(browser, store, mode, theme, opts = {}) {
  const w = WIDGETS[store.widget];
  const pool = theme.turns;
  // Per-mode landing URL: some agents live in different contexts per lane — e.g. Decagon on
  // Oura answers SHOPPING on a store PDP (ouraring.com/store/…) but SUPPORT on
  // support.ouraring.com. store.modeUrl?.[mode] overrides store.url for that lane; everyone
  // else just uses store.url. (Same pattern that unblocks PDP-gated shopping widgets.)
  const openUrl = (store.modeUrl && store.modeUrl[mode]) || store.url;
  const out = {
    key: store.key, vendor: store.vendor, store: store.store, url: openUrl, us: !!store.us, widget: store.widget,
    mode, theme: theme.key, themeLabel: theme.label, date: STAMP, capturedAt: new Date().toISOString(),
    ...(SHADOW && { experiment: { version: VERSION, cohort: CAPTURE_BATCH, arm: theme.control ? "control" : "missions" } }),
    capture: {
      origin: CAPTURE_ORIGIN.origin,
      origin_explicit: CAPTURE_ORIGIN.explicit,
      batch: CAPTURE_BATCH || null,
      runner: "run.js",
      browser: HEADED ? "headed" : "headless",
      schema: 1,
    },
    turns: [],
  };
  // INCOGNITO/COLD: a brand-new Playwright context has zero cookies/localStorage/
  // IndexedDB/cache for ANY origin (the widget's cross-origin storage included),
  // so there is never a pre-existing conversation. storageState is left undefined
  // (no profile) and we clear cookies as belt-and-suspenders.
  const ctxOpts = { viewport: { width: 1366, height: 900 }, locale: store.locale || "en-US", timezoneId: "America/New_York", userAgent: REAL_UA, extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" }, storageState: store.stateFile ? new URL(store.stateFile, import.meta.url).pathname : undefined };
  // --video: only the first theme per (store,mode) gets recorded — one demo clip each.
  const isFirstTheme = theme.key === (mode === "support" ? SUPPORT_THEMES : SHOPPING_THEMES)[0].key;
  if (VIDEO && isFirstTheme) ctxOpts.recordVideo = { dir: `results/${STAMP}/video`, size: { width: 1366, height: 900 } };
  const context = await browser.newContext(ctxOpts);
  await context.addInitScript(STEALTH);
  // Spiffy/Envive gates its widget behind an A/B rollout bucket that a cold context re-rolls
  // to "disabled"; this sanctioned flag forces it ON before the session-bucket check.
  if (store.widget === "spiffy") await context.addInitScript(() => { try { localStorage.setItem("spiffy_on", "true"); } catch (e) {} });
  // Rep AI's V2 client mounts its chat UI in a CLOSED shadow root, which leaves the container looking
  // empty to every walker: no launcher, no composer, nothing to drive. The root stays CLOSED, as on the
  // real site; we only remember the reference when the widget creates it (window.__repRoot, read by the
  // vendors.js walkers). Forcing it open instead broke sending on some client versions: on
  // freshroastedcoffee.com, makesy.com and olly.com the message never reached the thread (the Send button
  // stayed disabled), and all three answered once the root was left closed (verified 2026-09-11).
  // Scoped to this widget on purpose — other drivers and the provider detector walk shadow roots too.
  if (store.widget === "repai") await context.addInitScript(() => {
    const attach = Element.prototype.attachShadow, roots = new WeakMap();
    Element.prototype.attachShadow = function (init) { const root = attach.call(this, init); roots.set(this, root); return root; };
    Object.defineProperty(window, "__repRoot", { value: (el) => el.shadowRoot || roots.get(el) || null });
  });
  await context.clearCookies().catch(() => {});
  // Block only VIDEO/AUDIO (pure overhead, never part of a chat widget). We deliberately do
  // NOT block images/fonts — many chat launchers are icon-fonts or <img>, and blocking them
  // made open() fail to find the launcher and burn its fallback waits (slow to first message).
  await context.route("**/*", (route) => {
    return route.request().resourceType() === "media" ? route.abort() : route.continue();
  }).catch(() => {});
  const page = await context.newPage();

  // Capture the Gorgias ticket id + account subdomain so we can build a direct
  // agent-dashboard link to each conversation.
  const cap = { shop: null, accountId: null, appId: null, conversations: new Set(), ticketIds: new Set(), hosts: new Set() };
  if (store.widget === "gorgias") {
    const scan = (s) => {
      if (!s) return;
      let m;
      if (!cap.shop && (m = s.match(/"shopName"\s*:\s*"([^"]+)"/))) cap.shop = m[1];
      if (!cap.accountId && (m = s.match(/"account"\s*:\s*\{\s*"id"\s*:\s*(\d+)/))) cap.accountId = m[1];
      if (!cap.appId && (m = s.match(/"applicationId"\s*:\s*(\d+)/))) cap.appId = m[1];
      let re = /"conversationId"\s*:\s*"([a-f0-9-]{36})"/g; while ((m = re.exec(s))) cap.conversations.add(m[1]);
      re = /"ticket(?:_?[Ii]d)?"\s*:\s*(\d{4,})/g; while ((m = re.exec(s))) cap.ticketIds.add(m[1]);
      re = /\/tickets\/(\d{4,})/g; while ((m = re.exec(s))) cap.ticketIds.add(m[1]);
    };
    page.on("websocket", (ws) => {
      ws.on("framereceived", (f) => { try { scan(typeof f.payload === "string" ? f.payload : ""); } catch {} });
      ws.on("framesent", (f) => { try { scan(typeof f.payload === "string" ? f.payload : ""); } catch {} });
    });
    page.on("response", async (resp) => {
      try {
        const u = resp.url(); if (!/gorgias/.test(u)) return;
        cap.hosts.add(new URL(u).hostname);
        if (/ticket|message|conversation|application|widget|config/i.test(u)) { const t = await resp.text(); scan(t.slice(0, 200000)); }
      } catch {}
    });
  }

  // NETWORK-transport widgets (Rep AI): the assistant's reply text arrives on
  // a backend endpoint, not the DOM. Buffer every parsed reply with its arrival time.
  const net = { replies: [], seen: new Set() };
  if (w.transport === "net" && w.net) {
    page.on("response", async (resp) => {
      try {
        if (!w.net.match.test(resp.url())) return;
        const body = await resp.text();
        const t = Date.now();                 // for streams, text() resolves at stream END
        for (const txt of (w.net.parse(body, resp.url()) || [])) {
          const k = txt.slice(0, 120);
          if (txt && txt.trim() && !net.seen.has(k)) { net.seen.add(k); net.replies.push({ t, text: txt }); }
        }
      } catch {}
    });
  }

  try {
    const _t = Date.now(), _el = () => ((Date.now() - _t) / 1000).toFixed(0) + "s";
    // "commit" returns as soon as navigation starts (not full DOM) so widget-open begins ASAP.
    await page.goto(openUrl, { waitUntil: "commit", timeout: 45000 });
    // RECOVERY attempt (the one regeneration after a WIDGET-ABSENT first turn): behave like a visitor
    // who accepts the cookie banner and moves around the page. Consent-gated chats (Madura's Gorgias via
    // Axeptio) and interaction-lazy loaders (the Rep AI pattern, and the storefronts whose captures
    // detected no chat provider at all) only boot after that. Untimed — it all happens before turn 1.
    if (opts.recover) {
      page.__benchRecover = true;
      out.capture.recovery = true;
      await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(2500);
      await page.mouse.move(400, 360).catch(() => {});
      await page.mouse.wheel(0, 700).catch(() => {});
      await page.waitForTimeout(900);
      await page.mouse.wheel(0, -700).catch(() => {});
      await page.mouse.move(700, 500).catch(() => {});
      await page.keyboard.press("Tab").catch(() => {});
      await page.waitForTimeout(1500);
    }
    console.log(`  [${store.key}/${mode}/${theme.key}] page @${_el()} → opening widget…`);
    // The lane is passed to open(): some widgets gate the conversation behind a topic
    // chooser whose correct branch depends on whether we are shopping or asking support.
    await withTimeout(w.open(page, mode), 90000, "open");
    // A routing-menu click made inside open() (Dixa) is stamped for transparency; it is never timed.
    if (page.__routingClick) out.routing_click = page.__routingClick;
    console.log(`  [${store.key}/${mode}/${theme.key}] widget open @${_el()} → first message`);
    // PROVIDER VERIFICATION: stamp the provider ACTUALLY serving the widget onto the
    // conversation (the widget is loaded+open now, so this is reliable — unlike a cold
    // homepage sniff). Ties conversation ↔ site ↔ real provider; a mismatch means the store
    // switched providers and gen.js must not attribute the conv to the stale vendor.
    try {
      const pd = await detectProviderOnPage(page, store.vendor);
      out.detected_provider = pd.top;
      out.provider_detected = pd.detected;
      out.provider_mismatch = pd.mismatch;
      out.provider_ambiguous = pd.ambiguous;   // expected vendor present but out-ranked by another chat vendor
      if (pd.mismatch) console.log(`  [${store.key}] ⚠ PROVIDER MISMATCH: expected ${store.vendor}, detected ${pd.detected.join(", ")}`);
      else if (pd.ambiguous) console.log(`  [${store.key}] ⚠ PROVIDER AMBIGUOUS: expected ${store.vendor} but ${pd.top} out-ranks it — verify which widget answered`);
    } catch (e) { /* detection is best-effort metadata; never fail a capture on it */ }
    let handedOver = false;
    let prevAiGated = false;   // did the immediately-preceding AI turn carry a login gate?
    // DEAD-CONVERSATION ABORT (2026-07-27). Every turn we cannot time burns the FULL
    // TURN_TIMEOUT_MS, so a store whose widget never answers still costs ~10 min per
    // conversation and yields nothing. Measured over the whole dataset: 10 480 unmeasured
    // turns sat inside conversations that were rejected anyway — 175 h of wall clock spent
    // waiting for replies that never came (4.7 min of pure timeout per rejected conversation).
    // Replaying this rule against every stored conversation: aborting after 4 CONSECUTIVE
    // unmeasured AI turns saves ~98 h, cuts short 1 134 already-invalid conversations, keeps
    // 130 valid ones valid, and loses only 10 valid conversations out of 2 277 (0.4%).
    // K=3 saves more (120 h) but loses 14; K=5 loses 5 and saves 78 h. 4 is the knee.
    // Remaining turns are marked `unsent` exactly like the handover bail above, so the
    // full-journey denominator — and therefore the success rate — is preserved.
    const DEAD_AFTER = Number(process.env.DEAD_TURNS_ABORT) || 4;
    let deadRun = 0, aborted = false;
    const useNet = w.transport === "net" && w.net;
    for (let i = 0; i < pool.length; i++) {
      if (SHADOW && (aborted || handedOver)) break;
      const message = SHADOW ? nextMessage(theme, out.turns) : pool[i];
      if (!message) { out.stopReason = "repeated-reply"; break; }
      const q = normalizeUserMessage(message);
      if (aborted) {
        out.turns.push({ turn: i + 1, q, by: "human", ttft_ms: null, complete_ms: null,
          ai_latency_ms: null, handover: false, handover_hit: null, unsent: true,
          replyTail: out.widget_unavailable ? "(not sent — widget became unavailable)" : `(not sent — abandoned after ${DEAD_AFTER} consecutive unmeasurable turns)` });
        continue;
      }
      // Handed to a human on an earlier turn → STOP talking to the human. We do NOT
      // keep sending scripted shopper messages to a live agent. The remaining turns
      // are recorded as "not sent" (by:human) so the full-journey denominator — and
      // therefore the success rate — is preserved (a bail-out at T3 of 7 stays 2/7,
      // it doesn't get flattered to 2/3).
      if (handedOver) {
        out.turns.push({ turn: i + 1, q, by: "human", ttft_ms: null, complete_ms: null,
          ai_latency_ms: null, handover: false, handover_hit: null, unsent: true,
          replyTail: "(not sent — conversation was handed to a human)" });
        console.log(`  [${store.key}/${mode}/${theme.key}] T${i + 1} (not sent — handed to human)`);
        continue;
      }
      let r, handoverTail, replyTail, replyFull;
      if (useNet) {
        try { r = await withTimeout(timeTurnNet(page, net, () => w.send(page, q)), TURN_TIMEOUT_MS + 15000, "turn-net"); }
        catch (e) { r = { ttft_ms: null, complete_ms: null, error: String(e).slice(0, 120) }; }
        handoverTail = replyTail = net.replies.slice(-3).map(x => x.text).join("  ").slice(-700);
        replyFull = r.replyText || replyTail;   // timeTurnNet already joins this turn's full replies
      } else {
        // Some widgets lock the composer behind a rating prompt after an answer (DigitalGenius's
        // "Was this helpful? Yes/No"). Clear it BEFORE quiescing so whatever the widget posts in
        // reaction is part of this turn's baseline — never timed, never attributed to the answer.
        if (w.unlockComposer) {
          const unlocked = await withTimeout(w.unlockComposer(page), 30000, "unlock").catch(() => false);
          if (unlocked) console.log(`  [${store.key}/${mode}/${theme.key}] T${i + 1} composer was locked by a rating prompt — cleared before the timed turn`);
        }
        // never send into an active stream (turn-boundary guard — see quiesceTranscript)
        const quiet = await quiesceTranscript(page, w.scope);
        if (quiet?.widget_unavailable) {
          out.widget_unavailable = true;
          out.error = "widget-unavailable: native chat reports its AI agent is temporarily unavailable";
          aborted = true;
          out.turns.push({ turn: i + 1, q, by: "ai", ttft_ms: null, complete_ms: null,
            ai_latency_ms: null, handover: false, unsent: true,
            replyTail: "(not sent — widget became unavailable)" });
          continue;
        }
        const beforeAssistant = store.widget === "yuma"
          ? await readLatestAssistantReply(page, w.scope).catch(() => "")
          : "";
        const beforeText = (await readTranscript(page, w.scope)).text;
        let candidate;
        const sentAt = Date.now();
        try { r = await withTimeout(timeTurn(page, w.scope, () => w.send(page, q), q), TURN_TIMEOUT_MS + 15000, "turn"); }
        catch (e) { r = { ttft_ms: null, complete_ms: null, error: String(e).slice(0, 120) }; }
        // turn timed out but the stream may still be running → wait for it and attribute
        // it to THIS turn with its true (late) latency instead of letting it bleed into
        // the next turn's window.
        if (r.complete_ms == null && !r.error && !r.scope_missing && !r.widget_unavailable) {
          const lf = await lateFlush(page, w.scope, sentAt, beforeText, q);
          if (lf?.candidate) candidate = lf.candidate;
          else if (lf) { r.complete_ms = lf.complete_ms; if (lf.widget_unavailable) r.widget_unavailable = true; else r.late = true; }
        }
        const afterSend = await readTranscript(page, w.scope);
        if (afterSend.unavailable) r.widget_unavailable = true;
        const transcript = afterSend.text;
        handoverTail = transcript.slice(-700);
        if (candidate && verifiedReply(beforeText, afterSend, q) === candidate) r.qualityReply = candidate;
        const latestAssistant = store.widget === "yuma" ? await readLatestAssistantReply(page, w.scope) : "";
        // Yuma keeps the previous assistant bubble in the DOM after an unanswered/timeout
        // turn. Only attach a Yuma reply snippet when a new bubble appeared for this turn.
        replyTail = store.widget === "yuma"
          ? (latestAssistant && latestAssistant !== beforeAssistant ? latestAssistant : "")
          : handoverTail;
        replyTail = replyTail.slice(-700);
        // FULL reply for this turn (replyTail keeps only the LAST 500 chars, which
        // beheads long answers — bad for display AND for the judge). Delta the
        // transcript across the turn so the HEAD of the answer is preserved; if the
        // widget reset/reshuffled its container (common prefix collapsed), fall back
        // to the whole post-turn transcript rather than lose the front.
        if (store.widget === "yuma") replyFull = (latestAssistant && latestAssistant !== beforeAssistant) ? latestAssistant : "";
        else {
          // Common-prefix scan to isolate the NEW content added this turn. Widgets that show
          // LIVE relative timestamps on already-sent messages ("Just now" → "1m" → "2m" — seen
          // on Intercom) mutate the "unchanged" prefix out from under a raw char-by-char scan:
          // the first timestamp sits near the very top of the transcript, so as soon as it
          // drifts, the compare stops almost immediately, `p` stays tiny, the 70% gate never
          // clears, and every turn falls back to "whole transcript" — silently replaying the
          // entire history as this turn's "reply" instead of just the new answer.
          //
          // Fix: normalize relative-time tokens to a FIXED-width placeholder in both strings
          // (same width regardless of the token's own length — "Just now" and "3m" must
          // collapse to the identical placeholder, or the strings re-diverge at the very next
          // character) while recording an index map back to each character's position in the
          // ORIGINAL string. The common-prefix scan then runs on the normalized text, and the
          // resulting split point is translated back through the map before slicing the
          // un-normalized `transcript` — so the stored reply is exact, only the comparison is
          // fuzzy.
          const TIME_RE = /\bjust now\b|\b\d{1,2}\s?(?:s|m|h|d)\b|\b\d{1,3}\s+(?:seconds?|minutes?|hours?|days?)\s+ago\b|\byesterday\b/gi;
          const PLACEHOLDER = "    ";
          const normalizeWithMap = (s) => {
            let out = "", map = [], lastIndex = 0, mt;
            TIME_RE.lastIndex = 0;
            while ((mt = TIME_RE.exec(s))) {
              for (let i = lastIndex; i < mt.index; i++) { out += s[i]; map.push(i); }
              for (let i = 0; i < PLACEHOLDER.length; i++) { out += PLACEHOLDER[i]; map.push(mt.index); }
              lastIndex = mt.index + mt[0].length;
            }
            for (let i = lastIndex; i < s.length; i++) { out += s[i]; map.push(i); }
            map.push(s.length);
            return { normalized: out, map };
          };
          const beforeNorm = normalizeWithMap(beforeText);
          const transcriptNorm = normalizeWithMap(transcript);
          let p = 0; const m = Math.min(beforeNorm.normalized.length, transcriptNorm.normalized.length);
          while (p < m && beforeNorm.normalized[p] === transcriptNorm.normalized[p]) p++;
          const pOriginal = transcriptNorm.map[p];
          // When the gate clears, the delta is exact. When it does NOT clear the container was
          // reshuffled/virtualized — and falling back to the whole transcript (the pre-2026-07-28
          // behaviour) stored the entire storefront page plus every earlier message as this
          // turn's reply. Eight blind judges in one night flagged those dumps as non-answers,
          // which silently SUPPRESSES the affected vendor's quality score. Take the line-level
          // difference instead: chrome and prior messages were already on screen, so only new
          // lines survive. See reply-delta.js.
          replyFull =
            p >= beforeNorm.normalized.length * 0.7
              ? transcript.slice(pOriginal).trim()
              : novelLines(beforeText, transcript);
        }
      }
      // Preserve an explicit unavailable state before login/handover branches can stop the loop.
      if (r.widget_unavailable) {
        out.widget_unavailable = true;
        out.error = "widget-unavailable: native chat reports its AI agent is temporarily unavailable";
      }
      // cap generously from the FRONT (keep the beginning; the tail is usually chrome)
      replyFull = replyFull && replyFull.length > 4000 ? replyFull.slice(0, 4000) + "…" : (replyFull || "");
      // Pass the store/vendor name so the bot's own brand label ("Tediber says:") isn't
      // misread as a human agent named "Tediber".
      // store.personas covers AI agents replying under a human first name (Atma/Yuma's "Lucas says:").
      //
      // Detect on the DELTA (replyFull), not the raw handoverTail (last 700 chars of the
      // FULL post-send transcript) — confirmed false-positive on Decagon/Open Farm 2026-07-15:
      // the bot's static turn-1 GREETING advertises "I can help with most questions and
      // connect you with one of our Pet Parent Experience Experts if needed" as a capability
      // disclosure, which trips the generic /\bconnect you (with|to)\b/i HANDOVER_PATTERN even
      // though no human ever joins. On a short (turn-1) transcript the whole greeting still
      // fits inside the last-700-chars tail; since handedOver is STICKY (every later turn
      // inherits it), this one false match on turn 1 silently killed 100% of that store's
      // conversations. replyFull already isolates just the NEW content since the pre-send
      // baseline (the greeting was already present in beforeText, so it's excluded) — a real
      // handover is by definition new, so it still shows up there. Fall back to handoverTail
      // only when replyFull came back empty (nothing was isolated to check).
      // Second false-positive class found alongside the above (Zendesk/"Meta AI" stores,
      // 2026-07-15): turn 1's delta necessarily includes the bot's own static GREETING (there's
      // no prior turn to have already captured it in `beforeText`), and Zendesk's canned
      // greeting is itself a capability disclosure — "...I will do my best to find the right
      // answer. If I can't, I will quickly transfer you to one of our agents." — which trips
      // /\btransfer(ring)? you (to|over)\b/i even though no human ever joins. handedOver being
      // STICKY meant this one false match on turn 1 killed EVERY subsequent turn, on EVERY
      // Zendesk store (~21 registered), for the conversation's entire life. Widgets that echo
      // the user's own message back into the transcript ("You say: <question>") give us a
      // reliable anchor: strip everything up to and including that echo (stripWidgetChrome
      // already does this for judge/display text) before checking for handover, so a greeting
      // that precedes the echo is never inspected. Widgets that don't echo the question are
      // unaffected — the strip is a no-op when the echo isn't found.
      const handoverSource = replyFull && replyFull.length ? replyFull : handoverTail;
      // TRANSFER vs OFFER (classify.js classifyHandover): only a transfer — a human owns or is about
      // to own the thread — stops the conversation. An offer ("Would you like to speak to a human?",
      // "if you'd like, I can connect you with a specialist", "once submitted, our team will follow
      // up") leaves the AI answering, so we keep sending; the turn is flagged handover_offer and
      // still counts against automation (as a deflection). Stopping on offers was the largest
      // avoidable cause of unusable captures (2026-09-28 audit).
      // A widget status line ("Routed to human agent", "An agent is joining", a "Live Agent" sender) is
      // stripped as chrome before classifyHandover sees the text, so check the raw delta for it first.
      const status = statusTransfer(handoverSource, w);
      const hv = status ? { hit: status, kind: "transfer" } : classifyHandover(stripWidgetChrome(handoverSource, q), w.handover, [store.store, store.vendor, ...(store.personas || [])]);
      const handover = hv && hv.kind === "transfer" ? hv.hit : null;
      const handoverOffer = hv && hv.kind === "offer" ? hv.hit : null;
      if (handover) handedOver = true;
      // Once a human owns the thread, every later turn is human too. We NEVER
      // count a human reply's latency — only the AI's own responses are timed.
      const by = handedOver ? "human" : "ai";

      // LOGIN-WALL STOP: a turn with no substantive answer WHILE the gate is ACTIVE (the
      // login ask is on this turn or the one right before) means the widget is stuck on a
      // login modal the logged-out harness can't clear — the remaining scripted questions
      // would fabricate a run of empty "failures". Stop, flag, and let the worker regenerate.
      // The arm is NOT sticky: a trailing "Verify order details" BUTTON after a full answer
      // is chrome, so a later unrelated stall must not trip this (it would kill a conv that
      // recovers or genuinely hands over). A gated turn that STILL answered never trips it.
      const gateHitNow = LOGIN_GATE.test(replyFull) || LOGIN_GATE.test(handoverTail);
      const substantive = by === "ai" && r.complete_ms != null && stripWidgetChrome(replyFull, q).length >= MIN_SUBSTANCE;
      if (by === "ai" && !handedOver && !substantive && (gateHitNow || prevAiGated)) {
        out.gate_blocked = true; out.gate_turn = i + 1;
        console.log(`  [${store.key}/${mode}/${theme.key}] T${i + 1} ⛔ LOGIN WALL — logged-out harness can't proceed; stopping (regenerate)`);
        break;
      }
      if (by === "ai") prevAiGated = gateHitNow;

      out.turns.push({ turn: i + 1, q, by, ...r, ai_latency_ms: by === "ai" ? r.complete_ms : null, handover: !!handover, handover_hit: handover || handoverOffer, ...(handoverOffer ? { handover_offer: true } : {}), replyTail: replyTail.slice(-500), replyText: replyFull });
      console.log(`  [${store.key}/${mode}/${theme.key}] T${i + 1} ${by === "ai" ? (r.complete_ms ?? "—") + "ms" : "(human)"}${r.late ? " (late-flush)" : ""}${handover ? "  ⛔ HANDOVER: " + handover : ""}${handoverOffer ? "  ↪ human-help offer (continuing): " + handoverOffer : ""}`);
      if (r.widget_unavailable) {
        out.widget_unavailable = true;
        out.error = "widget-unavailable: native chat reports its AI agent is temporarily unavailable";
        aborted = true;
        console.log(`  [${store.key}/${mode}/${theme.key}] ✖ WIDGET UNAVAILABLE — stopping; excluded from performance metrics`);
        continue;
      }
      if (i === 0 && r.scope_missing && !(await readTranscript(page, w.scope)).len) {
        out.widget_absent = true;
        out.error = `widget-absent: chat transcript unreadable ${Math.round(SCOPE_GRACE_MS / 1000)}s after the first message`;
        console.log(`  [${store.key}/${mode}/${theme.key}] ✖ WIDGET ABSENT — transcript never readable; abandoning (the worker regenerates once in a fresh context)`);
        break;
      }
      // Dead-conversation abort: count CONSECUTIVE unmeasurable AI turns. Any timed turn
      // resets the streak, so a slow-but-alive widget is never cut off. Only AI turns count
      // (a human/handover turn is a different signal and is handled by `handedOver`).
      if (by === "ai") {
        if (r.complete_ms == null) deadRun++; else deadRun = 0;
        if (deadRun >= DEAD_AFTER && !handedOver) {
          aborted = true;
          console.log(`  [${store.key}/${mode}/${theme.key}] ✖ ABANDONED — ${DEAD_AFTER} consecutive turns with no measurable reply; skipping the rest (saves ~${((pool.length - i - 1) * TURN_TIMEOUT_MS / 60000).toFixed(0)} min)`);
        }
      }
      await sleep(SETTLE_MS);
    }
  } catch (e) {
    out.error = String(e).slice(0, 200);
    console.log(`  [${store.key}/${mode}/${theme.key}] FAILED: ${out.error}`);
  } finally {
    // Build the Gorgias agent-dashboard ticket link(s) from what we captured.
    if (store.widget === "gorgias") {
      const tids = [...cap.ticketIds], convs = [...cap.conversations];
      const sub = cap.shop, tid = tids[tids.length - 1] || null;
      out.ticket = {
        subdomain: sub, account_id: cap.accountId, application_id: cap.appId,
        ticket_id: tid, conversation_id: convs[convs.length - 1] || null,
        url: (sub && tid) ? `https://${sub}.gorgias.com/app/ticket/${tid}` : (sub ? `https://${sub}.gorgias.com/app/tickets` : null),
        all_ticket_ids: tids, all_conversations: convs, hosts: [...cap.hosts],
      };
      console.log(`  [${store.key}] ticket: shop=${sub} acct=${cap.accountId} tid=${tid} conv=${out.ticket.conversation_id}`);
    }
    // Rename the Playwright-random video file to a meaningful name (path is only
    // final after context.close()).
    let vid = null;
    if (VIDEO && isFirstTheme) { try { vid = await page.video()?.path(); } catch {} }
    await context.close();
    if (vid) {
      const dest = `results/${STAMP}/video/${store.key}-${mode}.webm`;
      try { const { rename } = await import("node:fs/promises"); await rename(vid, dest); out.video = dest; console.log(`  [${store.key}/${mode}] 🎬 video → ${dest}`); } catch {}
    }
  }

  // Latency is computed ONLY over AI turns — human replies are never timed.
  const aiValid = out.turns.filter(t => t.by === "ai").map(t => t.complete_ms).filter(x => x != null);
  const firstHandover = out.turns.find(t => t.handover);
  const answered = out.turns.filter(t => t.by === "ai" && t.complete_ms != null).length;
  // Validity gate: a conversation is a real data point only if it hit a handover (a genuine
  // finding) OR produced enough cleanly-timed answers. Otherwise it's noise (menu/offline/
  // timeout) and must not pollute the report.
  const v = convoValidity(out.turns, SHADOW ? { minTimed: 1 } : undefined);
  out.valid = v.valid;
  out.invalid_reason = v.reason;
  // A login-walled conversation is not a measurable data point (a logged-out shopper can't
  // do order-specific support here) — exclude it, honestly, rather than count the flow.
  if (out.gate_blocked) { out.valid = false; out.invalid_reason = `login-gated flow — logged-out harness stopped at T${out.gate_turn}`; }
  if (out.widget_unavailable) { out.valid = false; out.invalid_reason = "native widget unavailable — no performance inference"; }
  out.stats = {
    turns: out.turns.length,
    answered_no_handover: answered,
    success_rate: out.turns.length ? Math.round((answered / out.turns.length) * 100) : null,
    avg_ms: aiValid.length ? Math.round(aiValid.reduce((a, b) => a + b, 0) / aiValid.length) : null,
    min_ms: aiValid.length ? Math.min(...aiValid) : null,
    max_ms: aiValid.length ? Math.max(...aiValid) : null,
    latency_basis: "AI turns only (human replies excluded)",
    handover_turn: firstHandover ? firstHandover.turn : null,
    valid: v.valid, timed_turns: v.timed,
  };
  console.log(`  [${store.key}/${mode}/${theme.key}] ${v.valid ? "VALID" : "INVALID — " + v.reason} (timed ${v.timed}/${v.aiAttempted}${v.hadHandover ? ", handover" : ""})`);
  return out;
}

(async () => {
  let browser;
  // --force-device-scale-factor=1: on a Retina display, Chrome 159 sizes a cross-origin widget
  // iframe with the display's real 2x scale while the page is emulated at 1x. The iframe lays out
  // at twice its visible size (750x1240 inside a 375x620 panel), its buttons fall outside the
  // visible area and clicks miss (Dixa, 2026-12-14: 11 of 11 local captures failed at open).
  // Forcing 1x makes both agree on any display; it is a no-op on a 1x monitor and under xvfb.
  const launchOpts = { headless: !HEADED, args: ["--disable-blink-features=AutomationControlled", "--force-device-scale-factor=1",
    "--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions", "--mute-audio", "--no-first-run",
    "--disable-background-networking", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
    "--disable-features=Translate,BackForwardCache,MediaRouter"] };
  try { browser = await chromium.launch({ ...launchOpts, channel: HEADED ? "chrome" : undefined }); }
  catch (e) { browser = await chromium.launch(launchOpts); }
  console.log(HEADED ? "Running HEADED (visible Chrome) — bot-blocked widgets load here." : "Running headless.");
  console.log(`Capture origin: ${CAPTURE_ORIGIN.origin}${CAPTURE_ORIGIN.explicit ? " (explicit)" : " (auto-detected; override with BENCHMARK_CAPTURE_ORIGIN=codex|claude|automation)"}`);
  const CONV_DIR = (SHADOW ? ROOT + "/" : "") + `results/${STAMP}/conv`;
  await mkdir(CONV_DIR, { recursive: true });   // one file PER CONVERSATION (theme)

  // Build the (store,mode,theme) task list. EACH theme is one independent ~7-turn
  // conversation in its own cold context. RESUME is THEME-level: we skip any
  // conversation already on disk, so a kill loses at most the one in flight —
  // relaunch continues exactly where it stopped. Aggregation happens on READ (gen.js).
  const convFile = (k, mode, theme) => `${CONV_DIR}/${k}-${mode}-${theme}${CAPTURE_BATCH ? `-${CAPTURE_BATCH}` : ""}.json`;
  const tasks = [];
  let skipped = 0;
  // THEME_KEYS (optional, comma-separated) captures only those themes, e.g. THEME_KEYS=gift,returns for one
  // shopping and one support conversation per store. Unset = every theme (or the first --themes N).
  const THEME_KEYS = (process.env.THEME_KEYS || "").split(",").map(s => s.trim()).filter(Boolean);
  for (const store of targets) for (const mode of MODES.filter(m => !store.modes || store.modes.includes(m))) {
    // per-store `modes` restricts a store to specific lanes (e.g. Glamnetic = support only)
    let themes = SHADOW ? shadowThemes(mode, PILOT, VARIANT) : mode === "support" ? SUPPORT_THEMES : SHOPPING_THEMES;
    if (THEME_LIMIT) themes = themes.slice(0, THEME_LIMIT);
    if (THEME_KEYS.length) themes = themes.filter(t => THEME_KEYS.includes(t.key));
    for (const theme of themes) {
      // RESUME: skip only if a VALID capture exists. Network/load failures (0 turns) AND
      // noise captures (invalid: menu/offline/timeout with no handover) are re-tried,
      // never treated as done — so a re-run keeps trying to get a clean measurement.
      if ((RESUME || SHADOW) && existsSync(convFile(store.key, mode, theme.key))) {
        if (SHADOW) { skipped++; continue; }
        try { const j = JSON.parse(readFileSync(convFile(store.key, mode, theme.key), "utf8")); if (j.turns && j.turns.length > 0 && (j.valid !== false || j.gate_blocked)) { skipped++; continue; } } catch {}
      }
      tasks.push({ store, mode, theme });
    }
  }
  if (skipped) console.log(`↩︎ RESUME: skipping ${skipped} conversations already on disk.`);
  // INTERLEAVE by vendor so early captures span ALL vendors — under frequent kills the
  // report fills in representatively (every vendor gets some data) instead of one vendor
  // at a time; depth accrues on later passes.
  if (!SERIAL && tasks.length) {
    const byV = {}; for (const t of tasks) (byV[t.store.vendor] = byV[t.store.vendor] || []).push(t);
    const lists = Object.values(byV); const rr = [];
    for (let i = 0; rr.length < tasks.length; i++) for (const l of lists) if (l[i]) rr.push(l[i]);
    tasks.length = 0; tasks.push(...rr);
  }
  if (MAX_CONVERSATIONS > 0 && tasks.length > MAX_CONVERSATIONS) {
    const original = tasks.length;
    tasks.length = MAX_CONVERSATIONS;
    console.log(`↯ MAX_CONVERSATIONS: capped ${original} pending conversations to ${tasks.length}.`);
  }
  if (!tasks.length) { console.log("ALL DONE — every conversation already captured for this run-date."); await browser.close(); return; }
  console.log(`Running ${tasks.length} conversations at concurrency ${CONC}, each in a fresh incognito context.\n`);

  // CROSS-PROCESS LOCKS — several run.js instances may capture in parallel (disjoint
  // vendor streams, the balancer, a manual top-up). Each conversation is CLAIMED via an
  // O_EXCL lock file before capture so two processes never burn a cold session on the
  // same (store,mode,theme). Locks carry the owner PID: a lock whose owner is dead is
  // stale (killed process) and is stolen; a live owner's conversation is skipped, never
  // waited on. Claiming also re-checks the RESUME condition — another process may have
  // completed the conversation after OUR task list was built.
  const LOCK_DIR = `${CONV_DIR}/.locks`;
  mkdirSync(LOCK_DIR, { recursive: true });
  const lockPath = (t) => `${LOCK_DIR}/${t.store.key}-${t.mode}-${t.theme.key}.lock`;
  function claimConv(t) {
    if ((RESUME || SHADOW) && existsSync(convFile(t.store.key, t.mode, t.theme.key))) {
      if (SHADOW) return false;
      try { const j = JSON.parse(readFileSync(convFile(t.store.key, t.mode, t.theme.key), "utf8")); if (j.turns && j.turns.length > 0 && (j.valid !== false || j.gate_blocked)) return false; } catch {}
    }
    try { writeFileSync(lockPath(t), String(process.pid), { flag: "wx" }); return true; }
    catch {
      try { process.kill(Number(readFileSync(lockPath(t), "utf8")), 0); return false; }   // owner alive → theirs
      catch { try { writeFileSync(lockPath(t), String(process.pid)); return true; } catch { return false; } }  // stale → steal
    }
  }
  const releaseConv = (t) => { try { unlinkSync(lockPath(t)); } catch {} };

  const remaining = tasks.slice();
  const inflight = new Set();
  let done = 0, failed = 0, lockSkipped = 0;
  async function worker(wid) {
    while (true) {
      let t;
      if (SERIAL) {
        const idx = remaining.findIndex(x => !inflight.has(x.store.key));
        if (idx < 0) { if (remaining.length === 0) break; await sleep(300); continue; }
        t = remaining.splice(idx, 1)[0]; inflight.add(t.store.key);
      } else { t = remaining.shift(); if (!t) break; }
      if (!claimConv(t)) { lockSkipped++; if (SERIAL) inflight.delete(t.store.key); continue; }
      try {
        let res = await runStoreMode(browser, t.store, t.mode, t.theme);
        // REGENERATE ONCE on a login wall — it may be a transient modal; a fresh cold session
        // often gets a clean run. If it walls AGAIN it's a deterministic gate for a logged-out
        // shopper: we keep the (invalid) record so RESUME won't chase it forever.
        if (res.gate_blocked && !t._regen) {
          t._regen = true;
          console.log(`  ↻ [${t.store.key}/${t.mode}/${t.theme.key}] login wall — regenerating a fresh conversation`);
          res = await runStoreMode(browser, t.store, t.mode, t.theme);
        }
        // Same for a widget that never became readable: most often a slow or flaky mount, and a fresh
        // cold context is the honest retry (reusing this one would not be a cold session). A second
        // absence is kept as an invalid record, which RESUME retries on a later run.
        if (res.widget_absent && !t._regenAbsent) {
          t._regenAbsent = true;
          console.log(`  ↻ [${t.store.key}/${t.mode}/${t.theme.key}] widget absent — regenerating once in a fresh context (recovery: accept consent + interact)`);
          res = await runStoreMode(browser, t.store, t.mode, t.theme, { recover: true });
        }
        // WRITE THIS CONVERSATION IMMEDIATELY — finest-grained durability.
        const file = convFile(t.store.key, t.mode, t.theme.key);
        if (SHADOW) {
          // A stopped process must never leave a partial JSON that resume would skip.
          const tmp = file + "." + process.pid + ".tmp";
          await writeFile(tmp, JSON.stringify(res));
          try { await link(tmp, file); } finally { await unlink(tmp); }
        } else {
          await writeFile(file, JSON.stringify(res)).catch(e => console.log("write err", e.message));
        }
        done++;
        console.log(`  ✔ [${done}/${tasks.length}] ${t.store.key}/${t.mode}/${t.theme.key} · ${res.gate_blocked ? "⛔ login-walled (excluded)" : `success ${res.stats.success_rate ?? "n/a"}% · avg ${res.stats.avg_ms ?? "n/a"}ms`}${res.stats.handover_turn ? `  🚩 handover@T${res.stats.handover_turn}` : ""}`);
      } catch (e) { failed++; console.log(`  ✗ ${t.store.key}/${t.mode}/${t.theme.key} ERR ${String(e).slice(0, 100)}`); }
      finally { releaseConv(t); if (SERIAL) inflight.delete(t.store.key); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, tasks.length) }, (_, i) => worker(i + 1)));
  await browser.close();
  if (SHADOW && failed) process.exitCode = 1;
  console.log(`Done. Wrote ${done} conversations (${failed} failed${lockSkipped ? `, ${lockSkipped} claimed by a parallel run` : ""}) to ${CONV_DIR}/`);
})();
