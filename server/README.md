# The daily loop (one box, end to end)

One scheduled Machine runs the whole thing and nothing needs a laptop:

```
source-merchants.mjs   +2 verified storefronts per vendor
        ↓
balance.mjs → run.js   balanced capture → results/<date>/conv/  ── git push every 10 min
        ↓
healthcheck.mjs        anomalies → Slack, and writes the publish verdict
        ↓
publish.sh             eval-pack → judge-api → eval-merge → integrity-check
                       → gen.js → verify-data (HARD GATE) → git push
                       → vercel deploy → verify-live.mjs (live == local)
```

## What stops a bad board going out

Capture used to push raw conversations and stop there, and publishing lived on a laptop — so the
box *couldn't* publish a bad board. Closing the loop gives that separation up, so the protection is
now explicit and in-band:

| Guard | Refuses to publish when |
|---|---|
| `verify-data.js` — the hard gate | judge coverage < 90%, or any impossible statistic |
| healthcheck verdict | latency inflated across ≥3 vendors — that is our box, not the vendors, and nothing downstream filters it |
| evidence verification in `judge-api.mjs` | a passing check cites a quote that is not in the transcript |
| `verify-live.mjs` | the deployed page does not match what was baked |

A failed gate still commits the judging work — scores cost money — but reverts the baked artifacts,
so the repo never carries a board that did not pass. **A stale board is a far cheaper failure than
a wrong one**, and every guard is written to prefer staleness.

## The judge

`runner/judge-api.mjs` scores conversations through the Anthropic API, reading the rubric from
`runner/eval-rubric.md` so the spec stays versioned in one place. It is a drop-in for the Claude
Code subagent judges: same blind batches in, same `scored-*.json` out.

- **Blind by construction** — batches arrive anonymized from `eval-pack.js`; nothing re-introduces
  vendor identity, and `map-*.json` is never shown to a judge.
- **One conversation per call** — not for cost, for correctness: a batch-sized call invites scoring
  relative to neighbours, and one truncation loses the whole batch.
- **Evidence verified in code** — the rubric says a passing check must quote the transcript. Every
  quote is checked against the transcript and the check is demoted to `fail` if it is not there.
  Without this, "no quote → no credit" only catches *empty* quotes, not invented ones.

Cost is roughly **$0.09/conversation** on `claude-opus-4-8` (~$6/night at 70/day), most of it
output tokens. `JUDGE_MAX` caps a night. To trade cost for a different model, set `JUDGE_MODEL` —
but run the calibration below first.

### Before you change the judge model or prompt

Rankings run over a trailing 120-day window, so the corpus always mixes conversations scored at
different times. A judge that is systematically harsher or softer than the previous one moves every
vendor for a reason that has nothing to do with vendor behaviour, and it lands hardest on whoever
was captured most recently. Nothing else we check would catch it.

```bash
node runner/eval-pack.js /tmp/calib 6 --rejudge-file cohort.json   # already-scored conversations
node runner/judge-api.mjs /tmp/calib
node server/judge-calibrate.mjs /tmp/calib
```

The API judge was accepted on this basis: **bias −0.5 pts, r = 0.92** against a 22-conversation
cohort spanning 0–100 in both lanes — indistinguishable from the subagent judges that built the
corpus. Re-run it whenever the judge changes.

## What to run it on

A small **dedicated** VPS beats a shared CI runner here, because the headline metric is latency:
noisy neighbours inflate every measurement.

| Option | Fit |
|---|---|
| **Dedicated VPS, 4 vCPU / 8 GB** (Hetzner, OVH…) | **Recommended.** ~€5–20/mo, full control, quiet CPU, stable IP. |
| Fly.io machine | Fine, scale-to-zero, slightly more moving parts. |
| GitHub Actions | Avoid for latency data — shared runners vary run-to-run. |

5 concurrent conversations fit comfortably in 4 vCPU / 8 GB.

## Setup

```bash
# 1. On the server: clone with a deploy key that has PUSH rights (capture pushes raw convs)
git clone git@github.com:gorgias/ai-agent-benchmark.git && cd ai-agent-benchmark

# 2. Either Docker…
docker build -f server/Dockerfile -t benchmark-capture .
docker run --rm -v ~/.ssh:/root/.ssh:ro benchmark-capture

# 3. …or bare metal
cd runner && npm ci && npx playwright install --with-deps chromium && cd ..
sudo apt-get install -y xvfb
bash server/capture.sh
```

