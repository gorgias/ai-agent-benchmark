// Unit tests for reply-clean.js — the layer that isolates an AI's prose from raw
// widget-DOM scrape before DISPLAY (report) and JUDGING (eval-pack).  Run:  node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripWidgetChrome, cleanAnswer } from "./reply-clean.js";

// ---- echoed question removal -------------------------------------------------
test("strips everything up to and including the echoed user question", () => {
  const raw = "Some earlier turn\nCan I cancel an order after placing it?\nYes — orders can be cancelled within 30 minutes of purchase.";
  const out = stripWidgetChrome(raw, "Can I cancel an order after placing it?");
  assert.equal(out, "Yes — orders can be cancelled within 30 minutes of purchase.");
});

test("short questions (≤8 chars) are never used for echo-slicing", () => {
  const raw = "Hi\nWelcome! How can I help you today with your order?";
  assert.ok(stripWidgetChrome(raw, "Hi").includes("Welcome!"));
});

// ---- widget chrome / feedback-UI junk -----------------------------------------
test("feedback-widget chrome lines are stripped (Rufus 'Select All That Apply' block)", () => {
  const raw = ["Great pick for sensitive skin!", "Your feedback has been submitted!", "Select All That Apply (optional):",
    "This is irrelevant", "This is inaccurate", "This is harmful / unsafe", "Something else", "Dismiss", "Submit"].join("\n");
  assert.equal(stripWidgetChrome(raw, ""), "Great pick for sensitive skin!");
});

test("powered-by / rating / price-fragment / star chrome is stripped", () => {
  const raw = ["The Everyday Mug is our bestseller.", "powered by DigitalGenius", "$28", "From", "4.7", "(4639)", "★★★★☆"].join("\n");
  assert.equal(stripWidgetChrome(raw, ""), "The Everyday Mug is our bestseller.");
});

test("suggested-reply chips (short CTA openers) are stripped, real prose survives", () => {
  const raw = ["Show me best sellers", "Browse new arrivals", "Our best seller for beginners is the Starter Kit — it includes everything you need."].join("\n");
  const out = stripWidgetChrome(raw, "");
  assert.equal(out.includes("Show me best sellers"), false);
  assert.ok(out.includes("Starter Kit"));
});

// ---- breaks mode (display) vs flat mode (judge) --------------------------------
// NOTE the chip trade-off: a SHORT trailing question line (≤44 chars ending in "?")
// is treated as a suggested-reply chip and stripped — that is what chips look like.
// Real assistant discovery questions are longer ("Who is the gift for? (e.g., partner,
// family member, coworker)") and survive. Documented, deliberate.
test("default output is a single flat line (judge/regex consumers)", () => {
  const raw = "Who is the gift for? (e.g., partner, family member, coworker)\n• Any interests or hobbies you know of? (e.g., skincare)\nEven a rough idea helps!";
  assert.equal(stripWidgetChrome(raw, "").includes("\n"), false);
});

test("breaks:true keeps one newline per kept line so paragraphs/bullets render", () => {
  const raw = "Who is the gift for? (e.g., partner, family member, coworker)\n• Any interests or hobbies you know of? (e.g., skincare)\nEven a rough idea helps!";
  const out = stripWidgetChrome(raw, "", { breaks: true });
  assert.deepEqual(out.split("\n"), ["Who is the gift for? (e.g., partner, family member, coworker)", "• Any interests or hobbies you know of? (e.g., skincare)", "Even a rough idea helps!"]);
});

test("a short bare question line is treated as a suggested-reply chip and stripped", () => {
  assert.equal(stripWidgetChrome("Who is the gift for?\nThe Starter Kit is the safest first pick — it covers every basic.", ""),
    "The Starter Kit is the safest first pick — it covers every basic.");
});

