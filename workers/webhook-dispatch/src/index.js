const MAX_BODY_BYTES = 64 * 1024;
const API = "https://api.github.com";

// Compares every byte even on mismatch so the response time does not leak the secret's prefix.
export function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a ?? "");
  const y = enc.encode(b ?? "");
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

export function parseTargets(raw) {
  return (raw ?? "")
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = /^([^/\s:@]+)\/([^/\s:@]+):([^@\s]+)(?:@(\S+))?$/.exec(entry);
      if (!match) return { entry, error: "invalid target" };
      const [, owner, repo, workflow, ref] = match;
      return { entry, owner, repo, workflow, ref };
    });
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "kings-workers-webhook-dispatch",
  };
}

async function dispatch(target, token) {
  const { owner, repo, workflow } = target;
  let { ref } = target;
  const headers = githubHeaders(token);
  if (!ref) {
    const res = await fetch(`${API}/repos/${owner}/${repo}`, { headers });
    if (!res.ok) return { status: "failed", detail: `default branch lookup: ${res.status}` };
    ref = (await res.json()).default_branch;
  }
  const res = await fetch(
    `${API}/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
    { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ ref }) },
  );
  return res.status === 204
    ? { status: "dispatched", ref }
    : { status: "failed", detail: `dispatch: ${res.status}` };
}

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const PAGE_ID = /^[0-9a-f]{32}$/;
const PR_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/;

// Only the page id is taken from the body, and only to look the page up through the Notion API
// with the Worker's own token: what the body claims about the page is never used.
export function pageIdFrom(body) {
  const candidates = [body?.data?.id, body?.entity?.id, body?.page_id, body?.id];
  for (const value of candidates) {
    const id = typeof value === "string" ? value.replaceAll("-", "").toLowerCase() : "";
    if (PAGE_ID.test(id)) return id;
  }
  return null;
}

export function parsePrUrl(value) {
  const match = PR_URL.exec((value ?? "").trim());
  return match ? { owner: match[1], repo: match[2], number: Number(match[3]) } : null;
}

async function prOfPage(pageId, env) {
  const res = await fetch(`${NOTION_API}/pages/${pageId}`, {
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION },
  });
  if (!res.ok) return { error: `notion page lookup: ${res.status}` };
  const property = (await res.json()).properties?.[env.NOTION_PR_PROPERTY];
  const pr = parsePrUrl(property?.url);
  return pr ?? { error: `page has no pull request URL in '${env.NOTION_PR_PROPERTY}'` };
}

// The evidence job shows as "pipeline / Evidence / evidence / evidence" when called through reusable
// workflows: it is the job whose name has a "/"-separated segment equal to "evidence", any case.
export function isEvidenceJob(name) {
  return (name ?? "").split("/").some((segment) => segment.trim().toLowerCase() === "evidence");
}

// Re-runs only the evidence job of the PR's head commit, wherever its workflow lives; GitHub re-runs
// the jobs that depend on it (such as the result job) with it, and nothing else runs.
async function rerunEvidenceJob({ owner, repo, number }, token) {
  const headers = githubHeaders(token);
  const base = `${API}/repos/${owner}/${repo}`;
  const prRes = await fetch(`${base}/pulls/${number}`, { headers });
  if (!prRes.ok) return { status: "failed", detail: `pull request lookup: ${prRes.status}` };
  const pull = await prRes.json();
  // A draft starts no pipeline, so there is nothing to re-run and the sweep would not help either.
  if (pull.draft) return { status: "draft", pr: number };
  const runsRes = await fetch(`${base}/actions/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=100`, { headers });
  if (!runsRes.ok) return { status: "failed", detail: `runs lookup: ${runsRes.status}` };
  const runs = ((await runsRes.json()).workflow_runs ?? []).sort((a, b) => b.id - a.id);
  for (const run of runs) {
    const jobsRes = await fetch(`${base}/actions/runs/${run.id}/jobs?per_page=100`, { headers });
    if (!jobsRes.ok) return { status: "failed", detail: `jobs lookup: ${jobsRes.status}` };
    const job = ((await jobsRes.json()).jobs ?? []).find((j) => isEvidenceJob(j.name));
    if (!job) continue;
    // A run still in progress reads the evidence when it gets there, so it is already current.
    if (run.status !== "completed") return { status: "in progress", pr: number, run: run.id };
    const res = await fetch(`${base}/actions/jobs/${job.id}/rerun`, { method: "POST", headers });
    return res.status === 201
      ? { status: "rerun", pr: number, run: run.id, job: job.id }
      : { status: "failed", detail: `rerun: ${res.status}` };
  }
  return { status: "failed", detail: `no evidence job in a pull_request run of #${number}` };
}

async function readBody(request) {
  try {
    const text = await request.text();
    return text.length > MAX_BODY_BYTES ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

// Resolves the one PR behind the call; null means "fall back to dispatching every target".
async function targetedRerun(request, env) {
  if (!env.NOTION_TOKEN || !env.NOTION_PR_PROPERTY) return null;
  const pageId = pageIdFrom(await readBody(request));
  if (!pageId) return null;
  const pr = await prOfPage(pageId, env);
  if (pr.error) {
    console.log(JSON.stringify({ page: pageId, fallback: pr.error }));
    return null;
  }
  const result = await rerunEvidenceJob(pr, env.GITHUB_TOKEN);
  const repo = `${pr.owner}/${pr.repo}`;
  console.log(JSON.stringify({ page: pageId, repo, ...result }));
  if (result.status === "failed") return null;
  return { repo, ...result };
}

const GITHUB_MAX_BODY_BYTES = 1024 * 1024;
const MAX_ATTEMPT = 3;
const NOTION_HOSTS = ["notion.so", "notion.site", "app.notion.com"];
const NOTION_PAGE_ID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;

// X-Hub-Signature-256 is "sha256=" + hex HMAC of the raw body; compared in constant time.
export async function validSignature(rawBody, header, secret) {
  if (!secret || !/^sha256=[0-9a-f]{64}$/i.test(header ?? "")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  return safeEqual(expected, header.toLowerCase());
}

// Same rule as the evidence check: the text under the heading, up to the next heading of the same
// or a higher level; only Notion links count, and only the page id in the path (the query may carry a view id).
export function evidencePageIds(body, section) {
  const wanted = section.trim().toLowerCase();
  let level = null;
  const collected = [];
  for (const line of (body ?? "").split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (level === null) {
      if (heading && heading[2].trim().toLowerCase() === wanted) level = heading[1].length;
      continue;
    }
    if (heading && heading[1].length <= level) break;
    collected.push(line);
  }
  const ids = [];
  for (const raw of collected.join("\n").match(/https?:\/\/[^\s)\]>"']+/g) ?? []) {
    let url;
    try { url = new URL(raw.replace(/[.,;]+$/, "")); } catch { continue; }
    const host = url.hostname.toLowerCase();
    if (!NOTION_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) continue;
    const found = url.pathname.match(NOTION_PAGE_ID);
    const id = found?.at(-1)?.replaceAll("-", "").toLowerCase();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function evidenceApproved(ids, env) {
  const property = env.NOTION_STATUS_PROPERTY || "Status";
  const approved = env.NOTION_APPROVED_STATUS || "Approved";
  for (const id of ids) {
    const res = await fetch(`${NOTION_API}/pages/${id}`, {
      headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION },
    });
    if (!res.ok) return { error: `notion page lookup: ${res.status}` };
    const prop = (await res.json()).properties?.[property];
    const status = prop?.[prop?.type]?.name;
    if (!["status", "select"].includes(prop?.type) || status !== approved) return { approved: false, page: id, status: status ?? null };
  }
  return { approved: true };
}

// A finished failed run: if its evidence job is the failed one and the evidence has since been
// approved in Notion, re-runs that job (GitHub cannot re-run a job while its run is in progress).
async function onWorkflowRun(payload, env) {
  const run = payload.workflow_run;
  const number = run.pull_requests?.[0]?.number;
  const repo = payload.repository?.full_name;
  if (!number || !repo) return { status: "ignored", detail: "no pull request in the run" };
  if ((run.run_attempt ?? 1) > MAX_ATTEMPT) return { status: "attempt limit", repo, pr: number, attempt: run.run_attempt };
  const headers = githubHeaders(env.GITHUB_TOKEN);
  const base = `${API}/repos/${repo}`;
  const jobsRes = await fetch(`${base}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, { headers });
  if (!jobsRes.ok) return { status: "failed", detail: `jobs lookup: ${jobsRes.status}` };
  const job = ((await jobsRes.json()).jobs ?? []).find((j) => isEvidenceJob(j.name));
  if (!job) return { status: "no evidence job", repo, pr: number, run: run.id };
  if (job.conclusion !== "failure") return { status: "evidence job did not fail", repo, pr: number, run: run.id };
  const prRes = await fetch(`${base}/pulls/${number}`, { headers });
  if (!prRes.ok) return { status: "failed", detail: `pull request lookup: ${prRes.status}` };
  const pull = await prRes.json();
  // A newer push has its own run, and a closed or draft PR has nothing to unblock.
  if (pull.state !== "open" || pull.draft || pull.head?.sha !== run.head_sha) return { status: "stale", repo, pr: number, run: run.id };
  const ids = evidencePageIds(pull.body, env.EVIDENCE_SECTION || "Evidence");
  if (!ids.length) return { status: "no evidence linked", repo, pr: number };
  const check = await evidenceApproved(ids, env);
  if (check.error) return { status: "failed", detail: check.error };
  if (!check.approved) return { status: "evidence pending", repo, pr: number, page: check.page, evidence: check.status };
  const res = await fetch(`${base}/actions/jobs/${job.id}/rerun`, { method: "POST", headers });
  return res.status === 201
    ? { status: "rerun", repo, pr: number, run: run.id, job: job.id }
    : { status: "failed", detail: `rerun: ${res.status}` };
}

// Always 2xx once the signature is good: a 5xx would make GitHub flag the delivery as failed.
async function handleGithub(request, env) {
  const raw = await request.text();
  if (!(await validSignature(raw, request.headers.get("X-Hub-Signature-256"), env.GITHUB_WEBHOOK_SECRET))) {
    return json({ error: "unauthorized" }, 401);
  }
  const event = request.headers.get("X-GitHub-Event");
  let result = { status: "ignored", event };
  try {
    const payload = JSON.parse(raw);
    const run = payload.workflow_run;
    if (event === "workflow_run" && payload.action === "completed" && run?.event === "pull_request" && run.conclusion === "failure") {
      result = !env.NOTION_TOKEN
        ? { status: "failed", detail: "NOTION_TOKEN is not set" }
        : await onWorkflowRun(payload, env);
    }
  } catch (err) {
    result = { status: "failed", detail: err.message };
  }
  console.log(JSON.stringify({ route: "github", event, ...result }));
  return json(result, 200);
}

const json = (body, status) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export default {
  async fetch(request, env) {
    const response = await handle(request, env);
    // Tells which release is actually live, not just which one was tagged.
    if (env.VERSION) response.headers.set("X-Worker-Version", env.VERSION);
    return response;
  },
};

async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/github") {
    const length = Number(request.headers.get("Content-Length") ?? 0);
    return length > GITHUB_MAX_BODY_BYTES ? json({ error: "payload too large" }, 413) : handleGithub(request, env);
  }
  if (request.method !== "POST" || url.pathname !== "/") {
    return json({ error: "method not allowed" }, 405);
  }
  if (!safeEqual(request.headers.get("X-Webhook-Secret"), env.WEBHOOK_SECRET) || !env.WEBHOOK_SECRET) {
    return json({ error: "unauthorized" }, 401);
  }
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > MAX_BODY_BYTES) return json({ error: "payload too large" }, 413);

  const targets = parseTargets(env.TARGETS);
  const targeted = await targetedRerun(request, env).catch((err) => {
    console.log(JSON.stringify({ fallback: err.message }));
    return null;
  });
  if (targeted) return json({ results: [targeted] }, 200);

  const results = await Promise.all(
    targets.map(async (target) => {
      const result = target.error
        ? { status: "failed", detail: target.error }
        : await dispatch(target, env.GITHUB_TOKEN).catch((err) => ({ status: "failed", detail: err.message }));
      console.log(JSON.stringify({ target: target.entry, ...result }));
      return { target: target.entry, ...result };
    }),
  );
  const failed = results.some((r) => r.status !== "dispatched");
  return json({ results }, failed ? 502 : 200);
}