Nightly, via cron (02:00 server time):

```cron
0 2 * * * cd /home/bench/ai-agent-benchmark && CAPTURE_LOG=/var/log/benchmark-capture.log bash server/capture.sh
```

Knobs (all optional — the defaults are the balanced ones): `INCLUDE`, `BUDGET`, `CONCURRENCY`,
`STORE_TIMEOUT_MIN`, `LOAD_CAP`, `BUDGET_SECONDS`, `SOURCING_TIMEOUT`, `PIPELINE_MAX_SECONDS`.
**Leave `TARGET` unset** so the adaptive water-line applies: level every vendor up to the current leader, and inside each
vendor feed the least-captured storefront first.

## Validate before you trust the data

Two things differ on a server and both can silently corrupt results. Check them on the first run:

1. **Latency parity.** Capture the same 2–3 stores on the server and on the laptop the same day,
   then compare p75 per vendor. A dedicated box should be equal or slightly faster. If the server
   is materially slower, the box is undersized or throttled — fix that before mixing the data
   into the board, otherwise the time series shows a step change that is pure infrastructure.
2. **IP reputation.** Datacenter ranges hit more bot walls than a home connection. After the
   first run, check `driver-triage.json` for a jump in `RECAPTCHA_WALL` / `HUMAN_FRONT_DOOR`
   classifications versus the laptop baseline. If a vendor walls only on the server, that is an
   infrastructure artifact, not vendor behaviour — do not let it score as a failure.

## Secrets the box needs

All via `fly secrets set` — never in a file, never in the image.

| Secret | Without it |
|---|---|
| `GH_APP_ID` + `GH_APP_PRIVATE_KEY` (GitHub App installed on the repo, Contents + Pull requests: write; `GH_APP_INSTALLATION_ID` optional) | captures stay on the volume and never reach the board. A `GIT_SSH_KEY` deploy key can still push, but cannot open the publish pull request |
| `GIT_SIGNING_KEY` | the repo rules reject unsigned commits, so the night only survives in `/data/unpushed` |
| `ANTHROPIC_API_KEY` | nothing is judged, so nothing publishes; captures still accumulate |
| `VERCEL_TOKEN` | the board is baked, gated and pushed, but the live site stays stale |
| `SITE_PASSWORD` | the deploy happens but cannot be read back, so it reports **UNVERIFIED** rather than success |
| `SLACK_WEBHOOK_URL` | alerts print to the log instead of reaching anyone |
| `DEADMAN_URL` | **a stall is silent again** — the heartbeat pings are skipped, so nothing outside the box notices a run that never finishes |

Each missing secret degrades one step and says so loudly — none of them fail silently.

`DEADMAN_URL` is the odd one out and worth understanding: it is the only alerting path that does
not run on this box. Every other alert here is in-band, which means none of them can fire when the
box itself is the thing that failed. It is also the least privileged secret in the table — the
worst anyone can do with the URL is post a healthy ping and suppress an alert; it grants no access
to the machine, the repo or the board.

---

# The full daily stack

Four stages in one wake-up, run by `server/pipeline.sh`. Ordered, not independent — sourcing must
finish before capture reads `vendors.js`, and publishing must not start until capture is done — but
each stage fails without taking the next one down.

| # | Stage | What it does | Fails how |
|---|---|---|---|
| 0 | missed-night check | Compares the last capture on disk to today; reports a gap to Slack | Silent. It is a report, not a gate. |
| 1 | `source-merchants.mjs` | Finds up to 2 NEW verified storefronts per vendor, appends them to `vendors.js` | Adds nothing. Capture continues on the existing store list — **bounded by `SOURCING_TIMEOUT` (30m), see below.** |
| 2 | `balance.mjs` → `run.js` | Balanced capture → pushes raw conversations every 10 min | No new conversations. The board still republishes with what exists. |
| 3 | `healthcheck.mjs` | Anomalies → Slack; writes the publish verdict | Publish proceeds; the verdict file is rewritten every run so it can never go stale. |
| 4 | `publish.sh` | Judge → merge → bake → gate → push → deploy → verify | Board stays as it was. Judging work is still committed. |