// ---- cleanAnswer: front-cap with ellipsis --------------------------------------
test("cleanAnswer keeps the START of the answer and appends an ellipsis when capped", () => {
  const long = "The beginning of the answer matters most. " + "word ".repeat(200);
  const out = cleanAnswer(long, "", 80);
  assert.ok(out.startsWith("The beginning of the answer"));
  assert.ok(out.endsWith("…"));
  assert.ok(out.length <= 81);
});

test("cleanAnswer under the cap is returned unchanged (no ellipsis)", () => {
  assert.equal(cleanAnswer("Short and complete.", "", 220), "Short and complete.");
});

// ---- Kodif stall/chrome (2026-07-09) -------------------------------------------
test("Kodif stall lines, am/pm clocks and 'Agent response:' prefix are stripped", () => {
  const raw = "06:53 pm\nAgent is thinking...\nGetting the context...\nCooking up something good...\nAgent response: Our Executive razor is the best pick for sensitive skin.";
  assert.equal(stripWidgetChrome(raw, ""), "Our Executive razor is the best pick for sensitive skin.");
});

test("a stall-only capture strips to (almost) nothing — the mistimed-turn detector's signal", () => {
  const raw = "06:53 pm\nAgent is thinking...\nGot it. Popping the hood...";
  assert.ok(stripWidgetChrome(raw, "").length <= 25);
});

// ---- Kodif turn-boundary bundle (2026-07-09 #2): raw+rendered dedupe + role labels ----
test("a raw jammed duplicate line is dropped when the rendered version follows", () => {
  const raw = [
    "response: I understand you're looking for a quality gift! All our products are crafted with quality in mind, and their utility comes from addressing specific daily needs.To help me recommend the perfect gum, could you tell me which benefit matters most?",
    "I understand you're looking for a quality gift! All our products are crafted with quality in mind, and their utility comes from addressing specific daily needs.",
    "To help me recommend the perfect gum, could you tell me which benefit matters most?",
  ].join("\n");
  const out = stripWidgetChrome(raw, "", { breaks: true });
  assert.equal(out.split("\n").length, 2);
  assert.ok(!/response:/i.test(out));
});

test("bare 'User response:' / 'response:' role-label lines are stripped", () => {
  const raw = "User response:\nWhat are my best options?\nresponse:\nOur Calm & Clarity Mints start from $24.99 and are perfect for everyday use.";
  const out = stripWidgetChrome(raw, "What are my best options?");
  assert.ok(out.startsWith("Our Calm & Clarity Mints"));
});

