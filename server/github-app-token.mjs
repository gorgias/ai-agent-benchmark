#!/usr/bin/env node
// server/github-app-token.mjs: mint a short-lived GitHub App installation token for this repo.
//
// WHY (2026-12-09). The capture machine used to authenticate to GitHub with GIT_TOKEN, a personal
// access token. A PAT is tied to one person's account and to whatever permissions they last gave it:
// on 2026-11-12 it lost "Pull requests" and every nightly publish failed with "Resource not
// accessible by personal access token". A GitHub App installation token belongs to the App, not to a
// person, is scoped to this one repository, and expires after an hour, so a leak is bounded.
//
// Two ways to call it, both from the repo root on the capture box:
//
//   node server/github-app-token.mjs          # prints a token (used by publish.sh for the REST API)
//   git config credential.helper '!node /app/server/github-app-token.mjs'
//                                              # git calls it with "get" and reads username/password
//
// Installation tokens live one hour and a night's run lasts eleven, so nothing may mint once and
// reuse it all night. Every call goes through here; a token is cached on local disk (mode 600) and
// reused only while it has more than 10 minutes left.
//
// Environment (all Fly secrets, never in a file):
//   GH_APP_ID               the App's numeric ID (or its Client ID; both are accepted as the JWT issuer)
//   GH_APP_PRIVATE_KEY      the App's PEM private key; literal "\n" sequences are accepted
//   GH_APP_INSTALLATION_ID  optional; looked up from the repository when absent
//   GIT_REPO                owner/name, default gorgias/ai-agent-benchmark
import { createSign } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API = "https://api.github.com";
const REPO = process.env.GIT_REPO || "gorgias/ai-agent-benchmark";
const CACHE = process.env.GH_APP_TOKEN_CACHE || join(tmpdir(), "gh-app-token.json");
const MIN_LIFETIME_MS = 10 * 60 * 1000;
// The least the nightly publish needs: push a branch, open a pull request, merge it.
const PERMISSIONS = { contents: "write", pull_requests: "write" };

function fail(msg) {
  process.stderr.write(`github-app-token: ${msg}\n`);
  process.exit(1);
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function appJwt(appId, pem) {
  const now = Math.floor(Date.now() / 1000);
  // iat 60s in the past absorbs clock drift; GitHub rejects an exp more than 10 minutes out.
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(pem).toString("base64url")}`;
}

async function gh(method, path, jwt, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "benchmark-capture",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) fail(`${method} ${path} -> ${res.status}: ${json.message || "no message"}`);
  return json;
}

function cached() {
  try {
    const c = JSON.parse(readFileSync(CACHE, "utf8"));
    if (c.repo === REPO && Date.parse(c.expires_at) - Date.now() > MIN_LIFETIME_MS) return c.token;
  } catch {}
  return null;
}

async function mint() {
  const appId = process.env.GH_APP_ID;
  const pem = (process.env.GH_APP_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!appId || !pem.includes("PRIVATE KEY")) fail("GH_APP_ID and GH_APP_PRIVATE_KEY must both be set");
  const jwt = appJwt(appId, pem);
  const inst = process.env.GH_APP_INSTALLATION_ID
    || (await gh("GET", `/repos/${REPO}/installation`, jwt)).id;
  const out = await gh("POST", `/app/installations/${inst}/access_tokens`, jwt, {
    repositories: [REPO.split("/")[1]],
    permissions: PERMISSIONS,
  });
  try {
    const tmp = `${CACHE}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ repo: REPO, token: out.token, expires_at: out.expires_at }), { mode: 0o600 });
    renameSync(tmp, CACHE);
  } catch {}                                 // a cache miss only costs one extra mint
  return out.token;
}

async function token() {
  return cached() || mint();
}

const op = process.argv[2];
if (op === undefined) {
  process.stdout.write(await token());
} else if (op === "get") {
  // git credential helper protocol: answer only for github.com over https.
  const input = readFileSync(0, "utf8");
  const host = /^host=(.*)$/m.exec(input)?.[1];
  if (host && host !== "github.com") process.exit(0);
  process.stdout.write(`username=x-access-token\npassword=${await token()}\n`);
} else {
  process.exit(0);                           // "store" / "erase": nothing to do, the token is ours
}
