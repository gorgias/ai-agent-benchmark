// reply-clean.js — isolate an AI's conversational answer from the raw widget DOM tail.
//
// Captured `replyTail` is a scrape of the last chunk of the chat widget's DOM. For
// rich widgets (notably Envive's "Ask Maggie" / Supergoop AI) it is contaminated with
// UI chrome ("Ask Maggie", "Give us feedback"), suggested-reply CHIPS ("Show me best
// sellers", "How does it feel on the skin?") and product-card fragments ("$28", "From",
// "4.7", "(4639)"). None of that is the assistant's prose.
//
// This matters in two places:
//   • DISPLAY  — the report was showing the tail verbatim, which for these widgets is
//                pure chip garbage even when the real answer was fine.
//   • JUDGING  — the blind judge saw the chips and could mis-credit them as discovery
//                questions / rich elements. Price/link/review SIGNALS are detected
//                separately (convoSignals), so stripping the prose here loses no signal.
//
// The function is conservative: it strips lines that match known chrome, bare
// price/rating/count fragments, and SHORT call-to-action chips — and keeps everything
// that reads like a real sentence (the answer). Used by gen.js (display), eval-pack.js
// (judge input) and turn-quality.js (per-turn coverage).

const CHROME = /^(ask maggie|give us feedback|shop with ai|customer care team|welcome to .*\bai\b|.+!\s*ai$|verified buyer|privacy|cancel|close|ai agent powered by.*|powered by.*|message from [^:]+:|thumbs up|thumbs down|copy|helpful\??|was this helpful\??|your feedback has been submitted!?|select all that apply.*|this is (irrelevant|inaccurate|harmful.*)|something else|dismiss|submit)$/i;

// A short line that opens with one of these reads as a suggested-reply chip, not prose.
const CHIP_OPENER = /^(show me\b|explore\b|browse\b|see\b|view\b|shop\b|looking for\b|i need\b|i'?m looking\b|do you have\b|what'?s\b|what if\b|what other\b|what makes\b|how do i\b|how does\b|why is\b|why should\b|can i\b|tell me\b|find\b|help me\b|get\b|start\b)/i;

// Messaging-widget chrome observed across vendors (Meta/Grove, DigitalGenius, Rufus…):
// delivery status, relative timestamps, composer placeholder, escalation buttons,
// widget headers, powered-by lines, bare clocks/locales.
const MSG_CHROME = /^(sent|delivered|seen|read|typing…?|just now|((not )?seen( yet)?|sent|delivered|read)?\s*[·•]?\s*(just now|\d+\s?[smhd]( ago)?)|the team can also help|cookie consent|type a message\.?|send us a message|talk to a human|chat with (a |an )?(human|agent)|speak to (a |an )?(human|agent)|new messages?|start over|end chat|restart|routed to (a )?human( agent)?|(for you|orders|chat|profile)(\s+(for you|orders|chat|profile))+)$/i;