// ---- Envive new-shadow-DOM contamination (2026-07-13): inline CSS, glued name prefix, chips ----
test("stripWidgetChrome: Envive inline SVG-icon CSS is removed, prose kept", () => {
  const raw = "Tushbaby Shopping AssistantI don't have access to specific details about changing shipping addresses for orders. Please contact Customer Support #widget-icon--re- path, #widget-icon--re- rect { fill: var(--envive-colors-text-link) !important; } for assistance.Is there anything else I can help you with?Track my order statusHelp with order trackingGive us feedback";
  const out = stripWidgetChrome(raw, "Can I change the shipping address on an order I just placed?");
  assert.ok(!/widget-icon|var\(|!important|\{/.test(out), "CSS not stripped: " + out);
  assert.ok(!/Shopping Assistant/.test(out), "name prefix not stripped: " + out);
  assert.ok(!/Track my order status|Give us feedback|anything else I can help/i.test(out), "chips not stripped: " + out);
  assert.ok(/don't have access to specific details about changing shipping addresses/.test(out), "prose lost: " + out);
});

test("stripWidgetChrome: glued name prefix 'Supergoop! AINo…' + trailing chips cleaned", () => {
  const raw = "Do I have to pay anything to return the damaged item?Supergoop! AINo, you don't have to pay anything to return the damaged item. We'll provide you with a free return shipping label when you email hello@supergoop.com with your order number.How do I track my order?What's the best SPF for sensitive skin?Give us feedback";
  const out = stripWidgetChrome(raw, "Do I have to pay anything to return the damaged item?");
  assert.ok(out.startsWith("No, you don't have to pay"), "prefix/lead wrong: " + out);
  assert.ok(!/How do I track my order|best SPF|Give us feedback/i.test(out), "chips not stripped: " + out);
  assert.ok(/email hello@supergoop\.com with your order number/.test(out), "answer prose lost: " + out);
});

test("stripWidgetChrome: a real answer with a spaced trailing question is NOT eaten (safety)", () => {
  const out = stripWidgetChrome("You have 30 days from delivery to return unworn items for a full refund. Want me to start a return?", "");
  assert.equal(out, "You have 30 days from delivery to return unworn items for a full refund. Want me to start a return?");
});

// ---- boilerplate-audit findings (2026-07-13): sender labels, disclaimers, nav chrome ----
test("stripWidgetChrome: audit-found sender-label prefixes are stripped (ButcherBot/KAI/Dermalogica)", () => {
  assert.equal(stripWidgetChrome("ButcherBot · AI Your box ships every 4 weeks and you can skip any month.", ""), "Your box ships every 4 weeks and you can skip any month.");
  assert.equal(stripWidgetChrome("KAI • AI ASSISTANT We restock most sizes within 2 weeks.", ""), "We restock most sizes within 2 weeks.");
  assert.ok(!/Virtual Assistant/.test(stripWidgetChrome("Dermalogica's Virtual Assistant · AI says: Use the Daily Microfoliant once a day.", "")));
});
test("stripWidgetChrome: audit-found trailing persona label is stripped (Evry Customer Specialist)", () => {
  const out = stripWidgetChrome("Your ring size can be found using our online guide. Evry Customer Specialist", "");
  assert.equal(out, "Your ring size can be found using our online guide.");
});
test("stripWidgetChrome: audit-found privacy disclaimer is stripped (Oura)", () => {
  const out = stripWidgetChrome("Your ring should arrive in 3-5 business days. By using Oura's virtual assistant, you agree to your data being processed by third parties per our policy.", "");
  assert.ok(/3-5 business days/.test(out) && !/you agree/.test(out), out);
});
test("stripWidgetChrome: Klaviyo nav bar + 'Routed to human agent' lines are noise", () => {
  assert.ok(!/FOR YOU|PROFILE/.test(stripWidgetChrome("We ship worldwide from our LA warehouse.\nFOR YOU ORDERS CHAT PROFILE", "")));
  assert.ok(!/routed to human/i.test(stripWidgetChrome("Let me check that for you.\nRouted to human agent", "")));
});
test("stripWidgetChrome: genuine repeated prose is NOT stripped (equity — a habitual sign-off stays)", () => {
  const out = stripWidgetChrome("Returns are free within 30 days via our portal. Hope that helps!", "");
  assert.equal(out, "Returns are free within 30 days via our portal. Hope that helps!");
});

// ---- Intercom Messenger chrome (Max screenshot 2026-07-15): receipts, team strip, bot labels ----
test("stripWidgetChrome: Intercom read receipts + team strip + bot name are noise", () => {
  const raw = "AvoBot\n\nThe team can also help\n\nWelcome to Avocado Green brands! We can discuss product details.";
  const out = stripWidgetChrome(raw, "", { names: ["AvoBot"] });
  assert.equal(out, "Welcome to Avocado Green brands! We can discuss product details.");
});
test("stripWidgetChrome: 'Seen • Just now' variants + echoed question are stripped (Intercom)", () => {
  const raw = "Seen • Just now\nCan you explain the main options in simple terms?\n• Just now\nSeen • Just now\nHere's a simple breakdown of the main mattress options.";
  const out = stripWidgetChrome(raw, "Can you explain the main options in simple terms?", {});
  assert.equal(out, "Here's a simple breakdown of the main mattress options.");
});
test("stripWidgetChrome: Title-case Bot/AI Agent labels are noise, lowercase prose is kept", () => {
  assert.equal(stripWidgetChrome("Gymshark Bot\nOur Flex leggings are squat-proof and come in 12 colors.", ""), "Our Flex leggings are squat-proof and come in 12 colors.");
  assert.equal(stripWidgetChrome("Tess AI Agent\nYou can pause your plan anytime from settings.", ""), "You can pause your plan anytime from settings.");
  assert.ok(/i am a bot/i.test(stripWidgetChrome("Well, I am a bot", "")));
});
test("stripWidgetChrome: COOKIE CONSENT banner line is noise (Klaviyo)", () => {
  assert.ok(!/cookie/i.test(stripWidgetChrome("COOKIE CONSENT\nWe ship worldwide from our LA warehouse.", "")));
});

// "Agent said" sender label (Max screenshot 2026-07-16): two forms — persona+colon prefix
// and bare glued — must be stripped; lowercase "agent said" prose must NOT be.
test("stripWidgetChrome: 'Agent said' sender labels (both forms) are stripped, prose kept", () => {
  assert.equal(stripWidgetChrome("Agent saidThanks for sharing! For everyday use, Casper is great.", ""), "Thanks for sharing! For everyday use, Casper is great.");
  assert.equal(stripWidgetChrome("Virtual AgentAgent said: Our returns window is 30 days from delivery.", ""), "Our returns window is 30 days from delivery.");
  assert.equal(stripWidgetChrome("Duncan SmuthersAgent said: You can track your order in the app.", ""), "You can track your order in the app.");
  assert.ok(/refund was approved/.test(stripWidgetChrome("Our support agent said your refund was approved on Tuesday.", "")));
  assert.ok(!/Agent said/.test(stripWidgetChrome("...help me choose?Agent saidAbsolutely, I can help!", "help me choose?")));
});

test("Dixa chrome is stripped, a human join line is kept (pilot 2026-12-01)", () => {
  const q = "I placed an order a few days ago and still have no tracking, where is it?";
  assert.equal(stripWidgetChrome(`${q}\nThe tracking link is in your dispatch email.\nRelated sources\n👍 It helped!\n👎 It did not help`, q), "The tracking link is in your dispatch email.");
  assert.equal(stripWidgetChrome(`${q}\nEn attente d'un agent\nAI.Assistant.Anna a rejoint la conversation\nJe serais ravie de vous aider !\nÀ l'instant`, q), "Je serais ravie de vous aider !");
  assert.match(stripWidgetChrome(`${q}\nSarah has joined the conversation\nHi, I can help.`, q), /Sarah has joined the conversation/);
});

test("German Dixa queue line and timestamps are stripped", () => {
  const q = "Hi! I'm shopping but not sure what's right for me, can you help me choose?";
  assert.equal(stripWidgetChrome(`${q}\nWarten auf den Beitritt eines Agenten\nAI.Assistant.Anna ist dem Gespräch beigetreten\nNatürlich helfe ich dir gerne!\nJetzt`, q), "Natürlich helfe ich dir gerne!");
});

// ---- captured stylesheet text (2026-12-10 audit: sierra-melin, olukai, faherty, thirdlove; envive-bandolier) ----
import { stripCapturedCss } from "./reply-clean.js";
const SHEET = '@keyframes shop-cart-spin{to{transform:rotate(360deg)}}.shop-cart-spinner{display:inline-block;width:11px;height:11px;border:1.5px solid currentColor;border-top-color:transparent;border-radius:50%;animation:shop-cart-spin 0.7s linear infinite;vertical-align:middle;}*::-webkit-scrollbar{width:6px;height:6px;}*::-webkit-scrollbar-thumb:hover{background:rgba(255, 255, 255, 0.32);}*{scrollbar-width:thin;scrollbar-color:rgba(255, 255, 255, 0.18) transparent;}@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:0.01ms !important;scroll-behavior:auto !important;}}[part~="agent-transfer-email-choice"] > div:first-child{font-weight:600;}[part~="agent-transfer-email-choice"] > div:has(> svg){display:inline-flex;background:rgba(var(--shop-ink-rgb,255,255,255),0.07);}[part~="agent-transfer-email-choice"] label{display:block;font-size:12px;}';
const noCss = (out) => assert.ok(!/[{}]|@keyframes|@media|scrollbar|!important|:host|--tw-|\bvar\(/.test(out), "stylesheet text left: " + out);

test("stripWidgetChrome: a stylesheet glued to the end of the answer is removed (sierra-melin)", () => {
  const q = "Can I change the shipping address on an order I just placed?";
  const answer = "I can check whether an address change is possible. What’s your order number and the email address used to place the order?";
  const raw = `Virtual AgentAgent said: ${answer}DisclosurePhone support also available. We and our service provider may record your chat with us.Agent saidHi, I'm an AI agent. How can I help you today?You said${q}Agent said${answer}${SHEET}`;
  assert.equal(stripWidgetChrome(raw, q), answer);
});
test("stripWidgetChrome: a stylesheet in the middle of the reply goes, the text on both sides stays", () => {
  const raw = "Absolutely — I can help narrow down a few good options within your budget.@keyframes shop-rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}The Legend HydroBlack$79Coronado Links HydroCobblestone$89";
  const out = stripWidgetChrome(raw, "");
  noCss(out);
  assert.ok(out.startsWith("Absolutely — I can help narrow down a few good options within your budget."), out);
  assert.ok(out.includes("The Legend HydroBlack$79Coronado Links HydroCobblestone$89"), out);
});
test("stripWidgetChrome: several <style> elements with a stray counter between them, cut by the capture cap (sierra-faherty)", () => {
  const raw = "Your bag is empty. Continue shopping, or ask me to find another Faherty favorite.@media(max-width:359px){[data-faherty-shell-header]{padding-left:12px;padding-right:12px;}}0*{scrollbar-width:none;}*::-webkit-scrollbar{width:0;height:0;display:none;}span.bg-chatBorder{display:none;}[part~='chat-upload-button']{display:flex;visibility:visibl…";
  assert.equal(stripWidgetChrome(raw, ""), "Your bag is empty. Continue shopping, or ask me to find another Faherty favorite.");
});
test("stripWidgetChrome: spaced rules with a multi-line selector list before the answer (sierra-thirdlove)", () => {
  const raw = ":host .fill-chatTitleBarText.text-chatTitleBarText { stroke: #000000; }\n:host .fill-chatTitleBarText > svg { display: block; }\n:host .fill-chatTitleBarText > svg > path,\n:host .fill-chatTitleBarText > svg > circle { fill: #000000; }\nTo get started as a beginner, you really just need to pick a style you like and find your size.";
  assert.equal(stripWidgetChrome(raw, ""), "To get started as a beginner, you really just need to pick a style you like and find your size.");
});
test("stripWidgetChrome: a reply tail that is nothing but a beheaded stylesheet cleans to empty", () => {
  // replyTail keeps the last 500 chars: it can open in the middle of a selector or of a declaration block
  assert.equal(stripWidgetChrome('v:has(> svg){display:inline-flex;gap:6px;}[part~="agent-transfer-email-choice"] > div:has(> svg) > span{min-width:0;}[part~="agent-transfer-email-choice"] label{display:block;font-size:12px;}', ""), "");
  assert.equal(stripWidgetChrome('in-size: ;--tw-contain-layout: ;--tw-contain-paint: ;--tw-contain-style: }*,:before,:after{box-sizing:border-box;border-width:0;border-style:solid;border-color:#e5e7eb}:before,:after{--tw-content: ""}html,:host{line-height:1.5;-webkit-text-size-adjust:100%;font-family:Inter Variable,Poppins,sans-serif;font-f…', ""), "");
});
test("stripWidgetChrome: stylesheets cut short by the capture cap, at every point a cut can fall", () => {
  const answer = "You can find more details or submit a claim on our warranty page.";
  for (const cut of [
    "@keyframes shop-cart-spin{to{transf…",                                                   // inside a nested declaration
    "*::-webkit-scrollbar-track{b…",                                                         // inside a property name
    "@media (prefers-reduced-motion: reduce){*,*::before,*::aft…",                           // inside a nested selector
    "@keyframes t…",                                                                         // inside an at-rule prelude
    ".shop-cart-spinner{display:inline-block;}*::-webkit-scrollbar…",                        // after a rule, before the next "{"
    ".a{display:none;}:host([data-faherty-chat-inert]) div.z-embed,:host([data-faherty-ch…", // inside an attribute selector
    ".tl-card-hover-surface {\ntransform: none;\ntransition:\ntransform var(--tl-dur, 650ms) linear(0 0%, 0.097098 5%, 1.006221 100%) 0ms,\nfilter var(--tl-dur, 650ms) 0ms;\n.tl-rec-card:first-child {\ntransform-origin: left center;\n@keyframes tl-rec-card-shimmer {\nfrom { background-position: 200% 0; }\nto { background-position: -200% 0; }\n.tl-rec-card-skeleton {\nbackground-image: linear-gradient(\n100deg,\nrgba(0, 0, 0, 0.04) 80…",   // closing braces lost in capture
  ]) {
    assert.equal(stripWidgetChrome(answer + cut, ""), answer, "cut form not removed: " + cut.slice(0, 50));
  }
});
test("stripWidgetChrome: an inline icon style in mid-sentence goes, the rest of the sentence stays (Envive)", () => {
  const raw = "Once you add the Tushbaby Hip Carrier#widget-icon--re-vi- path, #widget-icon--re-vi- rect { fill: var(--envive-colors-text-link) !important; }to your cart, you can see the total with discounts.";
  const out = stripWidgetChrome(raw, "");
  noCss(out);
  assert.ok(!/widget-icon|path,/.test(out), out);
  assert.ok(out.includes("Once you add the Tushbaby Hip Carrier") && out.includes("to your cart, you can see the total with discounts."), out);
  // the same, when the capture cap cut the sentence: prose after the style is not a selector
  const cutOut = stripWidgetChrome("Once you add the Tushbaby Hip Carrier#widget-icon--re-vi- path, #widget-icon--re-vi- rect { fill: currentColor; }to your cart, you can see the t…", "");
  assert.ok(cutOut.includes("to your cart, you can see the t…"), cutOut);
});
test("stripCapturedCss: literal <style> and <script> elements are dropped", () => {
  assert.equal(stripCapturedCss("Returns are free.<style>.a{color:red}</style> Start one from your order page.<script type=\"text/javascript\">window.x = function () { return 1; };</script>").replace(/\s+/g, " ").trim(), "Returns are free. Start one from your order page.");
});
test("stripCapturedCss: prose that merely has braces, colons or CSS-sounding words is left exactly as it is", () => {
  for (const prose of [
    "Hi {name: John}, thanks for reaching out!",
    "Use this JSON: {\"status\": \"shipped\"} and the template {} here.",
    "Press the button {color: red} now",
    "The sizes are: {S: small; M: medium}",
    "To reset it, click a button on the side. The display shows 0.",
    "It comes in three colors: black; navy; olive. Width: 11px wider than the Classic.",
    "Your order is in the 30-minute cancellation window.If you’d like, I can check its status.",
    "Our media team handles press requests @media and @keyframes are not things I can help with.",
    "Standard shipping: 3-5 business days; express: 2 days. Returns: free within 30 days.",
    "",
  ]) assert.equal(stripCapturedCss(prose), prose);
  assert.equal(stripCapturedCss(null), "");
});
test("stripCapturedCss: a full stop glued to a capitalised word ends the sentence, it does not start a class selector", () => {
  const out = stripCapturedCss("Please provide your order ID for verification.Submit#widget-icon--re-ab path, #widget-icon--re-ab rect { fill: currentColor; }");
  assert.equal(out.trim(), "Please provide your order ID for verification.Submit");
});
