# Methodology

How the benchmark measures latency and answer quality, why it splits into two modes, the cold-session problem (and what does / doesn't work), and how human handover is detected and flagged.

## Contents
- [Two modes](#two-modes)
- [The question pools](#the-question-pools)
- [Latency measurement (per transport)](#latency-measurement)
- [Answer-quality eval (blind judge panel)](#answer-quality-eval)
- [Handover = red flag](#handover--red-flag)
- [Cold sessions](#cold-sessions)
- [Two ways the benchmark is run](#two-ways-the-benchmark-is-run)
- [Threats to validity](#threats-to-validity)

---

## Two modes

A storefront AI assistant does two distinct jobs, and they have very different latency/quality profiles, so we measure them separately:

- **Shopping Assistant** — sales discovery that should end in a *real product recommendation* (and ideally add-to-cart / checkout). This is the hard, revenue-relevant job.
- **Support** — shipping, delivery, returns, policy. Table-stakes deflection.

The report has a top toggle to view either mode. Mixing them into one average is misleading: product-recommendation turns are ~2–3× slower than FAQs, and several assistants do support fine but won't sell at all.

## The question pools

Defined in [`runner/pools.js`](../runner/pools.js). Both pools are **standardized** (same shape for every vendor — the "similar pool across all sites" rule) and deliberately **complex**: compound, multi-constraint turns that build on prior answers, with objections and edge cases — a demanding shopper, not one-line FAQs.

- **Support (10 turns, shared):** a late order, expedited-before-Saturday, missed delivery, address change mid-transit, partial return of a multi-item order, split gift-card+card refund, damaged item, price-match, a discount code that won't apply, cancellation window.
- **Shopping (10 turns, adapted per store catalog):** open-ended ask → rich needs+context → budget/constraint → compare two specific products → objection/doubt → secondary need → bundle value → social proof / best-seller → add to cart → total + promo.

**Design rule:** *no turn ever asks for a human.* So any handover the assistant initiates is unprompted and attributable to a capability gap (see [Handover](#handover--red-flag)).

**Free text only, with one routing exception.** Every question is typed; quick-reply chips are never clicked, because a chip can serve a cached reply that fakes latency and automation. Some widgets lock the composer behind a lane menu until one option is picked (Intercom Fin's "Sales Assistance / Customer Support", Dixa's "Where is my order? / Returns / Other" or "Kundenservice / Produktberatung"). For those, the driver makes **one** click on a neutral option for the conversation's lane (the shopping or support branch, else "Other"), never a topic answer such as "Returns" or "Coupons and Offers". The click happens while the widget is being opened, so **its reply is never timed**: latency starts at the first typed question, exactly as for every other vendor. The clicked label is stored on the conversation (`routing_click`). If no neutral option exists, no click is made and the store stays unmeasured.

## Latency measurement

Metric = wall-clock from **message sent** to the **full response available**. The signal used depends on the vendor's transport (details per vendor in [VENDORS.md](VENDORS.md)):

| Transport | Vendors | How latency is captured |
|---|---|---|
| REST request/poll | Siena | `POST /v1/live_chat/messages` then poll `GET /v1/live_chat/message` until the bot reply appears (atomic delivery) |
| SSE token stream | Sierra | intercept `sierra.chat/-/api/chat`; first-byte + stream-close timestamps (throttle-immune) |
| WebSocket | Gorgias, Yuma | timestamp the first `fromAgent` message frame on the chat socket |
| Same-origin iframe DOM | DigitalGenius, Meta AI, Gorgias (alt) | poll the transcript iframe's `innerText`; reply = text grows past a threshold then **stays stable ≥3.5s** |
| Shadow-DOM (in-page) | Sierra (alt) | same growth+stability check on the widget's shadow root |

The **headless runner** uses the DOM growth+stability method uniformly (Playwright can read cross-origin iframes), because it's vendor-agnostic and reliable when not throttled.

**Why "grows then stable ≥3.5s"?** Streaming/replies arrive in chunks; we treat the response as complete when the transcript stops changing for 3.5s after it has grown beyond the user echo. We record the timestamp of the *last* change (not the stability-wait), so the 3.5s window isn't counted in the latency. First-token (TTFT) is also recorded where available.

**Anti-cheat: the clock runs to the TRUE final answer.** A stall bubble ("Let me check
that for you…", "One moment") never stops the clock — `classify.js` recognises stalls
(`ACK_RE`/`GEN_RE`) and the turn keeps timing until real substance lands and settles.

**Full-reply capture.** Each turn stores `replyText` — the complete reply, head-preserved,
computed as the transcript delta across the turn (container resets fall back to the whole
post-turn transcript; over-inclusion is recoverable, a beheaded answer is not; 4 kB cap).
The legacy `replyTail` (last 500 chars) remains for compatibility. Display and the judge
both consume `replyText` through `reply-clean.js`, which strips widget chrome
(suggested-reply chips, feedback UI, price/rating fragments, "powered by" footers) so
neither the reader nor the judge credits UI noise as prose. It also strips captured
stylesheet text: a shadow root has no `innerText`, so the shadow-DOM reader falls back to
`textContent`, which includes the text of the widget's `<style>` elements
(`@keyframes …{…}.shop-cart-spinner{…}` glued to the answer). `stripCapturedCss` removes
only spans that parse as CSS rules (a selector or at-rule followed by a declaration block),
for every vendor alike; prose with braces or colons is left as it is.

**Delivery style (streaming vs atomic) is a pinned engine property.** The DOM
growth-events proxy misclassifies both ways: a loader plus appended timestamps inflates a
non-streaming widget into "streaming", while a fast token stream coalesces into one
measured jump and reads "atomic". `DELIVERY_OVERRIDE` in `gen.js` pins verified engines
(Gorgias = atomic — its "I'm looking into this…" is a placeholder, not tokens);
the heuristic (median growth events ≥ 6) is only a fallback
for unpinned vendors.

## Answer-quality eval

Latency only matters if the answer is good. Every valid conversation is scored `/100` by an
LLM judge under the **versioned in-repo spec [`runner/eval-rubric.md`](../runner/eval-rubric.md)** (v2):

- **Blind batches:** `eval-pack.js` strips vendor & store identity (opaque keys, masked
  transcript text) before judging — judges score behavior, not brands. The key→id map is
  merge-side only.
- **Binary, evidence-forced checks:** each lane dimension (Shopping: answer 35 /
  recommendation 25 / rich 25 / close 15 · Support: resolution 40 / accuracy 25 /
  actionability 20 / close 15) decomposes into pass/fail checks; a passing check must quote
  the transcript. The judge never emits a number — `eval-merge.js` derives sub-scores and
  the /100 total from the booleans via a fixed point mapping.
- **Deterministic signal gates:** price/link/review/option presence is regex-detected from
  the stored transcript and enforced at merge — a rich-element check cannot pass without
  its signal.
- **Outcome correctness:** a justified, well-executed handover scores as correct support
  behavior; containment is measured separately by automation rate (never double-penalized).
- **Adversarial audit loop:** `eval-audit.js` re-examines sampled verdicts against the
  judge-trap catalog ([`notes/judge-traps.md`](../notes/judge-traps.md)), flips
  FALSE_POSITIVE / FALSE_NEGATIVE verdicts, re-derives scores, and reports the run's
  judge-agreement rate (trusted at ≥90%, `eval-audit.json`).

*(An earlier iteration used a 3-judge panel over hand-picked answers relabeled Store A–F —
superseded by the per-conversation pipeline above; legacy scores were removed from the
report on 2026-07-03.)*

## Handover = red flag

Because no pool turn asks for a human, an assistant that **initiates a handover** has failed to do its job (in Shopping, it failed to complete the sale). The runner ([`run.js`](../runner/run.js)) detects this and marks `handover: true` on the turn and `red_flag: true` on the vendor.

Detected signals (regex, case-insensitive) include:
- "(I'll) connect you with/to …", "transfer you to …", "speak to a/our agent/team/representative"
- "submit / raise / create / open a (support) ticket"
- "our team will get back / follow up / reach out / be in touch"
- "a member of our team", "all of our agents are unavailable"
- lead-capture forms: "enter your details", "fill in/out the form"
- soft handoff: "share your email / order number … so the team can confirm"

Validated against real captured replies: it flags DigitalGenius, Meta AI, and Siena's soft deflection, and does **not** flag genuine answers (e.g. a blunt no-returns policy or a real product recommendation).

### Transfer vs offer (since 2026-09-28)

Every signal is classified by the sentence it sits in ([`classify.js`](../runner/classify.js) `classifyHandover`), identically for every vendor:

- **Transfer** — a human owns or is about to own the thread: "I'll connect you with one of our advisors, please hold", "I'm transferring you", "I've passed your request to our team and a person will follow up", "Waiting for a teammate", "… joined the chat". The runner **stops sending** (we never script a live human) and the conversation's outcome is **handover**.
- **Offer** — the AI proposed human help, pointed at a form or ticket, or described what the team does, but is still the one answering: "Would you like to speak to a human?", "If you'd like, I can connect you with a specialist", "Once submitted, our team will follow up". The runner **keeps the conversation going** and flags the turn `handover_offer`. For automation it still counts against the AI — as a **deflection** — so the automation rate treats it exactly as it did when it was recorded as a transfer.

Widget **status lines** of a human take-over — "Routed to human agent" (Siena), "An agent is joining" / a "Live Agent" sender label (DigitalGenius), "Agent connected" / "Waiting for an agent" (Ada), "Waiting for agent to join" (Decagon) — are read on the raw reply (they are chrome, so the cleaned text never contains them) and are always a transfer.

**Stored conversations are re-derived at bake time** with the same classifier ([`conversation-outcome.js`](../runner/conversation-outcome.js) `rederiveHandover`, used by `gen.js`, `scoreboard-preview.js` and `eval-pack.js`), for every vendor: a transfer the old rules missed becomes the handover and the replies after it are re-attributed to the human (not timed, not judged as the AI's); an old "handover" that now reads as an offer becomes an offer; one that reads as nothing is cleared. A conversation the old rules cut short stays short — it is re-labelled, never re-extended.

Before this split every signal ended the conversation. Of 6,885 conversations captured 2026-08-18 → 09-16, 1,748 carried a signal and 794 died before three timed answers; re-classifying the stored text puts ~900 of the 1,748 in the *offer* class and ~130 as regex false positives (e.g. "share your order number? It should start with AL followed by 7 digits"). The same audit found transfers the old patterns missed ("I've passed your request to our team, and a person will follow up"), now caught. Details: [`notes/capture-yield-2026-09-28.md`](../notes/capture-yield-2026-09-28.md).

### Offline auto-replies (since 2026-12-10)

Some live-chat widgets have nobody behind them at capture time, human or AI, and answer every message with the same canned line: *"Nos conseillers étant momentanément indisponibles, nous vous invitons à remplir le formulaire ci-dessus ou à nous contacter pendant nos horaires d'ouverture…"*, *"We're not available right now. Please leave your details so we can get back to you soon!"*. The line lands in about two seconds, so left alone it reads as a fast, fully automated answer. A reply is treated as an offline auto-reply only when all three hold ([`classify.js`](../runner/classify.js) `offlineFormRepeats`), identically for every vendor:

1. it says the staff or the chat is **unavailable** now (unavailable, offline, away, closed, outside opening hours; English and French);
2. it **redirects** to an asynchronous route (fill in the form, leave a message or your details, contact us during opening hours, we will get back to you);
3. the **same reply** comes back to at least two different questions of the conversation (compared after normalising case and whitespace).

Such a turn is **not a timed answer**: it carries no latency and cannot count as automation. A conversation made only of these has no timed answer and is `no_answer` (left out of every aggregate, like the "we're away, leave a message" widgets the runner already refuses to time at capture). When the AI did answer other turns and sent the shopper to the offline form on the rest, the conversation is **deflected**. Condition 3 is what keeps real answers out: an answer that mentions opening hours or a contact form in passing fails condition 1, and an assistant that says once that its advisors are offline and then answers is not a repeat. Stored conversations are re-derived at bake time ([`conversation-outcome.js`](../runner/conversation-outcome.js) `deriveOutcome`), so the rule applies to past captures as well as new ones.

### Channel-deflection penalty (support quality)

A reply whose resolution is *"contact us via email / a contact form / call us"* did **not** help the customer in-channel. When the **majority (≥50%) of an AI's substantive replies** in a conversation push the customer out of channel — i.e. in-chat resolution is effectively impossible — the support-quality checks `s_answered`, `s_outcome`, and `s_no_deflect` are **deterministically failed** ([`eval-score.js`](../runner/eval-score.js) signal gate on `no_deflect`), regardless of the LLM judge's leniency. Detection runs on the chrome-stripped reply and **spares** an *optional* aside after a real in-chat answer ("…if you prefer, you can also email us") and an *in-channel* offer ("contact us here in the chat"). Applied uniformly to every vendor.

## Store selection & neutrality

Every **live, verified** storefront a vendor operates counts — there is no version-tier or performance-based store exclusion keyed to any vendor's name. (A former Gorgias-only "exclude pre-V3 deployments" rule was removed 2026-07-17 for neutrality; it relied on a private flag no third party could verify and had no competitor equivalent.) The only structural exclusions are vendor-blind: non-e-commerce sites (`ecommerce:false`), login-walled/unreachable sites, and per-conversation validity/quarantine gates that apply identically to all vendors.

## Cold sessions

These widgets persist a conversation in their **own cross-origin storage** (`gorgias.chat`, `siena.cx`, `ada.support`, `chat.digitalgenius.com`, Zendesk). This caused warm-session bias in early manual runs. Verified facts (2026-06-30):

- ❌ Clearing the **parent page's** cookies + localStorage + sessionStorage + IndexedDB + caches does **not** reset these chats — the session lives in the widget's partitioned cross-origin storage. (On Glamnetic the Gorgias widget surfaced a months-old prior conversation — handled by a human agent and auto-closed — the moment it opened, despite a clean parent page.)
- ❌ A browser-extension automation **cannot drive a true incognito window** even with "Allow in incognito" enabled — the incognito window never appears to the automation.
- ⚠️ Warm/re-used sessions **inflate latency** — measured: DigitalGenius next-day answer **12.7s cold vs 14.3s warm**.
- ✅ Only **DigitalGenius** stores its session in the parent origin, so it alone is resettable from page scripts.

**The fix:** a fresh browser **profile/container per run**. It has zero storage for any origin (including the widgets'), so every vendor starts cold by construction. That is exactly what the headless runner + monthly CI provides — and why "test in private browsing" is solved by infra, not by the extension.

## Two ways the benchmark is run

1. **Manual / reverse-engineering pass** (how the recorded `data_*.json` and the report were produced): drive each widget live, reverse-engineer its transport, measure with the best per-vendor signal. Higher fidelity per vendor, but warm sessions and (for background tabs) timer throttling limit conversation depth and reliability.
2. **Headless runner** ([`runner/`](../runner)): Playwright, **fresh context per vendor+mode** (cold), **headless** (no tab throttling → reliable timing at 10-turn depth), reads cross-origin frames directly, runs both pools, flags handover, writes JSON. This is the engine for the **monthly** automated run.

## Threats to validity

- **Different stores/domains** — judged in each store's own context; cross-vendor latency is directional.
- **Gorgias on Glamnetic** — a live production storefront (real catalog + guardrails), not a sales-tuned demo. Fairer/tougher, and the session was warm (shopping turns 1–3 untimed).
- **Recorded-answer scoring** — the quality eval scores the captured texts (some paraphrased from live runs).
- **Widget drift** — vendors change DOM/SDK; the runner's `vendors.js` selectors are the maintenance surface and each vendor fails soft (records `null` + `error`).
- **Single test windows** — 2026-06-29/30; the monthly run builds a trend over time.