function isNoiseLine(line, names) {
  const l = line.trim();
  if (!l) return true;
  if (CHROME.test(l)) return true;
  if (MSG_CHROME.test(l)) return true;
  if (/^\$\s?\d[\d.,]*$/.test(l)) return true;              // bare price  "$28"
  if (/^from\s*\$?\d/i.test(l) || /^from$/i.test(l)) return true; // "From" / "From $28"
  if (/^\(\d[\d,]*\)$/.test(l)) return true;                // review count "(4639)"
  if (/^\d(\.\d)?$/.test(l)) return true;                   // bare rating "4.7"
  if (/^\d+\s+products?$/i.test(l)) return true;            // "4 products"
  if (/^[★☆]+$/.test(l)) return true;                       // star glyphs
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(l)) return true;      // bare clock "00:14"
  if (/^\d{1,2}:\d{2}\s*(am|pm)$/i.test(l)) return true;    // bare clock "06:53 pm" (Kodif)
  if (/^\d+\s?(second|minute|hour|day)s?( ago)?$/i.test(l)) return true; // "14 seconds" / "2 minutes ago"
  // Kodif's rotating progress lines — frozen stall indicators, never prose
  if (/^(agent is thinking|getting the context|cooking up something( good)?|(got it\.?\s*)?popping the hood|crunching the numbers|connecting the dots|crafting a response( for you)?|putting the pieces together)[.…]*$/i.test(l)) return true;
  // Kodif's DOM role labels (raw node leaks alongside the rendered message)
  if (/^(user )?response:$/i.test(l)) return true;
  if (/^[•·▪◦‣*–—-]{1,3}$/.test(l)) return true;            // bare bullet/dash glyph line
  // generic bot sender labels leaking as bare lines ("AI Agent", "Virtual Assistant")
  if (/^(ai agent|ai assistant|virtual (assistant|agent)|chat assistant|assistant|agent|support bot)$/i.test(l)) return true;
  // Title-case sender label ending in Bot/AI Agent ("Gymshark Bot", "Tess AI Agent") —
  // case-SENSITIVE capital so prose like "I am a bot" is never eaten (Intercom audit 2026-07-15)
  if (/^[A-Z][\w!'’&.\- ]{0,26}\s(Bot|AI Agent|AI Assistant)$/.test(l)) return true;
  // Intercom sender+receipt line ("AvoBot • AI Agent • Just now") + composer/upload hints +
  // transcript-consent notice (Intercom audit 2026-07-15)
  if (/^.{1,30}\s[·•]\s*AI( Agent| Assistant)?(\s*[·•]\s*(just now|\d+\s?[smhd]( ago)?))?$/i.test(l)) return true;
  // Dixa Messenger (pilot 2026-12-01): source/feedback footer under each answer, French/German
  // relative timestamps, the queue line shown before the AI agent joins, and the system line
  // announcing the AI agent ("AI.Assistant.Anna a rejoint la conversation", "Gavi (Naked's
  // Chatbot) has joined the conversation"). A join line naming a PERSON is kept, so the
  // handover classifier, which reads this cleaned text, still sees a human taking over.
  if (/^(related sources|👍\s*(it helped!?)?|👎\s*(it did not help)?|it helped!?|it did not help)$/i.test(l)) return true;
  if (/^(à l['’]instant|il y a \d+\s?(s|sec|min|mn|h)|gerade eben|vor \d+\s?(sek(unden)?|min(uten)?|std|stunden?))$/i.test(l)) return true;
  // English form of the same queue line (FFS Beauty, 2026-12-10). Safe for other widgets: a human
  // queue is read from the RAW reply by classify.js statusTransfer before this cleaned text is used.
  if (/^(en attente d['’]un agent|warten auf (einen )?(agent|mitarbeiter)(in)?|warten auf den beitritt eines agenten|waiting for an agent to join)$/i.test(l)) return true;
  if (/^(jetzt|less than a minute ago|vor weniger als einer minute|il y a moins d['’]une minute)$/i.test(l)) return true;
  if (/^.{0,40}\b(ai|ia|ki|chat ?bot|bot|assistant|assistante|assistentin)\b.{0,40}\s(a rejoint la conversation|has joined the conversation|ist dem (chat|gespräch) beigetreten)$/i.test(l)) return true;
  if (/^drop files( or images)? here$/i.test(l)) return true;
  if (/^they'?ll be added to your conversation\.?$/i.test(l)) return true;
  if (/^by continuing with this chat.{0,300}$/i.test(l)) return true;
  if (/^avoid sharing (sensitive|personal) (information|data)\.?$/i.test(l)) return true;
  if (/^we'?ll save this chat.{0,160}$/i.test(l)) return true;
  if (/^[a-z]{1,2}$/i.test(l)) return true;                 // bare locale/letter line "en" / "E"
  if (/^.{1,32}\ssays:$/i.test(l)) return true;             // sender label "Grove Guide Team says:"
  if (/^.{1,30}\schat$/i.test(l)) return true;              // widget header "Bloom & Wild Chat"
  if (/^(⚡\s*)?(powered\s)?by\s[\w .&'’-]{2,30}$/i.test(l)) return true; // "⚡ by DigitalGenius"
  // the widget's own bot/store/persona name as a bare label line ("Willow", "Grove Guide Team")
  if (names && names.some((n) => n && l.toLowerCase() === String(n).toLowerCase())) return true;
  // short suggested-reply chip: brief, and either a CTA opener or a brief trailing question
  if (l.length <= 48 && (CHIP_OPENER.test(l) || (l.endsWith("?") && l.length <= 44))) return true;
  return false;
}

// CAPTURED STYLESHEET TEXT (2026-12-10 audit). A shadow root has no innerText, so the shared
// shadow-DOM reader falls back to textContent, and textContent includes the text of every <style>
// element in the root. The stylesheet lands glued to the answer:
//   "…the email address used to place the order?@keyframes shop-cart-spin{to{transform:rotate(360deg)}}
//    .shop-cart-spinner{display:inline-block;…}*::-webkit-scrollbar{…}@media (…){…}[part~="x"] label{…}"
// ~95% of sierra-melin's December AI turns, plus sierra-olukai, sierra-faherty, sierra-thirdlove and
// (beheaded, from the 500-char replyTail) envive-bandolier. Both the judge and the displayed
// transcript were reading it as part of the reply.
//
// stripCapturedCss removes RULES, not keywords: a span goes only if it parses as
// `selector { declarations }` (or an at-rule with nested rules) — a brace-balanced body in which
// every item is a `property: value` declaration or a nested rule, behind a prelude that tokenises
// as a selector list (classes, ids, attributes, pseudo-classes, *, real HTML/SVG tag names) or a
// known at-rule. Prose is never a candidate on its vocabulary alone: "{name: John}" has no
// selector, "the button {…}" is not adjacent to another rule. Rules are removed in runs; a lone
// rule whose selector is only tag names is left alone. The widget, vendor and store are not inputs.
const CSS_AT = /^@(?:-webkit-|-moz-|-o-)?(?:keyframes|media|supports|font-face|layer|container|property|import|charset|namespace|page)\b/;
const CSS_TAGS = new Set(("a abbr address article aside audio b bdi bdo blockquote body button canvas caption cite code col colgroup " +
  "dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html i iframe img " +
  "input ins kbd label legend li main mark menu meter nav object ol optgroup option output p picture pre progress q s samp section select " +
  "slot small source span strong sub summary sup table tbody td template textarea tfoot th thead time tr u ul var video " +
  "svg g path circle rect line polygon polyline ellipse use defs symbol text tspan stop").split(" "));
const CSS_DECL = /^(?:--[\w-]+|-?[a-z][a-z-]{1,40})\s*:[^{}]{0,6000}$/;   // long values exist: transition: … linear(0 0%, …)
// what the capture cap ("…") can leave at the very end: a property name or a selector cut short
const CSS_DECL_CUT = /^(?:(?:--[\w-]*|-?[a-z][a-z-]{0,40})…?|[@.#*:\[&][^{}?!]{0,300}…)$/;
const CSS_AT_CUT = /\s*@(?:-webkit-|-moz-|-o-)?(?:keyframes|media|supports|font-face|layer|container|property)\b[^{}?!\n]{0,200}…\s*$/;
const CSS_COMPOUND = /^([a-zA-Z][\w-]*|\*|&)?((?:\.(?:\\.|[\w-])+|#(?:\\.|[\w-])+|\[x\]|::?[\w-]+(?:\(x\))?)*)$/;
const CSS_STOP = /[{};?!…\n’‘“”—–•]/;     // a selector never crosses these — prose and other rules do

// index just past the "}" matching the "{" at `open`, or -1 when the text ends first
function cssBlockEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length && i < open + 20000; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}
// a selector list or at-rule prelude. `nested`: inside @keyframes/@media (from, to, 50%).
function isCssPrelude(raw, nested = false) {
  const p = raw.trim();
  if (!p || p.length > 300) return false;
  if (CSS_AT.test(p)) return true;
  let flat = p;
  for (let k = 0; k < 3; k++) flat = flat.replace(/\[[^\[\]]{0,120}\]/g, "[x]").replace(/\([^()]{0,120}\)/g, "(x)");
  const parts = flat.split(/[\s>+~,]+/).filter(Boolean);
  if (!parts.length) return false;
  return parts.every((part) => {
    if (nested && /^(from|to|\d+(\.\d+)?%)$/.test(part)) return true;
    const m = CSS_COMPOUND.exec(part);
    if (!m || (!m[1] && !m[2])) return false;
    return !m[1] || m[1] === "*" || m[1] === "&" || m[1].includes("-") || CSS_TAGS.has(m[1].toLowerCase());
  });
}
// a selector list the capture cap cut short: complete selectors, then at most one unfinished one
// (":host([data-x]) div.z-embed,:host([data-fa", "*::-webkit-scrollbar-thumb:")
function isCutPrelude(raw) {
  const p = raw.trim();
  if (isCssPrelude(p) || isCssPrelude(p.replace(/[:.\[#(]+$/, ""))) return true;
  const m = /^([^]*[\s,>+~])([^\s,>+~]*)$/.exec(p);
  return !!m && isCssPrelude(m[1].replace(/[\s,>+~]+$/, "")) && /^[.#*:\[&]/.test(m[2]);
}
// A declaration block: every item is `prop: value` or a nested rule. `partial` tolerates a body cut
// off by the capture cap (the last item may be incomplete), as long as something before it parsed.
function isCssBody(body, partial = false) {
  let i = 0, items = 0;
  while (i < body.length) {
    while (i < body.length && /[\s;]/.test(body[i])) i++;
    if (i >= body.length) break;
    let j = i, paren = 0;
    for (; j < body.length; j++) {
      const c = body[j];
      if (c === "(") paren++;
      else if (c === ")") paren = Math.max(0, paren - 1);
      else if (c === "{" || c === "}" || (c === ";" && paren === 0)) break;
    }
    const chunk = body.slice(i, j).trim();
    if (body[j] === "}") return false;
    if (body[j] === "{") {
      if (!isCssPrelude(chunk, true)) return false;
      const end = cssBlockEnd(body, j);
      if (end < 0) return partial && isCssBody(body.slice(j + 1), true);
      if (!isCssBody(body.slice(j + 1, end - 1))) return false;
      items++; i = end; continue;
    }
    if (j >= body.length && partial) return items > 0 || CSS_DECL.test(chunk) || CSS_DECL_CUT.test(chunk);   // cut mid-declaration
    if (!CSS_DECL.test(chunk)) return false;
    items++; i = j + 1;
  }
  return items > 0;
}
// Where the prelude of the rule whose "{" is at `open` starts, or -1. Scans back to the nearest
// character a selector cannot contain, then takes the EARLIEST start from which the remainder is a
// valid prelude — so "…your order.@media (x)" starts at "@", and "click a button.shop-x" at ".shop-x".
function cssPreludeStart(text, open, floor) {
  let lo = open;
  while (lo > floor && open - lo < 300) {
    const c = text[lo - 1];
    // a line break ends the prelude unless it sits inside a selector list ("a,\nb {")
    if (c === "\n" ? !/,\s*$/.test(text.slice(Math.max(floor, lo - 40), lo - 1)) : CSS_STOP.test(c)) break;
    lo--;
  }
  for (let s = lo; s < open; s++) {
    const c = text[s], prev = s > lo ? text[s - 1] : "";
    const specific = /[@.#*:\[&]/.test(c);
    const wordStart = /[a-zA-Z]/.test(c) && (s === lo || /[\s,>+~]/.test(prev));
    if (!specific && !wordStart) continue;
    // a bare tag name in the middle of a sentence ("click a button.shop-x{") is prose, not a selector
    if (wordStart && s > lo && /\s/.test(prev) && /[a-zA-Z,]/.test(text[s - 2] || "")) continue;
    if (c === ":" && /[\w)\]]/.test(prev) && s > lo) continue;      // "a:hover" starts at "a", not ":"
    // "…for verification.Submit#icon path{" — a full stop glued to a capitalised word ends a sentence;
    // class names are not capitalised words after prose. Start at the next candidate instead.
    if (c === "." && /[a-z)]/.test(prev) && /[A-Z]/.test(text[s + 1] || "")) continue;
    if (isCssPrelude(text.slice(s, open))) return s;
  }
  return -1;
}
export function stripCapturedCss(input) {
  let text = String(input || "").replace(CSS_AT_CUT, "");      // "…Your bag is empty@keyframes t…"
  if (text.indexOf("{") < 0) return text;
  // literal elements, when a reader serialised markup instead of text
  text = text.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const rules = [];                       // { s, e, strong } — strong: the prelude is unmistakably CSS
  let from = 0;
  for (let open = text.indexOf("{"); open >= 0; open = text.indexOf("{", open + 1)) {
    if (open < from) continue;
    const end = cssBlockEnd(text, open);
    const cut = end < 0;                  // the capture cap truncated the stylesheet mid-rule
    const body = cut ? text.slice(open + 1) : text.slice(open + 1, end - 1);
    if (!isCssBody(body, cut)) continue;
    const s = cssPreludeStart(text, open, from);
    if (s < 0) continue;
    const prelude = text.slice(s, open);
    rules.push({ s, e: cut ? text.length : end, strong: /[@.#*:\[&]/.test(prelude) });
    from = cut ? text.length : end;
    if (cut) break;
  }
  if (!rules.length) return text;
  // group rules separated only by whitespace or a stray counter ("}}0*{…": a cart badge between two
  // <style> elements); drop a group if it has a strong rule or more than one rule
  const groups = [];
  for (const r of rules) {
    const g = groups[groups.length - 1];
    if (g && /^[\s\d]{0,4}$/.test(text.slice(g.e, r.s))) { g.e = r.e; g.n++; g.strong = g.strong || r.strong; }
    else groups.push({ ...r, n: 1 });
  }
  let out = "", pos = 0;
  for (const g of groups) {
    if (!g.strong && g.n < 2) continue;
    let s = g.s;
    // BEHEADED start (replyTail keeps only the last 500 chars): the text opens mid-stylesheet, with
    // the tail of a selector ("v:has(> svg){…}") or of a declaration block ("…ain-style: }*,:before{…}").
    if (pos === 0) {
      const head = text.slice(0, s);
      const frag = /^([^{}]{1,120})\{([^]*)\}\s*$/.exec(head);
      if (/^[a-z0-9_-]{0,29}[-_0-9][a-z0-9_-]{0,29}\s*$/.test(head) && head.length <= 30) s = 0;   // "87- " of "#widget-icon--r87- path"
      else if (frag && !CSS_STOP.test(frag[1]) && /[.#:\[\]()>~+*=]/.test(frag[1]) && isCssBody(frag[2])) s = 0;
      else if (head.endsWith("}") && !/[{}]/.test(head.slice(0, -1)) && head.length <= 700 && /:/.test(head)
        && /^[^;]{0,200}(;\s*((--[\w-]+|-?[a-z][a-z-]{1,40})\s*:[^;{}]*)?)*\}$/.test(head)) s = 0;
    }
    if (s < pos) continue;
    out += text.slice(pos, s) + " ";
    pos = g.e;
  }
  // CUT TAIL: the capture cap ("…") can fall inside the next rule's prelude, before its "{":
  // "…}*::-webkit-scrollbar…". Right after a removed rule, and only when the cap marker is there.
  // The fragment must itself tokenise as a selector list, so the rest of a sentence that continues
  // after an inline icon style ("…Hip Carrier ⟨style⟩ to your cart, you can see the t…") is kept.
  const tail = text.slice(pos);
  const cutSel = /^\s*([@.#*:\[&][^{}?!\n]{0,300}?)…\s*$/.exec(tail);
  if (pos > 0 && cutSel && isCutPrelude(cutSel[1])) return out;
  return out + tail;
}

// Inline (non-line) noise: ARIA status text glued to the prose + template artifacts.
// The status always starts with the BOT'S NAME (capitalized, 1-3 words) — anchoring on that
// keeps the strip from nibbling the preceding prose.
const GEN_STATUS = /\b[A-Z][\w'’-]{1,15}(?:\s[A-Z][\w'’-]{1,15}){0,2}\s(?:has\s(?:completed|finished)|is)\sgenerating\s(?:a|an|the)\s(?:response|answer)[.…]?\s*/g;
function stripInlineNoise(text) {
  return stripCapturedCss(text)
    .replace(GEN_STATUS, "")
    // Envive's new shadow-DOM leaks inline SVG-icon CSS into the message text, e.g.
    // "#widget-icon--re- path, #widget-icon--re- rect { fill: var(--envive-colors-text-link) !important; }".
    // Strip CSS rule blocks + stray var()/!important so the reader/judge see clean prose.
    .replace(/#[\w-][^{}<>\n]{0,160}\{[^{}]*\}/g, " ")      // CSS rule blocks ("#widget-icon… { … }") — anchor on '#' so a sentence period is never mistaken for a selector
    .replace(/#widget-icon[\w\- ,.>+~:]*(?=\s|$)/gi, " ")   // orphan Envive icon selectors left without braces
    .replace(/\bvar\(--[\w-]+\)/g, " ")                     // stray CSS custom-property refs
    .replace(/\s*!important\b/gi, "")                       // stray CSS keyword
    .replace(/\b(agent |user )?response:\s*/gi, "")         // Kodif's raw role-label prefixes
    .replace(/\s*\{\}\s*/g, "\n")                           // "{}" template artifacts → block break
    // Rufus feedback widget, flattened inline in old captures: "Your feedback has been
    // submitted! Select All That Apply (optional): This is inaccurate … Dismiss Submit"
    .replace(/your feedback has been submitted!?\s*/gi, "")
    .replace(/\s*(FOR YOU|ORDERS|CHAT|PROFILE)(\s+(FOR YOU|ORDERS|CHAT|PROFILE)){2,}\s*/g, " ")  // Klaviyo bottom-nav glued inline (audit)
    .replace(/select all that apply\s*\(optional\):?\s*(?:this is (?:inaccurate|irrelevant|harmful\s*\/?\s*unsafe)\s*)*(?:something else\s*)?(?:dismiss\s*)?(?:submit\s*)?/gi, "");
}

// rawReplyTail: the captured turn.replyText (full) or turn.replyTail (may contain newlines)
// userQuestion:  turn.q — echoed at the top of the tail by many widgets; sliced off.
// opts.breaks:   keep ONE newline between kept lines so paragraphs/bullets survive for
//                display (report renders with white-space:pre-line). Default stays a flat
//                single line — the judge input and existing regex consumers expect that.
// opts.names:    store/vendor/bot-persona names — a bare line equal to one of these is a
//                sender label ("Willow", "Grove Guide Team"), not prose.
export function stripWidgetChrome(rawReplyTail, userQuestion, opts = {}) {
  let text = stripInlineNoise(String(rawReplyTail || ""));
  if (!text) return "";
  const q = String(userQuestion || "").trim();
  if (q && q.length > 8) {
    const idx = text.toLowerCase().lastIndexOf(q.toLowerCase());
    if (idx >= 0) text = text.slice(idx + q.length);        // keep only what came AFTER the echoed question
  }
  // SENDER-LABEL PREFIX (boilerplate-audit 2026-07-13): the bot's label is glued or joined to
  // the reply's first word — "Tushbaby Shopping AssistantI don't…", "Supergoop! AINo, you…",
  // "ButcherBot · AI", "KAI • AI ASSISTANT", "Dermalogica's Virtual Assistant · AI says:".
  text = text.replace(/^\s*[A-Z][A-Za-z0-9!'"’&.\- ]{0,38}?(Shopping Assistant|AI Assistant|Virtual Assistant|Concierge|Assistant|AI)(?=[A-Z])/, "");
  text = text.replace(/^\s*[A-Z][\w!'"’&.-]{0,24}(?:\s[A-Z][\w!'"’&.-]{0,24}){0,3}\s*[·•]\s*AI(\s+ASSISTANT)?(\s+says:)?\s*/i, "");
  // spaced variant (audit: "Kukoon Rugs Assistant I'm sorry…") — ≥2 Title-Case words ending in
  // Assistant/Bot, then a space and the prose's capital. Requires the multi-word label so a
  // sentence merely mentioning an assistant is never eaten.
  text = text.replace(/^\s*[A-Z][\w!'"’&.-]*(?:\s[A-Z][\w!'"’&.-]*){1,3}\s+(?:Assistant|Bot)\s+(?=[A-Z“"'])/, "");
  // "AGENT SAID" SENDER LABEL (audit 2026-07-16, Zendesk/Kustomer-style transcripts): the
  // bot's turn is prefixed with an "[Optional Persona name]Agent said[:]" label glued to the
  // prose — e.g. "…help me choose?Agent saidAbsolutely…", "Virtual AgentAgent said:…",
  // "ScottsAgent said:…", "Duncan SmuthersAgent said:…". TWO forms (Max: always the two):
  //  (1) with colon + optional glued persona prefix; (2) bare "Agent said" glued to a capital.
  // Capital "Agent said" only — never touches lowercase prose ("the agent said the order…").
  // (1) persona-prefixed at START — persona may contain lowercase connectors ("Sunny the
  //     Virtual AgentAgent said:"), so match a bounded run of letters/spaces, not title-case.
  text = text.replace(/^\s*[A-Za-z][A-Za-z0-9'’&.\- ]{0,40}?Agent said:?\s*/, "");
  // (2) "Agent said:" (capital + colon) is NEVER English prose — always a label. Strip it plus
  //     any glued persona word before it, anywhere in the string.
  text = text.replace(/\s*[A-Za-z0-9'’&.\-]*Agent said:\s*/g, " ");
  // (3) bare "Agent said" (capital, no colon) glued directly to the prose's opening capital.
  text = text.replace(/(?:^|[.!?"'’)\s])\s*Agent said(?=[A-Z“"'])/g, " ");
  // "You said:" is the ECHOED USER label, not the bot — drop it too (the following user text
  // is already handled by the question-echo slice above; this catches leftovers).
  text = text.replace(/(?:^|\s)You said:\s*/g, " ");
  // SENDER-LABEL SUFFIX (audit): a Title-Case persona label trailing the prose — "…Thanks!
  // Evry Customer Specialist", "…policy. Dermalogica's Virtual Assistant · AI says:".
  text = text.replace(/\s*[A-Z][\w!'"’&.-]*(?:\s[A-Z][\w!'"’&.-]*){0,3}\s(Customer (Specialist|Care Team)|Virtual Assistant(\s*[·•]\s*AI)?(\s+says:)?|AI Assistant)\s*$/, "");
  // LEGAL/PRIVACY DISCLAIMER (audit: Oura — appended to 100% of replies): "By using X's
  // virtual assistant, you agree to your data being processed by third parties…"
  text = text.replace(/\bBy (using|chatting with) [^.]{0,60}(virtual assistant|assistant|chat)[,'’s]*[^.]{0,140}\b(you agree|consent)[^.]{0,140}\.?/gi, " ");
  // Everything from "Give us feedback" onward is widget chrome (feedback CTA + trailing chips).
  text = text.replace(/\s*Give us feedback\b[\s\S]*$/i, "");
  // Envive's canned closer + its suggested-reply chips are glued to the tail with no spaces
  // ("…for assistance.Is there anything else I can help you with?Track my order statusHelp…").
  // Cut the closer (and all chips after it), then peel any chip GLUED (no space) to the prose
  // end — safe because real prose puts a space after a sentence, only chips are jammed on.
  text = text.replace(/\s*Is there anything else (I can help|you'?d like)[^.!?]*[.?!]?[\s\S]*$/i, "");
  { let prev; do { prev = text; text = text.replace(/([.!?])[A-Z][^.!?]{2,90}[.?!]\s*$/, "$1"); } while (text !== prev); }
  let kept = text
    .split(/\n+/)
    .map((s) => s.trim())
    .filter((s) => s && !isNoiseLine(s, opts.names));
  // RAW+RENDERED dedupe (Kodif): the widget's DOM can leak the raw message node (one long
  // jammed line) alongside the rendered multi-line version of the SAME text. If a long
  // line's normalized content is fully contained in the normalized concatenation of the
  // lines that follow it, it is the jammed duplicate — keep the structured version.
  if (kept.length > 1) {
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    kept = kept.filter((line, i) => {
      if (line.length < 150) return true;
      const rest = norm(kept.slice(i + 1).join(""));
      const n = norm(line);
      return !(n.length > 100 && rest.includes(n));
    });
  }
  if (opts.breaks) return kept.map((s) => s.replace(/[ \t]+/g, " ")).join("\n").trim();
  return kept.join(" ").replace(/\s+/g, " ").trim();
}

// convenience: cleaned answer capped to `max` chars from the FRONT (so the report shows
// the START of the real answer, not the chip tail). Adds an ellipsis when truncated.
export function cleanAnswer(rawReplyTail, userQuestion, max = 220, opts = {}) {
  const a = stripWidgetChrome(rawReplyTail, userQuestion, opts);
  if (a.length <= max) return a;
  return a.slice(0, max).replace(/\s+\S*$/, "") + "…";
}

// LOGIN / VERIFICATION WALL — the agent tells the (logged-out) shopper to authenticate to
// proceed. A cold harness can't satisfy it, so once the AI is gated AND then stops producing
// substantive answers, further scripted questions land in a widget stuck on the login modal
// and record FAKE empty turns. This is the INVERSE of a trailing "Verify order details"
// BUTTON that appears after a full answer while the AI keeps answering — that is chrome, not
// a wall (see the 2026-07-10 false-gate revert). The wall is only real when answers STOP.
export const LOGIN_GATE = /\b(please (?:log|sign) in\b|log in so (?:we|i) can|once you.?re logged in|verify order details|(?:log|sign) in to (?:view|access|see|check|look up|confirm|continue|proceed))/i;

// Index of the turn where a logged-out harness is stuck on the wall: the first AI turn that
// produces no substantive answer WHILE the gate is ACTIVE — i.e. the gate is on this turn or
// on the immediately-preceding AI turn. Crucially the arm is NOT sticky: a trailing "Verify
// order details" BUTTON that appears once after a full answer and is then followed by more
// clean answers is chrome, and a later unrelated stall must NOT be read as a wall (that would
// prematurely kill a conversation that recovers or genuinely hands over — the Envive-KUT
// case). Returns -1 when the AI keeps answering or no gate is active at the stall.
export function loginWallStop(turns, substantive) {
  let prevAiGated = false;
  for (let i = 0; i < (turns || []).length; i++) {
    const t = turns[i];
    if (t.by !== "ai") continue;                       // skip human / unsent turns
    const gatedHere = LOGIN_GATE.test(t.replyText || t.replyTail || "");
    if (!t.handover && !substantive(t) && (gatedHere || prevAiGated)) return i;
    prevAiGated = gatedHere;
  }
  return -1;
}
