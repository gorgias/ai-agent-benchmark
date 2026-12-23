// Per-STORE harness for the cold headless runner.
//
// We test 2–3 live storefronts per vendor. Stores of the same vendor share a
// widget technology, so harness logic lives in WIDGETS (keyed by widget type)
// and STORES just maps each storefront to a widget + URL.
//
// Playwright can reach into cross-origin iframes (unlike a page script), so for
// iframe widgets we read the reply text straight out of the chat frame; for
// shadow-DOM widgets (Spiffy, Sierra) we read the shadow root.
//
// Each widget exposes:
//   scope          {kind:'frame', match} | {kind:'shadow', match} | {kind:'shadowId', sel}
//   open(page)     open the chat widget (+ dismiss modals / prechat)
//   send(page,txt) post a user message
//   handover       extra handover regexes specific to this widget (optional)

import { getShopperIdentity } from "./shopper-identity.js";

// page.evaluate that survives the storefront navigating underneath it. Some stores redirect after
// the first paint (locale/geo splash, consent reload): the evaluate then throws "Execution context
// was destroyed", which used to fail the whole conversation before a single message — 38 of
// gorgias-tommyjohn's captures since 2026-08-18 died this way. Wait for the new document and retry.
async function evalSettled(page, fn, arg, tries = 3) {
  for (let i = 0; ; i++) {
    try { return await page.evaluate(fn, arg); }
    catch (e) {
      if (i + 1 >= tries || !/Execution context was destroyed|navigat/i.test(String(e))) throw e;
      await page.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }
}

// CONSENT-ACCEPT selectors (common CMPs: OneTrust, Cookiebot, Axeptio, Didomi, Shopify's own banner,
// plain "Accept all"). Used only in RECOVERY mode — see dismiss().
const CONSENT_ACCEPT = [
  "#onetrust-accept-btn-handler", "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll", "#CybotCookiebotDialogBodyButtonAccept",
  "#axeptio_btn_acceptAll", "#didomi-notice-agree-button", 'button[data-testid="uc-accept-all-button"]',
  'button:has-text("Accept all")', 'button:has-text("Accept All")', 'button:has-text("Allow all")', 'button:has-text("Accept cookies")',
  'button:has-text("Tout accepter")', 'button:has-text("OK pour moi")', 'button:has-text("Accepter")', 'button:has-text("Alle akzeptieren")',
  'button:has-text("I agree")', 'button:has-text("Accept")',
];

async function dismiss(page) {
  // RECOVERY mode (run.js sets page.__benchRecover on the one regeneration after a WIDGET-ABSENT
  // first turn): ACCEPT the consent banner instead of rejecting it. Some chats are consent-gated and
  // never load once cookies are refused — Madura's Gorgias chat only boots on Axeptio's
  // "axeptio:gorgias" grant, so rejecting-first (the default below) left it with zero valid captures
  // since 2026-07-01 while its raw HTML still carried the Gorgias loader. The default path is
  // unchanged, so a store that already works is never affected.
  if (page.__benchRecover) {
    for (const sel of CONSENT_ACCEPT) {
      try { const b = page.locator(sel).first(); if (await b.isVisible({ timeout: 300 })) { await b.click({ timeout: 800 }); await page.waitForTimeout(1500); break; } } catch {}
    }
  }
  for (const sel of [
    'button:has-text("Reject")', 'button:has-text("Decline")', 'button:has-text("No thanks")',
    'button:has-text("Refuser")', 'button:has-text("Tout refuser")', 'button:has-text("Continuer sans accepter")',
    'button:has-text("Accept")', '[aria-label="Close"]', 'button:has-text("Close")',
    // HubSpot's EU cookie banner (#hs-eu-cookie-confirmation) uses "Dismiss", not
    // Accept/Reject/Close — missing this left the banner's invisible-overlay hit-testing
    // silently swallowing every click into the widget underneath it (ninety.io/Intercom: the
    // composer accepted fill()/press("Enter") without throwing, since those act on the element
    // directly, but the widget's own click-to-send path never fired).
    'button:has-text("Dismiss")', '[aria-label="Dismiss"]', "#hs-eu-confirmation-button",
  ]) {
    try { const b = page.locator(sel).first(); if (await b.isVisible({ timeout: 400 })) await b.click({ timeout: 600 }); } catch {}
  }
}

// Drive a composer that lives inside an OPEN shadow root (headed Chrome). Pierces
// nested shadow roots under `hostSel`, finds the first text input, types, hits Enter.
// Rep AI ships two widget generations with different mount ids (see the `repai` widget note).
// querySelector takes a selector LIST, so both are tried in document order.
// Rep AI's V2 client (#repWebClientContainer) is the live one on every registered store. fresh also
// carries the legacy #ads-agent-host, and a selector LIST resolves to whichever mount comes first in the
// DOM, which aimed the driver at the dead one there. No registered store runs the legacy mount alone.
const REPAI_HOST = "#repWebClientContainer";
// True once the chat composer is mounted AND visible inside the widget's shadow root (closed; reference kept by run.js).
async function repaiComposerVisible(page) {
  return page.evaluate((sel) => {
    const host = document.querySelector(sel); if (!host) return false;
    let f = false;
    const walk = (n) => { if (!n || f) return; { const sr = n.shadowRoot || (n.nodeType === 1 && typeof window.__repRoot === "function" ? window.__repRoot(n) : null); if (sr) walk(sr); }
      for (const k of (n.children || [])) walk(k);
      if (!f && n.nodeType === 1 && (n.tagName === "TEXTAREA" || (n.tagName === "INPUT" && /text|search/i.test(n.type || "text")) || n.getAttribute?.("contenteditable") === "true") && n.getBoundingClientRect().width > 0) f = true; };
    walk(host); return f;
  }, REPAI_HOST).catch(() => false);
}

async function shadowSend(page, hostSel, text) {
  const handle = await page.evaluateHandle((sel) => {
    const host = document.querySelector(sel) || document.getElementsByTagName(sel)[0];
    if (!host) return null;
    let inp = null;
    const walk = (n) => {
      if (!n || inp) return;
      { const sr = n.shadowRoot || (n.nodeType === 1 && typeof window.__repRoot === "function" ? window.__repRoot(n) : null); if (sr) walk(sr); }
      for (const k of (n.children || [])) walk(k);
      if (!inp && n.nodeType === 1 && (n.tagName === "TEXTAREA" || (n.tagName === "INPUT" && /text|search/i.test(n.type || "text")) || n.getAttribute?.("contenteditable") === "true")) inp = n;
    };
    walk(host); return inp;
  }, hostSel);
  const el = handle.asElement(); if (!el) return false;
  await el.click({ timeout: 4000 }).catch(() => {});
  let ok = false; try { await el.fill(text); ok = true; } catch {}
  if (!ok) { try { await el.type(text, { delay: 10 }); } catch {} }
  await page.keyboard.press("Enter");
  return true;
}

// Rep AI's chatbot-disclosure screen ("AI Concierge · automated chatbot · Accept & continue · Decline")
// replaces the composer until it is accepted. Every capture that met it (peterthomasroth,
// blingcartel: 14 since 2026-08-18) sat on that screen for all ten turns and none was valid. A
// shopper accepts it to use the chat at all; it is a disclosure, not a quick-reply chip.
async function repaiAcceptDisclosure(page) {
  return page.evaluate((sel) => {
    const host = document.querySelector(sel); if (!host) return false;
    let hit = null;
    const walk = (n) => { if (!n || hit) return; { const sr = n.shadowRoot || (n.nodeType === 1 && typeof window.__repRoot === "function" ? window.__repRoot(n) : null); if (sr) walk(sr); }
      for (const k of (n.children || [])) walk(k);
      if (!hit && n.nodeType === 1 && (n.tagName === "BUTTON" || n.getAttribute?.("role") === "button") && /^\s*(accept\s*(&|and)\s*continue|i accept|accept)\s*$/i.test(n.innerText || n.textContent || "")) hit = n; };
    walk(host); if (hit) { hit.click(); return true; } return false;
  }, REPAI_HOST).catch(() => false);
}

// Click the first button/launcher inside an open shadow host (headed Chrome).
async function shadowClickLauncher(page, hostSel) {
  await page.evaluate((sel) => {
    const host = document.querySelector(sel) || document.getElementsByTagName(sel)[0];
    if (!host) return;
    let btn = null;
    const walk = (n) => {
      if (!n || btn) return;
      { const sr = n.shadowRoot || (n.nodeType === 1 && typeof window.__repRoot === "function" ? window.__repRoot(n) : null); if (sr) walk(sr); }
      for (const k of (n.children || [])) walk(k);
      if (!btn && n.nodeType === 1 && (n.tagName === "BUTTON" || n.getAttribute?.("role") === "button")) btn = n;
    };
    walk(host); btn && btn.click();
  }, hostSel).catch(() => {});
}

async function fillVisibleInput(frame, selector, value, timeout = 3000) {
  const input = frame.locator(selector).first();
  if (!(await input.count().catch(() => 0))) return false;
  if (!(await input.isVisible().catch(() => false))) return false;
  await input.click({ timeout }).catch(() => {});
  await input.fill(value).catch(async () => { await input.type(value, { delay: 12 }).catch(() => {}); });
  return true;
}

// Some chats gate behind a pre-chat identity form. Reuse this conversation's
// synthetic shopper identity and submit so the conversation can start.
async function fillEmailGate(page, frame) {
  try {
    const emailSel = 'input[type="email"], input[placeholder*="@"], input[placeholder*="mail" i], input[name*="mail" i], input[aria-label*="mail" i], input[id*="mail" i]';
    const email = frame.locator(emailSel).first();
    if (!(await email.count().catch(() => 0))) return false;
    if (!(await email.isVisible().catch(() => false))) return false;

    const identity = getShopperIdentity(page);
    // Match on id= too. MESHKI US (2026-09-03) renders the gate as
    //   <input id="yuma-contact-name"  placeholder="Lucy Smith">
    //   <input id="yuma-contact-email" placeholder="lucysmith@mail.com">
    // with no name=, no aria-label, and a placeholder that is a sample VALUE rather than the
    // field label — so every selector here missed the name field, the form answered "Name is
    // required", Start chat never fired, and all ten conversations came back unanswered while
    // the widget looked healthy. Placeholders are copy; ids are structure.
    await fillVisibleInput(frame, 'input[placeholder*="first" i], input[name*="first" i], input[aria-label*="first" i], input[id*="first" i]', identity.firstName);
    await fillVisibleInput(frame, 'input[placeholder*="last" i], input[name*="last" i], input[aria-label*="last" i], input[id*="last" i]', identity.lastName);
    await fillVisibleInput(frame, 'input[placeholder*="name" i], input[name*="name" i], input[aria-label*="name" i], input[id*="name" i]', identity.name);
    await fillVisibleInput(frame, emailSel, identity.email);

    const btn = frame.locator([
      'button:has-text("Start chat")',
      'button:has-text("Start Chat")',
      'button:has-text("Start conversation")',
      'button:has-text("Start")',
      'button:has-text("Submit")',
      'button:has-text("Continue")',
      'button:has-text("Chat")',
      'button:has-text("Send")',
      'button:has-text("Commencer")',
      'button:has-text("Demarrer")',
      'button:has-text("Démarrer")',
      'button:has-text("Continuer")',
      'button:has-text("Envoyer")',
      'button[type="submit"]',
      'input[type="submit"]',
      'button[aria-label*="Submit" i]',   // Gorgias in-chat email gate: icon button, aria "Submit …"
    ].join(", ")).first();
    let submitted = false;
    if (await btn.count().catch(() => 0)) {
      await btn.click({ timeout: 3000 }).catch(() => {});
      submitted = true;
    }
    if (!submitted) {
      submitted = await frame.evaluate(() => {
        const rx = /start|submit|continue|chat|send|commencer|démarrer|demarrer|continuer|envoyer/i;
        const buttons = [...document.querySelectorAll('button,[role="button"],input[type="submit"]')];
        const btn = buttons.find((el) => rx.test(el.innerText || el.value || el.getAttribute("aria-label") || ""));
        if (btn) { btn.click(); return true; }
        return false;
      }).catch(() => false);
    }
    if (!submitted) await page.keyboard.press("Enter").catch(() => {});
    await page.waitForTimeout(2500);
    return true;
  } catch { return false; }
}

// Dixa Messenger home-screen entry, matched by EXACT label (see WIDGETS.dixa). Suggested-question
// buttons on the same screen are quick-reply chips and must not match.
const DIXA_ENTRY = /^(start (a|the) conversation|chat with us|send us a message|how can we help( you)?( today)?\??|ask (me|us) (anything|a question)|say hi!?|start chat|start en samtale|ein gespräch beginnen|gespräch beginnen|frag mich etwas|commencer une conversation|commencer la conversation|démarrer une conversation|démarrer la conversation)$/i;

// Dixa's "Let's get started with your information" modal (CLAIMED stores): inputs name="name"
// and name="email", submit button "Continue" (en) / "Fortsetzen" (de). Filled with the
// conversation's synthetic identity; the button is matched exactly so the home-screen
// "Start a conversation" entry behind the modal is never clicked instead.
async function dixaIdentityForm(page, frame) {
  try {
    const email = frame.locator('input[name="email"], input[type="email"]').first();
    if (!(await email.isVisible().catch(() => false))) return false;
    const identity = getShopperIdentity(page);
    const name = frame.locator('input[name="name"]').first();
    if (await name.isVisible().catch(() => false)) await name.fill(identity.name, { timeout: 4000 });
    await email.fill(identity.email, { timeout: 4000 });
    const submit = frame.getByRole("button", { name: /^(continue|fortsetzen|weiter|continuer|doorgaan|fortsæt|fortsätt|fortsett|jatka)$/i }).first();
    await submit.click({ timeout: 5000 });
    await page.waitForTimeout(3000);
    return true;
  } catch { return false; }
}

// Dixa routing menu: one neutral lane option per conversation (see WIDGETS.dixa.open). Ordered:
// the lane's own branch first, then a generic "Other". Topic-specific answers ("Returns",
// "Coupons and Offers") are never picked. Labels are compared without emoji.
const DIXA_ROUTE = {
  shopping: [/^(product advice|produktberatung|product questions?|shopping|sales|before (you )?(buy|purchas\w*)|flowers|blumen)$/i,
             /^(other|others|something else|anderes?|sonstiges?|autres?)$/i],
  support:  [/^(customer service|customer support|kundenservice|kundendienst|service client|where is my order\??|delivery|lieferung|my order)$/i,
             /^(other|others|something else|anderes?|sonstiges?|autres?)$/i],
};
export function pickDixaRoute(labels, mode) {
  const norm = (l) => String(l || "").replace(/[^\p{L}\p{N}?' ]+/gu, " ").replace(/\s+/g, " ").trim();
  for (const rx of DIXA_ROUTE[mode === "support" ? "support" : "shopping"]) {
    const hit = labels.find((l) => norm(l).length > 0 && norm(l).length <= 40 && rx.test(norm(l)));
    if (hit) return hit;
  }
  return null;
}
async function dixaRoutingClick(page, frame, mode) {
  try {
    // The menu is posted by the bot over the WebSocket a moment after the session starts, so
    // wait for it (up to 15 s) rather than reading the screen once.
    let label = null;
    for (let i = 0; i < 30 && !label; i++) {
      const labels = await frame.evaluate(() => [...document.querySelectorAll("button,[role=button]")]
        .map((e) => (e.innerText || "").trim()).filter(Boolean)).catch(() => []);
      label = pickDixaRoute(labels, mode);
      if (!label) await page.waitForTimeout(500);
    }
    if (!label) return null;
    await frame.getByRole("button", { name: label, exact: true }).first().click({ timeout: 6000 });
    page.__routingClick = label;
    return label;
  } catch { return null; }
}

async function fillAnyChatEmailGate(page) {
  let filled = false;
  for (const frame of page.frames()) {
    try {
      if (frame === page.mainFrame()) continue;
      const meta = `${frame.name()} ${frame.url()}`;
      const body = await frame.locator("body").innerText({ timeout: 700 }).catch(() => "");
      const haystack = `${meta} ${body}`;
      if (!/chat|message|support|help|assistant|conversation|inbox|siena|gorgias|yuma|dg-chat|shopify/i.test(haystack)) continue;
      if (/newsletter|subscribe|discount|coupon/i.test(body) && !/chat|message|support|assistant|conversation/i.test(body)) continue;
      if (await fillEmailGate(page, frame)) filled = true;
    } catch {}
  }
  return filled;
}

// ---------------------------------------------------------------------------
// Widget harnesses
// ---------------------------------------------------------------------------
// The Siena conversation iframe (see the siena widget note): #SIENA_CHAT_IFRAME / /dist/index.html,
// falling back to any chat.siena.cx frame that is NOT the search bar or the starters carousel.
async function sienaFrame(page) {
  const f = await findFrame(page, /SIENA_CHAT_IFRAME|chat\.siena\.cx\/dist\/index\.html/i, "richest");
  if (f) return f;
  const rest = page.frames().filter((fr) => fr.url().includes("siena.cx") && !/search-bar|starters-carousel/i.test(fr.url()));
  return rest[0] || null;
}

export const WIDGETS = {
  // Minimal AI's native storefront widget (gominimal.ai), verified 2026-10-22.
  // Its iframe can coexist with Gorgias, so never use the generic chat/composer picker.
  minimal: {
    scope: {
      kind: "frame", match: "minimal-storefront-widget-frame-",
      transcriptSelector: '[data-storefront-widget-transcript="true"]',
      includeLinks: true,
      omitSelector: 'button, [data-testid="storefront-csat-survey"], [data-testid="storefront-csat-submitted"]',
      generatingSelector: '[data-testid="storefront-thinking-dots"], [data-testid="storefront-status-hint"] .animate-text-shimmer',
      unavailablePattern: "^(?:Our AI agent is not available right now\\. Please try again in a moment\\.|Onze AI-agent is momenteel niet beschikbaar\\. Probeer het zo opnieuw\\.)$",
    },
    async open(page) {
      // run.js returns on the document's first byte. Wait for the merchant markup
      // before looking for consent controls, which can otherwise appear AFTER our
      // first scan and cover an already-mounted chat launcher.
      await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
      const dismissConsent = async () => {
        await dismiss(page);
        // This is a cookie choice, not a conversation chip; use the visible control.
        for (const name of ["Alles weigeren", "Alles accepteren"]) {
          const consent = page.getByRole("button", { name, exact: true }).first();
          if (await consent.isVisible().catch(() => false)) await consent.click({ timeout: 3000 }).catch(() => {});
        }
      };
      await dismissConsent();
      await page.locator('iframe[id^="minimal-storefront-widget-frame-"]').first()
        .waitFor({ state: "visible", timeout: 30000 });
      const f = await findFrame(page, WIDGETS.minimal.scope.match);
      if (!f) throw new Error("Minimal AI storefront iframe unavailable");
      const composer = f.locator('[data-storefront-composer-surface] textarea:not([aria-hidden="true"])').first();
      if (!(await composer.isVisible().catch(() => false))) {
        const launcher = f.getByRole("button", { name: /^(Open chat|Chat openen|Chat öffnen|Ouvrir le chat)$/i }).first();
        const deadline = Date.now() + 15000;
        while (true) {
          await dismissConsent();
          try { await launcher.click({ timeout: 2000 }); break; }
          catch (error) { if (Date.now() >= deadline) throw error; }
        }
      }
      await composer.waitFor({ state: "visible", timeout: 15000 });
    },
    async send(page, text) {
      const f = await findFrame(page, WIDGETS.minimal.scope.match);
      if (!f) throw new Error("Minimal AI storefront iframe unavailable");
      // Escalation notes and the autosizing library's hidden textarea are not the
      // chat composer. Do not fill an escalation form or another widget by accident.
      const composer = f.locator('[data-storefront-composer-surface] textarea:not([aria-hidden="true"])').first();
      await composer.fill(text, { timeout: 6000 });
      await composer.press("Enter", { timeout: 6000 });
    },
  },
  // Gorgias Chat — same-origin chat-window iframe; programmatic open + sendMessage.
  gorgias: {
    scope: { kind: "frame", match: "chat-window" },
    handover: [/joined the chat/i, /a rejoint (la )?(conversation|discussion|chat)/i,
               /conseiller humain/i, /transf[eè]re(r|z)?\b.*(humain|conseiller|agent|ticket)/i, /laissez(\-| )?(nous|moi)?\s*(votre)?\s*(e-?mail|adresse)/i,
               // silent escalation banner (2026-07-09: missed "joinING" → dead turns were
               // recorded as empty AI failures instead of an honest handover)
               /(is |agent )joining the (chat|conversation)/i, /will respond as soon as they join/i,
               // hard login WALL only — the AI genuinely refuses to proceed unattended.
               // NB: "verify order details" and "if you log in we can check…" are NOT gates —
               // they are a trailing UI button / optional-help phrasing that Gorgias appends
               // AFTER a complete automated answer; matching them wrongly nuked 54 good convs
               // (2026-07-10 regression → reverted). Only the imperative continue-gate stays.
               /please (log|sign) in to (continue|proceed|verify)/i],
    async open(page) {
      await dismiss(page);
      // widget bundle loads a couple seconds after a real-UA 'load'; wait for it
      await page.waitForFunction(() => typeof window.GorgiasChat !== "undefined", null, { timeout: 30000 }).catch(() => {});
      await evalSettled(page, async () => {
        const isOpen = () => { try { return !!window.GorgiasChat.isOpen(); } catch (e) { return false; } };
        for (let i = 0; i < 14 && !isOpen(); i++) { try { window.GorgiasChat.open(); } catch (e) {} await new Promise(r => setTimeout(r, 900)); }
      });
      await page.waitForTimeout(3500);
      // If the conversation window didn't open, click the launcher button.
      if (!(await findFrame(page, "chat-window"))) {
        const fb = await findFrame(page, "chat-button");
        if (fb) { try { await fb.locator('button, [role="button"], div').first().click({ timeout: 3000 }); } catch (e) {} }
        await evalSettled(page, () => { try { document.querySelector('#chat-button, [aria-label*="chat" i]')?.click?.(); } catch (e) {} }).catch(() => {});
        await page.waitForTimeout(3500);
      }
      const f = await findFrame(page, "chat-window");
      if (f) await fillEmailGate(page, f);   // dummy email if the chat gates on one
    },
    async send(page, text) {
      // The message box is the "Ask anything" textarea INSIDE the chat-window
      // iframe; typing + Enter posts (GorgiasChat.sendMessage no-ops on the home
      // screen in a cold context). Avoid the email-capture input if present.
      const f = await findFrame(page, "chat-window");
      if (!f) { try { await page.evaluate(t => window.GorgiasChat.sendMessage(t), text); } catch (e) {} return; }
      // Some Gorgias shells (Atma/Yuma) pop an in-chat email-capture AFTER the first
      // message — the AI won't reply until it's satisfied. No-op when absent.
      await fillEmailGate(page, f).catch(() => {});
      let inp = f.locator('textarea').first();
      if (!(await inp.count().catch(() => 0))) inp = f.locator('[contenteditable="true"], input[type="text"], input:not([type="email"])').first();
      await inp.click({ timeout: 5000 }).catch(() => {});
      await inp.fill(text).catch(async () => { await inp.type(text).catch(() => {}); });
      await page.keyboard.press("Enter");
    },
  },

  // Envive (formerly Spiffy.ai) — shadow-DOM chat. TWO embeddings coexist during the rebrand,
  // so the driver is embedding-agnostic (scope.match finds whichever shadow root holds the
  // composer, like the Sierra driver):
  //   legacy Spiffy:  #spiffy-modal-container shadow · input[placeholder*="Ask"] · send button
  //   new Envive:     #envive-ai-floating-chat shadow · textarea[placeholder="Ask me anything…"] · Enter
  // (2026-07-13: the old #spiffy-modal-container-only driver saw 8/11 stores as "0 replies" —
  // they had silently migrated to the #envive-ai-* build. Retargeted to cover both.)
  spiffy: {
    scope: { kind: "shadow", match: 'textarea[placeholder*="Ask" i], input[placeholder*="Ask" i], [data-testid="spiffy-chat-reply-input"]' },
    // "customer care team" alone matched a quoted review on Fracture ("Fracture has the best customer
    // care team") and ended the conversation; require an actual hand-off verb.
    handover: [/\b(connect|transfer|pass|hand|route|forward)\w*\s+(you|this|your \w+)\s+((over|on|along)\s+)?(to|with)\s+(our|the)\s+customer care team/i, /human (agent|representative)/i, /connect you (with|to)/i, /talk to (a|an|our) (human|agent|person)/i],
    async open(page) {
      await page.waitForTimeout(2500); await dismiss(page);
      const sel = WIDGETS.spiffy.scope.match;
      let pdpTried = false;
      for (let i = 0; i < 30; i++) {
        const st = await page.evaluate((sel) => {
          let composer = false;
          const walk = (n) => { for (const el of (n.querySelectorAll ? n.querySelectorAll('*') : [])) { if (el.shadowRoot) { if (el.shadowRoot.querySelector(sel)) { composer = true; return; } walk(el.shadowRoot); } } };
          walk(document);
          const host = document.querySelector('#envive-ai-floating-chat') || document.querySelector('#spiffy-ai-floating-button') || document.querySelector('#envive-ai-container') || document.querySelector('#spiffy-ai-container');
          return { composer, host: !!host };
        }, sel);
        if (st.composer) break;
        // Some Envive stores mount the chat ONLY on a product page (e.g. Fracture) — if no
        // composer has appeared and we aren't already on a PDP, navigate to the first product
        // link once, then keep polling. (The legacy driver's "open via a PDP" note, generalized.)
        if (!st.composer && !pdpTried && i >= 2 && !/\/products\//.test(page.url())) {
          pdpTried = true;
          const href = await page.evaluate(() => { const a = document.querySelector('a[href*="/products/"]'); return a ? a.href : null; }).catch(() => null);
          if (href) { try { await page.goto(href, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(4000); await dismiss(page); } catch {} continue; }
        }
        if (st.host) await page.evaluate(() => {
          const host = document.querySelector('#envive-ai-floating-chat') || document.querySelector('#spiffy-ai-floating-button') || document.querySelector('#envive-ai-container') || document.querySelector('#spiffy-ai-container');
          const r = host && (host.shadowRoot || host); const btn = r && r.querySelector('button,[role=button]'); btn && btn.click();
        }).catch(() => {});
        await page.waitForTimeout(800);
      }
      await page.waitForTimeout(1000);
    },
    async send(page, text) {
      await page.evaluate((t) => {
        let inp = null;
        const walk = (n) => { for (const el of (n.querySelectorAll ? n.querySelectorAll('*') : [])) { if (inp) return; if (el.shadowRoot) { const c = el.shadowRoot.querySelector('[data-testid="spiffy-chat-reply-input"], textarea[placeholder*="Ask" i], input[placeholder*="Ask" i], textarea'); if (c) { inp = c; return; } walk(el.shadowRoot); } } };
        walk(document);
        if (!inp) return;
        const proto = inp.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        inp.focus(); setter.call(inp, t); inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true }));
        const root = inp.getRootNode();
        setTimeout(() => {
          const btn = (root.querySelector && (root.querySelector('[data-testid="spiffy-chat-reply-input-send-button"]') || [...root.querySelectorAll('button')].find(b => /send/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || ''))))) || null;
          if (btn && !btn.disabled) btn.click(); else inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }, 150);
      }, text);
    },
  },

  // Mavenoid — product-troubleshooting assistant (nanit). It drives users through GUIDED
  // decision-tree troubleshooting, not a free-text chat, so our free-text conversation pools
  // can't meaningfully drive it. Documented as a structural non-driver (like Shopify
  // Inbox); captured convs come back invalid (no free-text answer) — the honest finding. Added
  // 2026-07-13 when nanit was found mis-attributed to Envive.
  mavenoid: {
    scope: { kind: "shadow", match: 'textarea, input[type="text"], [contenteditable]' },
    handover: [],
    async open(page) { await page.waitForTimeout(3000); await dismiss(page); },
    async send() { /* decision-tree UI — no free-text composer to drive */ },
  },

  // Sierra — shadow-DOM widget, SSE streaming. HEADED-ONLY (headless echoes the user but
  // the backend returns NO assistant reply — bot wall). Two SDK builds: hosted embed
  // (Casper) window.openSierraChat() + <textarea aria-label="Add new message">; self-hosted
  // (BARK) window.sierra.openChatModal() + contenteditable [aria-label="Message Input"].
  // scope.match = the composer selector; the shared reader finds the shadow root by it.
  sierra: {
    scope: { kind: "shadow", match: 'textarea[aria-label*="message" i], [contenteditable][aria-label*="message" i], [role="textbox"][aria-label*="message" i]' },
    handover: [/recorded by .* service provider/i],
    async open(page) {
      await page.waitForTimeout(3500); await dismiss(page);
      await page.evaluate(() => { const hit = (root) => { for (const b of (root.querySelectorAll ? root.querySelectorAll('button,[role="button"]') : [])) { const t = (b.getAttribute("aria-label") || b.textContent || "").trim(); if (/^(accept all|accept|reject all|i agree|got it|ok)$/i.test(t)) { try { b.click(); return true; } catch (e) {} } } return false; }; const walk = (n) => { if (hit(n)) return true; for (const el of (n.querySelectorAll ? n.querySelectorAll("*") : [])) if (el.shadowRoot && walk(el.shadowRoot)) return true; return false; }; walk(document); }).catch(() => {});
      await page.waitForTimeout(800);
      const composerSel = WIDGETS.sierra.scope.match;
      const has = () => page.evaluate((sel) => !!(window.__sierraRoot && window.__sierraRoot(sel)), composerSel);
      const panelOpen = () => page.evaluate(() => { let open = false; const walk = (n) => { if (open) return; for (const el of (n.querySelectorAll ? n.querySelectorAll("*") : [])) if (el.shadowRoot) { if (/chat (sessions? )?(are|is) recorded|record your chat|virtual agent|i'?m .{0,20}(ai|assistant)/i.test(el.shadowRoot.textContent || "")) { open = true; return; } walk(el.shadowRoot); } }; walk(document); return open; });
      for (let i = 0; i < 14; i++) {
        if (await has()) break;
        if (!(await panelOpen())) {
          await page.evaluate(() => { try { if (typeof window.openSierraChat === "function") window.openSierraChat(); } catch (e) {} try { if (window.sierra && typeof window.sierra.openChatModal === "function") window.sierra.openChatModal(); } catch (e) {} }).catch(() => {});
          if (!(await panelOpen())) { for (const sel of ["#sierra-chat-button", "#sierra-chat-launcher"]) { try { const l = page.locator(sel).first(); if (await l.count()) { await l.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {}); await l.click({ timeout: 2500, force: true }); break; } } catch {} } }
        }
        await page.waitForTimeout(1600);
      }
      await page.waitForTimeout(2000);
    },
    async send(page, text) {
      const composerSel = WIDGETS.sierra.scope.match;
      const handle = await page.evaluateHandle((sel) => { const r = window.__sierraRoot && window.__sierraRoot(sel); return r ? r.querySelector(sel) : null; }, composerSel);
      const el = handle.asElement(); if (!el) return;
      await el.click({ timeout: 4000 }).catch(() => {});
      const isTextarea = await el.evaluate(n => n.tagName === "TEXTAREA").catch(() => false);
      if (isTextarea) { await el.evaluate((n, t) => { const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set; setter.call(n, t); n.dispatchEvent(new Event("input", { bubbles: true })); n.dispatchEvent(new Event("change", { bubbles: true })); }, text).catch(() => {}); }
      else { await el.evaluate(n => { n.focus(); n.textContent = ""; }).catch(() => {}); await page.keyboard.type(text, { delay: 8 }).catch(() => {}); await el.evaluate(n => n.dispatchEvent(new Event("input", { bubbles: true }))).catch(() => {}); }
      await page.waitForTimeout(300);
      const clicked = await page.evaluate((sel) => { const r = window.__sierraRoot && window.__sierraRoot(sel); if (!r) return false; const btn = [...r.querySelectorAll('button,[role="button"]')].find(b => /send\s*message|^send$/i.test((b.getAttribute("aria-label") || b.textContent || "").trim())); if (btn && !btn.disabled) { btn.click(); return true; } return false; }, composerSel);
      if (!clicked) await el.press("Enter").catch(async () => { await page.keyboard.press("Enter").catch(() => {}); });
    },
  },

  // Siena — iframe (chat.siena.cx). Loader fires on window 'load' (can miss under
  // automation) → force it; launcher is the #SIENA_CHAT_IFRAME bubble (must click);
  // pre-chat gate = name+email OR email-only. NEVER a quick-reply chip. (HEADED path.)
  siena: {
    // pick:"richest" — several Siena stores (Portland Leather, MUD\WTR, Spanx, Simple Modern) went from
    // healthy to ZERO transcript text on every turn at the end of July while the Siena script and
    // host still loaded on the page. The reader took the FIRST frame whose URL contains siena.cx; if
    // the webchat now mounts more than one siena.cx frame (a launcher next to the conversation), that
    // first frame is an empty shell. Prefer the frame holding a composer, else the one with the most
    // text. With a single frame this is exactly the old behaviour.
    //
    // 2026-10-09: the webchat now mounts MORE chat.siena.cx iframes than the conversation — a search
    // bar (#SIENA_SEARCH_BAR_IFRAME, /dist/search-bar.html, which has its own text box) and a starters
    // carousel (#SIENA_STARTERS_CAROUSEL_IFRAME). "The siena.cx frame with a composer" could then be the
    // empty search bar: the transcript read as nothing and the question was typed into the search bar
    // (2026-10-08: 32/32 Siena captures widget-absent, FIGS included). The conversation is the iframe
    // the script creates as #SIENA_CHAT_IFRAME from /dist/index.html (read from chat.siena.cx/dist/
    // webchat.js), so target exactly that; the old match is only a fallback, minus the known extras.
    scope: { kind: "frame", match: /SIENA_CHAT_IFRAME|chat\.siena\.cx\/dist\/index\.html/i, pick: "richest" },
    async open(page) {
      await page.waitForTimeout(1500); await dismiss(page);
      const sframe = () => page.frames().find(fr => fr.url().includes("siena.cx") && !/search-bar|starters-carousel/i.test(fr.url()));
      // The CONVERSATION iframe only — the search bar is also an iframe[src*="siena.cx"].
      const hasIframe = async () => page.evaluate(() => !!document.querySelector('#SIENA_CHAT_IFRAME, iframe[src*="siena.cx/dist/index" i]')).catch(() => false);
      for (let i = 0; i < 6 && !(await hasIframe()); i++) { if (i === 2) await page.evaluate(() => { try { window.dispatchEvent(new Event("load")); } catch (e) {} }).catch(() => {}); await page.waitForTimeout(1000); }
      if (!(await hasIframe())) {
        const loaderUrl = await page.evaluate(() => { const m = document.documentElement.innerHTML.match(/https?:\/\/chat\.siena\.cx\/dist\/webchat\.js[^"'\s]*/); return m ? m[0] : null; }).catch(() => null);
        if (loaderUrl) await page.evaluate((src) => { const s = document.createElement("script"); s.async = true; s.src = src; document.body.appendChild(s); }, loaderUrl).catch(() => {});
      }
      // LAZY IFRAME (2026-10-12). Siena now creates #SIENA_CHAT_IFRAME with loading="lazy" and keeps it
      // hidden until the chat opens. Chrome never loads a hidden lazy iframe, so its document stayed
      // about:blank: the transcript read as nothing, and SienaLaunchChat() posted "openWidget" into a
      // frame that had never loaded, so the chat never opened either — 0/30 Siena captures on
      // 2026-10-09 → 10-11 (Heirloom Roses, B Boutique), all widget-absent even on the recovery retry.
      // Make it load now, before opening it: this is the page's own iframe and URL, only loaded early.
      for (let i = 0; i < 15 && !(await page.evaluate(() => !!document.getElementById("SIENA_CHAT_IFRAME")).catch(() => false)); i++) await page.waitForTimeout(800);
      await page.evaluate(() => {
        const f = document.getElementById("SIENA_CHAT_IFRAME"); if (!f) return;
        if (f.loading === "lazy") f.loading = "eager";
        if (!f.getAttribute("src") && f.dataset && f.dataset.src) f.src = f.dataset.src;
      }).catch(() => {});
      for (let i = 0; i < 20 && !sframe(); i++) {
        if (i === 6) await page.evaluate(() => { const f = document.getElementById("SIENA_CHAT_IFRAME"); if (f && f.src) { const u = f.src; f.src = "about:blank"; f.src = u; } }).catch(() => {});   // still not loaded: re-navigate it
        await page.waitForTimeout(800);
      }
      await page.evaluate(() => { try { window.SienaLaunchChat && window.SienaLaunchChat(); } catch (e) {} }).catch(() => {});
      await page.waitForTimeout(800);
      for (let i = 0; i < 6; i++) {
        const f = await sienaFrame(page);
        if (f) { const ready = await f.evaluate(() => !!document.querySelector('textarea,[contenteditable="true"]') || /enter your name|start the chat|start chat/i.test(document.body.innerText || "")).catch(() => false); if (ready) break; }
        await page.locator('#SIENA_CHAT_IFRAME, iframe[src*="siena.cx/dist/index" i]').first().click({ timeout: 3000, force: true }).catch(() => {});
        await page.waitForTimeout(1500);
      }
      const f = await sienaFrame(page);
      if (f) {
        const composerReady = () => f.evaluate(() => !!document.querySelector('textarea,[contenteditable="true"]')).catch(() => false);
        for (let attempt = 0; attempt < 4 && !(await composerReady()); attempt++) {
          const identity = getShopperIdentity(page);
          const nameI = f.locator('input[placeholder*="name" i], input[aria-label*="name" i]').first();
          if (await nameI.count().catch(() => 0)) { await nameI.click({ timeout: 2000 }).catch(() => {}); await nameI.fill(identity.name).catch(() => {}); }
          const mailI = f.locator('input[type="email"], input[placeholder*="@" i], input[placeholder*="mail" i], input[aria-label*="mail" i]').first();
          if (await mailI.count().catch(() => 0)) { await mailI.click({ timeout: 2000 }).catch(() => {}); await mailI.fill(identity.email).catch(async () => { await mailI.type(identity.email, { delay: 15 }).catch(() => {}); }); }
          const startBtn = f.locator('button:has-text("Start chat"), button:has-text("Start"), button:has-text("Continue")').first();
          if (await startBtn.count().catch(() => 0)) await startBtn.click({ timeout: 3000 }).catch(() => {});
          else { const skip = f.locator('button:has-text("Skip for now"), button:has-text("Skip")').first(); if (await skip.count().catch(() => 0)) await skip.click({ timeout: 3000 }).catch(() => {}); else await page.keyboard.press("Enter").catch(() => {}); }
          for (let i = 0; i < 8 && !(await composerReady()); i++) await page.waitForTimeout(700);
        }
      }
    },
    async send(page, text) {
      const f = await sienaFrame(page); if (!f) return;
      let inp = f.locator('textarea').first();
      if (!(await inp.count().catch(() => 0))) inp = f.locator('[contenteditable="true"], input[type="text"]:not([placeholder*="name" i])').first();
      await inp.click({ timeout: 5000 }).catch(() => {});
      await inp.fill(text).catch(async () => { await inp.type(text, { delay: 8 }).catch(() => {}); });
      await page.keyboard.press("Enter");
    },
  },

  // DigitalGenius — Sunshine Conversations iframe, gated by a prechat lead form.
  // DigitalGenius — DG bundle loads late; launchWidget() only mounts the launcher bubble
  // (dg-chat-widget-launcher-iframe); the conversation panel (dg-chat-widget-iframe) mounts
  // only after that bubble is clicked. Some stores gate on a name+email pre-chat form
  // (Bloom & Wild); others go straight to the composer (G-Star). Composer mounts only after
  // the greeting renders. HEADED-ONLY (headless stalls at "Bot is typing").
  dg: {
    scope: { kind: "frame", match: "dg-chat-widget-iframe" },
    handover: [/connect you (with|to) (one of )?(our|an?) (agent|team|advisor|colleague)/i, /transfer(ring)? you (to|over)/i, /someone available to help/i, /a member of our team/i, /reply to you via email/i, /in the queue/i,
               // email-escalation button menu: AI stops answering free text past this point (2026-07-09)
               /submit an email and we.?ll (come|get) back/i,
               // sentinel-learned silent escalations (2026-07-10): Siena routes to a human/email without an explicit 'agent joined' banner
               /routed to (a )?human agent/i, /we.?ll (follow up|reach out to you)( shortly)?( with more information)?( via e-?mail)?/i],
    async open(page) {
      await page.waitForTimeout(3000); await dismiss(page);
      await page.waitForFunction(() => !!(window.dgchat && window.dgchat.methods && window.dgchat.methods.launchWidget), null, { timeout: 30000 }).catch(() => {});
      await page.evaluate(() => { try { window.dgchat.methods.launchWidget(); } catch (e) {} }).catch(() => {});
      let launcher = null;
      for (let i = 0; i < 40 && !launcher; i++) { launcher = await findFrame(page, "dg-chat-widget-launcher-iframe"); if (!launcher) await page.waitForTimeout(500); }
      if (launcher) { const btn = launcher.locator('button.dg-chat-launcher, button[aria-label*="open chat" i], button[aria-label*="chat" i], button').first(); await btn.click({ timeout: 6000 }).catch(() => {}); }
      let wf = null;
      for (let i = 0; i < 40 && !wf; i++) { wf = await findFrame(page, "dg-chat-widget-iframe"); if (!wf) await page.waitForTimeout(500); }
      if (!wf) return;
      await page.waitForTimeout(1000);
      const identity = getShopperIdentity(page);
      const nameI = wf.locator('input[placeholder*="name" i], input[name="name"], input[aria-label*="name" i]').first();
      const mailI = wf.locator('input[type="email"], input[placeholder*="email" i], input[name*="email" i], input[aria-label*="email" i]').first();
      if (await nameI.count().catch(() => 0)) { await nameI.click({ timeout: 3000 }).catch(() => {}); await nameI.fill(identity.name).catch(async () => { await nameI.type(identity.name, { delay: 15 }).catch(() => {}); }); }
      if (await mailI.count().catch(() => 0)) { await mailI.click({ timeout: 3000 }).catch(() => {}); await mailI.fill(identity.email).catch(async () => { await mailI.type(identity.email, { delay: 15 }).catch(() => {}); }); }
      const start = wf.locator('button:has-text("Start Chat"), button:has-text("Start chat"), button[type="submit"]').first();
      if (await start.count().catch(() => 0)) await start.click({ timeout: 6000 }).catch(() => {});
      const composer = wf.locator('textarea[aria-label*="message" i], textarea[placeholder*="message" i], textarea[placeholder*="type" i], [contenteditable="true"]').first();
      await composer.waitFor({ state: "visible", timeout: 40000 }).catch(() => {});
      await page.waitForTimeout(1000);
    },
    // FEEDBACK-SURVEY LOCK (2026-09-28). After an answer DigitalGenius often posts "Was the information
    // I provided helpful? Yes / No" and DISABLES the composer until one is clicked. send() then hung on
    // an uneditable textarea until the turn's hard timeout: 111 turns in September alone (Kukoon, OBee,
    // Blakely, Abbott Lyon), each a lost data point and ~2 min of capture. This is a rating widget, not
    // a quick-reply chip — clicking it sends no question and serves no answer — and run.js calls this
    // hook BEFORE quiescing, outside every timed window, so the bot's reaction to the click lands in
    // the next turn's baseline and is never timed or attributed. It acts only when the composer is
    // actually locked; with an editable composer it does nothing.
    async unlockComposer(page) {
      const f = await findFrame(page, "dg-chat-widget-iframe"); if (!f) return false;
      const inp = f.locator('textarea[aria-label*="message" i], textarea[placeholder*="message" i], textarea[placeholder*="type" i], textarea').first();
      if (!(await inp.count().catch(() => 0))) return false;
      if (await inp.isEditable({ timeout: 1500 }).catch(() => false)) return false;
      const yes = f.getByRole("button", { name: /^\s*yes\s*$/i }).last();
      if (!(await yes.isVisible({ timeout: 1500 }).catch(() => false))) return false;
      await yes.click({ timeout: 3000 }).catch(() => {});
      await inp.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      for (let i = 0; i < 10 && !(await inp.isEditable({ timeout: 500 }).catch(() => false)); i++) await page.waitForTimeout(1000);
      return true;
    },
    async send(page, text) {
      const f = await findFrame(page, "dg-chat-widget-iframe"); if (!f) return;
      let inp = f.locator('textarea[aria-label*="message" i], textarea[placeholder*="message" i], textarea[placeholder*="type" i], textarea').first();
      if (!(await inp.count().catch(() => 0))) inp = f.locator('[contenteditable="true"], input[type="text"]:not([placeholder*="name" i]):not([placeholder*="email" i])').first();
      await inp.click({ timeout: 5000 }).catch(() => {});
      // Bounded: an uneditable composer must fail in seconds, not hold the turn until its hard timeout.
      await inp.fill(text, { timeout: 8000 }).catch(async () => { await inp.type(text, { delay: 12, timeout: 8000 }).catch(() => {}); });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(400);
      try { const still = await inp.inputValue().catch(() => ""); if (still && still.trim()) { const b = f.locator('button[aria-label*="send" i], button[title*="send" i], button[type="submit"]').first(); if (await b.count()) await b.click({ timeout: 2500 }).catch(() => {}); } } catch {}
    },
  },

  // Zendesk messaging Virtual Assistant (AI agent).
  zendesk: {
    scope: { kind: "frame", match: "Messaging window" },
    async open(page) { await page.waitForTimeout(4000); await dismiss(page); await page.evaluate(() => { try { window.zE && window.zE("messenger", "open"); } catch (e) {} }); await page.waitForTimeout(4000); },
    async send(page, text) {
      const f = await findFrame(page, "Messaging window"); if (!f) return;
      const input = f.getByPlaceholder(/type a message|message/i).first();
      await input.click({ timeout: 5000 }).catch(() => {});
      await input.fill(text).catch(async () => { await input.type(text); });
      await page.keyboard.press("Enter");
    },
  },

  // Ada — static.ada.support iframe.
  ada: {
    // Ada injects 3 iframes; the CONVERSATION is #ada-chat-frame (the loose "ada" match
    // hit the empty ada-x-storage-frame → empty read). Target the chat frame by id.
    scope: { kind: "frame", match: "ada-chat-frame" },
    async open(page) {
      await dismiss(page);
      await page.waitForFunction(() => typeof window.adaEmbed !== "undefined", null, { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await page.evaluate(async () => { try { if (window.adaEmbed?.toggle) await window.adaEmbed.toggle(); else if (window.adaEmbed?.open) await window.adaEmbed.open(); } catch (e) {} }).catch(() => {});
      await page.waitForFunction(() => !!document.querySelector("#ada-chat-frame"), null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(3500);
      if (!(await findFrame(page, "ada-chat-frame"))) {   // fallback: click the launcher INSIDE the button frame (never a chip)
        const bf = page.frames().find(fr => /ada-button-frame/.test(fr.name() || "") || /ada\.support\/embed\/button/i.test(fr.url() || ""));
        if (bf) { try { const b = bf.locator('button, [role="button"]').first(); if (await b.count()) await b.click({ timeout: 2500 }).catch(() => {}); } catch {} await page.waitForFunction(() => !!document.querySelector("#ada-chat-frame"), null, { timeout: 12000 }).catch(() => {}); }
      }
      try { await page.frameLocator("#ada-chat-frame").locator('textarea, [contenteditable="true"], [role="textbox"], input[type="text"]').first().waitFor({ state: "attached", timeout: 20000 }); } catch {}
      await page.waitForTimeout(1200);
    },
    async send(page, text) {
      if (!(await page.waitForSelector("#ada-chat-frame", { timeout: 8000 }).then(() => true).catch(() => false))) return;
      const fl = page.frameLocator("#ada-chat-frame");   // stable id → survives Ada's post-message frame navigation
      const cand = ['textarea[placeholder*="message" i]', 'textarea[placeholder*="ask" i]', 'textarea', '[contenteditable="true"]', '[role="textbox"]', 'input[type="text"]'];
      let inp = null; const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !inp) { for (const sel of cand) { const loc = fl.locator(sel).first(); if (await loc.count().catch(() => 0)) { inp = loc; break; } } if (!inp) await page.waitForTimeout(500); }
      if (!inp) return;
      await inp.click({ timeout: 5000 }).catch(() => {});
      await inp.fill(text).catch(async () => { await inp.type(text, { delay: 15 }).catch(() => {}); });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(400);
      try { const still = await inp.inputValue().catch(() => ""); if (still && still.trim()) { const b = fl.locator('button[aria-label*="send" i], button[type="submit"], button:has-text("Send")').first(); if (await b.count()) await b.click({ timeout: 2000 }).catch(() => {}); } } catch {}
    },
  },

  // ---- NEW vendor harnesses (best-effort scaffolds; verify per widget) ----
  // Rep AI (hellorep.ai) — V2 client #repWebClientContainer, captured headless, replies read from the DOM.
  repai: {
    // CLOSED SHADOW ROOT + WRONG CHANNEL (fixed 2026-09-10). Two faults that together meant the
    // benchmark never captured a single Rep AI answer, on any store, in any mode.
    //
    // 1. The V2 client (`#repWebClientContainer`, window.repAppV2 — 14 of 15 registered stores)
    //    mounts its UI inside a CLOSED shadow root. The container reads 0x0, no children,
    //    `shadowRoot === null`, so every walker found no launcher and no composer: open() clicked
    //    nothing and send() typed nothing. run.js keeps a reference to the closed
    //    root when the widget creates it (forcing it open broke sending on some client versions).
    // 2. Replies were read from `server.myrepai.com/web/events`. Verified live: that channel carries
    //    the PROACTIVE greeting ("Hello beautiful soul, what are you seeking today?") and nothing
    //    else — real answers travel elsewhere. So whenever a conversation "worked", what got timed
    //    was the greeting re-emitted each turn: 25 conversations passed the >=3-timed-turns gate on
    //    greetings alone, and the blind judge failed all 16 it scored for looping the same pitch.
    //    Replies are now read from the DOM, which holds the real exchange.
    //
    // Verified on satyajewelry.com, headless: rep.open() -> "Type anything here..." composer ->
    // question sent -> on-topic reply with a product carousel, the question visible in the thread.
    // Headless is what was verified; headed yielded 0 valid from 104 attempts.
    // order:"visual" — the thread is column-reverse in the DOM; see readTranscript.
    scope: { kind: "shadowId", sel: "#repWebClientContainer", order: "visual" },
    async open(page) {
      await dismiss(page);
      // LAZY-LOAD GATE (2026-09-10). Some storefronts inject the Rep AI client only after a first user
      // interaction (scroll / pointer / key), the way Yuma's embed does. With no interaction the client
      // never loads: lashify.com showed no Rep AI signal at all in a headless capture, while the same
      // store mounted the composer in a probe that had scrolled first. Past captures that detected no
      // chat provider at all (8/8 masteringthemix, 10/10 nutrabio, 31/47 fresh) fit the same pattern.
      // A shopper always moves the mouse and scrolls, so the nudge only restores what a visitor does.
      const nudge = async () => {
        await page.mouse.move(420, 380).catch(() => {});
        await page.mouse.wheel(0, 600).catch(() => {});
        await page.waitForTimeout(800);
        await page.mouse.wheel(0, -600).catch(() => {});
        await page.keyboard.press("Tab").catch(() => {});
      };
      await nudge();
      // The client injects ~12-15s after load and only mounts its composer once the chat is open.
      // Poll for a VISIBLE composer, re-issuing rep.open() as the API comes up, instead of checking
      // once: returning early is exactly what lost turn 1. The runner then quiesces on an empty and
      // therefore perfectly still transcript, sends into a composer that does not exist yet, and
      // shadowSend fails without a sound. Turn 2 worked only because the client had loaded by then.
      const deadline = Date.now() + 40000;
      let lastOpen = 0;
      while (Date.now() < deadline && !(await repaiComposerVisible(page))) {
        if (Date.now() - lastOpen > 4000) {
          // Still no client API: the gate may have missed the first nudge, so interact again.
          if (!(await page.evaluate(() => typeof window.rep !== "undefined").catch(() => false))) await nudge();
          await page.evaluate(() => { try { window.rep && typeof window.rep.open === "function" && window.rep.open(); } catch (e) {} }).catch(() => {});
          lastOpen = Date.now();
        }
        await page.waitForTimeout(1000);
      }
      if (!(await repaiComposerVisible(page)) && (await repaiAcceptDisclosure(page))) await page.waitForTimeout(2000);
      if (!(await repaiComposerVisible(page))) { await shadowClickLauncher(page, REPAI_HOST); await page.waitForTimeout(3000); }
      if (!(await repaiComposerVisible(page)) && (await repaiAcceptDisclosure(page))) await page.waitForTimeout(2000);
      // Marketing overlays such as an SMS sign-up iframe hold focus, and the widget then ignores what we type
      // (freshroastedcoffee.com: Send stayed disabled). Escape closes them. It runs here, before turn 1, so it
      // never sits inside a timed turn; if Escape also closed the chat, reopen it.
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(800);
      for (let i = 0; i < 10 && !(await repaiComposerVisible(page)); i++) {
        if (i === 0) await page.evaluate(() => { try { window.rep && window.rep.open && window.rep.open(); } catch (e) {} }).catch(() => {});
        await page.waitForTimeout(1000);
      }
      // Let the proactive greeting land first, so it sits in the baseline instead of reading as
      // growth caused by turn 1.
      await page.waitForTimeout(2500);
    },
    async send(page, text) {
      // Never fire into a composer that is not there: shadowSend returns false silently.
      for (let i = 0; i < 20 && !(await repaiComposerVisible(page)); i++) {
        if (i === 0 || i === 6) await repaiAcceptDisclosure(page);
        if (i === 5) await page.evaluate(() => { try { window.rep && window.rep.open && window.rep.open(); } catch (e) {} }).catch(() => {});
        await page.waitForTimeout(1000);
      }
      await shadowSend(page, REPAI_HOST, text);
    },
  },
  // Kodif — kodif-chat-widget iframe.
  kodif: {
    scope: { kind: "frame", match: "kodif" },
    async open(page) {
      await page.waitForTimeout(4000); await dismiss(page);
      await page.evaluate(() => document.querySelector('#kodif-chat-widget, [id*="kodif" i], [class*="kodif" i]')?.click?.());
      const f = await findFrame(page, "kodif");
      if (f) { try { await f.locator('button, [role="button"]').first().click({ timeout: 2500 }); } catch (e) {} }
      await page.waitForTimeout(3500);
    },
    async send(page, text) {
      const f = await findFrame(page, "kodif"); if (!f) return;
      const i = f.locator('textarea, input[type="text"], [contenteditable="true"]').first();
      await i.click({ timeout: 5000 }).catch(() => {}); await i.fill(text).catch(async () => { await i.type(text).catch(() => {}); });
      await page.keyboard.press("Enter");
    },
  },
  // --- Vendors added 2026-07-03 (from Roman's benchmark coverage) --------------
  // GENERIC best-effort driver: dismiss banners, click the most chat-like launcher,
  // then type into the most chat-like input + Enter. Selectors are broad on purpose —
  // these three widgets aren't yet reverse-engineered like the others, so a run either
  // drives them (great, we get data) or records an honest error (→ pending in the
  // report), never a fabricated number. Refine per-vendor once a run shows the DOM.
  google_agentic: {
    scope: { kind: "frame", match: /nordstrom|chat|assistant/i },
    // Google Agentic Commerce streams the reply as SSE on this endpoint (Roman's finding)
    // — kept for reference; DOM timing is the primary source until net-parse is wired.
    net: { match: /agenticapplications\.googleapis\.com\/v1\/sales:executeChat/i },
    async open(page) { await genericOpenChat(page); },
    async send(page, text) { await genericSendChat(page, text); },
  },
  klaviyo: {
    // K:AI Customer Agent — split HTTP POST + WebSocket, token-streaming (Roman).
    // NOTE: in cold, un-identified sessions the K:AI accepted messages but returned no
    // answer (likely login/identity-gated) — captured as engaged-but-unanswered.
    scope: { kind: "frame", match: /klaviyo|customer hub|chat|assistant/i },
    async open(page) { await genericOpenChat(page); },
    async send(page, text) {
      // Driver fix (probe 2026-07-16, happywax): genericSendChat grabs the FIRST
      // textarea/input on the page — on stores with a prominent site-search box
      // ("What are you looking for?") it typed the question into SEARCH and Enter
      // navigated away, closing the chat (0/19 burned). Target K:AI's own composer
      // first — its textarea is labeled "Ask a question" inside the #k-hub pane —
      // and only fall back to the generic picker if no K:AI composer exists.
      const composer = 'textarea[placeholder*="ask a question" i], textarea[aria-label*="ask a question" i]';
      for (const f of page.frames()) {
        try {
          const inp = f.locator(composer).first();
          if (await inp.count().catch(() => 0)) {
            await inp.click({ timeout: 3000 }).catch(() => {});
            await inp.fill(text).catch(async () => { await inp.type(text).catch(() => {}); });
            await inp.press("Enter").catch(() => {});
            return;
          }
        } catch {}
      }
      await genericSendChat(page, text);
    },
  },
  decagon: {
    // Decagon — enterprise AI support agent. Loader https://decagon.ai/loaders/<client>.js
    // injects #decagon-embed-container + a #decagon-iframe; opening toggles
    // html[data-decagon-open='true']. Composer + transcript live inside the iframe, so we
    // scope to the decagon frame and drive it with the generic open/send helpers.
    //
    // Some installs (away, confirmed 2026-07-15) render the launcher button INSIDE the
    // decagon-iframe itself (aria-label "Open Chat Agent"), not as a separate element on the
    // top-level page — genericOpenChat only scans the top-level document, so it silently finds
    // nothing to click and the iframe stays collapsed at its 100x100 launcher size (composer
    // never renders, every turn reads a permanently-empty transcript). Try the in-frame
    // launcher FIRST; fall back to genericOpenChat for installs where the launcher lives
    // outside (oura, curology, etc. — unaffected, still work as before).
    scope: { kind: "frame", match: /decagon/i },
    async open(page) {
      await dismiss(page);
      // run.js navigates with waitUntil:"commit" (returns as soon as navigation starts, well
      // before Decagon's loader script even runs) — a single un-retried findFrame() call here
      // almost always ran before the iframe existed at all, making the in-frame-launcher check
      // below silently false every time and falling through to the no-op genericOpenChat. Poll
      // for the frame to actually exist first (confirmed needed on away 2026-07-15).
      let f = null;
      for (let i = 0; i < 20 && !f; i++) { f = await findFrame(page, /decagon/i); if (!f) await page.waitForTimeout(500); }
      const inFrameLauncher = f ? f.locator('[aria-label="Open Chat Agent"], [aria-label*="chat" i][aria-label*="open" i]').first() : null;
      const hasInFrameLauncher = inFrameLauncher && (await inFrameLauncher.count().catch(() => 0));
      if (hasInFrameLauncher) {
        // Click INSIDE the frame and stop — don't also run genericOpenChat: its page-level
        // click can land on an unrelated element that re-toggles this same widget CLOSED
        // right after we opened it (same failure mode found + fixed for Intercom's redundant
        // double-open). The panel expands (100x100 -> 500x700) near-instantly, but the
        // composer itself takes several MORE seconds to render after that — a fixed 2-3s
        // sleep here consistently missed it (0 turns ever answered). Wait for the actual
        // composer instead of guessing a delay.
        await inFrameLauncher.click({ timeout: 5000 }).catch(() => {});
        await f.locator('textarea, [contenteditable="true"]').first().waitFor({ state: "visible", timeout: 12000 }).catch(() => {});
        return;
      }
      await genericOpenChat(page);
    },
    async send(page, text) {
      // Scope explicitly to the decagon frame rather than genericSendChat's blind
      // multi-frame scan — same fix as Intercom's decoy-frame bug: on a real page (many
      // tracking-pixel iframes, unlike a bare debug script), some OTHER frame earlier in
      // page.frames() order can spuriously match `textarea`/`input[type=text]` first, so the
      // message never reaches Decagon's composer at all (0 turns answered, no error thrown).
      const f = await findFrame(page, /decagon/i);
      if (!f) { await genericSendChat(page, text); return; }
      // TWO COMPOSER-EATING STATES (probed live on oura support, 2026-07-16 — the widget
      // works fine for a human; the driver just didn't know these states):
      // 1) INLINE FORM: Finn answers some questions with a dropdown form ("What are you
      //    trying to track: Ring, …? Select one below *" + Select/Close/Submit) that
      //    REPLACES the composer. A human picks an option and continues; we do the same —
      //    choose the first real option, Submit, and wait for the composer to return.
      // 2) CLOSED CONVERSATION: off-topic messages make Finn close the thread ("This
      //    conversation has been closed" + a "Start a new chat" button, composer removed).
      //    Reopen and continue — a human would click it.
      // Both states previously made every remaining turn a silent no-op (lat=NULL).
      // The form can be MULTI-STEP (probed: Select-dropdown step, then an "Email *" identity
      // step). Handle up to 3 steps. DOM truths that cost a day to learn:
      //  - the dropdown options are plain BUTTONs (no role attr, no option class) in a
      //    `.z-50` portal at body level — the ONLY reliable click is getByRole('button',
      //    {name}) with the option's text read from the portal (CSS-path clicks select
      //    intermittently across runs; JS el.click() never selects);
      //  - `.chat-form-submit` (widget's own class) stays disabled until the field registers;
      //  - email identity steps reuse fillEmailGate + the conversation's synthetic identity.
      for (let step = 0; step < 3; step++) {
        if (await f.locator('textarea, [contenteditable="true"]').first().count().catch(() => 0)) break;
        const newChat = f.locator('button, [role="button"]').filter({ hasText: /start a new chat/i }).first();
        if (await newChat.count().catch(() => 0)) {
          await newChat.click({ timeout: 4000 }).catch(() => {});
          await f.locator('textarea, [contenteditable="true"]').first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
          continue;
        }
        if (!(await f.locator(".chat-form-submit").count().catch(() => 0))) break;
        const selBtn = f.getByRole("button", { name: /^select$/i }).first();
        if (await selBtn.count().catch(() => 0)) {
          await selBtn.click({ timeout: 4000 }).catch(() => {});
          await page.waitForTimeout(900);
          const optName = await f.evaluate(() => {
            const b = document.querySelector(".z-50 .overflow-y-auto button, .z-50 button");
            return b ? (b.innerText || "").trim() : null;
          }).catch(() => null);
          if (optName) await f.getByRole("button", { name: optName, exact: true }).first().click({ timeout: 4000 }).catch(() => {});
        }
        await fillEmailGate(page, f).catch(() => {});
        const submit = f.locator(".chat-form-submit:not([disabled])").first();
        await submit.waitFor({ state: "visible", timeout: 6000 }).catch(() => {});
        await submit.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(1500);
      }
      await f.locator('textarea, [contenteditable="true"]').first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      const inp = f.locator('textarea, [contenteditable="true"]').first();
      if (await inp.count().catch(() => 0)) {
        await inp.click({ timeout: 5000 }).catch(() => {});
        await inp.fill(text).catch(async () => { await inp.type(text, { delay: 12 }).catch(() => {}); });
        await inp.press("Enter").catch(() => {});
        return;
      }
      await genericSendChat(page, text);
    },
  },
  intercom: {
    // Intercom Messenger + Fin AI Agent. Loader is `widget.intercom.io` / the
    // `intercom-lightweight-app` bundle; `window.Intercom('show')` opens the launcher
    // (`#intercom-container`), and the conversation renders in a same-origin, dynamically
    // created `iframe[name="intercom-messenger-frame"]`. IMPORTANT: the page also mounts an
    // unrelated, contentless `iframe#intercom-frame` (no `name`) that appears EARLIER in DOM
    // order — a bare `/intercom/i` scope match hits that decoy first (its `id` contains
    // "intercom") and reads an eternally-empty transcript. Scope must match only the
    // messenger frame's `name`. The composer is a `<textarea>` whose aria-label flips between
    // "Ask a question…" (empty thread) and "Message…" (thread started) — same element, so we
    // just target `textarea` scoped to this frame, never the generic multi-frame scanner
    // (which checks the top-level page and every other frame first and can grab an unrelated
    // page textarea/search box before ever reaching Intercom's).
    //
    // Some installs (ninety, public) open to a Help-Center-style "Home" space (Home/Messages/
    // Help tabs, a "Get a personalized demo" card, NO textarea) instead of straight into a Fin
    // conversation like avocado/kajabi/synthesia. Reading that Home screen's static text as the
    // transcript looks like an eternally-unanswered conversation. Detect the missing textarea
    // and click the entry card ("Ask a question" / "Send us a message" — copy varies per
    // install) to open a real conversation first.
    //
    // KNOWN STRUCTURAL WALLS (verified 2026-07-13, re-probed 2026-07-15 — not selector bugs;
    // do not re-attempt the same fix here):
    //  - tado: UPDATED 2026-07-15 — the messenger frame DOES boot now (earlier "never boots"
    //    was the consent banner; dismiss() handles it). But its Fin variant opens on a
    //    quick-reply-only qualification flow ("Yes" / "No, I have a different question") with
    //    the composer SUPPRESSED until a quick reply is chosen, and those buttons are inert in
    //    headless: JS click/full pointer sequence/focus()+Enter all no-op (focus refuses to
    //    take), same server/client gating family as ninety/public below. Composer never
    //    appears → 0 timed answers. Structural wall for the headless runner; revisit headed.
    //  - ninety, public: the click-through above DOES reach a real conversation (textarea
    //    present, realtime websockets to nexus-websocket-a.intercom.io + Ably connect fine),
    //    but the Send button's `disabled` never clears — confirmed with real native
    //    page.keyboard.type() keystrokes (not synthetic events), force-clicking the disabled
    //    button (no-op — React never binds an onClick while disabled), across headed AND
    //    headless. This is specific to composers opened via the Home "start a NEW conversation"
    //    card; avocado/kajabi/synthesia open straight into an existing/default thread and never
    //    hit it. Root cause is presumably server-side gating on new-conversation creation for a
    //    cookie-less/analytics-less visitor, not something reachable from the client. Left as
    //    `candidate: true` for a future revisit; the balancer's strike system retires these
    //    stores unattended rather than burning budget on them.
    scope: { kind: "frame", match: /intercom-messenger-frame/ },
    handover: [/connect you (with|to) (a|one of our)?\s*(teammate|human|agent|team member)/i,
               /I'?ll (get|find) (you )?a teammate/i, /pass(ing)? (this|you) (on|over) to/i,
               /a teammate will (reply|follow up|get back)/i],
    async open(page, mode) {
      await dismiss(page);
      await page.waitForFunction(() => typeof window.Intercom !== "undefined", null, { timeout: 15000 }).catch(() => {});
      await page.evaluate(() => { try { window.Intercom && window.Intercom("show"); } catch (e) {} }).catch(() => {});
      let f = null;
      for (let i = 0; i < 20 && !f; i++) { f = await findFrame(page, /intercom-messenger-frame/); if (!f) await page.waitForTimeout(500); }
      if (!f) return;
      // Re-check: cookie-consent scripts (HubSpot et al.) often inject their banner a couple
      // seconds AFTER initial load, missing the dismiss() call above; its overlay silently
      // eats every click into the widget beneath it even though fill()/press() (which act on
      // the element directly, no hit-testing) appear to succeed.
      await dismiss(page);
      for (let i = 0; i < 8 && !(await f.locator("textarea").count().catch(() => 0)); i++) {
        await f.evaluate(() => {
          // Match the innermost [role=button]/button/a — clicking the containing card DIV
          // (which has no handler of its own) never reaches a nested button's onClick, since
          // a click only bubbles UP from the element it's dispatched on, never back down into
          // descendants.
          const rx = /ask a question|send (us )?a message|start a conversation|chat (with|to) us|new (message|conversation)/i;
          const cands = [...document.querySelectorAll('[role="button"], button, a')].filter((e) => rx.test((e.innerText || "").trim().slice(0, 24)));
          const el = cands.sort((a, b) => a.innerText.length - b.innerText.length)[0];
          if (el) el.click();
        }).catch(() => {});
        await page.waitForTimeout(1000);
      }
      // Fin home-menu variant (2026-07-15, tado°/Fin-for-Ecommerce probe): when the card
      // click-through still leaves us on a Home/menu screen with NO composer, the official
      // JS API `Intercom("showNewMessage")` opens a real conversation view directly — far
      // more reliable than DOM-clicking entry cards whose copy/DOM varies per install.
      if (!(await f.locator('textarea, [contenteditable="true"]').count().catch(() => 0))) {
        await page.evaluate(() => { try { window.Intercom && window.Intercom("showNewMessage"); } catch (e) {} }).catch(() => {});
        await page.waitForTimeout(3000);
      }
      await f.locator('textarea, [contenteditable="true"]').first().waitFor({ state: "visible", timeout: 12000 }).catch(() => {});

      // TOPIC CHOOSER (2026-09-04). A growing share of Fin installs answer nothing until the
      // visitor picks a lane from quick replies — livingspaces' "Lia" offers Sales Assistance /
      // Customer Support, easyplant's "Ivy" offers Question before purchasing / Need help with my
      // plant or order. The composer is present the whole time, so the runner happily typed into
      // it; the message posted, sat at "Not seen yet", and every turn came back with the chooser
      // text and a null latency. That is 0 valid conversations from 130 captures across these
      // stores — read as vendor silence when it was an unanswered question on our side.
      //
      // The branch depends on the lane, which is why open() now takes `mode`: sending a shopping
      // question down the support branch would measure the wrong agent.
      const CHOICE = {
        shopping: /sales|shopping|before purchas|pre-?purchase|product question|buy|browse|find a product/i,
        support: /customer support|support|help with my|my order|existing order|returns?|issue|problem|track/i,
      };
      const rx = CHOICE[mode === "support" ? "support" : "shopping"];
      try {
        // Quick replies are short, standalone controls at the foot of the thread. Match on the
        // innermost control and require a SHORT label: "Customer Support" is a chooser, a
        // paragraph merely containing the word "support" is not.
        const btn = f.locator('[role="button"], button, li').filter({ hasText: rx });
        const n = await btn.count().catch(() => 0);
        for (let i = 0; i < n; i++) {
          const el = btn.nth(i);
          const t = ((await el.innerText().catch(() => "")) || "").trim();
          if (!t || t.length > 40 || !rx.test(t)) continue;
          // A real click, not el.click() in page context: these quick replies ignore
          // synthetic events.
          await el.click({ timeout: 6000 });
          await page.waitForTimeout(2500);
          break;
        }
      } catch {}
      await f.locator('textarea, [contenteditable="true"]').first().waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
    },
    async send(page, text) {
      await dismiss(page);
      const f = await findFrame(page, /intercom-messenger-frame/);
      if (!f) return;
      // IN-CHAT EMAIL GATE (2026-09-04). Gymshark's bot answers turn 1 and then asks for an
      // address — "Please could I just take some details from you… Email" — rendering a single
      // input[type=email] with no submit button inside the thread. Until it is filled the
      // composer accepts nothing, so turns 2-10 all came back with the same text and a null
      // latency: 0 valid conversations from 5 captures, recorded as vendor silence.
      //
      // This is NOT the pre-chat identity form the other drivers handle. It arrives mid
      // conversation, as a reply, which is why fillEmailGate was never reached from here —
      // the Intercom driver simply never called it. It already handles the no-button case by
      // pressing Enter, and returns false cheaply when no email input is visible, so calling
      // it before every turn costs nothing on the storefronts that do not gate.
      // Once per conversation, not once per turn: the gate input stays in the thread after it is
      // answered, so re-filling it submitted a fresh address at every subsequent turn — more
      // addresses out, and a transcript littered with them.
      if (!page.__intercomGateDone) {
        const done = await fillEmailGate(page, f).catch(() => false);
        if (done) page.__intercomGateDone = true;
      }
      // Newer Fin builds render the composer as a contenteditable div, not a <textarea>.
      const inp = f.locator('textarea, [contenteditable="true"]').first();
      await inp.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      await inp.click({ timeout: 5000 }).catch(() => {});
      await inp.fill(text).catch(async () => { await inp.type(text, { delay: 12 }).catch(() => {}); });
      await inp.press("Enter").catch(() => {});
    },
  },
  shopify_inbox: {
    // Native Shopify Inbox — gated (name/email) single-shot ticket form in most configs
    // (Roman): 1 canned "Automated" reply, then silent. Expected to fall to no_answer;
    // that IS the finding. Gate is filled with a dummy identity by fillEmailGate.
    scope: { kind: "frame", match: /shopify|chat|inbox|message/i },
    async open(page) { await genericOpenChat(page); },
    async send(page, text) { await genericSendChat(page, text); },
  },
  // Commslayer — Chatwoot SDK at app.commslayer.com; per-shop token in a configs blob on
  // the storefront. Fingerprinted 2026-09-10 (Cortex): madamsew.com + radiomasterrc.com have
  // the live widget; widget config returns hasAConnectedAgentBot: '' (no AI bot on chat inbox
  // — AI may be email-only). Generic driver; capture validates whether an AI answers at all.
  commslayer: {
    scope: { kind: "frame", match: "app.commslayer.com" },
    async open(page) { await genericOpenChat(page); },
    async send(page, text) { await genericSendChat(page, text); },
  },
  // Richpanel — cdn.richpanel.com micro-app; widget is a self-service help center
  // (search + article tree + contact form), NOT a conversational agent on Jones Road
  // (driven 2026-09-10: no AI turn anywhere in the flow; "Team will reply as soon as
  // possible"). Same class as Shopify Inbox: the finding IS the result.
  richpanel: {
    scope: { kind: "frame", match: /richpanel/i },
    async open(page) { await genericOpenChat(page); },
    async send(page, text) { await genericSendChat(page, text); },
  },
  // Dixa Messenger (dixa.com; AI agent "Mim"). Loader messenger.dixa.io/bootstrap.js injects a
  // toggler iframe and a widget iframe (`dixa-messenger-widget-iframe-<token>`, URL
  // messenger.dixa.io/widget.html); the page global `_dixa_` exposes `invoke(method, payload)`
  // with setWidgetOpen / setView. The widget opens on a home screen (title, "Chat with us"
  // entry, help articles); the conversation view is reached through that entry, which is
  // navigation like opening a launcher, not a quick-reply chip. Transport is a WebSocket
  // (messenger-edge-ws.dixa.io), so the widget is inert behind a proxy without WebSocket
  // support. Scaffolded 2026-12-01 from the shim's public API and a cold open on Oliver Bonas;
  // the conversation view has NOT been driven yet, so the composer, any pre-chat form and the
  // bot/human labels must be confirmed by the first pilot capture (docs/ADDING-A-PROVIDER.md).
  dixa: {
    scope: { kind: "frame", match: /messenger\.dixa\.io\/widget|dixa-messenger-widget-iframe/ },
    // The queue line "Waiting for an agent to join" is shown while Dixa's own AI agent joins, so it
    // is not a take-over when an answer follows it (classify.js statusTransfer).
    queueThenAnswer: true,
    handover: [/joined the (chat|conversation)/i, /(is |are )?(now )?(assigned|transferred|connected) to (an? )?(agent|colleague|team member|human)/i,
               /\b(connect|transfer|pass)\w*\s+you\s+(to|with)\s+(a|an|one of our|our)\s+(human|agent|colleague|team)/i],
    // Pilot 2026-12-01 (laptop, 22 conversations) + sandbox DOM dumps of every store's home
    // screen. Fixes, each tied to a store that failed:
    //  - the widget iframe is not always a top-level child of document (Pasta Evangelists), so
    //    the frame is found through page.frames(), never document.querySelector;
    //  - the home screen's start entry is matched by its EXACT label. Several stores also show
    //    suggested questions as buttons ("Where is my delivery?"), which are quick-reply chips
    //    and must never be clicked, so a loose /chat|ask/ match is not safe;
    //  - CLAIMED stores open a "Let's get started with your information" modal (inputs
    //    name="name" / name="email", button "Continue"/"Fortsetzen"). The shared fillEmailGate
    //    clicks the first button containing "Start", which is the home-screen entry BEHIND the
    //    modal, so Continue never fired. dixaIdentityForm() fills and submits the modal itself.
    async open(page, mode) {
      // LOAD RACE (2026-12-10, Fly run on 31 stores). run.js calls open() as soon as navigation
      // commits, before a consent banner exists, so a single dismiss() up front does nothing.
      // The banner then renders over the page and the home-screen click never lands: Celtic & Co,
      // FFS Beauty and Turtle Doves answered with an AI in tools/probe-generic.mjs (which waits
      // 6 s first) and gave 0 valid from 33 captures here. Pasta Evangelists holds the Dixa loader
      // until consent is given, so `_dixa_` never appeared within the old 30 s wait. So: keep
      // dismissing while the loader arrives, accept consent once if it still has not loaded after
      // 15 s (same idea as the recovery mode in dismiss()), and wait for the home screen to render
      // before clicking its entry.
      await dismiss(page);
      const dixaReady = () => page.evaluate(() => !!(window._dixa_ && typeof window._dixa_.invoke === "function")).catch(() => false);
      const t0 = Date.now(); let ready = false, accepted = false;
      while (!(ready = await dixaReady()) && Date.now() - t0 < 45000) {
        await dismiss(page).catch(() => {});
        if (!accepted && Date.now() - t0 > 15000) {
          accepted = true;
          for (const sel of CONSENT_ACCEPT) {
            try { const b = page.locator(sel).first(); if (await b.isVisible({ timeout: 300 })) { await b.click({ timeout: 800 }); break; } } catch {}
          }
        }
        await page.waitForTimeout(1500);
      }
      if (!ready) throw new Error("Dixa Messenger did not load: window._dixa_ undefined after 45 s");
      await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(2500);
      await dismiss(page).catch(() => {});
      await page.evaluate(() => window._dixa_.invoke("setWidgetOpen", true));
      let f = null;
      for (let i = 0; i < 40 && !f; i++) {
        f = await findFrame(page, WIDGETS.dixa.scope.match);
        if (!f) await page.waitForTimeout(500);
      }
      if (!f) throw new Error("Dixa Messenger widget iframe unavailable");
      const composer = f.locator('textarea, [contenteditable="true"]').first();
      const entry = f.getByRole("button", { name: DIXA_ENTRY }).first();
      for (let i = 0; i < 40; i++) {
        if (await composer.isVisible().catch(() => false) || await entry.isVisible().catch(() => false)) break;
        await page.waitForTimeout(500);
      }
      await page.waitForTimeout(1500);
      if (!(await composer.isVisible().catch(() => false))) {
        await dismiss(page).catch(() => {});
        await entry.click({ timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(3000);
      }
      await dixaIdentityForm(page, f);
      if (!(await composer.isVisible().catch(() => false))) {
        await page.evaluate(() => window._dixa_.invoke("setView", { view: "newConversation" })).catch(() => {});
        await page.waitForTimeout(2500);
        await dixaIdentityForm(page, f);
      }
      await composer.waitFor({ state: "visible", timeout: 20000 });
      // ROUTING MENU (pilot 2, 2026-12-01). Royal Design, tink and Freddie's Flowers show a
      // button menu after the form ("Choose one of the options below: Where is my order? /
      // Returns / Other", "Kundenservice / Produktberatung") and keep the composer disabled until
      // one is picked: 0 timed turns from 6 captures. One routing click is allowed (Max,
      // 2026-12-01; same rule as the Intercom topic chooser): a single neutral lane option that
      // only unlocks the composer, never an answer-bearing chip. It happens here in open(), so
      // its reply is never timed; latency starts at the first typed question. The label is
      // stamped on the conversation (routing_click).
      if (!(await composer.isEditable().catch(() => false))) {
        const picked = await dixaRoutingClick(page, f, mode);
        if (picked) {
          for (let i = 0; i < 30 && !(await composer.isEditable().catch(() => false)); i++) await page.waitForTimeout(500);
          await page.waitForTimeout(3000);   // let the routing reply settle before the T1 baseline
        }
      }
    },
    async send(page, text) {
      const f = await findFrame(page, WIDGETS.dixa.scope.match);
      if (!f) throw new Error("Dixa Messenger widget iframe unavailable");
      await dixaIdentityForm(page, f);
      const composer = f.locator('textarea, [contenteditable="true"]').first();
      await composer.fill(text, { timeout: 8000 });
      await composer.press("Enter", { timeout: 6000 });
    },
  },
  yuma: {
    // Yuma's OWN "Chat AI" widget (cracked 2026-07-03) — a standalone iframe
    // https://app.yuma.ai/w/<uuid> injected by js.yuma.ai/widget.js. NOT the Gorgias/
    // Zendesk widget those merchants also run: on dual-widget stores (Tediber) we target
    // iframe[src*="app.yuma.ai"] specifically, no network-blocking needed. The embed
    // SKIPS loading when navigator.webdriver===true (our STEALTH sets it undefined ⇒
    // passes) and lazy-loads on first user interaction (scroll/pointerdown/keydown) —
    // hence the synthetic mouse/scroll nudges below. Everything (launcher included)
    // renders INSIDE the iframe. Transport: HTTP polling (fetch api.yuma.ai) — DOM-timed.
    scope: { kind: "frame", match: "app.yuma.ai" },
    handover: [/un (de nos )?conseillers? (vous|va|reviendra)/i, /nous revenons vers vous/i,
               /transmis (à|a) (notre|l.)?\s*(équipe|support)/i],
    async open(page) {
      await dismiss(page);
      // fire the lazy-load gate (widget.js waits for scroll/pointerdown/keydown)
      await page.mouse.move(280, 320).catch(() => {});
      await page.mouse.wheel(0, 260).catch(() => {});
      await page.keyboard.press("Tab").catch(() => {});
      // wait for the app.yuma.ai iframe to mount
      for (let i = 0; i < 22 && !(await findFrame(page, "app.yuma.ai")); i++) await page.waitForTimeout(900);
      const f = await findFrame(page, "app.yuma.ai");
      if (!f) return;
      // launcher lives INSIDE the iframe
      const launcher = f.locator('[aria-label="Open chat widget"], .widgetTrigger').first();
      await launcher.click({ timeout: 8000 }).catch(() => {});
      // WAIT for the composer to actually exist before returning (verified selector:
      // textarea.chatPage__textarea, aria-label="Ask your question"). Some native Yuma
      // installs now gate cold chats on email first (e.g. Tumble Living), so fill the
      // pre-chat identity form with the conversation's synthetic identity if it appears.
      const composer = f.locator('.chatPage__textarea, [aria-label="Ask your question"], textarea').first();
      for (let i = 0; i < 5 && !(await composer.isVisible().catch(() => false)); i++) {
        await fillEmailGate(page, f);
        await page.waitForTimeout(1000);
      }
      await composer.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(600);
    },
    async send(page, text) {
      const f = await findFrame(page, "app.yuma.ai");
      if (!f) return;
      const inp = f.locator('.chatPage__textarea, [aria-label="Ask your question"], textarea').first();
      if (!(await inp.isVisible().catch(() => false))) {
        await fillEmailGate(page, f);
        await inp.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      }
      await inp.click({ timeout: 6000 }).catch(() => {});
      await inp.fill(text).catch(async () => { await inp.type(text, { delay: 12 }).catch(() => {}); });
      await inp.press("Enter").catch(async () => {
        await f.locator('[aria-label="Send message"], .chatPage__submitBtn').first().click({ timeout: 3000 }).catch(() => {});
      });
    },
  },
};

// Generic launcher-open: dismiss consent, then click the most chat-like control.
// Poll for the launcher instead of one scan after a fixed sleep (bug found 2026-08-12, klaviyo-
// happywax): run.js navigates with waitUntil:"commit" (returns on first byte, long before the
// page's JS runs), so a single scan at a fixed 2500ms is a race against how fast THIS store's
// scripts inject a clickable launcher — and it is a race some stores lose EVERY time, not
// intermittently. Measured on happywax (6 web-pixel sandboxes competing for the main thread): the
// launcher was not clickable until t=3000ms, just past the old deadline, so every single
// conversation on that store failed identically: transcript never opens, complete_ms stays null
// forever. That reads as "the vendor doesn't answer" when the vendor was never even asked.
// Bounded at 9s so a genuinely launcher-less page (a store with no chat widget at all) still fails
// fast rather than stalling every turn's budget.
async function genericOpenChat(page) {
  await dismiss(page);
  const deadline = Date.now() + 9000;
  let clicked = false;
  while (Date.now() < deadline && !clicked) {
    await page.waitForTimeout(500);
    clicked = await page.evaluate(() => {
      const rx = /chat|message|assistant|help|concierge|ask/i;
      const cands = [...document.querySelectorAll('button,[role="button"],a,div[class*="launch" i],div[class*="chat" i],[aria-label]')]
        .filter(el => rx.test(el.getAttribute("aria-label") || "") || rx.test(el.className || "") || rx.test(el.id || ""));
      const btn = cands.find(el => el.offsetParent !== null) || cands[0];
      if (btn) { btn.click(); return true; }
      return false;
    }).catch(() => false);
  }
  await page.waitForTimeout(4000);
  await fillAnyChatEmailGate(page).catch(() => {});
  return clicked;
}

// Generic send: find the most chat-like text input (in page or any iframe) + Enter.
async function genericSendChat(page, text) {
  await fillAnyChatEmailGate(page).catch(() => {});
  // try iframes first (widgets are usually cross-origin frames)
  for (const f of page.frames()) {
    try {
      const inp = f.locator('textarea, [contenteditable="true"], input[type="text"]:not([type="email"])').first();
      if (await inp.count().catch(() => 0)) {
        await inp.click({ timeout: 3000 }).catch(() => {});
        await inp.fill(text).catch(async () => { await inp.type(text).catch(() => {}); });
        await f.page().keyboard.press("Enter").catch(() => {});
        return;
      }
    } catch {}
  }
  // fall back to the main page
  try {
    const inp = page.locator('textarea, [contenteditable="true"], input[type="text"]:not([type="email"])').first();
    await inp.click({ timeout: 3000 }).catch(() => {});
    await inp.fill(text).catch(async () => { await inp.type(text).catch(() => {}); });
    await page.keyboard.press("Enter");
  } catch {}
}

// ---------------------------------------------------------------------------
// Stores under test — 2–3 per vendor. `candidate:true` = needs verification that
// the widget is live/drivable; the runner attempts it and records an error if not.
// ---------------------------------------------------------------------------
export const STORES = [
  // Minimal AI case-study customers with native loader signatures, checked 2026-10-22.
  // Drive the native gominimal.ai iframe, including when another helpdesk is also installed.
  // Full source inventory and untested customers: notes/gominimal-customer-discovery-2026-10-22.md.
  { key: "minimal-dreaver", vendor: "Minimal AI", store: "Dreaver", url: "https://dreaver.com/", widget: "minimal", locale: "en-US", candidate: true, todo: "native loader present; public embed configuration currently rejects storefront origin" },
  { key: "minimal-boombrush", vendor: "Minimal AI", store: "Boombrush", url: "https://boombrush.com/", widget: "minimal", locale: "en-US", candidate: true, todo: "native loader present; public embed configuration currently reports storefront unavailable" },
  { key: "minimal-cloudpillo", vendor: "Minimal AI", store: "Cloudpillo", url: "https://cloudpillo.com/nl-nl", widget: "minimal", locale: "en-US" },
  { key: "minimal-proforto", vendor: "Minimal AI", store: "Proforto", url: "https://proforto.nl/", widget: "minimal", locale: "en-US" },
  { key: "minimal-hangeleven", vendor: "Minimal AI", store: "Hang Eleven", url: "https://hang-eleven.com/", widget: "minimal", locale: "en-US" },

  // Gorgias (us) — Glamnetic intentionally excluded
  { key: "gorgias-madura",   vendor: "Gorgias", store: "Madura",        url: "https://www.madura.com/en",            widget: "gorgias", us: true, locale: "en-US", v3: true },  // pre_ga (Cortex)
  { key: "gorgias-jade",     vendor: "Gorgias", store: "Jade",          url: "https://shop.jadeofficial.com/",       widget: "gorgias", us: true, v3: false }, // NOT on V3 (Cortex: no v3 beta phase) — excluded from Shopping
  { key: "gorgias-jshealth", vendor: "Gorgias", store: "JSHealth Vitamins", url: "https://us.jshealthvitamins.com/", widget: "gorgias", us: true, v3: true }, // pre_ga (Cortex)
  { key: "gorgias-beekman",  vendor: "Gorgias", store: "Beekman 1802",  url: "https://beekman1802.com/",             widget: "gorgias", us: true, v3: true }, // beta_3_sa — V3 Shopping Assistant (Cortex)
  { key: "gorgias-shoebacca", vendor: "Gorgias", store: "Shoebacca",    url: "https://www.shoebacca.com/",           widget: "gorgias", us: true, v3: true }, // beta_1_support (Cortex)
  // High-volume V3 (beta_3_sa) stores sourced 2026-07-04 to widen sample coverage, same as the
  // Ada/Zendesk widening passes. Verified: live config.gorgias widget on Shopify.
  { key: "gorgias-icewatch",   vendor: "Gorgias", store: "Ice-Watch",   url: "https://www.ice-watch.com/",  widget: "gorgias", locale: "en-US", v3: true }, // beta_3_sa · SA success 82% @6.4k tickets (Cortex)
  { key: "gorgias-amicci",     vendor: "Gorgias", store: "Amicci",      url: "https://amicci.com/",         widget: "gorgias", locale: "en-GB", v3: true }, // beta_3_sa · 1.2k AI int (Cortex)
  { key: "gorgias-addisonbay", vendor: "Gorgias", store: "Addison Bay", url: "https://addisonbay.com/",     widget: "gorgias", us: true, locale: "en-US", v3: true }, // beta_3_sa (Cortex)
  // International Gorgias merchants added 2026-07-10 (Max) to densify the Gorgias sample so the
  // #1 position is robust. All verified: live config.gorgias widget on the storefront. `v3`
  // left unset (shopping included, but NOT asserting V3 SA architecture — confirm via Cortex
  // dim_accounts.v3_ai_agent_architecture_beta_phase and set v3:false if any is v2).
  { key: "gorgias-artdeco",   vendor: "Gorgias", store: "ARTDECO",          url: "https://www.artdeco.de/",          widget: "gorgias", locale: "de-DE" },
  { key: "gorgias-loonas",    vendor: "Gorgias", store: "Loonas",           url: "https://loonas.de/",               widget: "gorgias", locale: "de-DE" },
  { key: "gorgias-misanto",   vendor: "Gorgias", store: "Mi Santo Remedio", url: "https://misantoremedio.com/",      widget: "gorgias", locale: "es-ES" },
  { key: "gorgias-saigu",     vendor: "Gorgias", store: "Saigu Cosmetics",  url: "https://saigu.es/",                widget: "gorgias", locale: "es-ES" },
  { key: "gorgias-keysafe",   vendor: "Gorgias", store: "Keysafe",          url: "https://www.keysafe.co.uk/",       widget: "gorgias", locale: "en-GB" },
  { key: "gorgias-toyworld",  vendor: "Gorgias", store: "Toyworld",         url: "https://www.toyworld.com.au/",     widget: "gorgias", locale: "en-AU" },
  // Second batch added 2026-07-10 (Max). Gorgias widget verified in static HTML on all except
  // Blueroot (async-injected — not in static HTML; capture will confirm, else drop like NWA Hype).
  { key: "gorgias-americanmeadows", vendor: "Gorgias", store: "American Meadows", url: "https://www.americanmeadows.com/", widget: "gorgias", us: true, locale: "en-US" },
  { key: "gorgias-unfolded",  vendor: "Gorgias", store: "Unfolded",         url: "https://thisisunfolded.com/",      widget: "gorgias", locale: "en-GB" },
  { key: "gorgias-baiafood",  vendor: "Gorgias", store: "Baia Food",        url: "https://baiafood.com/",            widget: "gorgias", locale: "es-ES" },
  { key: "gorgias-blueroot", wall: true,  vendor: "Gorgias", store: "Blueroot Health",  url: "https://blueroothealth.co/",       widget: "gorgias", locale: "en-GB" }, // widget not in static HTML — capture validates // retired 2026-09-28: 0 valid in 32 attempts; Gorgias widget no longer on the page
  { key: "gorgias-masderm",   vendor: "Gorgias", store: "Masderm",          url: "https://masderm.com/",             widget: "gorgias", locale: "fr-FR" },
  // NWA Hype (nwahype.com) dropped: captured 9 conversations, 0 measurable (all —ms — widget never
  // produced a timed answer; unmeasurable like Klaviyo/Decagon), so no honest data to add.

  // Spiffy.ai
  { key: "spiffy-supergoop", vendor: "Envive", store: "Supergoop",  url: "https://supergoop.com/products/everyday-sunscreen?variant=31189086634082", widget: "spiffy" },
  { key: "spiffy-2",         vendor: "Spiffy.ai", store: "(2nd store)", url: "",                                widget: "spiffy", candidate: true, todo: "find a 2nd Spiffy.ai storefront" },

  // Sierra
  { key: "sierra-casper",   vendor: "Sierra", store: "Casper",         url: "https://casper.com/",              widget: "sierra" },
  { key: "sierra-sonos", wall: true,    vendor: "Sierra", store: "Sonos",          url: "https://www.sonos.com/",           widget: "sierra", candidate: true },  // walled 2026-07-27: 130 AI turns / 27 convs, ZERO reply content, 0 valid
  { key: "sierra-chubbies", vendor: "Sierra", store: "Chubbies",       url: "https://www.chubbiesshorts.com/", widget: "sierra", candidate: true },

  // Siena
  { key: "siena-simplemodern", wall: true, vendor: "Siena", store: "Simple Modern", url: "https://www.simplemodern.com/products/mesa-loop-30oz-49", widget: "siena" }, // retired 2026-09-28: 0 valid since 2026-07-29 (100 before); Siena no longer on the page
  { key: "siena-figs",         vendor: "Siena", store: "FIGS",          url: "https://www.wearfigs.com/pages/men-home", widget: "siena" },
  { key: "siena-jonesroad",    wall: true, vendor: "Siena", store: "Jones Road",    url: "https://www.jonesroadbeauty.com/", widget: "siena", candidate: true },

  // Yuma (runs behind a helpdesk; 2nd drivable store TBD)
  { key: "yuma-evryjewels", vendor: "Yuma", store: "EvryJewels",       url: "https://evryjewels.com/",          widget: "yuma" }, // PURE Yuma store (no Gorgias) — widget uuid 1c068af4; bot-guard defeated by STEALTH webdriver=undefined

  // DigitalGenius
  { key: "dg-bloomwild", vendor: "DigitalGenius", store: "Bloom & Wild", url: "https://www.bloomandwild.com/",  widget: "dg", candidate: true, personas: ["Willow"] }, // "Willow" = the bot's sender label, not a human
  { key: "dg-gstar",     vendor: "DigitalGenius", store: "G-Star RAW",   url: "https://www.g-star.com/en_us",    widget: "dg", candidate: true },
  // on.com — NOT DigitalGenius on-site (verified 2026-07-01); removed from DG list.

  // Zendesk AI agent (messaging Virtual Assistant) — corrected from mislabel "Meta AI" 2026-07-14
  { key: "meta-dermalogica", vendor: "Zendesk", store: "Dermalogica",   url: "https://www.dermalogica.com/",    widget: "zendesk" },
  { key: "meta-2",           vendor: "Zendesk", store: "(2nd store)",   url: "",                                widget: "zendesk", candidate: true, todo: "find a 2nd Zendesk AI storefront" },

  // Ada
  { key: "ada-2",    vendor: "Ada", store: "(2nd store)",             url: "",                                 widget: "ada", candidate: true, todo: "find a 2nd Ada retail storefront" },

  // ---- Added on request (refresh). Detected chat tech in comments. ----
  { key: "sierra-scotts",  vendor: "Sierra",  store: "Scotts Miracle-Gro", url: "https://scottsmiraclegro.com/", widget: "sierra" },
  { key: "yuma-tediber",   vendor: "Yuma",    store: "Tediber",            url: "https://www.tediber.com/",      widget: "yuma", locale: "fr-FR" }, // DUAL-widget store: Gorgias + Yuma-native (app.yuma.ai/w/8ea15f6c) — we target the Yuma iframe (Roman measured ~18.9s here)
  // Sourced from Gorgias backend (dim_integrations app 'Yuma AI' = active) 2026-07-07, then verified to carry the
  // NATIVE yuma-widget on-page (same dual pattern as Tediber). The Yuma handler targets the app.yuma.ai iframe, so
  // if only the Gorgias widget is live these yield no data & drop out — no Gorgias-as-Yuma mis-attribution.
  { key: "yuma-rouje", wall: true,     vendor: "Yuma",    store: "Rouje",              url: "https://www.rouje.com/",        widget: "yuma", locale: "fr-FR" }, // native yuma-widget + Gorgias | walled 2026-07-27: 183 AI turns / 29 convs, ZERO reply content, 0 valid
  { key: "yuma-ledomaine", wall: true, vendor: "Yuma",    store: "Le Domaine",         url: "https://le-domaine.com/",       widget: "yuma", locale: "fr-FR" }, // native yuma-widget + Gorgias | walled 2026-07-27: 190 AI turns / 25 convs, ZERO reply content, 0 valid
  // Atma: DUAL-widget, but Yuma's own iframe stays 1×1 (its config has forceSingleChatWidget:true —
  // Yuma defers to Gorgias Chat and answers INSIDE it, replies tagged "Automatisé"). So unlike
  // Rouje/Le Domaine above, the Gorgias shell IS the Yuma surface here — attribution verified by
  // probe 2026-07-07: js.yuma.ai widget.js loaded w/ salesAi, and a substantive Yuma product answer
  // (~40s) landed in the Gorgias thread after the in-chat email gate ("Communiquez-nous votre
  // adresse e-mail") was satisfied. Gate handling lives in gorgias.send() → fillEmailGate.
  // personas: Yuma's AI replies under a human first name ("Lucas says:") — exclude it from the
  // named-human handover heuristic (verified automated: answers ~40s post-email-gate, salesAi on).
  { key: "yuma-atma",      vendor: "Yuma",    store: "Atma Kitchenware",   url: "https://atmakitchenware.fr/",   widget: "gorgias", locale: "fr-FR", personas: ["Lucas"] },
  // Sourced 2026-07-16 from Gorgias's own product telemetry (dim_tickets joined to
  // dim_accounts via the agent-email `%yuma%` pattern used by the internal "Gorgias vs
  // Competitors Automation Rate Proxy" Metabase card, #14455) — ground truth on which real
  // merchants use Yuma, not a guess. Confirmed these 3 run Yuma answers BEHIND the Gorgias
  // widget (window.GorgiasChat present, no standalone app.yuma.ai script) — same pattern as
  // yuma-atma above, not the native-widget pattern most other yuma-* stores use.
  { key: "yuma-mfimedical", wall: true, vendor: "Yuma", store: "MFI Medical",    url: "https://mfimedical.com/",       widget: "gorgias", us: true }, // 54k tickets/45d (Gorgias telemetry) | walled 2026-07-27: 117 AI turns / 13 convs, ZERO reply content, 0 valid
  { key: "yuma-glossier",   vendor: "Yuma", store: "Glossier",       url: "https://www.glossier.com/",     widget: "gorgias", us: true }, // 22k tickets/45d
  { key: "yuma-planttherapy", vendor: "Yuma", store: "Plant Therapy", url: "https://www.planttherapy.com/", widget: "gorgias", us: true }, // 8k tickets/45d
  { key: "envive-kut",     vendor: "Envive",  store: "Kut from the Kloth", url: "https://www.kutfromthekloth.com/", widget: "gorgias" }, // chat shell is Gorgias
  { key: "repai-fresh",    vendor: "Rep AI",  store: "Fresh Roasted Coffee", url: "https://www.freshroastedcoffee.com/", widget: "repai", candidate: true },
  { key: "kodif-dsc",      vendor: "Kodif",   store: "Dollar Shave Club",  url: "https://us.dollarshaveclub.com/", widget: "kodif", candidate: true },
  // Nordstrom — Google Agentic: SKIPPED (redirects to siteclosed.nordstrom.com; not accessible to us).

  // ===== Expanded verified storefronts (2026-07-01 sourcing campaign) =====
  // Spiffy = Envive (same company; on-site shopping assistant). widget=spiffy.
  { key: "envive-bandolier",  vendor: "Envive", store: "Bandolier",   url: "https://bandolierstyle.com/", widget: "spiffy" },
  { key: "envive-tushbaby",   vendor: "Envive", store: "Tushbaby",    url: "https://tushbaby.com/",       widget: "spiffy" },
  { key: "envive-greenpan", wall: true,   vendor: "Envive", store: "GreenPan",    url: "https://www.greenpan.us/",    widget: "spiffy" },  // walled 2026-07-27: 250 AI turns / 44 convs, ZERO reply content, 0 valid
  { key: "envive-fracture",   vendor: "Envive", store: "Fracture",    url: "https://fractureme.com/",     widget: "spiffy" }, // verified envive-injection on fractureme.com (2026-07-07)
  { key: "mavenoid-nanit",    vendor: "Mavenoid", store: "Nanit",     url: "https://nanit.com/",          widget: "mavenoid" }, // 2026-07-13: nanit's answering support widget is Mavenoid (decision-tree troubleshooting), not Envive — re-attributed. (An Envive shopping embed also loads, but Mavenoid is what serves support.)
  // Sierra (widget loads from sierra.chat; sierraConfig global)
  { key: "sierra-bark",       vendor: "Sierra", store: "BARK",        url: "https://bark.co/",            widget: "sierra" },
  { key: "sierra-sunandski",  vendor: "Sierra", store: "Sun & Ski",   url: "https://www.sunandski.com/",  widget: "sierra" },
  { key: "sierra-madisonreed", wall: true,vendor: "Sierra", store: "Madison Reed",url: "https://www.madison-reed.com/", widget: "sierra" },  // walled 2026-07-27: 126 AI turns / 22 convs, ZERO reply content, 0 valid
  { key: "sierra-aloyoga",    vendor: "Sierra", store: "Alo Yoga",    url: "https://www.aloyoga.com/",    widget: "sierra" }, // confirmed 2026-07-03: enable_sierra_ai_chat + sierra_enable_customer_token (Gladly = underlying contact form)
  // ---- sourcing pass 2026-07-03 (all signature-verified via curl by research agent) ----
  { key: "sierra-thirdlove",  vendor: "Sierra", store: "ThirdLove",   url: "https://www.thirdlove.com/",  widget: "sierra" },          // sierra.chat + sierraConfig
  { key: "spiffy-carbahn",    vendor: "Envive", store: "CarBahn",     url: "https://carbahn.com/",        widget: "spiffy" },          // cdn.spiffy
  { key: "siena-superfoods", wall: true,  vendor: "Siena",  store: "Superfoods Company", url: "https://superfoodscompany.com/", widget: "siena" }, // siena.cx | walled 2026-07-27: 100 AI turns / 19 convs, ZERO reply content, 0 valid
  { key: "ada-simba",         wall: true, vendor: "Ada",    store: "Simba Sleep", url: "https://simbasleep.com/",     widget: "ada", locale: "en-GB" }, // static.ada.support + adaEmbed
  { key: "dg-organicbasics",  vendor: "DigitalGenius", store: "Organic Basics", url: "https://organicbasics.com/",     widget: "dg" },                    // digitalgenius.com
  { key: "dg-clubllondon", wall: true,    vendor: "DigitalGenius", store: "Club L London",  url: "https://www.clubllondon.com/",   widget: "dg", locale: "en-GB" },   // digitalgenius.com | walled 2026-07-27: 60 AI turns / 17 convs, ZERO reply content, 0 valid
  { key: "dg-abbottlyon",     vendor: "DigitalGenius", store: "Abbott Lyon",    url: "https://www.abbottlyon.com/",    widget: "dg", locale: "en-GB" },   // digitalgenius.com
  { key: "repai-masteringthemix", wall: true, vendor: "Rep AI", store: "Mastering The Mix", url: "https://www.masteringthemix.com/", widget: "repai", locale: "en-GB" }, // initRep | walled 2026-07-27: 80 AI turns / 8 convs, ZERO reply content, 0 valid
  { key: "gorgias-tommyjohn", vendor: "Gorgias", store: "Tommy John",   url: "https://www.tommyjohn.com/",  widget: "gorgias", us: true, v3: false }, // config.gorgias — NOT on V3 (Cortex: v3 phase null, SA never enabled) → excluded from Shopping
  { key: "gorgias-pepper", wall: true,    vendor: "Gorgias", store: "Pepper",       url: "https://www.wearpepper.com/", widget: "gorgias", us: true, v3: true }, // config.gorgias + gorgias-chat — V3 (Cortex: beta_2_actions) | walled 2026-07-27: 70 AI turns / 7 convs, ZERO reply content, 0 valid
  { key: "gorgias-drbronner", vendor: "Gorgias", store: "Dr. Bronner's",url: "https://www.drbronner.com/",  widget: "gorgias", us: true, v3: false }, // config.gorgias — NOT on V3 (Cortex: v3 phase null; runs legacy/V2 Shopping Assistant) → excluded from Shopping
  { key: "gorgias-glamnetic", vendor: "Gorgias", store: "Glamnetic",    url: "https://www.glamnetic.com/",  widget: "gorgias", us: true, modes: ["support"] }, // config.gorgias — SUPPORT ONLY per Max (not Shopping Assistant)
  { key: "meta-butcherbox",   vendor: "Zendesk", store: "ButcherBox",   url: "https://www.butcherbox.com/", widget: "zendesk" },           // static.zdassets
  // Siena (chat.siena.cx webchat)
  { key: "siena-mudwtr",      vendor: "Siena",  store: "MUD\\WTR",    url: "https://mudwtr.com/",         widget: "siena" },
  // Sourced 2026-07-16 via StoreLeads (f:tech=Siena, f:p=shopify, f:ds=Active — 45 total).
  // Signature-verified live for all 3 on a cold page load (window.Siena / SienaLaunchChat +
  // siena script in page source under STEALTH), but only Portland Leather Goods actually
  // produced replies end-to-end (2/2 timed themes). Brooklinen and Dandelion Chocolate both
  // returned empty replies across every turn despite the widget being present — a repeat
  // debug pass on Brooklinen found the launcher script present but no siena iframe ever
  // mounted (inconsistent with the earlier signature check minutes prior — may be a
  // load-order/A-B-test flake rather than a stable driver bug). Left `candidate: true`
  // rather than chased further; do not re-attempt without new evidence.
  { key: "siena-brooklinen", wall: true, candidate: true, vendor: "Siena", store: "Brooklinen",            url: "https://www.brooklinen.com/", widget: "siena" }, // bedding DTC, Shopify Plus, $1.5B/mo est. (Storeleads) — 0/2 valid, empty replies | walled 2026-07-27: 40 AI turns / 4 convs, ZERO reply content, 0 valid
  { key: "siena-plg",         vendor: "Siena", store: "Portland Leather Goods", url: "https://www.portlandleathergoods.com/", widget: "siena" }, // leather goods DTC, Shopify Plus, $842M/mo est. (Storeleads) — confirmed 2/2 valid
  { key: "siena-dandelion", wall: true, candidate: true, vendor: "Siena", store: "Dandelion Chocolate",   url: "https://www.dandelionchocolate.com/", widget: "siena" }, // chocolate DTC, Shopify Plus, $193M/mo est. (Storeleads) — 0/2 valid, empty replies | walled 2026-07-27: 72 AI turns / 12 convs, ZERO reply content, 0 valid
  // Sourced 2026-07-16, second StoreLeads pass (f:tech=Siena, f:p=shopify, f:ds=Active — 45
  // total). Live-verified (window.SienaLaunchChat present): Heirloom Roses. Everydaydose,
  // Live Momentous, Canopy, Bare Performance Nutrition all checked live and do NOT have
  // Siena mounted despite matching the StoreLeads query — not registered.
  { key: "siena-heirloomroses", vendor: "Siena", store: "Heirloom Roses", url: "https://heirloomroses.com/", widget: "siena" }, // garden/roses DTC, Shopify Plus, $609M/mo est. (Storeleads)
  // Sourced 2026-07-16 from Gorgias's own product telemetry (same Metabase-card-14455 query
  // as yuma-mfimedical above, agent-email `%siena.cx%` pattern, msg.via='api'). bboutique.co
  // confirmed live (window.SienaLaunchChat present); several higher-ticket-volume Siena
  // accounts from the same list (earthbreeze 90k tickets/45d, mellowsleep, comfrt, eskiin,
  // madhappy) showed NO live chat widget on a cold check — their Siena usage there is likely
  // email-channel only (the telemetry counts both channels; only chat has an on-site widget
  // to capture), not a driver bug. Not registered.
  { key: "siena-bboutique", vendor: "Siena", store: "B Boutique", url: "https://bboutique.co/", widget: "siena" }, // 51k tickets/45d (Gorgias telemetry)
  // ---- sourcing pass 2026-07-26 (store-concentration fix) ----
  // Motivation: top-store share was 100% Rep AI (1 store), 91% Decagon, 50% Siena, 49% Yuma —
  // the thin vendors' whole volume was piling onto a single storefront each, while Gorgias (16%,
  // 18 stores) and Sierra (14%) were well spread. Sourced from each vendor's own public
  // customer/case-study pages, then LIVE signature-verified with detect.js.
  // The pass is MOSTLY NEGATIVE and that is the finding: of 38 marketing-claimed customers,
  // only 7 actually mount the vendor's widget on the storefront. AllSaints, Rapha, Beauty Pie,
  // Holland & Barrett, World of Books, Boardriders, Odlo, BestSecret, Caraway, DreamCloud,
  // Nectar, Bella & Duke, YouGarden (DG) + IPSY, Indigo (Ada) + Spanx, Wine Enthusiast (Envive)
  // show NO vendor signature — consistent with DG/Ada/Envive automating the email/ticket channel
  // rather than an on-site widget. Not registered (same call as the earthbreeze/Siena pass above).
  // A bare `klaviyo` network hit was deliberately NOT treated as a Klaviyo-chat signal: Klaviyo's
  // marketing pixel is ubiquitous on Shopify and would have polluted the vendor with widget-less
  // stores (hexclad, k18hair, mykitsch, orlybeauty, ridge, waterdrop, coterie all hit that way).
  // Verified-Gorgias finds (westernrise, beautypie, senitaathletics) were deliberately NOT added:
  // a Gorgias row needs correct us/v3 flags to route the Shopping lane, and v3 phase comes from
  // Cortex telemetry that wasn't reachable this session. Adding them blind would mis-assign lanes.
  // PROBE RESULT for the 5 rows below (same evening, tools/probe-generic.mjs): NONE presents a
  // drivable conversational widget from a cold headless load, so all are walled. A vendor network
  // signature is NECESSARY BUT NOT SUFFICIENT — it also fires for demo embeds, email/ticket-channel
  // installs, help-center launchers and marketing pixels:
  //   dg-scentbird     — no chat frame mounts at all (DG installed for the email/ticket channel)
  //   dg-blakely       — same class, untested end-to-end, walled with its siblings
  //   dg-kukoonrugs    — same class, untested end-to-end, walled with its siblings
  //   zendesk-grenade  — a launcher frame exists but its only button is "Help": a help-center
  //                      form, not a `messenger` block (cf. the 2026-07-05 Zendesk re-verification
  //                      note below) — no conversation window ever opens
  //   sierra-glowbiotics — no chat frame at all, only Shopify pixels
  // repai-ritualzero is left UNWALLED but candidate: Rep AI is headed-only, so it was never given
  // a fair headless attempt here; it needs a `--headed` pass before any verdict.
  // METHOD NOTE: sourcing from vendors' public customer/case-study pages is a poor proxy —
  // 38 claimed customers → 7 signature hits → 0 drivable widgets. The passes that DID work in this
  // file used StoreLeads (f:tech=<vendor>, f:p=shopify, f:ds=Active) and Gorgias's own telemetry
  // (Metabase card 14455), then live-verified the launcher global. Prefer those.
  { key: "repai-ritualzero", wall: true,   candidate: true, vendor: "Rep AI",        store: "Ritual Zero Proof", url: "https://ritualzeroproof.com/",     widget: "repai" },   // repai network sig — Rep AI's 2nd sourced store (was 100% single-store); NEEDS a headed pass | walled 2026-07-27: 30 AI turns / 3 convs, ZERO reply content, 0 valid
  // Eight Sleep: PROBED AND REJECTED same day. detect.js matched a real decagon.ai network
  // signature, but probe-generic shows the iframe is `decagon.ai/demo/eight_sleep` — a DEMO
  // embed, not a production widget: nothing is ever delivered into it and every turn captures
  // —ms. The storefront also geo-redirects to /fr/ from an EU IP, so the sample wouldn't be
  // comparable to the en-US cohort even if the widget answered. LESSON: a vendor network
  // signature can match a demo/sandbox embed — signature ⇒ candidate, never ⇒ registered.
  { key: "decagon-eightsleep", wall: true, candidate: true, vendor: "Decagon", store: "Eight Sleep", url: "https://www.eightsleep.com/", widget: "decagon" },
  { key: "dg-scentbird",       wall: true, candidate: true, vendor: "DigitalGenius", store: "Scentbird",         url: "https://www.scentbird.com/",       widget: "dg" },
  // (dg-blakely was mistakenly re-added + walled by the 2026-07-27 sourcing pass — it was ALREADY
  //  registered and working further down this file, verified 2026-07-07, and produced 4 valid convs
  //  this run. Duplicate row removed; the original stands.)
  { key: "dg-kukoonrugs",      wall: true, candidate: true, vendor: "DigitalGenius", store: "Kukoon Rugs",       url: "https://www.kukoonrugs.com/",      widget: "dg", locale: "en-GB" },
  { key: "zendesk-grenade",    wall: true, candidate: true, vendor: "Zendesk",       store: "Grenade",           url: "https://www.grenade.com/",         widget: "zendesk", locale: "en-GB" },
  { key: "sierra-glowbiotics", wall: true, candidate: true, vendor: "Sierra",        store: "GLOWBIOTICS",       url: "https://glowbiotics.com/",         widget: "sierra" },  // claimed by Rep AI's marketing; storefront runs Sierra
  // ---- Gorgias breadth pass 2026-07-27 (39 URLs supplied by Max) ----
  // All 39 checked against the existing roster first: ZERO were already registered.
  // detect.js verdict: 33 carry a REAL Gorgias signature (network + global:GorgiasChat +
  // dom:iframe[id*="gorgias"] — all three, not a lone DOM guess). Registered below.
  // Dropped, with reasons: novawood.dk and bsimerch.com (klaviyo marketing pixel only, no chat),
  // 2rholding.com and awchang.com (no known vendor signature at all), roccibel.com (page failed
  // to load), byvorda.com (genuine Rep AI — network + global:initRep, no Gorgias → filed under
  // Rep AI below, not here).
  // FALSE-POSITIVE NOTE: five of these also reported `ada`, but only via `dom:[id*="ada-" i]`
  // with no network/global hit — that is an ACCESSIBILITY widget (ADA = Americans with
  // Disabilities Act), extremely common on US storefronts, NOT Ada CX. Same for the lone
  // `repai (dom:#ads-agent-host)` on suntory. Treated as single-vendor Gorgias; the repo's
  // dual-vendor drop rule (cf. the quip/getquip note below) does NOT apply to a DOM-only match.
  // Unproven end-to-end, so every row is `candidate: true` until it captures.
  { key: "gorgias-youknowclothing", candidate: true, vendor: "Gorgias", store: "You Know Clothing NZ",     url: "https://nz.youknowclothing.com/",          widget: "gorgias", locale: "en-NZ" },
  { key: "gorgias-pegpaste",        candidate: true, vendor: "Gorgias", store: "PegPaste",                 url: "https://pegpaste.com.au/",                 widget: "gorgias", locale: "en-AU" },
  { key: "gorgias-aclassbuilding",  candidate: true, vendor: "Gorgias", store: "A Class Building Materials",url: "https://aclassbuildingmaterials.com.au/",  widget: "gorgias", locale: "en-AU" },
  { key: "gorgias-shouldersleeper", candidate: true, vendor: "Gorgias", store: "Shoulder Sleeper",         url: "https://shouldersleeper.com/",             widget: "gorgias", us: true },
  { key: "gorgias-olivelle",        candidate: true, vendor: "Gorgias", store: "Olivelle",                 url: "https://olivelle.com",                     widget: "gorgias", us: true },
  { key: "gorgias-halfbakd",        candidate: true, vendor: "Gorgias", store: "Half Bakd",                url: "https://half-bakd.com",                    widget: "gorgias", us: true },
  { key: "gorgias-vimhue",          candidate: true, vendor: "Gorgias", store: "VimHue",                   url: "https://vimhue.com",                       widget: "gorgias", us: true },
  { key: "gorgias-yesday",          candidate: true, vendor: "Gorgias", store: "Yesday World",             url: "https://yesdayworld.com",                  widget: "gorgias" },
  { key: "gorgias-lightstoreusa",   candidate: true, vendor: "Gorgias", store: "Light Store USA",          url: "https://lightstoreusa.com",                widget: "gorgias", us: true },
  { key: "gorgias-butterworth",     candidate: true, vendor: "Gorgias", store: "Butterworth Health",       url: "https://butterworthhealth.com",            widget: "gorgias", us: true },
  { key: "gorgias-glasswareuk",     candidate: true, vendor: "Gorgias", store: "Glassware UK",             url: "https://glasswareuk.co.uk",                widget: "gorgias", locale: "en-GB" },
  { key: "gorgias-erikapena",       candidate: true, vendor: "Gorgias", store: "Erika Pena",               url: "https://erikapena.com",                    widget: "gorgias", us: true },
  { key: "gorgias-imperialglass",   candidate: true, vendor: "Gorgias", store: "Imperial Glass & Timber",  url: "https://imperialglassandtimber.com",       widget: "gorgias" },
  { key: "gorgias-mephistoca",      candidate: true, vendor: "Gorgias", store: "Mephisto Canada",          url: "https://mephistocanada.com",               widget: "gorgias", locale: "en-CA" },
  { key: "gorgias-maisonclose",     candidate: true, vendor: "Gorgias", store: "Maison Close US",          url: "https://maison-close.us",                  widget: "gorgias", us: true },
  { key: "gorgias-fansbrands",      candidate: true, vendor: "Gorgias", store: "FansBRANDS",               url: "https://fansbrands.com",                   widget: "gorgias" },
  { key: "gorgias-saintjames",      candidate: true, vendor: "Gorgias", store: "Saint James Iced Tea",     url: "https://saintjamesicedtea.com",            widget: "gorgias", us: true },
  { key: "gorgias-hats",            candidate: true, vendor: "Gorgias", store: "Hats.com",                 url: "https://hats.com",                         widget: "gorgias", us: true },
  { key: "gorgias-needbeauty",      candidate: true, vendor: "Gorgias", store: "Need Beauty",              url: "https://needbeauty.com",                   widget: "gorgias", us: true },
  { key: "gorgias-nordicoutdoor",   candidate: true, vendor: "Gorgias", store: "Nordic Outdoor",           url: "https://nordicoutdoor.co.uk",              widget: "gorgias", locale: "en-GB" },
  { key: "gorgias-scrubangels",     candidate: true, vendor: "Gorgias", store: "Scrub Angels",             url: "https://scrubangels.com",                  widget: "gorgias", us: true },
  { key: "gorgias-evdnce",          candidate: true, vendor: "Gorgias", store: "EVDNCE",                   url: "https://evdnce.com",                       widget: "gorgias" },
  { key: "gorgias-sustainablevillage", candidate: true, vendor: "Gorgias", store: "Sustainable Village",   url: "https://sustainablevillage.com",           widget: "gorgias", us: true },
  { key: "gorgias-benibeca",        candidate: true, vendor: "Gorgias", store: "Benibeca UAE",             url: "https://uae.benibeca.com",                 widget: "gorgias" },
  // tarte cosmetics, added 2026-12-10 on request (Max). Verified by curl the same day: the home page
  // serves config.gorgias.chat/bundle-loader and #gorgias-chat-container, and no other chat vendor.
  // candidate until it captures end to end.
  { key: "gorgias-tarte",           candidate: true, vendor: "Gorgias", store: "tarte cosmetics",          url: "https://tartecosmetics.com",               widget: "gorgias", us: true },
  { key: "gorgias-bbqaid",          candidate: true, vendor: "Gorgias", store: "BBQ Aid",                  url: "https://bbqaidtools.com",                  widget: "gorgias", us: true },
  { key: "gorgias-armadamerch",     candidate: true, vendor: "Gorgias", store: "Armada Merch",             url: "https://armadamerch.com",                  widget: "gorgias", us: true },
  { key: "gorgias-redlighttherapy", candidate: true, vendor: "Gorgias", store: "Red Light Therapy UK",     url: "https://red-light-therapy.co.uk",          widget: "gorgias", locale: "en-GB" },
  { key: "gorgias-lensntrends",     candidate: true, vendor: "Gorgias", store: "Lens N Trends",            url: "https://lensntrends.com",                  widget: "gorgias", us: true },
  { key: "gorgias-suntorywellness", candidate: true, vendor: "Gorgias", store: "Suntory Wellness",         url: "https://wellness.suntory.com",             widget: "gorgias" },
  { key: "gorgias-spacegods",       candidate: true, vendor: "Gorgias", store: "Space Gods",               url: "https://shopspacegods.com",                widget: "gorgias", us: true },
  { key: "gorgias-seastar",         candidate: true, vendor: "Gorgias", store: "Seastar Beachwear",        url: "https://seastarbeachwear.com",             widget: "gorgias" },
  // Non-English storefronts: the driver sends ENGLISH themes, so these may answer in the local
  // language. Kept (the roster already carries de-DE/fr-FR/es-ES rows) but watch them — a
  // language mismatch is a judging-noise risk, not a vendor failure.
  { key: "gorgias-evolutionpt",     candidate: true, vendor: "Gorgias", store: "Evolution Power Tools IT", url: "https://evolutionpowertools.it",           widget: "gorgias", locale: "it-IT" },
  { key: "gorgias-roroh",           candidate: true, vendor: "Gorgias", store: "Roroh",                    url: "https://roroh.de",                         widget: "gorgias", locale: "de-DE" },
  // From the same pass, but NOT Gorgias: byvorda.com carries a real Rep AI signature
  // (network + global:initRep, no Gorgias hit). Rep AI had only 3 registered stores and a 100%
  // invalid rate this run, so a 4th genuine store is worth having.
  { key: "repai-vorda",             candidate: true, vendor: "Rep AI",  store: "Vorda",                    url: "https://byvorda.com",                      widget: "repai" },
  // Yuma (runs behind Gorgias helpdesk → drive the Gorgias widget)
  // Zendesk AI — messaging widgets re-verified 2026-07-05 via ekr.zdassets.com/compose/<key>
  // (a `messenger` product block = live conversational widget, not a help-center form).
  { key: "meta-cottonon", wall: true,     vendor: "Zendesk",store: "Cotton On",   url: "https://cottonon.com/US/",    widget: "zendesk" }, // verified messenger. NOTE: Cotton On Group runs ONE deployment across cottonon/typo/factorie/supre — correlated, not independent samples.
  // quip (getquip.com) DROPPED 2026-07-05: dual-vendor page — Zendesk messenger AND a live Gorgias
  // chat install are both wired; ambiguous which widget a shopper gets, so its data can't be
  // attributed to a single vendor. Prior captures excluded from Zendesk aggregates via drop list.
  // Ada (often loads on the help/support page, not the homepage)
  { key: "ada-endy",          vendor: "Ada",    store: "Endy",        url: "https://www.endy.com/",       widget: "ada" },
  { key: "ada-ipsy",          vendor: "Ada",    store: "IPSY",        url: "https://help.ipsy.com/",      widget: "ada" },
  { key: "ada-yeti", wall: true,          vendor: "Ada",    store: "YETI",        url: "https://www.yeti.com/",       widget: "ada" },  // walled 2026-07-27: 90 AI turns / 10 convs, ZERO reply content, 0 valid
  { key: "ada-indigo", wall: true,        vendor: "Ada",    store: "Indigo",      url: "https://www.indigo.ca/",      widget: "ada" },  // walled 2026-07-27: 206 AI turns / 22 convs, ZERO reply content, 0 valid
  // top-ups to reach ≥5 sourced sites/vendor (most DG widgets lazy-load → may need headed)
  // Snipes / Beauty Pie — no DigitalGenius on-site widget (verified); DG on-site footprint = Bloom & Wild + G-Star only.
  // meta-motelrocks DROPPED 2026-07-05: help-center only — no live ekr snippet (legacy 2021 theme asset 404s); no drivable chat.
  { key: "yuma-cabaia",       vendor: "Yuma",   store: "CABAIA",      url: "https://cabaia.com/",         widget: "yuma" }, // Yuma-native (app.yuma.ai/w/26d426e8); Zendesk = email tickets only
  // MESHKI — the only OTHER Yuma-native brand found (2026-07-03); 3 regional instances with DISTINCT
  // widget UUIDs (meshki.us shares meshki.com's UUID → skipped as redundant). Pushes Yuma to 6 stores.
  { key: "yuma-meshki",       vendor: "Yuma",   store: "MESHKI",      url: "https://meshki.com/",         widget: "yuma", locale: "en-AU" }, // app.yuma.ai/w/4f7a9401
  { key: "yuma-meshki-au",    vendor: "Yuma",   store: "MESHKI AU",   url: "https://meshki.com.au/",      widget: "yuma", locale: "en-AU" }, // app.yuma.ai/w/df03b930 | walled 2026-07-27: 60 AI turns / 12 convs, ZERO reply content, 0 valid  // un-walled 2026-09-03: detect-engine.mjs sees 99 requests to yuma.ai; the wall was stale
  { key: "yuma-meshki-uk",    vendor: "Yuma",   store: "MESHKI UK",   url: "https://meshki.co.uk/",       widget: "yuma", locale: "en-GB" },
  // Verified 2026-09-03 by tools/detect-engine.mjs: the chat answers from a Yuma endpoint
  // (98 requests to yuma.ai, ahead of Klaviyo and Zendesk on the same page). A source scan
  // would have missed it — meshki.us serves the widget without naming Yuma in its HTML.
  { key: "yuma-meshki-us",    vendor: "Yuma",   store: "MESHKI US",   url: "https://www.meshki.us/",      widget: "yuma", locale: "en-US", us: true }, // app.yuma.ai/w/4f7a9401-94f0-44fa-8a37-6324700a4291 // app.yuma.ai/w/5d646ace
  // yuma-bombayhair removed 2026-07-06 — no live AI agent / on-site chat on this store (verified, Max)
  // yuma-tumble RESTORED 2026-07-07 — the 07-06 removal ("email-gated") predates the email-gate fix;
  // today's run: 9/10 valid with real timed answers (16-31s). Without a roster entry gen.js silently
  // drops the store's committed convs from the report.
  { key: "yuma-tumble",       vendor: "Yuma",   store: "Tumble",       url: "https://www.tumbleliving.com/",   widget: "yuma" },              // US home/rugs · app.yuma.ai/w/fbb8eeda

  // Amazon Rufus and Humind dropped 2026-09-15. Rufus was shopping-only and logged-in (not a
  // cold guest session), with a partial sample; Humind never produced a valid timed conversation.
  // Historical conv JSON stays on disk; without roster rows gen.js does not bake them.
  // Rep AI — captured HEADLESS (verified 2026-09-10). The "headed-only" note that stood here was wrong
  // twice over: headed yielded 0 valid from 104 captures, and `candidate` excludes nothing from any run.
  { key: "repai-olly",        vendor: "Rep AI", store: "OLLY",            url: "https://www.olly.com/",          widget: "repai", candidate: true },
  { key: "repai-higherdose",  vendor: "Rep AI", store: "HigherDOSE",      url: "https://higherdose.com/",        widget: "repai", candidate: true },
  { key: "repai-nutrabio",    vendor: "Rep AI", store: "NutraBio",        url: "https://nutrabio.com/",          widget: "repai", candidate: true },
  { key: "repai-satya",       vendor: "Rep AI", store: "Satya Jewelry",   url: "https://www.satyajewelry.com/",  widget: "repai", candidate: true },
  { key: "repai-bikesonline", vendor: "Rep AI", store: "BikesOnline",     url: "https://bikesonline.com/",       widget: "repai" }, // verified rep-connector chat-embed.js on bikesonline.com (2026-07-07)
  { key: "repai-kinn",        vendor: "Rep AI", store: "Kinn Studio",     url: "https://kinnstudio.com/",        widget: "repai", candidate: true },
  { key: "repai-cwspirits", wall: true,   vendor: "Rep AI", store: "Country Wine & Spirits", url: "https://cwspirits.com/",  widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid in 7 attempts; Rep AI loads but never mounts
  // Kodif — headed-only (kodif-chat-widget iframe). DSC + JustFoodForDogs + Neuro independent; Babyletto/daVinci/Namesake share one parent (Million Dollar Baby Co.).
  { key: "kodif-jffd",        vendor: "Kodif",  store: "JustFoodForDogs", url: "https://www.justfoodfordogs.com/", widget: "kodif", candidate: true },
  { key: "kodif-neuro",       vendor: "Kodif",  store: "Neuro",           url: "https://neurogum.com/",          widget: "kodif", candidate: true },
  { key: "kodif-babyletto",   vendor: "Kodif",  store: "Babyletto",       url: "https://babyletto.com/",         widget: "kodif", candidate: true },
  { key: "kodif-davinci",     vendor: "Kodif",  store: "daVinci Baby",    url: "https://davincibaby.com/",       widget: "kodif", candidate: true },
  { key: "kodif-namesake",    vendor: "Kodif",  store: "Namesake",        url: "https://namesakehome.com/",      widget: "kodif", candidate: true },

  // ===== Vendors added 2026-07-03 (Roman's coverage; merchants he verified) =====
  // All candidate:true — generic driver, not yet reverse-engineered; a run either
  // captures them or records an honest error. See notes/roman-benchmark-comparison.md.
  // Google Agentic Commerce (Nordstrom's in-house stack; the strategic new entrant).
  { key: "google-nordstrom",  vendor: "Google Agentic", store: "Nordstrom", url: "https://www.nordstrom.com/", widget: "google_agentic", candidate: true },
  // Klaviyo K:AI Customer Agent — merchants Roman confirmed live (cards + add-to-cart on nanuk/naked).
  { key: "klaviyo-nanuk",     vendor: "Klaviyo", store: "NANUK",           url: "https://nanuk.com/",             widget: "klaviyo", candidate: true },
  { key: "klaviyo-naked",     vendor: "Klaviyo", store: "Naked Wardrobe",  url: "https://www.nakedwardrobe.com/", widget: "klaviyo", candidate: true },
  { key: "klaviyo-happywax",  vendor: "Klaviyo", store: "HappyWax",        url: "https://happywax.com/",          widget: "klaviyo", candidate: true },
  { key: "klaviyo-harney", wall: true,    vendor: "Klaviyo", store: "Harney & Sons",   url: "https://www.harney.com/",        widget: "klaviyo", candidate: true }, // signature-verified: klaviyo-onsite | walled 2026-07-27: 120 AI turns / 22 convs, ZERO reply content, 0 valid
  // Klaviyo public case study says K9 Ballistics adopted Customer Hub + K:AI Customer Agent across
  // both brand sites; raw served HTML verifies customer-hub-data + window.customerHub. Both also carry
  // a Gorgias live-chat block, so keep them candidate:true until a focused Klaviyo run confirms routing.
  { key: "klaviyo-k9ballistics", wall: true, vendor: "Klaviyo", store: "K9 Ballistics", url: "https://k9ballistics.com/",       widget: "klaviyo", candidate: true }, // retired 2026-09-28: 0 valid since 2026-07-29 (49 before); Klaviyo chat never mounts, the page now runs Gorgias
  { key: "klaviyo-onefastcat",   vendor: "Klaviyo", store: "One Fast Cat",  url: "https://onefastcat.com/",        widget: "klaviyo", candidate: true },
  // Shopify Inbox (native) — expected gated/single-shot ticket form (Roman); the finding IS the result.
  { key: "shopify-schott",    vendor: "Shopify Inbox", store: "Schott NYC", url: "https://www.schottnyc.com/",    widget: "shopify_inbox", candidate: true },
  { key: "shopify-jnco",      vendor: "Shopify Inbox", store: "JNCO",       url: "https://www.jnco.com/",          widget: "shopify_inbox", candidate: true },
  // Native Shopify Inbox app block in raw served HTML (`shopify://apps/inbox/blocks/chat` +
  // shopify-chat-bundle-selector / inbox-chat-loader). Added to lift Shopify Inbox above the
  // >=5-store floor; all are independent storefronts.
  { key: "shopify-bluebohemian", vendor: "Shopify Inbox", store: "Blue Bohemian", url: "https://bluebohemian.com/", widget: "shopify_inbox", candidate: true },
  { key: "shopify-swimcore",     vendor: "Shopify Inbox", store: "Swimcore",      url: "https://www.swimcore.com/en-fr/products/active-yoga-toes-spreaders-durable-therapeutic-toe-separators", widget: "shopify_inbox", candidate: true },
  { key: "shopify-thegivenget",  vendor: "Shopify Inbox", store: "The Given Get", url: "https://thegivenget.com/", widget: "shopify_inbox", candidate: true },
  { key: "shopify-globosyfiesta",vendor: "Shopify Inbox", store: "Globos y Fiesta", url: "https://globosyfiesta.mx/", widget: "shopify_inbox", candidate: true, locale: "es-MX" },

  // Commslayer + Richpanel (added 2026-09-10, Cortex sourcing pass — Romain request).
  // Sourced via StoreLeads app reports + served-HTML fingerprinting (curl, desktop UA):
  //   commslayer-madamsew  — app.commslayer.com widget token live (configs blob in HTML)
  //   commslayer-radiomaster — same signature
  //   richpanel-jonesroad  — cdn.richpanel.com scripts live; widget driven 2026-09-10: self-service
  //     help center + contact form, no conversational AI (see richpanel widget note)
  // Healthletic (Commslayer's testimonial merchant) has NO Commslayer widget — logo ≠ live AI.
  { key: "commslayer-madamsew",    vendor: "Commslayer", store: "Madam Sew",     url: "https://madamsew.com/",     widget: "commslayer", candidate: true },
  { key: "commslayer-radiomaster", vendor: "Commslayer", store: "RadioMaster RC", url: "https://radiomasterrc.com/", widget: "commslayer", candidate: true },
  { key: "richpanel-jonesroad",    vendor: "Richpanel",  store: "Jones Road Beauty", url: "https://www.jonesroadbeauty.com/", widget: "richpanel", candidate: true },
  // Dixa (Dixa Messenger, AI agent "Mim") — added 2026-12-01 on request (Yohan Loyer, Josh Roth).
  // Each store verified in a cold browser: messenger.dixa.io loader, _dixa_ global and the
  // dixa-messenger widget iframes, no other chat vendor on the page. Sources and the 33 candidates
  // that failed: notes/dixa-discovery-2026-12-01.md. A row keeps `candidate: true` until the store has
  // captured a valid conversation (first full capture: 2026-12-10, Fly worker). `personas` are the bot names
  // from each store's Messenger settings, so the assistant signing its name is not read as a human.
  { key: "dixa-oliverbonas",   vendor: "Dixa", store: "Oliver Bonas",      url: "https://www.oliverbonas.com/",      widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-silvercross",   vendor: "Dixa", store: "Silver Cross",      url: "https://www.silvercrossbaby.com/",  widget: "dixa", locale: "en-GB" },
  { key: "dixa-royaldesign",   vendor: "Dixa", store: "Royal Design",      url: "https://royaldesign.co.uk/",        widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-nakedwines",    vendor: "Dixa", store: "Naked Wines",       url: "https://www.nakedwines.co.uk/",     widget: "dixa", locale: "en-GB" },
  { key: "dixa-clubl", wall: true, vendor: "Dixa", store: "Club L London",     url: "https://www.clubllondon.com/",      widget: "dixa", locale: "en-GB", candidate: true }, // walled 2026-12-01: human-staffed chat, no AI ("Doris has joined the conversation… Hi John, thanks for reaching out") in both pilot captures
  { key: "dixa-freddiesflowers", vendor: "Dixa", store: "Freddie's Flowers", url: "https://www.freddiesflowers.com/", widget: "dixa", locale: "en-GB", candidate: true, personas: ["Freddie's Buddy"] },
  { key: "dixa-pastaevangelists", vendor: "Dixa", store: "Pasta Evangelists", url: "https://pastaevangelists.com/",  widget: "dixa", locale: "en-GB", personas: ["Mia"] },
  { key: "dixa-zinzino",       vendor: "Dixa", store: "Zinzino",           url: "https://www.zinzino.com/",          widget: "dixa", locale: "en-US", personas: ["Zinny"] },
  { key: "dixa-tink",          vendor: "Dixa", store: "tink",              url: "https://www.tink.de/",              widget: "dixa", locale: "de-DE", candidate: true },
  { key: "dixa-kartenmacherei", vendor: "Dixa", store: "kartenmacherei",   url: "https://www.kartenmacherei.de/",    widget: "dixa", locale: "de-DE", personas: ["Anna"] },
  { key: "dixa-rosemood",      vendor: "Dixa", store: "Rosemood",          url: "https://www.rosemood.fr/",          widget: "dixa", locale: "fr-FR", personas: ["Anna"] },
  // Dixa, second sourcing pass 2026-12-10: loader messenger.dixa.io/bootstrap.js found by curl in the raw
  // HTML of each store, then each store opened on the Fly worker. Rows without `candidate` captured valid
  // conversations with an AI; `wall: true` rows are human-staffed chats; the rest are still unproven.
  // Details per store: notes/dixa-discovery-2026-12-01.md, "Second pass".
  { key: "dixa-cykelgear", vendor: "Dixa", store: "Cykelgear", url: "https://cykelgear.dk/", widget: "dixa", locale: "da-DK" },
  { key: "dixa-kendamil", wall: true, vendor: "Dixa", store: "Kendamil", url: "https://kendamil.com/", widget: "dixa", locale: "en-GB", candidate: true }, // walled 2026-12-10: human-staffed: "We are now closed", contact form outside hours, no AI
  { key: "dixa-fitflop", vendor: "Dixa", store: "FitFlop", url: "https://www.fitflop.com/uk/en/", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-graeters", vendor: "Dixa", store: "Graeter's Ice Cream", url: "https://www.graeters.com/", widget: "dixa", locale: "en-US", candidate: true },
  { key: "dixa-neverfullydressed", vendor: "Dixa", store: "Never Fully Dressed", url: "https://www.neverfullydressed.com/en-us", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-vinroyal", vendor: "Dixa", store: "Vinroyal", url: "https://vinroyal.fr/", widget: "dixa", locale: "fr-FR", candidate: true },
  { key: "dixa-wineinblack", wall: true, vendor: "Dixa", store: "Wine in Black", url: "https://www.wine-in-black.fr/", widget: "dixa", locale: "fr-FR", candidate: true }, // walled 2026-12-10: human-staffed: replies by e-mail outside opening hours, no AI
  { key: "dixa-ribas", wall: true, vendor: "Dixa", store: "RIBAS Jewellery", url: "https://ribas.com/", widget: "dixa", locale: "en-GB", candidate: true }, // walled 2026-12-10: human-staffed: offline message outside hours, no AI
  { key: "dixa-bgastore", vendor: "Dixa", store: "BGA Store", url: "https://www.bgastore.uk/", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-turtledoves", vendor: "Dixa", store: "Turtle Doves", url: "https://www.turtle-doves.co.uk/", widget: "dixa", locale: "en-GB" },
  { key: "dixa-sinnerup", vendor: "Dixa", store: "Sinnerup", url: "https://sinnerup.dk/", widget: "dixa", locale: "da-DK", candidate: true },
  { key: "dixa-passenger", vendor: "Dixa", store: "Passenger", url: "https://www.passenger-clothing.com/", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-frugi", vendor: "Dixa", store: "Frugi", url: "https://welovefrugi.com/", widget: "dixa", locale: "en-GB", personas: ["Pip"] },
  { key: "dixa-aquaphant", wall: true, vendor: "Dixa", store: "Aquaphant", url: "https://aquaphant.com/", widget: "dixa", locale: "en-US", candidate: true }, // walled 2026-12-10: home screen says "a real person will reply": human-staffed, no AI
  { key: "dixa-built", wall: true, vendor: "Dixa", store: "BUILT", url: "https://built.com/", widget: "dixa", locale: "en-US", candidate: true }, // walled 2026-12-10: human-staffed: "no available agents online" outside hours, no AI
  { key: "dixa-essentialfoods", vendor: "Dixa", store: "Essential Foods", url: "https://essentialfoods.dk/", widget: "dixa", locale: "da-DK", candidate: true },
  { key: "dixa-hundpur", wall: true, vendor: "Dixa", store: "Hundpur", url: "https://hundpur.com/", widget: "dixa", locale: "de-DE", candidate: true }, // walled 2026-12-10: human-staffed: "niemand zum chatten da" outside hours, no AI
  { key: "dixa-iolla", vendor: "Dixa", store: "IOLLA", url: "https://iolla.com/", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-momkind", wall: true, vendor: "Dixa", store: "momkind", url: "https://momkind.dk/", widget: "dixa", locale: "da-DK", candidate: true }, // walled 2026-12-10: the widget only offers an email form, no chat
  { key: "dixa-veltuff", wall: true, vendor: "Dixa", store: "VELTUFF", url: "https://veltuff.com/", widget: "dixa", locale: "en-GB", candidate: true }, // walled 2026-12-10: human-staffed: "currently closed", opening hours Monday to Friday, no AI
  { key: "dixa-celticandco", vendor: "Dixa", store: "Celtic & Co", url: "https://www.celticandco.com/", widget: "dixa", locale: "en-GB" },
  { key: "dixa-ffs", vendor: "Dixa", store: "FFS Beauty", url: "https://www.ffs.co.uk/", widget: "dixa", locale: "en-GB" },
  { key: "dixa-universalcolours", vendor: "Dixa", store: "Universal Colours", url: "https://www.universalcolours.com/", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-mytrendyphone", vendor: "Dixa", store: "MyTrendyPhone", url: "https://www.mytrendyphone.co.uk/shop/frontpage.html", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-woodupp", vendor: "Dixa", store: "WoodUpp", url: "https://woodupp.com/", widget: "dixa", locale: "en-GB", candidate: true },
  { key: "dixa-unger", vendor: "Dixa", store: "UNGER", url: "https://www.unger.de/", widget: "dixa", locale: "de-DE", candidate: true },
  { key: "dixa-benebono", vendor: "Dixa", store: "Bene Bono", url: "https://benebono.fr/", widget: "dixa", locale: "fr-FR", candidate: true },
  { key: "dixa-goodiebox", vendor: "Dixa", store: "Goodiebox", url: "https://bygoodiebox.com/", widget: "dixa", locale: "da-DK", candidate: true },
  // ---- sourcing pass 2 (2026-07-03) — signature-verified, to raise statistical significance ----
  { key: "spiffy-clove", wall: true,      vendor: "Envive", store: "Clove",         url: "https://goclove.com/",            widget: "spiffy" },          // cdn.spiffy.ai (2026-07-07: verified served-HTML signature on goclove.com, not clovebrand.com) | walled 2026-07-27: 143 AI turns / 21 convs, ZERO reply content, 0 valid
  { key: "spiffy-fur",        vendor: "Envive", store: "Fur",           url: "https://www.furyou.com/",         widget: "spiffy" },          // cdn.spiffy.ai
  { key: "dg-kukoon",         vendor: "DigitalGenius", store: "Kukoon", url: "https://kukoon.com/",             widget: "dg", locale: "en-GB" }, // chat.digitalgenius.com
  { key: "dg-blakely",        vendor: "DigitalGenius", store: "Blakely Clothing", url: "https://www.blakelyclothing.com/", widget: "dg", locale: "en-GB" }, // chat.digitalgenius.com/init.js (verified 2026-07-07)
  { key: "dg-drift", ecommerce: false,          vendor: "DigitalGenius", store: "Drift", url: "https://drift.co/",                widget: "dg" }, // DG_CHAT_WIDGET_CONFIG + chat.digitalgenius.com/init.js
  // Cotton On Group siblings (typo/factorie/supre + cottonon) share ONE Zendesk deployment — correlated
  // samples, not independent stores; keep for coverage but read as one deployment family.
  { key: "meta-typo", wall: true,         vendor: "Zendesk", store: "Typo",         url: "",        widget: "zendesk", locale: "en-AU" }, // verified messenger (ekr compose)
  { key: "meta-factorie", wall: true,     vendor: "Zendesk", store: "Factorie",     url: "https://www.factorie.com.au/",    widget: "zendesk", locale: "en-AU" }, // verified messenger
  { key: "meta-supre", wall: true,        vendor: "Zendesk", store: "Supre",        url: "https://www.supre.com.au/",       widget: "zendesk", locale: "en-AU" }, // verified messenger
  { key: "meta-puma", wall: true,         vendor: "Zendesk", store: "PUMA",         url: "https://us.puma.com/",            widget: "zendesk" }, // verified messenger | walled 2026-07-27: 153 AI turns / 16 convs, ZERO reply content, 0 valid
  { key: "meta-publicrec",    vendor: "Zendesk", store: "Public Rec",   url: "https://publicrec.com/",          widget: "zendesk" }, // verified messenger (Intercom strings on page are inert data, no loader)
  // meta-saatva DROPPED 2026-07-05: no chat-vendor snippet in served HTML (help-center links only) — not drivable headlessly.
  // NEW verified Zendesk-messenger retail storefronts (2026-07-05; ekr compose = messenger + endUserConversations):
  { key: "meta-generalpants", vendor: "Zendesk", store: "General Pants",   url: "https://www.generalpants.com/",     widget: "zendesk", locale: "en-AU" },
  { key: "meta-universalstore", vendor: "Zendesk", store: "Universal Store", url: "https://www.universalstore.com/", widget: "zendesk", locale: "en-AU" },
  { key: "meta-barkers",      vendor: "Zendesk", store: "Barkers",         url: "https://www.barkersonline.co.nz/",  widget: "zendesk", locale: "en-NZ" },
  { key: "meta-camilla",      vendor: "Zendesk", store: "CAMILLA",         url: "https://camilla.com/",              widget: "zendesk", locale: "en-AU" },
  { key: "meta-sealy",        vendor: "Zendesk", store: "Sealy",           url: "https://www.sealy.com/",            widget: "zendesk", us: true },
  { key: "meta-tempurpedic",  vendor: "Zendesk", store: "Tempur-Pedic",    url: "https://www.tempurpedic.com/",      widget: "zendesk", us: true },
  { key: "meta-horizn",       vendor: "Zendesk", store: "Horizn Studios",  url: "https://www.horizn-studios.com/",   widget: "zendesk", locale: "en-GB" },
  { key: "meta-nomnom",       vendor: "Zendesk", store: "NomNom",          url: "https://www.nomnomnow.com/",        widget: "zendesk", us: true },
  { key: "meta-hyperice",     vendor: "Zendesk", store: "Hyperice",        url: "https://www.hyperice.com/",         widget: "zendesk", us: true },
  { key: "meta-blundstone",   vendor: "Zendesk", store: "Blundstone",      url: "https://www.blundstone.com/",       widget: "zendesk", us: true },
  { key: "meta-next", wall: true,         vendor: "Zendesk", store: "NEXT",            url: "https://www.next.co.uk/help",       widget: "zendesk", locale: "en-GB" }, // widget loads on /help route | walled 2026-07-27: 153 AI turns / 16 convs, ZERO reply content, 0 valid
  { key: "meta-petbarn", wall: true,      vendor: "Zendesk", store: "Petbarn",         url: "https://www.petbarn.com.au/",       widget: "zendesk", locale: "en-AU" },  // walled 2026-07-27: 93 AI turns / 11 convs, ZERO reply content, 0 valid
  // New Zendesk-AI e-commerce storefronts sourced 2026-07-16 (web research; Cortex/Storeleads
  // parked). NOBULL/Papier/New Look/Motel Rocks have PUBLISHED Zendesk AI-agent case studies;
  // Body Shop/Gousto have the zdassets messaging widget live but AI-agent unconfirmed.
  // candidate:true — capture self-filters any that only run human chat / a basic Answer Bot.
  { key: "zendesk-nobull",     vendor: "Zendesk", store: "NOBULL",        url: "https://www.nobullproject.com/",  widget: "zendesk", us: true, candidate: true }, // zdassets + zE + ekr/snippet; case study ~50% AI resolution
  { key: "zendesk-papier",     vendor: "Zendesk", store: "Papier",        url: "https://www.papier.com/",         widget: "zendesk", candidate: true },           // zdassets + zE; case study ~40% auto-resolved 24/7
  { key: "zendesk-newlook", wall: true,    vendor: "Zendesk", store: "New Look",      url: "https://www.newlook.com/uk",      widget: "zendesk", locale: "en-GB", candidate: true }, // case study: AI agents on chat+email, 42% resolution // retired 2026-09-28: 0 valid in 45 attempts; storefront returns 403 to the capture browser
  { key: "zendesk-motelrocks", wall: true, vendor: "Zendesk", store: "Motel Rocks",   url: "https://us.motelrocks.com/",      widget: "zendesk", us: true, candidate: true }, // case study: ~43% deflection, +9.44% CSAT | walled 2026-07-27: 50 AI turns / 5 convs, ZERO reply content, 0 valid
  { key: "zendesk-bodyshop",   vendor: "Zendesk", store: "The Body Shop", url: "https://www.thebodyshop.com/en-gb", widget: "zendesk", locale: "en-GB", candidate: true }, // zdassets messaging widget live; AI unconfirmed
  { key: "zendesk-gousto", wall: true,     vendor: "Zendesk", store: "Gousto",        url: "https://www.gousto.co.uk/",       widget: "zendesk", locale: "en-GB", candidate: true }, // zdassets live; meal-kit (borderline ecom) | walled 2026-07-27: 50 AI turns / 5 convs, ZERO reply content, 0 valid
  { key: "sierra-babylist",   vendor: "Sierra", store: "Babylist",      url: "https://www.babylist.com/",       widget: "sierra" },          // sierraConfig
  // Sourced 2026-07-15 via the StoreLeads API (f:tech=Sierra, f:p=shopify) — signature-verified
  // live (sierra.chat / sierra_enable / enable_sierra_ai_chat in page source). casper/aloyoga/
  // bark/thirdlove/babylist above were already registered (skipped as duplicates). lifeisgood,
  // wilson, therabody did NOT show a live Sierra signature on re-check — not registered.
  { key: "sierra-olukai",      vendor: "Sierra", store: "OluKai",        url: "https://olukai.com/",         widget: "sierra", us: true, candidate: true }, // footwear DTC, Shopify Plus, $12.9M/mo est. (Storeleads)
  { key: "sierra-melin",       vendor: "Sierra", store: "Melin",         url: "https://melin.com/",          widget: "sierra", us: true, candidate: true }, // headwear DTC, Shopify Plus, $3.5M/mo est. (Storeleads)
  { key: "sierra-pendulum",    vendor: "Sierra", store: "Pendulum",      url: "https://pendulumlife.com/",   widget: "sierra", us: true, candidate: true }, // probiotics DTC, Shopify Plus, $1.4M/mo est. (Storeleads)
  { key: "sierra-bodi",        vendor: "Sierra", store: "BODi",         url: "https://www.bodi.com/",       widget: "sierra", us: true, candidate: true }, // fitness/wellness DTC (Beachbody), Shopify Plus, $4.4M/mo est. (Storeleads)
  { key: "ada-goodfood",      vendor: "Ada",    store: "Goodfood",      url: "https://www.makegoodfood.ca/",    widget: "ada", locale: "en-CA" },
  // Wider Ada target — NEW retail storefronts sourced + widget-verified 2026-07-05 (real
  // static.ada.support embed + data-handle on the public homepage; consumer brands, public chat).
  { key: "ada-sodastream-uk", wall: true, vendor: "Ada",    store: "SodaStream UK",   url: "https://sodastream.co.uk/",     widget: "ada", locale: "en-GB" },  // walled 2026-07-27: 40 AI turns / 17 convs, ZERO reply content, 0 valid
  { key: "ada-moroccanoil", wall: true,   vendor: "Ada",    store: "Moroccanoil",     url: "https://www.moroccanoil.com/",  widget: "ada", us: true }, // data-handle moroccanoil | walled 2026-07-27: 123 AI turns / 13 convs, ZERO reply content, 0 valid
  { key: "ada-peets",         vendor: "Ada",    store: "Peet's Coffee",   url: "https://www.peets.com/",        widget: "ada", us: true }, // data-handle peetscoffee
  { key: "ada-alen",          vendor: "Ada",    store: "Alen",            url: "https://www.alen.com/",         widget: "ada", us: true }, // data-handle alen (air purifiers — considered purchase)
  { key: "ada-americantall",  vendor: "Ada",    store: "American Tall",   url: "https://www.americantall.com/", widget: "ada", us: true }, // data-handle americantall-gen (sizing → shopping)
  { key: "ada-trx",           vendor: "Ada",    store: "TRX Training",    url: "https://www.trxtraining.com/",  widget: "ada", us: true }, // data-handle trx-gr
  { key: "ada-uaudio", wall: true,        vendor: "Ada",    store: "Universal Audio", url: "https://www.uaudio.com/",       widget: "ada", us: true }, // data-handle universalaudio | walled 2026-07-27: 63 AI turns / 11 convs, ZERO reply content, 0 valid
  // Sourced 2026-07-16 via the StoreLeads API (f:tech=Ada, f:p=shopify, f:ds=Active — 202
  // total). Live-verified (window.adaEmbed present under STEALTH): Peloton, SodaStream,
  // Loop Earplugs, Knix. yeti.com/au also matched this StoreLeads query but live-checks
  // during this campaign confirmed it's actually Klaviyo now (see ada-yeti, registered
  // earlier) — StoreLeads' tech detection can be stale; always live-verify before trusting it.
  { key: "ada-peloton",  vendor: "Ada", store: "Peloton",       url: "https://www.onepeloton.com/", widget: "ada", us: true }, // fitness hardware DTC, Shopify Plus, $3.5B/mo est. (Storeleads)
  { key: "ada-sodastream", vendor: "Ada", store: "SodaStream",  url: "https://sodastream.com/",     widget: "ada", us: true }, // home appliances DTC, Shopify Plus, $703M/mo est. (Storeleads)
  { key: "ada-loop",     vendor: "Ada", store: "Loop Earplugs", url: "https://www.loopearplugs.com/", widget: "ada", us: false }, // earplugs DTC, Shopify Plus (Belgium HQ), $613M/mo est. (Storeleads)
  { key: "ada-knix",     vendor: "Ada", store: "Knix",          url: "https://knix.com/",           widget: "ada", us: true }, // apparel DTC, Shopify Plus, $276M/mo est. (Storeleads)
  { key: "repai-vibae",       vendor: "Rep AI", store: "VIBAe",         url: "https://vibae.com/",              widget: "repai" },           // initRep
  { key: "repai-safishing",   vendor: "Rep AI", store: "SA Fishing",    url: "https://www.safishing.com/",      widget: "repai" },
  { key: "repai-fass",        vendor: "Rep AI", store: "FASS Motorsports", url: "https://www.fassmotorsports.com/", widget: "repai" },
  // Rep AI — 22 storefronts sourced 2026-09-10 from hellorep.ai (case studies, homepage logo wall) and the
  // Shopify App Store reviews, then verified live one at a time: myrepai.com traffic + #repWebClientContainer +
  // window.repAppV2 on a cold visit. 18 other named customers failed that check (churned, script stub only, or
  // dead domain) and are not added. candidate until each one captures end to end.
  { key: "repai-isotunes", vendor: "Rep AI", store: "ISOtunes", url: "https://isotunes.com/", widget: "repai", candidate: true },
  { key: "repai-lashify", vendor: "Rep AI", store: "Lashify", url: "https://www.lashify.com/", widget: "repai", candidate: true },
  { key: "repai-capstonegames", vendor: "Rep AI", store: "Capstone Games", url: "https://capstone-games.com/", widget: "repai", candidate: true },
  { key: "repai-homespice", vendor: "Rep AI", store: "Homespice", url: "https://homespice.com/", widget: "repai", candidate: true },
  { key: "repai-couturecandy", vendor: "Rep AI", store: "Couture Candy", url: "https://www.couturecandy.com/", widget: "repai", candidate: true },
  { key: "repai-americanhomefurniture", wall: true, vendor: "Rep AI", store: "American Home Furniture", url: "https://americanhomefurniture.com/", widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid; Rep AI loads but never mounts
  { key: "repai-blingcartel", vendor: "Rep AI", store: "Bling Cartel", url: "https://www.blingcartel.com/", widget: "repai", candidate: true },
  { key: "repai-clothandpaper", wall: true, vendor: "Rep AI", store: "Cloth & Paper", url: "https://www.clothandpaper.com/", widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid; Rep AI no longer on the page
  { key: "repai-crownbees", vendor: "Rep AI", store: "Crown Bees", url: "https://crownbees.com/", widget: "repai", candidate: true },
  { key: "repai-mossballpets", vendor: "Rep AI", store: "Moss Ball Pets", url: "https://mossballpets.com/", widget: "repai", candidate: true },
  { key: "repai-underoutfit", vendor: "Rep AI", store: "Underoutfit", url: "https://www.underoutfit.com/", widget: "repai", candidate: true },
  { key: "repai-oozelife", vendor: "Rep AI", store: "Ooze", url: "https://www.oozelife.com/", widget: "repai", candidate: true },
  { key: "repai-mitoredlight", vendor: "Rep AI", store: "Mito Red Light", url: "https://mitoredlight.com/", widget: "repai", candidate: true },
  { key: "repai-neosabers", vendor: "Rep AI", store: "NeoSabers", url: "https://neosabers.com/", widget: "repai", candidate: true },
  { key: "repai-scentiment", vendor: "Rep AI", store: "Scentiment", url: "https://www.scentiment.com/", widget: "repai", candidate: true },
  { key: "repai-plunge", vendor: "Rep AI", store: "Plunge", url: "https://plunge.com/", widget: "repai", candidate: true },
  { key: "repai-venusetfleur", vendor: "Rep AI", store: "Venus et Fleur", url: "https://www.venusetfleur.com/", widget: "repai", candidate: true },
  { key: "repai-charliebcollection", wall: true, vendor: "Rep AI", store: "Charlie B Collection", url: "https://www.charliebcollection.com/", widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid; Rep AI no longer on the page
  { key: "repai-verticalspice", vendor: "Rep AI", store: "Vertical Spice", url: "https://verticalspice.com/", widget: "repai", candidate: true },
  { key: "repai-puursmile", wall: true, vendor: "Rep AI", store: "Puur Smile", url: "https://puursmile.com/", widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid; store now runs Richpanel
  { key: "repai-heavys", vendor: "Rep AI", store: "Heavys", url: "https://www.heavys.com/", widget: "repai", candidate: true },
  { key: "repai-vallon", vendor: "Rep AI", store: "Vallon", url: "https://www.vallon.com/", widget: "repai", candidate: true },
  // Sourced 2026-09-10 from Cortex (StoreLeads detects Rep AI on ~970 storefronts) and verified drivable
  // headless: the composer mounts after the interaction nudge + rep.open(). No message sent while verifying.
  { key: "repai-xmondohair", vendor: "Rep AI", store: "XMONDO Hair", url: "https://xmondohair.com/", widget: "repai", candidate: true },
  { key: "repai-bedthreads", vendor: "Rep AI", store: "Bed Threads", url: "https://bedthreads.com/", widget: "repai", candidate: true },
  { key: "repai-meatnbone", vendor: "Rep AI", store: "Meat N' Bone", url: "https://meatnbone.com/", widget: "repai", candidate: true },
  { key: "repai-cross", vendor: "Rep AI", store: "A.T. Cross", url: "https://cross.com/", widget: "repai", candidate: true },
  { key: "repai-smartypants", vendor: "Rep AI", store: "SmartyPants Vitamins", url: "https://smartypantsvitamins.com/", widget: "repai", candidate: true },
  { key: "repai-makesy", vendor: "Rep AI", store: "makesy", url: "https://makesy.com/", widget: "repai", candidate: true },
  { key: "repai-chalet", vendor: "Rep AI", store: "Chalet Nursery", url: "https://chaletnursery.com/", widget: "repai", candidate: true },
  { key: "repai-myfairmahjong", vendor: "Rep AI", store: "My Fair Mahjong", url: "https://myfairmahjong.com/", widget: "repai", candidate: true },
  { key: "repai-phenomelite", vendor: "Rep AI", store: "Phenom Elite Brand", url: "https://phenomelitebrand.com/", widget: "repai", candidate: true },
  { key: "repai-backontrack", vendor: "Rep AI", store: "Back on Track USA", url: "https://backontrackusa.com/", widget: "repai", candidate: true },
  { key: "repai-magnoliapearl", wall: true, vendor: "Rep AI", store: "Magnolia Pearl", url: "https://magnoliapearl.com/", widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid in 9 attempts; Rep AI loads but never mounts
  { key: "repai-theradome", vendor: "Rep AI", store: "Theradome", url: "https://theradome.com/", widget: "repai", candidate: true },
  { key: "repai-moddedzone", vendor: "Rep AI", store: "ModdedZone", url: "https://moddedzone.com/", widget: "repai", candidate: true },
  { key: "repai-peterthomasroth", vendor: "Rep AI", store: "Peter Thomas Roth", url: "https://www.peterthomasroth.com/", widget: "repai", candidate: true },
  { key: "repai-beastgrip", vendor: "Rep AI", store: "Beastgrip", url: "https://beastgrip.com/", widget: "repai", candidate: true },
  { key: "repai-industryofallnations", vendor: "Rep AI", store: "Industry of All Nations", url: "https://industryofallnations.com/", widget: "repai", candidate: true },
  { key: "repai-threewishes", vendor: "Rep AI", store: "3Wishes", url: "https://www.3wishes.com/", widget: "repai", candidate: true },
  { key: "repai-cateandchloe", vendor: "Rep AI", store: "Cate & Chloe", url: "https://cateandchloe.com/", widget: "repai", candidate: true },
  { key: "repai-batterytender", vendor: "Rep AI", store: "Battery Tender", url: "https://www.batterytender.com/", widget: "repai", candidate: true },
  { key: "repai-harlembling", vendor: "Rep AI", store: "Harlembling", url: "https://harlembling.com/", widget: "repai", candidate: true },
  { key: "repai-porchswing", vendor: "Rep AI", store: "The Porch Swing Company", url: "https://theporchswingcompany.com/", widget: "repai", candidate: true },
  { key: "repai-kingstonbrass", vendor: "Rep AI", store: "Kingston Brass", url: "https://www.kingstonbrass.com/", widget: "repai", candidate: true },
  { key: "repai-carryproof", vendor: "Rep AI", store: "PROOF", url: "https://carryproof.com/", widget: "repai", candidate: true },
  { key: "repai-lilitile", vendor: "Rep AI", store: "LiLi Tile", url: "https://lilitile.com/", widget: "repai", candidate: true },
  { key: "repai-wisephone", vendor: "Rep AI", store: "Wisephone by Techless", url: "https://wisephone.com/", widget: "repai", candidate: true },
  { key: "repai-renuebyscience", vendor: "Rep AI", store: "Renue By Science", url: "https://renuebyscience.com/", widget: "repai", candidate: true },
  { key: "repai-heartstonefarm", vendor: "Rep AI", store: "Heartstone Farm", url: "https://heartstonefarm.com/", widget: "repai", candidate: true },
  { key: "repai-stuga", vendor: "Rep AI", store: "Stuga", url: "https://stugastudio.com/", widget: "repai", candidate: true },
  { key: "repai-nationwidesafes", vendor: "Rep AI", store: "Nationwide Safes", url: "https://nationwidesafes.com/", widget: "repai", candidate: true },
  { key: "repai-roamluggage", vendor: "Rep AI", store: "ROAM Luggage", url: "https://www.roamluggage.com/", widget: "repai", candidate: true },
  { key: "repai-slipdoctors", wall: true, vendor: "Rep AI", store: "SlipDoctors", url: "https://slipdoctors.com/", widget: "repai", candidate: true }, // retired 2026-09-28: 0 valid; Rep AI no longer on the page
  { key: "repai-repprovisions", vendor: "Rep AI", store: "REP Provisions", url: "https://repprovisions.com/", widget: "repai", candidate: true },
  { key: "repai-cabanalife", vendor: "Rep AI", store: "Cabana Life", url: "https://www.cabanalife.com/", widget: "repai", candidate: true },
  { key: "repai-motherearth", vendor: "Rep AI", store: "Mother Earth Products", url: "https://motherearthproducts.com/", widget: "repai", candidate: true },

  // Decagon — enterprise AI support agent (added 2026-07-04). All 6 signature-verified live
  // (decagon.ai/loaders/<client>.js embed or #decagon-iframe / CSP allowlist in page source).
  { key: "decagon-oura",     vendor: "Decagon", store: "Oura",      url: "https://support.ouraring.com/",  widget: "decagon", us: true, candidate: true, modeUrl: { shopping: "https://ouraring.com/store/rings/oura-ring-5/silver" } }, // support desk on support.ouraring.com; SHOPPING agent lives on the store PDP (verified working 2026-07-14) — loader oura.js + #decagon-embed-container
  { key: "decagon-curology", wall: true, vendor: "Decagon", store: "Curology",  url: "https://curology.com/",          widget: "decagon", us: true, candidate: true }, // #decagon-iframe site-wide | walled 2026-07-27: 220 AI turns / 28 convs, ZERO reply content, 0 valid
  { key: "decagon-bilt", wall: true, ecommerce: false,     vendor: "Decagon", store: "Bilt",      url: "https://www.bilt.com/",           widget: "decagon", us: true, candidate: true }, // loader bilt.js embedded | walled 2026-07-27: 40 AI turns / 22 convs, ZERO reply content, 0 valid
  // MISATTRIBUTION, corrected 2026-07-28: quince.com does NOT serve Decagon. A Decagon tenant
  // loader exists (decagon.ai/loaders/quince.js = 200) and the page config still says
  // "Chat provider":"Decagon", but a live check found only Gladly on the network and
  // window.duet (Decagon's runtime) absent — the widget actually served is Gladly, which is
  // not a benchmarked vendor. `url:""` retires the row without deleting its history; the 22
  // captured files were never scored, so the board is unaffected.
  { key: "decagon-quince",   wall: true, vendor: "Decagon", store: "Quince",    url: "",         widget: "decagon", us: true, candidate: true, todo: "serves Gladly, not Decagon — do not re-enable without a live re-check" },
  { key: "decagon-substack", ecommerce: false, vendor: "Decagon", store: "Substack",  url: "https://substack.com/",           widget: "decagon", us: true, candidate: true }, // enable_decagon_chat:true
  { key: "decagon-hertz", ecommerce: false,    vendor: "Decagon", store: "Hertz",     url: "https://www.hertz.com/rentacar/misc/index.jsp?targetPage=contact_us.jsp", widget: "decagon", us: true, candidate: true }, // decagon.ai in CSP
  // Sourced 2026-07-15 via the StoreLeads API (f:tech=Decagon, f:p=shopify, f:ds=Active — 9
  // total, most non-ecommerce or Cloudflare-blocked in headless). Live-verified (decagon-iframe
  // mounts under STEALTH): Away, Open Farm. backbone.com and www.topps.com ALSO show
  // Decagon in StoreLeads' crawl data but return Cloudflare challenge pages to headless
  // Playwright (403 / "Attention Required") — not selector bugs, structurally unreachable
  // unattended; left unregistered rather than added as candidate:true walls.
  // Away: UNRESOLVED wall, do not re-attempt the same fixes below without new evidence.
  // Its Fin-style launcher lives INSIDE the decagon-iframe (fixed in open() — see the
  // scope.open code) and a standalone minimal Playwright script (open in-frame launcher ->
  // wait for composer -> fill -> Enter) gets a REAL Decagon reply in ~10s every time. But
  // the exact same open()/send() sequence run through run.js's real turn loop (quiesceTranscript
  // -> timeTurn -> readTranscript polling) times out with 0 growth on every turn, every theme,
  // both before AND after that fix (confirmed 0/20 across 2 themes x 2 runs). Root cause not
  // found — something specific to the polling/quiescence path on this store, not the
  // open/send mechanics themselves. Left `candidate: true`; needs fresh eyes, not another
  // repeat of the same open()/send() debugging loop.
  { key: "decagon-away",       vendor: "Decagon", store: "Away",       url: "https://www.awaytravel.com/", widget: "decagon", us: true, candidate: true }, // luggage DTC, Shopify Plus, $1.3B/mo est. (Storeleads)
  { key: "decagon-openfarm",   vendor: "Decagon", store: "Open Farm",  url: "https://openfarmpet.com/",    widget: "decagon", us: true, candidate: true }, // pet food DTC, Shopify Plus, $475M/mo est. (Storeleads) — also runs Kustomer; scope to #decagon-iframe only
  // Sourced 2026-07-16 via a second StoreLeads pass (all-platform, not just Shopify) — the
  // Shopify-only search kept surfacing the same 9 stores already tried. Confirmed live
  // (script present in page source under STEALTH): Little Spoon (baby-food subscription
  // DTC). Frame doesn't mount on cold load (same lazy-mount pattern as away/openfarm) —
  // registered candidate:true pending a real capture run to confirm the composer opens.
  { key: "decagon-littlespoon", wall: true, vendor: "Decagon", store: "Little Spoon", url: "https://www.littlespoon.com/", widget: "decagon", us: true, candidate: true }, // baby-food subscription DTC, $557M/mo est. (Storeleads) — tested 0/2 valid, empty replies; not chased further | walled 2026-07-27: 60 AI turns / 12 convs, ZERO reply content, 0 valid

  // Intercom (Fin AI Agent) — added 2026-07-09. All 6 signature-verified live via
  // widget.intercom.io / intercom-lightweight-app / api-iam.intercom.io in page source.
  // Fin is Intercom's default AI layer on top of the Messenger; whether it actually answers
  // cold is unconfirmed until the first capture (candidate:true), same standard as Decagon.
  { key: "intercom-avocado",    vendor: "Intercom", store: "Avocado Green Mattress", url: "https://www.avocadogreenmattress.com/", widget: "intercom", us: true, candidate: true, personas: ["AvoBot"] }, // app_id le9x6vbl + widget.intercom.io
  { key: "intercom-public", ecommerce: false, wall: true,     vendor: "Intercom", store: "Public.com",            url: "https://public.com/",                    widget: "intercom", us: true, candidate: true }, // widget.intercom.io on homepage
  { key: "intercom-kajabi", ecommerce: false,     vendor: "Intercom", store: "Kajabi",                url: "https://kajabi.com/",                    widget: "intercom", us: true, candidate: true }, // app_id gxun6ex4 + api-iam.intercom.io
  { key: "intercom-synthesia", ecommerce: false,  vendor: "Intercom", store: "Synthesia",             url: "https://help.synthesia.io/",             widget: "intercom", us: true, candidate: true }, // intercom-lightweight-app
  { key: "intercom-ninety", ecommerce: false, wall: true,     vendor: "Intercom", store: "Ninety",                url: "https://www.ninety.io/",                 widget: "intercom", us: true, candidate: true }, // app_id u6zkohf3 + widget.intercom.io
  { key: "intercom-tado", wall: true,       vendor: "Intercom", store: "tado°",                 url: "https://www.tado.com/",                  widget: "intercom", us: true, candidate: true }, // intercom-lightweight-app
  // E-commerce Intercom storefronts sourced 2026-07-14 (Intercom skews B2B; these are the rare
  // real merchants). Some run Intercom's "Fin for Ecommerce" Shopify app extension (dynamic —
  // may need a headed pass); capture will self-filter any that don't drive cold/headless.
  { key: "intercom-flaviar",       vendor: "Intercom", store: "Flaviar",         url: "https://flaviar.com/",           widget: "intercom", us: true, candidate: true, personas: ["Corky"] }, // Intercom( + intercomSettings; on Storeleads
  { key: "intercom-pureelectric", wall: true,  vendor: "Intercom", store: "Pure Electric",   url: "https://www.pureelectric.com/",  widget: "intercom", candidate: true },           // Fin-for-Ecommerce Shopify app extension
  // Solaris probe 2026-07-15 (tools/probe-fin2.mjs): NOT a driver bug — Fin here is a human
  // front door. T1 gets one canned reply, then "Give the team a way to reach you" + "Waiting
  // for a teammate" (out-of-hours human queue); T2 sends fine (visible in thread) but no AI
  // ever answers. Same family likely for Pure Electric/Goodbuy/Ritual (0-valid pattern).
  // Honest outcome = engaged-but-deflected; the balancer's strike system retires them.
  { key: "intercom-solarisjapan", wall: true,  vendor: "Intercom", store: "Solaris Japan",   url: "https://www.solarisjapan.com/",  widget: "intercom", candidate: true },           // same Fin-for-Ecommerce app extension
  { key: "intercom-goodbuygear", wall: true,   vendor: "Intercom", store: "Goodbuy Gear",    url: "https://www.goodbuygear.com/",   widget: "intercom", us: true, candidate: true }, // same Fin-for-Ecommerce app extension
  // Ninja Transfers probe 2026-07-15 (tools/probe-nt.mjs): the live chat is NEITHER Intercom
  // NOR Klaviyo — it's a proprietary printflyone.com/p/chat iframe (their in-house platform).
  // No standard driver applies; 0/10 under both. Needs a custom driver (backlog) — url kept
  // for reference, candidate so it never burns balancer budget.
  { key: "intercom-ninjatransfers",vendor: "Klaviyo", store: "Ninja Transfers", url: "",    widget: "klaviyo", us: true, candidate: true, todo: "custom printflyone chat driver" }, // live widget = printflyone iframe, not Intercom/Klaviyo
  // Sourced 2026-07-15 from a Store Leads "apps: intercom" export (Romain) — confirmed
  // Shopify Plus merchants, live-verified (window.Intercom + intercom-messenger-frame mount
  // under STEALTH), then confirmed VALID end-to-end with the runner (10/10 timed turns on
  // both modes for each). Gymshark was the ORIGINAL target store from this vendor's initial
  // brief. Ritual is a confirmed structural wall (0/20 timed turns, retested).
  { key: "intercom-gymshark", vendor: "Intercom", store: "Gymshark", url: "https://www.gymshark.com/", widget: "intercom", us: true, candidate: true }, // athleticwear DTC, $35M/mo est. sales (Storeleads)
  { key: "intercom-livingspaces", vendor: "Intercom", store: "Living Spaces", url: "https://www.livingspaces.com/", widget: "intercom", us: true, candidate: true }, // furniture retailer; engine probe 2026-09-04 saw Intercom and no competing answering endpoint
  { key: "intercom-littleformula", wall: true, vendor: "Intercom", store: "Little Formula", url: "https://littleformula.com/", widget: "intercom", us: true, candidate: true }, // named in the Fin Shopify app-store reviews as a Fin for Ecommerce merchant // retired 2026-09-28: 0 valid in 5 attempts; Intercom loads but no launcher
  { key: "intercom-easyplanteu", vendor: "Intercom", store: "easyplant (EU)", url: "https://easyplant.com/en-EU", widget: "intercom", us: false, locale: "en-EU", candidate: true }, // EU locale of easyplant; the .com locale posts messages that stay unanswered, so the EU install is tested separately rather than assumed identical
  { key: "intercom-ritual",   wall: true, vendor: "Intercom", store: "Ritual",   url: "https://ritual.com/",       widget: "intercom", us: true, candidate: true }, // supplements DTC — wall: 0/20 timed turns

  // ── Sourced 2026-07-28: 47 candidates researched, each VERIFIED BY LIVE DOM (widget host
  // script loaded AND the launcher/container actually mounted on a cold anonymous visit) —
  // not by marketing signature. A vendor case study alone was rejected: churn is heavy and
  // many "customers" run the vendor for email/tickets only, behind an incumbent chat widget.
  // Every row is e-commerce (sells physical goods). `candidate:true` = not yet proven
  // end-to-end by the runner, so it can't burn balancer budget until a capture confirms it.

  // Intercom Fin — all six confirmed: widget.intercom.io loaded + #intercom-frame mounted cold.
  { key: "intercom-cakesbody",   vendor: "Intercom", store: "CAKES body",      url: "https://cakesbody.com/",      widget: "intercom", us: true, candidate: true }, // + official Fin-for-Ecommerce Shopify extension
  { key: "intercom-nurosym",     vendor: "Intercom", store: "Nurosym",         url: "https://nurosym.com/",        widget: "intercom",          candidate: true }, // neuromodulation device, Fin Shopify-app reviewer
  { key: "intercom-premierfab",  vendor: "Intercom", store: "Premier Fabrics", url: "https://premierfabrics.com/", widget: "intercom", us: true, candidate: true }, // fabric retailer
  { key: "intercom-groupsumi",   vendor: "Intercom", store: "GroupSumi",       url: "https://groupsumi.be/en",     widget: "intercom",          candidate: true }, // BE electrical/plumbing, named Fin early adopter
  { key: "intercom-easyplant",   vendor: "Intercom", store: "easyplant",       url: "https://easyplant.com/",      widget: "intercom", us: true, candidate: true }, // loader injected client-side (no static script src)
  { key: "intercom-mpb",         vendor: "Intercom", store: "MPB",             url: "https://www.mpb.com/en-uk",   widget: "intercom",          candidate: true, todo: "default launcher HIDDEN — driver must click .intercom-trigger or call Intercom('show')" },

  // Decagon — footprint is genuinely narrow. `decagon.ai/loaders/<tenant>.js` 200-vs-404 is a
  // reliable vendor-side tenant fingerprint. The two consent-gated rows need a headed probe.
  { key: "decagon-backbone", wall: true,     vendor: "Decagon", store: "Backbone",         url: "https://help.backbone.com/hc/en-US", widget: "decagon", us: true, candidate: true }, // window.duet live (Decagon runtime); widget on help subdomain, same shape as decagon-oura // retired 2026-09-28: 0 valid in 21 attempts; storefront returns 403 to the capture browser
  { key: "decagon-topps", wall: true,        vendor: "Decagon", store: "Topps",            url: "https://www.topps.com/support",      widget: "decagon", us: true, candidate: true, todo: "DataGrail consent gate defers the loader — accept consent before send" }, // retired 2026-09-28: 0 valid in 21 attempts; storefront returns 403 to the capture browser
  { key: "decagon-rituals", wall: true,      vendor: "Decagon", store: "Rituals",          url: "https://www.rituals.com/en-nl/home", widget: "decagon",          candidate: true, todo: "OneTrust consent gate; use en-nl (en-us has no Decagon ref)" }, // retired 2026-09-28: 0 valid in 13 attempts; Decagon no longer on the page

  // Kodif — strongest yield of the sweep; all six load autopilot.kodif.io widget-script.
  { key: "kodif-whogivesacrap",  vendor: "Kodif", store: "Who Gives A Crap",   url: "https://whogivesacrap.org/",         widget: "kodif", candidate: true },
  { key: "kodif-neurogum",       vendor: "Kodif", store: "NeuroGum",           url: "https://neurogum.com/",              widget: "kodif", us: true, candidate: true, todo: "Gorgias widget also on page — target the Kodif launcher explicitly" },
  { key: "kodif-ivycityco",      vendor: "Kodif", store: "Ivy City Co",        url: "https://ivycityco.com/",             widget: "kodif", us: true, candidate: true, todo: "Gorgias also present — target Kodif launcher" },
  { key: "kodif-clearlyfilter",  vendor: "Kodif", store: "Clearly Filtered",   url: "https://www.clearlyfiltered.com/",   widget: "kodif", us: true, candidate: true }, // sole chat vendor on page
  { key: "kodif-justfood4dogs",  vendor: "Kodif", store: "JustFoodForDogs",    url: "https://www.justfoodfordogs.com/",   widget: "kodif", us: true, candidate: true }, // older chatwidget-new.kodif.io host

  // Siena — runs ON TOP of Gorgias/Zendesk/Gladly, so only 3 of 35 case-study brands expose a
  // Siena surface; the rest are incumbent widgets and were deliberately NOT added.
  { key: "siena-spanx",          vendor: "Siena", store: "Spanx",              url: "https://spanx.com/",                 widget: "siena", us: true, candidate: true }, // SIENA_LIVE_CHAT_PUBLIC_APP_KEY in store config

  // Envive — exposes a drivable window.spiffy API (openChat/toggleChat/openChatWithPrompt).
  { key: "envive-nanit",         vendor: "Envive", store: "Nanit",             url: "https://www.nanit.com/",             widget: "envive", us: true, candidate: true }, // baby monitors
  { key: "envive-carbahn",       vendor: "Envive", store: "CarBahn",           url: "https://carbahn.com/",               widget: "envive", us: true, candidate: true }, // BMW performance parts, sole conversational widget
  { key: "envive-clove",         vendor: "Envive", store: "Clove",             url: "https://goclove.com/",               widget: "envive", us: true, candidate: true, todo: "Gorgias also present — verify attribution headed. NB clove.co is a parked domain, do not use" },

  // DigitalGenius — heavy churn: only 6 of 24 case-study brands still load the widget.
  { key: "dg-airup",             vendor: "DigitalGenius", store: "air up",          url: "https://shop.air-up.com/gb/en",    widget: "dg", candidate: true }, // #dg-chat-widget-launcher mounted, 4 locales verified

  // Sierra — four storefront widgets; Sierra's launcher lives in a shadow root (driver handles it).
  { key: "sierra-minted",        vendor: "Sierra", store: "Minted",            url: "https://www.minted.com/",            widget: "sierra", us: true, candidate: true }, // loads lazily — absent from raw HTML, present in DOM
  { key: "sierra-lifeisgood",    vendor: "Sierra", store: "Life is Good",      url: "https://www.lifeisgood.com/",        widget: "sierra", us: true, candidate: true, todo: "site A/B-splits Sierra vs Kustomer (currently 100% Sierra) — re-verify if yields drop" },
  { key: "sierra-mockingbird",   vendor: "Sierra", store: "Mockingbird",       url: "https://www.hellomockingbird.com/",  widget: "sierra", us: true, candidate: true },
  { key: "sierra-faherty",       vendor: "Sierra", store: "Faherty Brand",     url: "https://www.fahertybrand.com/",      widget: "sierra", us: true, candidate: true },

  // Zendesk — `ekr.zdassets.com/compose/<key>` returns the real config and cleanly separates
  // modern messaging (AI-capable) from legacy Zopim and widget-off. That check killed 4 false
  // positives a signature-only scan would have accepted. Only messaging accounts added.
  { key: "zendesk-wildling",     vendor: "Zendesk", store: "Wildling Shoes",   url: "https://www.wildling.shoes/",        widget: "zendesk", candidate: true }, // widget titled "Foxbot" — bot front door; DE-language
  { key: "zendesk-snocks", wall: true,       vendor: "Zendesk", store: "SNOCKS",           url: "https://www.snocks.com/",            widget: "zendesk", candidate: true }, // DE-language messaging, independent account // retired 2026-09-28: 0 valid in 30 attempts; Zendesk script loads but no launcher (store now shows LiveChat)
  { key: "zendesk-junglueck",    vendor: "Zendesk", store: "Junglück",         url: "https://www.junglueck.de/",          widget: "zendesk", candidate: true }, // DE-language messaging, independent account

  // Klaviyo — Customer Hub is genuinely live on these (hub elements render), BUT the hub's CHAT
  // tab sits behind Shopify customer login ("Shopify customer is not logged in, no token set"),
  // so chat drivability is UNPROVEN. Kept as candidates + flagged: this is a structural
  // constraint on Klaviyo's chat surface, worth knowing before spending capture slots.
  { key: "klaviyo-respire",      vendor: "Klaviyo", store: "Respire",          url: "https://www.respire.co",             widget: "klaviyo", candidate: true, todo: "hub chat login-gated — confirm drivability before capture" },
  { key: "klaviyo-baublebar",    vendor: "Klaviyo", store: "BaubleBar",        url: "https://www.baublebar.com",          widget: "klaviyo", us: true, candidate: true, todo: "hub chat login-gated" },
  { key: "klaviyo-mathon",       vendor: "Klaviyo", store: "Mathon",           url: "https://www.mathon.fr",              widget: "klaviyo", candidate: true, todo: "hub chat login-gated; FR kitchenware" },
  // ── Auto-sourced 2026-08-18 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "ada-ohpolly", vendor: "Ada", store: "ohpolly", url: "https://www.ohpolly.com/", widget: "ada", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "kodif-getjoyfood", vendor: "Kodif", store: "getjoyfood", url: "https://getjoyfood.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "kodif-dollarshaveclu", vendor: "Kodif", store: "dollarshaveclu", url: "https://www.dollarshaveclub.com/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "kodif-milliondollarb", vendor: "Kodif", store: "milliondollarb", url: "https://www.milliondollarbaby.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "kodif-themattresssho", vendor: "Kodif", store: "themattresssho", url: "https://www.themattressshop.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "zendesk-joshv", vendor: "Zendesk", store: "joshv", url: "https://www.joshv.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "zendesk-pabo", vendor: "Zendesk", store: "pabo", url: "https://www.pabo.nl/", widget: "zendesk", candidate: true, todo: "also on page: Intercom — driver must target the Zendesk launcher" }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "zendesk-orei", vendor: "Zendesk", store: "orei", url: "https://www.orei.com/", widget: "zendesk", candidate: true, todo: "also on page: Ada — driver must target the Zendesk launcher" }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "zendesk-dreametech", vendor: "Zendesk", store: "dreametech", url: "https://www.dreametech.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "dg-airup", vendor: "DigitalGenius", store: "airup", url: "https://www.air-up.com/", widget: "dg", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "dg-dreamcloudslee", vendor: "DigitalGenius", store: "dreamcloudslee", url: "https://www.dreamcloudsleep.co.uk/", widget: "dg", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "dg-mammaly", vendor: "DigitalGenius", store: "mammaly", url: "https://mammaly.de/", widget: "dg", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "dg-kukoon", vendor: "DigitalGenius", store: "kukoon", url: "https://kukoon.co.uk/", widget: "dg", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "decagon-selectblinds", vendor: "Decagon", store: "selectblinds", url: "https://www.selectblinds.com/", widget: "decagon", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "decagon-blindsonline", vendor: "Decagon", store: "blindsonline", url: "https://www.blindsonline.com.au/", widget: "decagon", candidate: true }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  { key: "yuma-petlibro", vendor: "Yuma", store: "petlibro", url: "https://www.petlibro.com/", widget: "yuma", candidate: true, todo: "also on page: Gorgias, Ada — driver must target the Yuma launcher" }, // auto-sourced 2026-08-18: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-09-28 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "dg-representclo", vendor: "DigitalGenius", store: "representclo", url: "https://representclo.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-leesa", vendor: "Kodif", store: "leesa", url: "https://www.leesa.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-chillys", vendor: "Zendesk", store: "chillys", url: "https://www.chillys.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-motelrocks", vendor: "DigitalGenius", store: "motelrocks", url: "https://www.motelrocks.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-boggbag", vendor: "DigitalGenius", store: "boggbag", url: "https://boggbag.com/", widget: "dg", candidate: true, todo: "also on page: Gorgias — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-fairphone", vendor: "Zendesk", store: "fairphone", url: "https://www.fairphone.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-dimebeautyco", vendor: "DigitalGenius", store: "dimebeautyco", url: "https://dimebeautyco.com/", widget: "dg", candidate: true, todo: "also on page: Gorgias — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-nolahsleep", vendor: "Kodif", store: "nolahsleep", url: "https://www.nolahsleep.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-soylent", vendor: "Kodif", store: "soylent", url: "https://soylent.com/", widget: "kodif", candidate: true, todo: "also on page: Zendesk, Ada — driver must target the Kodif launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-honeybirdette", vendor: "Zendesk", store: "honeybirdette", url: "https://www.honeybirdette.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-knockaround", vendor: "Kodif", store: "knockaround", url: "https://knockaround.com/", widget: "kodif", candidate: true, todo: "also on page: Gorgias, Ada — driver must target the Kodif launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-rapha", vendor: "DigitalGenius", store: "rapha", url: "https://www.rapha.cc/", widget: "dg", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "repai-bluecorncandle", vendor: "Rep AI", store: "bluecorncandle", url: "https://www.bluecorncandles.com/", widget: "repai", candidate: true, todo: "also on page: Ada — driver must target the Rep AI launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-lakridsbybulow", vendor: "DigitalGenius", store: "lakridsbybulow", url: "https://lakridsbybulow.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-bearmattress", vendor: "Kodif", store: "bearmattress", url: "https://www.bearmattress.com/", widget: "kodif", candidate: true, todo: "also on page: Gorgias, Gladly — driver must target the Kodif launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.com/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-dearfoams", vendor: "Zendesk", store: "dearfoams", url: "https://www.dearfoams.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-wildearth", vendor: "Zendesk", store: "wildearth", url: "https://www.wildearth.com.au/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-regalobaby", vendor: "Zendesk", store: "regalobaby", url: "https://www.regalo-baby.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-09-28 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "kodif-birchliving", vendor: "Kodif", store: "birchliving", url: "https://birchliving.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-lovebonito", vendor: "Zendesk", store: "lovebonito", url: "https://www.lovebonito.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-magicmind", vendor: "Kodif", store: "magicmind", url: "https://magicmind.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-solostove", vendor: "DigitalGenius", store: "solostove", url: "https://www.solostove.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-ohsnap", vendor: "Kodif", store: "ohsnap", url: "https://ohsnap.com/", widget: "kodif", candidate: true, todo: "also on page: Intercom — driver must target the Kodif launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-whipshots", vendor: "Kodif", store: "whipshots", url: "https://whipshots.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-dtlr", vendor: "DigitalGenius", store: "dtlr", url: "https://www.dtlr.com/", widget: "dg", candidate: true, todo: "also on page: Gorgias — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-rvmattress", vendor: "Kodif", store: "rvmattress", url: "https://rvmattress.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-trialaser", vendor: "DigitalGenius", store: "trialaser", url: "https://www.trialaser.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-plankmattress", vendor: "Kodif", store: "plankmattress", url: "https://plankmattress.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "kodif-titanmattress", vendor: "Kodif", store: "titanmattress", url: "https://titanmattress.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "ada-weber", vendor: "Ada", store: "weber", url: "https://www.weber.com/", widget: "ada", candidate: true }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "zendesk-pixiogaming", vendor: "Zendesk", store: "pixiogaming", url: "https://pixiogaming.com/", widget: "zendesk", candidate: true, todo: "also on page: Ada — driver must target the Zendesk launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-adanola", vendor: "DigitalGenius", store: "adanola", url: "https://adanola.com/", widget: "dg", candidate: true, todo: "also on page: Ada — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  { key: "dg-cozey", vendor: "DigitalGenius", store: "cozey", url: "https://cozey.ca/", widget: "dg", candidate: true, todo: "also on page: Intercom, Gladly — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-09-28: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-09-29 by server/source-merchants.mjs on the capture machine (US). Each row was
  // verified in a real browser. The machine's own write was reverted by a require() load-check that
  // fails on Node 22.11 (fixed in the same PR), so these rows are restored from its log.
  { key: "ada-hushblankets", vendor: "Ada", store: "hushblankets", url: "https://hushblankets.com/", widget: "ada", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "kodif-brooklynbeddin", vendor: "Kodif", store: "brooklynbeddin", url: "https://brooklynbedding.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "ada-netflix", vendor: "Ada", store: "netflix", url: "https://netflix.shop/", widget: "ada", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "decagon-blinds2go", vendor: "Decagon", store: "blinds2go", url: "https://www.blinds-2go.co.uk/", widget: "decagon", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "dg-boden", vendor: "DigitalGenius", store: "boden", url: "https://boden.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "ada-purple", vendor: "Ada", store: "purple", url: "https://purple.com/", widget: "ada", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "zendesk-diptyqueparis", vendor: "Zendesk", store: "diptyqueparis", url: "https://diptyqueparis.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "ada-hulu", vendor: "Ada", store: "hulu", url: "https://shop.hulu.com/", widget: "ada", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "dg-paireyewear", vendor: "DigitalGenius", store: "paireyewear", url: "https://paireyewear.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "kodif-liquidiv", vendor: "Kodif", store: "liquidiv", url: "https://www.liquid-iv.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "zendesk-medicube", vendor: "Zendesk", store: "medicube", url: "https://medicube.us/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "dg-kotn", vendor: "DigitalGenius", store: "kotn", url: "https://kotn.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "kodif-skylar", vendor: "Kodif", store: "skylar", url: "https://skylar.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "zendesk-momcozy", vendor: "Zendesk", store: "momcozy", url: "https://momcozy.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "ada-newtonbaby", vendor: "Ada", store: "newtonbaby", url: "https://newtonbaby.com/", widget: "ada", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "zendesk-parfumsdemarly", vendor: "Zendesk", store: "parfumsdemarly", url: "https://parfums-de-marly.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "zendesk-puffco", vendor: "Zendesk", store: "puffco", url: "https://puffco.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "dg-shokz", vendor: "DigitalGenius", store: "shokz", url: "https://shokz.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "zendesk-quadlockcase", vendor: "Zendesk", store: "quadlockcase", url: "https://quadlockcase.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "dg-naturepedic", vendor: "DigitalGenius", store: "naturepedic", url: "https://www.naturepedic.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "dg-currentbody", vendor: "DigitalGenius", store: "currentbody", url: "https://www.currentbody.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "zendesk-rugsusa", vendor: "Zendesk", store: "rugsusa", url: "https://rugsusa.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  { key: "dg-thesoundofviny", vendor: "DigitalGenius", store: "thesoundofviny", url: "https://thesoundofvinyl.com/", widget: "dg", candidate: true }, // auto-sourced 2026-09-29 on the capture machine: host loaded + widget mounted on a cold visit
  { key: "zendesk-threebirdnest", vendor: "Zendesk", store: "threebirdnest", url: "https://threebirdnest.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-29 on the capture machine (submitted from the stores view): host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-09-30 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "zendesk-titan", vendor: "Zendesk", store: "titan", url: "https://titan.fitness/", widget: "zendesk", candidate: true }, // auto-sourced 2026-09-30: host loaded + widget mounted on a cold visit
  { key: "siena-thrivecausemet", vendor: "Siena", store: "thrivecausemet", url: "https://thrivecausemetics.com/", widget: "siena", candidate: true }, // auto-sourced 2026-09-30: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-08 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "kodif-whogivesacrap2", vendor: "Kodif", store: "whogivesacrap", url: "https://au.whogivesacrap.org/", widget: "kodif", candidate: true, todo: "also on page: Ada — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "ada-albanypark", vendor: "Ada", store: "albanypark", url: "https://albanypark.com/", widget: "ada", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest2", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.es/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest3", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.de/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "ada-ohpolly2", vendor: "Ada", store: "ohpolly", url: "https://ohpolly.ae/", widget: "ada", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-soylent2", vendor: "Kodif", store: "soylent", url: "https://soylent.ca/", widget: "kodif", candidate: true, todo: "also on page: Gorgias, Ada — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "zendesk-josephjoseph", vendor: "Zendesk", store: "josephjoseph", url: "https://josephjoseph.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "ada-boandtee", vendor: "Ada", store: "boandtee", url: "https://boandtee.com/", widget: "ada", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "decagon-help", vendor: "Decagon", store: "help", url: "https://help.misfitsmarket.com/", widget: "decagon", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  // Sourced 2026-12-01 (urlscan.io domain:decagon.ai + Decagon case studies), each confirmed in a cold
  // headed browser: request to decagon.ai, mounted Decagon iframe and window.duet. Newer tenants load
  // the generic decagon.ai/loaders/release/base/v1.js (eu.decagon.ai in Europe), so a 404 on
  // loaders/<slug>.js does not rule a store out. Skipped on purpose: mophie (same tenant as ZAGG,
  // QxPWsYo_shop_zagg), openfarmpet.ca (same tenant as decagon-openfarm).
  { key: "decagon-zagg",        vendor: "Decagon", store: "ZAGG",         url: "https://zagg.com/en-us",            widget: "decagon", us: true, candidate: true }, // #decagon-iframe decagon.ai/demo/QxPWsYo_shop_zagg
  { key: "decagon-smalls",      vendor: "Decagon", store: "Smalls",       url: "https://www.smalls.com/",           widget: "decagon", us: true, candidate: true }, // decagon.ai/demo/ICsvBY0_smalls
  { key: "decagon-plaud",       vendor: "Decagon", store: "Plaud",        url: "https://www.plaud.ai/",             widget: "decagon", us: true, candidate: true }, // decagon.ai/demo/WUcTBiZ_plaud; not on /pages/contact-us
  { key: "decagon-fi",          vendor: "Decagon", store: "Fi",           url: "https://fitracking.com/",           widget: "decagon", us: true, candidate: true }, // loaders/fi.js; iframe has no #decagon-iframe id; OneTrust consent first
  { key: "decagon-agency",      vendor: "Decagon", store: "Agency",       url: "https://agencyskin.com/",           widget: "decagon", us: true, candidate: true }, // loaders/agency.js; same setup as decagon-curology, which is walled (empty replies)
  { key: "decagon-thefeed",     vendor: "Decagon", store: "The Feed",     url: "https://thefeed.com/",              widget: "decagon", us: true, candidate: true }, // loaders/thefeed.js
  { key: "decagon-madisonreed", vendor: "Decagon", store: "Madison Reed", url: "https://www.madison-reed.com/help", widget: "decagon", us: true, candidate: true }, // widget on /help only; Gladly also loads there (hand-off desk), scope to the Decagon frame
  { key: "decagon-blinds2go-ie", vendor: "Decagon", store: "Blinds2Go Ireland", url: "https://www.blinds-2go.ie/",  widget: "decagon", locale: "en-IE", candidate: true }, // eu.decagon.ai/demo/rHmrD7p_blinds_2go; sibling of decagon-blinds2go (UK)
  { key: "kodif-primalharvest4", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.co.uk/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "zendesk-crewclothing", vendor: "Zendesk", store: "crewclothing", url: "https://crewclothing.co.uk/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest5", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.nl/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest6", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.fr/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "ada-yeti2", vendor: "Ada", store: "yeti", url: "https://au.yeti.com/", widget: "ada", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest7", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.it/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "zendesk-sweetnight", vendor: "Zendesk", store: "sweetnight", url: "https://www.sweetnight.com/", widget: "zendesk", candidate: true, todo: "also on page: Ada — driver must target the Zendesk launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "ada-ohpolly3", vendor: "Ada", store: "ohpolly", url: "https://us.ohpolly.com/", widget: "ada", candidate: true }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  { key: "kodif-primalharvest8", vendor: "Kodif", store: "primalharvest", url: "https://primalharvest.ch/", widget: "kodif", candidate: true, todo: "also on page: Gorgias — driver must target the Kodif launcher" }, // auto-sourced 2026-10-08: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-09 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "ada-invisalign", vendor: "Ada", store: "invisalign", url: "https://shop.invisalign.com/", widget: "ada", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "ada-wellbeloved", vendor: "Ada", store: "wellbeloved", url: "https://wellbeloved.com/", widget: "ada", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-lilyskitchen", vendor: "Zendesk", store: "lilyskitchen", url: "https://lilyskitchen.co.uk/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-marleyspoon", vendor: "Zendesk", store: "marleyspoon", url: "https://marleyspoon.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-dinnerly", vendor: "Zendesk", store: "dinnerly", url: "https://dinnerly.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-byrotation", vendor: "Zendesk", store: "byrotation", url: "https://byrotation.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-luluandgeorgia", vendor: "Zendesk", store: "luluandgeorgia", url: "https://luluandgeorgia.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "dg-arneclo", vendor: "DigitalGenius", store: "arneclo", url: "https://arneclo.com/", widget: "dg", candidate: true, todo: "also on page: Gorgias — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-brighton", vendor: "Zendesk", store: "brighton", url: "https://brighton.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "dg-montirex", vendor: "DigitalGenius", store: "montirex", url: "https://montirex.com/", widget: "dg", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-republicoftea", vendor: "Zendesk", store: "republicoftea", url: "https://republicoftea.com/", widget: "zendesk", candidate: true, todo: "also on page: Gorgias, Intercom — driver must target the Zendesk launcher" }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "dg-ancientandbrav", vendor: "DigitalGenius", store: "ancientandbrav", url: "https://ancientandbrave.earth/", widget: "dg", candidate: true, todo: "also on page: Gorgias — driver must target the DigitalGenius launcher" }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  { key: "zendesk-truevalue", vendor: "Zendesk", store: "truevalue", url: "https://www.truevalue.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-09: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-13 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "zendesk-petloverscentr", vendor: "Zendesk", store: "petloverscentr", url: "https://www.petloverscentre.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-13: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-16 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "repai-barnowl", vendor: "Rep AI", store: "barnowl", url: "https://barnowl.tech/", widget: "repai", candidate: true, todo: "also on page: Gorgias — driver must target the Rep AI launcher" }, // auto-sourced 2026-10-16 from https://apps.shopify.com/rep-ai-sales-associate/reviews?page=3: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-17 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "zendesk-theathletesfoo", vendor: "Zendesk", store: "theathletesfoo", url: "https://www.theathletesfoot.com.au/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-17 from https://www.casestudies.com/company/zendesk-messaging/case-study/accent-group-zendesk-customer-focused-care-across-13-brands: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-21 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "zendesk-propelsleep", vendor: "Zendesk", store: "propelsleep", url: "https://propelsleep.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-21: host loaded + widget mounted on a cold visit
  { key: "zendesk-truckingmattre", vendor: "Zendesk", store: "truckingmattre", url: "https://truckingmattress.com/", widget: "zendesk", candidate: true }, // auto-sourced 2026-10-21: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-10-29 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "repai-kleemorganics", vendor: "Rep AI", store: "kleemorganics", url: "https://kleemorganics.com/", widget: "repai", candidate: true, todo: "also on page: Ada — driver must target the Rep AI launcher" }, // auto-sourced 2026-10-29 from https://www.beanstalkevents.com/partners/rep-ai: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-11-10 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "kodif-helixsleep", vendor: "Kodif", store: "helixsleep", url: "https://helixsleep.com/", widget: "kodif", candidate: true }, // auto-sourced 2026-11-10: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-12-15 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "repai-bodyalign", vendor: "Rep AI", store: "bodyalign", url: "https://bodyalign.com/", widget: "repai", candidate: true, todo: "also on page: Gorgias — driver must target the Rep AI launcher" }, // auto-sourced 2026-12-15 from https://www.hellorep.ai/case-studies/body-align-a-41-aov-increase-and-16x-roi: host loaded + widget mounted on a cold visit
  { key: "repai-books2door", vendor: "Rep AI", store: "books2door", url: "https://books2door.com/", widget: "repai", candidate: true, todo: "also on page: Ada — driver must target the Rep AI launcher" }, // auto-sourced 2026-12-15 from https://www.hellorep.ai/channel/instagram: host loaded + widget mounted on a cold visit
  // ── Auto-sourced 2026-12-23 by server/source-merchants.mjs. Each row was verified in a
  // real browser: the vendor's widget host loaded AND a launcher/container mounted on a cold
  // anonymous visit. candidate:true until a capture proves it drivable end-to-end.
  { key: "repai-vitalsleep", vendor: "Rep AI", store: "vitalsleep", url: "https://www.vitalsleep.com/", widget: "repai", candidate: true, todo: "also on page: Ada — driver must target the Rep AI launcher" }, // auto-sourced 2026-12-23: host loaded + widget mounted on a cold visit
];

// Find a frame by element id / title / name / url. `match` may be a string
// (substring) OR a RegExp (e.g. Klaviyo's /klaviyo|chat|assistant/i) — using
// .includes() on a regex throws, so route through this predicate.
export async function findFrame(page, match, pick = "first") {
  const hit = (s) => match instanceof RegExp ? match.test(s || "") : (s || "").includes(match);
  const found = [];
  for (const f of page.frames()) {
    let ok = hit(f.name()) || hit(f.url());
    if (!ok) {
      try {
        const el = await f.frameElement();
        const id = (await el.getAttribute("id")) || "";
        const title = (await el.getAttribute("title")) || "";
        ok = hit(id) || hit(title);
      } catch {}
    }
    if (ok) { if (pick !== "richest") return f; found.push(f); }
  }
  if (found.length <= 1) return found[0] || null;
  // "richest": the frame with a composer wins; ties broken by the amount of visible text.
  let best = null, bestScore = -1;
  for (const f of found) {
    const score = await f.evaluate(() => (document.querySelector('textarea,[contenteditable="true"]') ? 1e7 : 0) + (document.body ? (document.body.innerText || "").length : 0)).catch(() => -1);
    if (score > bestScore) { best = f; bestScore = score; }
  }
  return best;
}

// Read the current transcript (frame | shadow-by-text | shadow-by-id).
export async function readTranscript(page, scope) {
  if (scope.kind === "frame") {
    const f = await findFrame(page, scope.match, scope.pick);
    if (!f) return { len: 0, text: "" };
    try {
      const result = await f.evaluate(({ transcriptSelector, includeLinks, omitSelector, generatingSelector, unavailablePattern }) => {
        const root = transcriptSelector ? document.querySelector(transcriptSelector) : document.body;
        if (!root) {
          // The native widget replaces the entire conversation with this notice
          // when session/bootstrap access fails. Treat it as transport metadata,
          // never assistant prose. A matching message INSIDE a transcript is still
          // ordinary transcript content and must not trigger this condition.
          const body = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
          return { text: "", generating: false, unavailable: !!unavailablePattern && new RegExp(unavailablePattern).test(body) };
        }
        let text = root.innerText || "";
        if (includeLinks || omitSelector) {
          // Walk the rendered DOM in place: removing chrome by string value can
          // erase identical answer prose, and replacing a link label can attach
          // its URL to an earlier customer message containing the same words.
          const readNode = (node, whiteSpace = "normal") => {
            if (node.nodeType === Node.TEXT_NODE) {
              const value = node.textContent || "";
              return /^(pre|pre-wrap|break-spaces)$/.test(whiteSpace) ? value
                : whiteSpace === "pre-line" ? value.replace(/[^\S\n]+/g, " ")
                  : value.replace(/\s+/g, " ");
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return "";
            if (/^(STYLE|SCRIPT|NOSCRIPT|SVG)$/.test(node.tagName)
              || node.getAttribute("aria-hidden") === "true"
              || (omitSelector && node.matches(omitSelector))) return "";
            const style = getComputedStyle(node);
            if (style.display === "none" || /^(hidden|collapse)$/.test(style.visibility)) return "";
            if (node.tagName === "BR") return "\n";
            let value = [...node.childNodes].map(child => readNode(child, style.whiteSpace)).join("");
            if (includeLinks && node.tagName === "A" && /^https?:\/\//i.test(node.href)
              && value.trim() && !value.includes(node.href)) value += " (" + node.href + ")";
            const block = /^(block|flex|grid|table|table-row|list-item|flow-root)$/.test(style.display);
            return block ? "\n" + value + "\n" : value;
          };
          text = readNode(root).split("\n").map(line => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
        }
        return { text, generating: !!generatingSelector && !!root.querySelector(generatingSelector), unavailable: false };
      }, {
        transcriptSelector: scope.transcriptSelector || null,
        includeLinks: !!scope.includeLinks, omitSelector: scope.omitSelector || null,
        generatingSelector: scope.generatingSelector || null,
        unavailablePattern: scope.unavailablePattern || null,
      });
      return { len: result.text.length, text: result.text,
        ...(scope.generatingSelector ? { generating: result.generating } : {}),
        ...(scope.unavailablePattern ? { unavailable: result.unavailable } : {}),
      };
    }
    catch { return { len: 0, text: "" }; }
  }
  if (scope.kind === "shadowId") {
    try {
      // Deep-walk the OPEN shadow tree under the host, gathering innerText from leaf
      // elements only, skipping <style>/<script> (the old first-<div> read leaked CSS).
      const text = await page.evaluate(({ sel, visual }) => {
        const host = document.querySelector(sel) || document.getElementsByTagName(sel)[0];
        const root = host && (host.shadowRoot || (typeof window.__repRoot === "function" ? window.__repRoot(host) : null)) || host;
        if (!root) return "";
        let out = ""; const items = [];
        const walk = (n) => {
          if (!n) return;
          if (n.nodeType === 1) { const tag = n.tagName; if (tag === "STYLE" || tag === "SCRIPT" || tag === "NOSCRIPT") return; { const sr = n.shadowRoot || (n.nodeType === 1 && typeof window.__repRoot === "function" ? window.__repRoot(n) : null); if (sr) walk(sr); } }
          if (n.nodeType === 1 && !(n.shadowRoot || (typeof window.__repRoot === "function" && window.__repRoot(n))) && n.childElementCount === 0) { const t = (n.innerText || n.textContent || "").trim(); if (t) { if (visual) { const r = n.getBoundingClientRect(); const shown = r.width > 1 && r.height > 1 && (!n.checkVisibility || n.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })); if (shown) items.push({ t, y: r.top, x: r.left, i: items.length }); } else out += t + "\n"; } return; }
          for (const k of (n.childNodes || [])) walk(k);
        };
        walk(root);
        // order:"visual" (opt-in per widget) — read top-to-bottom as the shopper SEES it. Rep AI stacks
        // its thread in flex column-reverse containers, so DOM order is newest-first: answer lines,
        // then OUR question, then the greeting. The runner keeps only text after the echoed
        // question, which erased every answer and left turns that never closed (substance stuck at
        // 73 chars on satya while a complete reply sat in the DOM). 1px nodes are screen-reader-only
        // announcements (an aria-live "New message: …" duplicate parked off-screen) and are dropped.
        if (visual) { items.sort((a, b) => (a.y - b.y) || (a.x - b.x) || (a.i - b.i)); out = items.map((o) => o.t).join("\n") + (items.length ? "\n" : ""); }
        return out;
      }, { sel: scope.sel, visual: scope.order === "visual" });
      return { len: text.length, text };
    } catch { return { len: 0, text: "" }; }
  }
  if (scope.kind === "dom") {
    try { const text = await page.evaluate((sel) => { const e = document.querySelector(sel); return e ? (e.innerText || "") : ""; }, scope.sel);
      return { len: text.length, text }; } catch { return { len: 0, text: "" }; }
  }
  // shadow DOM (Sierra): find the root that CONTAINS the composer (scope.match is the
  // composer selector). The old code matched textContent against the aria-label "Add new
  // message" — an attribute, never in textContent → always 0.
  try {
    const text = await page.evaluate((composerSel) => {
      const root = (window.__sierraRoot && window.__sierraRoot(composerSel)) || null;
      return root ? (root.innerText || root.textContent || "") : "";
    }, scope.match);
    return { len: text.length, text };
  } catch { return { len: 0, text: "" }; }
}

// Best-effort extraction of the latest assistant bubble. This is deliberately narrower than
// readTranscript(): timing and handover detection still use the full transcript, but report
// snippets should not include Yuma quick replies, footers, or old user echoes from body.innerText.
export async function readLatestAssistantReply(page, scope) {
  if (scope.kind !== "frame") return "";
  const f = await findFrame(page, scope.match);
  if (!f) return "";
  try {
    return await f.evaluate(() => {
      const roots = [
        ...document.querySelectorAll('[aria-label="Chat messages"], .messages__list'),
      ];
      for (const root of roots) {
        const rows = [...root.querySelectorAll(".message")];
        for (const row of rows.reverse()) {
          if (row.classList.contains("message--user")) continue;
          const parts = [...row.querySelectorAll(".message__text")]
            .map((el) => (el.innerText || el.textContent || "").trim())
            .filter(Boolean);
          const text = (parts.join("\n") || "").trim();
          if (text) return text;
        }
      }
      return "";
    });
  } catch {
    return "";
  }
}