Everything runs on one scale-to-zero Machine, so a whole day costs one boot.

Why one script rather than four scheduled jobs: on scale-to-zero compute the container only exists
for the length of one invocation, so sequencing in-process is both cheaper (one boot) and safer
(no window where two stages overlap on the same volume).

## Deploy-on-merge: merged PRs go live within minutes

The nightly publish is the only writer of the board, which used to mean a merged PR — even a
presentation-only one — sat invisible until tonight's run. `DEPLOY_ON_MERGE=1` (fly.toml) closes
that gap: at the start of each nightly wake-up, a bounded poller (15 min) watches for a master
commit that changed the BAKED artifacts (report.html / takeaways.html / conv-text.json) since the
last deploy marker, and runs `server/deploy-on-merge.sh`:

1. re-bake from committed data (gen.js reads runner/results + eval-scores, both on master),
2. run the SAME quality gate the nightly publish runs (verify-data.js) — a PR that breaks the
   bake is blocked and the live site keeps the last good board,
3. deploy to Vercel, verify live == local, post to Slack.

Keyed on the baked files, not "master moved": capture pushes raw conversations to master every
10 minutes, and those never change the live site — keying on them would re-deploy all night.
Judging stays nightly-only, so a merge deploy can never put unscored conversations on the board;
it re-bakes from already-scored data. The script never pushes to git.

To deploy a merged PR immediately (outside the nightly window), SSH/Fly-console in and run:

```bash
bash server/deploy-on-merge.sh
```

## Scheduling: use Fly's own scheduler

GitHub Actions is **disabled for this repository by the `gorgias` organization** (the API returns
`409 — GitHub Actions is disabled on this repository by the organization`). A repo admin cannot
override it; only an org owner can. `.github/workflows/nightly-capture.yml` is therefore inert
and kept only in case that policy changes.

Fly schedules Machines natively, which is better here anyway — no external scheduler, no Fly token
stored in a third-party system, one less thing to expire:

```bash
fly machine update <machine-id> --schedule daily -a gorgias-benchmark-capture
```

Create or update the machine at the hour you want the run to happen: Fly repeats it on roughly
that cadence. Aim for local night in the US (the market being measured), and remember the
anti-collision lock means a stray extra trigger exits harmlessly instead of corrupting latencies.

## Every stage needs a wall clock, not just capture

**2026-08-24 → 2026-08-27: four nights with no data, no alert, nothing in the log.** Worth reading
before adding a stage, because the shape of the failure generalises.

Sourcing wedged inside stage 1 — a storefront that never settles, and while `page.goto()` is capped
at 45s, `page.evaluate()` and `ctx.close()` on a stuck renderer are not. Stage 1's "a failure here
must not stop capture" was enforced by `|| say …`, which catches a non-zero **exit** and cannot see
a **hang**. Three things then compounded:

1. **The run never ended**, so it never reached capture, the healthcheck, or publish.
2. **The machine stayed `STATE=started`**, and `--schedule daily` starts a *stopped* machine. An
   already-started one has nothing to start, so every following night was a silent no-op. The
   wedged process was also the thing holding the schedule slot shut — one hang cost four nights.
3. **Alerting is downstream of the hang.** `healthcheck.mjs` is stage 3 and `SLACK_WEBHOOK_URL` was
   set and working; it simply never ran. Working alerting produced four days of total silence.

Fixed by bounding stage 1 the way stage 2 was always bounded (`SOURCING_TIMEOUT`, default 1800s;
capture uses `CAPTURE_SECONDS`), and by sweeping the orphaned Chromium a killed sourcing run leaves
behind **before** capture starts — stray browsers competing for CPU inflate measured p75 latency,
which is the headline metric. That sweep is deliberately narrow, because AGENTS.md rule 8 says
never `pkill` a capture driver: it runs pre-capture, matches headless Chromium only (sourcing is
headless; capture is headed under xvfb), and refuses to act at all if a driver is somehow alive.

Point 3 needed a different shape of fix, because **nothing in-band can page you when the box
itself is the thing that failed** — any alerter living in `pipeline.sh` reproduces cause 3 in a new
form. Three layers now cover it, and only the first is a real dead-man's switch:

| Layer | Catches | Cannot catch |
|---|---|---|
| `DEADMAN_URL` heartbeat (`/start`, done, `/fail`) — **out-of-band** | Everything, including a machine that never booted, a scheduler that stopped firing, or a Fly outage. The service pages when the ping does not arrive. | Nothing, as long as the service itself is up. |
| `PIPELINE_MAX_SECONDS` global wall clock | Any stall inside the run. Guarantees the Machine EXITS, so the schedule slot always reopens. | A machine that never started. It is containment, not detection. |
| Stage-0 missed-night report | Announces the size of a gap on the recovery run. | The gap itself — it can only speak when a run happens. A complement, never the answer. |

The wall clock's default sits just **under** the anti-collision lock's staleness threshold
(`CAPTURE_SECONDS + 5400`), which buys a property the lock could not previously promise: a run can
never outlive its own lock, so "stale lock — taking over" can no longer fire against a run that is
still alive.

The heartbeat pings **done on any exit code**, not just zero. It measures whether the run
*finished*, which is a different question from whether the run was *happy* — and the second
question already has an answer in Slack. A pager that duplicates a channel you already read is a
pager you learn to ignore.

**The rule this leaves behind: every unattended stage gets a wall clock, and a stage that can hang
must be able to be killed without taking the run with it.** `||` is not a timeout.

## Running a one-off by hand (read this first)

```bash
fly machine run <image> -a gorgias-benchmark-capture --rm --restart no \
  --entrypoint /usr/bin/env -- <command>
```

Three traps, each of which cost a real incident:

1. **`--restart no` is mandatory.** A one-off machine does NOT inherit the policy from `fly.toml`
   or from the scheduled machine. Without it the default is `on-failure`, and since the pipeline
   exits non-zero to *report* problems, the machine reboots and re-runs the whole capture in a
   loop. Observed live: an integration run exited 1, rebooted, and started capturing again.
2. **`fly machine run` silently ignores `--command`** and runs the image's default CMD — which is
   the full pipeline. Pass the command positionally after `--`. Without `--`, flags like `--yes`
   and `-c` are swallowed by flyctl's own parser (`-c` is `--config`).
3. **A one-off has no volume**, so it never sees the anti-collision lock on `/data` and can start a
   second concurrent capture — which inflates every measured latency. `pipeline.sh` refuses to run
   without the volume for exactly this reason; only override with `REQUIRE_VOLUME=0` when you know
   the scheduled machine is stopped.

## Why 200/day, and the two separate levers behind it

Two independent problems were found and fixed on 2026-08-12 after two unattended runs came in at
12 and 17 valid conversations against the then-70/day target — worth understanding because they
point at two different knobs, and conflating them leads to the wrong fix:

- **Yield (% of attempts that produce a valid conversation).** The store-least-captured-first pick
  (below) kept re-selecting storefronts that were structurally dead, and `genericOpenChat` scanned
  for the chat launcher once at a fixed 2500ms — a race some heavier stores lost *every* time, not
  intermittently. Both fixed: dead stores auto-park after repeated 0-valid runs, and the launcher
  scan now polls for up to 9s. On top of that, `CONCURRENCY=5` — 5 headless Chromium contexts
  rendering modern storefronts at once — was starved on the original 2-vCPU machine; three
  previously-100%-dead stores captured cleanly at `concurrency=1` with identical driver code,
  isolating CPU contention rather than a driver bug. Fixed by moving to `performance-4x`.
- **Throughput (total attempts within the window).** `CONCURRENCY` cannot be raised past 5 to buy
  this — it is a structural ceiling, not a CPU one: more simultaneous sessions against the same
  store's backend risks inflating the vendor's *measured* latency past what a real shopper would
  see, and latency is the headline metric. A bigger machine cannot lift this ceiling, which is why
  `performance-4x` (not 8x or 16x) is the right size — enough dedicated CPU per browser context,
  no more. The only safe lever for more attempts is a longer wall-clock window.

**The first sizing pass (2026-08-12, 5.5h for a 150/day target) undershot.** It assumed a ~29
valid/hour historical mean; actual production yield over the following week ran 68–90/day (mean
~80), because total attempts/hour is itself capped around **26–31/hr** — a structural ceiling from
`STORE_TIMEOUT_MIN` (18min) × ~10 conversations per store-call, independent of window length — and
yield only climbed from 46% to 67% over the week as dead-store auto-park matured. A longer window
multiplies whatever the achieved valid/hour rate is; it does not fix a low rate.

**2026-08-18 resize (200/day, `CAPTURE_SECONDS` 5.5h → 11h)** is sized off that observed rate
(~15–17.5 valid/hour late in the week) with a margin, not off the same optimistic theoretical calc
that missed last time — and it ships alongside ~30 newly-verified storefronts
(`server/source-merchants.mjs`, see the "Auto-sourced" blocks in `runner/vendors.js`) and a couple
of individual driver fixes, both of which should lift the achieved rate further but were not yet
measured at resize time. **Check actual yield after a few days and retune `CAPTURE_SECONDS` rather
than trusting either sizing pass blindly** — the historical-mean and the observed-rate methods have
each been wrong once now.

A run that has to sprint is a run that inflates its own latency measurements — window length, not
concurrency, is the only lever that buys more volume without corrupting the headline metric.

A run that has to sprint is a run that inflates its own latency measurements — the 5.5h window, not
a higher concurrency, is what buys the extra volume.

## How equality is enforced (both dimensions)

Two nested water-fills, both in `runner/tools/balance.mjs`, both vendor-blind:

1. **Across vendors** — always feed the vendor furthest below the water-line. With `TARGET` unset
   the line is the *current leader's count*, so the field levels up toward the front-runner and
   the line can never go stale. (A hardcoded `TARGET` is what silently turned the daily job into
   a no-op: every vendor had grown past it except one.)
2. **Across stores, inside the chosen vendor** — always feed that vendor's *least-captured*
   storefront, with rotation only as a tiebreak. Before this, the store pick was a round-robin
   whose index reset every process, so head-of-list stores were captured repeatedly and 72
   eligible storefronts had never been captured at all — one store owned 40–100% of several
   vendors' data, which makes a vendor's score a single merchant's score.

A never-captured store failing does **not** charge its vendor a strike: freshly sourced stores are
unproven by construction, and penalising the vendor for them retired healthy vendors.

## Slack alerts — what actually pages you

Each check exists because that failure happened and produced *valid-looking logs with no error*.
Silence is the enemy, so the alerter looks for the silence.

| Check | Catches |
|---|---|
| Yield vs `DAILY_TARGET` | The silent no-op: stale ceiling, dead widget set, crashed balancer |
| Hollow-capture rate | Our driver misreading a widget (text captured, no timed answer) |
| Store concentration | A vendor's score collapsing onto one storefront |
| Newly parked stores | Driver regressions — and 3+ at once means an environment problem, not 3 vendors breaking |
| Latency drift vs 7-day p75 | **An undersized or throttled server** — the one failure that silently corrupts the headline metric |
| Judge coverage | The queue growing before the gate blocks a deploy |
| Provider mismatch/ambiguous | A store that switched vendors, or a second widget answering — scores landing on the wrong vendor |

Two more come from `pipeline.sh` itself rather than from the healthcheck, because they describe
failures that stop the run before stage 3 is ever reached:

| Check | Catches |
|---|---|
| Missed-night report (stage 0) | A gap since the last capture — the recovery run says how many nights were lost |
| Wall-clock kill (`PIPELINE_MAX_SECONDS`) | A stage that hung, announced as the Machine is stopped so tomorrow's run can start |

Set `SLACK_WEBHOOK_URL` (an incoming webhook — no MCP, no OAuth on the server). Without it the
report prints to stdout, which is also what `--dry` does.

## The candidate feed for sourcing

Sourcing needs a **tech-detection dataset, not an LLM** — the server makes zero LLM calls.
Preference order:

1. `STORELEADS_API_KEY` — query merchants by *detected* chat technology. This is the right source:
   it reflects what is installed, not what a vendor claims in marketing.
2. `server/candidates.json` — `{ "Vendor": ["https://store.com", …] }`, a manual or exported seed.

The feed only proposes. **Acceptance is always the same live check**, so a bad feed cannot reach
the board: a real browser loads the storefront cold, the vendor's widget host must load, and a
launcher must actually be **visible**. "Present" is not enough — a vendor can ship a non-chat
bundle that mounts hidden containers with no chat API at all, and one such store had been scoring
as that vendor's chat for 51 conversations. Stores where a second chat widget also loads are
recorded with a note so the driver targets the right launcher rather than guessing.
