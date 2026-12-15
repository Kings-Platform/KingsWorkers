import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { safeEqual, parseTargets, pageIdFrom, parsePrUrl, isEvidenceJob, evidencePageIds } from "../src/index.js";

const env = { WEBHOOK_SECRET: "s3cret", GITHUB_TOKEN: "tok", TARGETS: "o/r:w.yml@main" };
const realFetch = globalThis.fetch;
let calls;

function mockFetch(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
}
const call = (extra = {}, e = env) =>
  worker.fetch(new Request("https://webhook.test/", { method: "POST", headers: { "X-Webhook-Secret": "s3cret" }, ...extra }), e);

beforeEach(() => mockFetch(() => new Response(null, { status: 204 })));
afterEach(() => { globalThis.fetch = realFetch; });

test("safeEqual", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", "abc"), false);
  assert.equal(safeEqual(null, "abc"), false);
});

test("parseTargets handles separators, ref and invalid entries", () => {
  const out = parseTargets("a/b:x.yml@dev, c/d:y.yml\n\ne/f:z.yml@feature/x,bogus");
  assert.deepEqual(out[0], { entry: "a/b:x.yml@dev", owner: "a", repo: "b", workflow: "x.yml", ref: "dev" });
  assert.equal(out[1].ref, undefined);
  assert.equal(out[2].ref, "feature/x");
  assert.equal(out[3].error, "invalid target");
  assert.equal(out.length, 4);
});

test("rejects non-POST with 405", async () => {
  const res = await worker.fetch(new Request("https://webhook.test/", { method: "GET" }), env);
  assert.equal(res.status, 405);
});

test("rejects missing or wrong secret with 401 and does not call GitHub", async () => {
  assert.equal((await call({ headers: {} })).status, 401);
  assert.equal((await call({ headers: { "X-Webhook-Secret": "nope" } })).status, 401);
  assert.equal((await call({}, { ...env, WEBHOOK_SECRET: "" })).status, 401);
  assert.equal(calls.length, 0);
});

test("rejects oversized body with 413", async () => {
  const res = await call({ headers: { "X-Webhook-Secret": "s3cret", "Content-Length": "70000" }, body: "x" });
  assert.equal(res.status, 413);
});

test("dispatches with explicit ref and GitHub headers", async () => {
  const res = await call({ body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.github.com/repos/o/r/actions/workflows/w.yml/dispatches");
  assert.deepEqual(JSON.parse(calls[0].init.body), { ref: "main" });
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok");
  assert.equal(calls[0].init.headers["User-Agent"], "kings-workers-webhook-dispatch");
  assert.equal(calls[0].init.headers["X-GitHub-Api-Version"], "2022-11-28");
});

test("looks up the default branch when ref is omitted", async () => {
  mockFetch((url) =>
    url.endsWith("/repos/o/r") ? Response.json({ default_branch: "trunk" }) : new Response(null, { status: 204 }));
  const res = await call({}, { ...env, TARGETS: "o/r:w.yml" });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].init.body), { ref: "trunk" });
});

test("partial failure returns 502 with per-target status", async () => {
  mockFetch((url) => new Response(null, { status: url.includes("/o/bad/") ? 404 : 204 }));
  const res = await call({}, { ...env, TARGETS: "o/ok:w.yml@main,o/bad:w.yml@main,nonsense" });
  assert.equal(res.status, 502);
  const { results } = await res.json();
  assert.deepEqual(results.map((r) => r.status), ["dispatched", "failed", "failed"]);
});

test("a thrown fetch is reported as a failed target", async () => {
  mockFetch(() => { throw new Error("network"); });
  const res = await call();
  assert.equal(res.status, 502);
});

describe("targeted re-run from a Notion page", () => {
  const PAGE = "4328775d85658130b8bcdd90a164d72f";
  const nenv = { ...env, TARGETS: "o/r:pre-merge.yml@main", NOTION_TOKEN: "ntok", NOTION_PR_PROPERTY: "PR" };
  const run = (id, extra = {}) => ({ id, status: "completed", conclusion: "success", ...extra });
  const EVIDENCE = "pipeline / Evidence / evidence / evidence";

  // jobs maps a run id to the job names it has; job ids are run id * 10 + position.
  function github({ prUrl = "https://github.com/o/r/pull/7", draft = false, runs = [], jobs = {}, rerunStatus = 201,
    notionStatus = 200, pullStatus = 200 } = {}) {
    mockFetch((url) => {
      if (url.startsWith("https://api.notion.com/")) {
        return new Response(JSON.stringify({ properties: { PR: { type: "url", url: prUrl } } }), { status: notionStatus });
      }
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ draft, head: { sha: "abc" } }), { status: pullStatus });
      if (url.includes("/actions/runs?")) return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
      const ofRun = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
      if (ofRun) {
        const names = jobs[ofRun[1]] ?? [];
        return new Response(JSON.stringify({ jobs: names.map((name, i) => ({ id: Number(ofRun[1]) * 10 + i, name })) }), { status: 200 });
      }
      if (url.endsWith("/rerun")) return new Response(null, { status: rerunStatus });
      return new Response(null, { status: 204 });
    });
  }
  const notionCall = (body = { data: { id: "4328775d-8565-8130-b8bc-dd90a164d72f" } }) =>
    call({ body: JSON.stringify(body) }, nenv);
  const urls = () => calls.map((c) => c.url);
  const reruns = () => calls.filter((c) => c.url.endsWith("/rerun"));

  test("re-runs only the evidence job of the PR's head commit, whatever the workflow, and dispatches nothing", async () => {
    github({ runs: [run(5)], jobs: { 5: ["pipeline / Lint", EVIDENCE, "pipeline / Result"] } });
    const res = await notionCall();
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).results[0], { repo: "o/r", status: "rerun", pr: 7, run: 5, job: 51 });
    assert.ok(urls()[0].endsWith(`/pages/${PAGE}`));
    assert.ok(urls().includes("https://api.github.com/repos/o/r/pulls/7"));
    assert.ok(urls().some((u) => u.includes("/actions/runs?head_sha=abc&event=pull_request")));
    assert.deepEqual(reruns().map((c) => [c.url, c.init.method]), [["https://api.github.com/repos/o/r/actions/jobs/51/rerun", "POST"]]);
    assert.ok(!urls().some((u) => u.endsWith("/dispatches") || u.includes("/runs/5/rerun")));
  });

  test("picks the newest run that has an evidence job, skipping runs without one", async () => {
    github({
      runs: [run(3), run(9), run(7)],
      jobs: { 3: [EVIDENCE], 9: ["pipeline"], 7: ["Evidence"] },
    });
    const body = await (await notionCall()).json();
    assert.equal(body.results[0].run, 7);
    assert.deepEqual(reruns().map((c) => c.url), ["https://api.github.com/repos/o/r/actions/jobs/70/rerun"]);
  });

  test("does nothing while the newest run with an evidence job is in progress", async () => {
    github({ runs: [run(5), run(6, { status: "in_progress", conclusion: null })], jobs: { 5: [EVIDENCE], 6: [EVIDENCE] } });
    const res = await notionCall();
    const body = await res.json();
    assert.equal(body.results[0].status, "in progress");
    assert.ok(!urls().some((u) => u.endsWith("/rerun") || u.endsWith("/dispatches")));
  });

  test("a repo that is not in TARGETS is still targeted", async () => {
    github({ prUrl: "https://github.com/other/repo/pull/7", runs: [run(5)], jobs: { 5: [EVIDENCE] } });
    const body = await (await notionCall()).json();
    assert.equal(body.results[0].status, "rerun");
    assert.deepEqual(reruns().map((c) => c.url), ["https://api.github.com/repos/other/repo/actions/jobs/50/rerun"]);
    assert.ok(!urls().some((u) => u.endsWith("/dispatches")));
  });

  test("a draft PR is reported and does not fall back", async () => {
    github({ draft: true, runs: [] });
    const res = await notionCall();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).results[0].status, "draft");
    assert.ok(!urls().some((u) => u.endsWith("/dispatches") || u.includes("/actions/runs")));
  });

  test("matches the evidence job by name segment, not by substring", async () => {
    github({ runs: [run(5)], jobs: { 5: ["pipeline / Evidence gate", "pipeline / evidences"] } });
    await notionCall();
    assert.equal(reruns().length, 0);
    assert.ok(urls().some((u) => u.endsWith("/actions/workflows/pre-merge.yml/dispatches")));
  });

  const fallsBack = async (setup, body) => {
    setup();
    const res = await notionCall(body);
    assert.equal(res.status, 200);
    assert.ok(urls().some((u) => u.endsWith("/actions/workflows/pre-merge.yml/dispatches")));
  };
  test("falls back to dispatch without a page id", () => fallsBack(() => github(), { hello: 1 }));
  test("falls back to dispatch when the page has no PR URL", () => fallsBack(() => github({ prUrl: null })));
  test("falls back to dispatch when the page cannot be read", () => fallsBack(() => github({ notionStatus: 404 })));
  test("falls back to dispatch when the PR cannot be read", () => fallsBack(() => github({ pullStatus: 404 })));
  test("falls back to dispatch when no run has an evidence job", () =>
    fallsBack(() => github({ runs: [run(5)], jobs: { 5: ["pipeline / Lint"] } })));
  test("falls back to dispatch when the PR has no run", () => fallsBack(() => github({ runs: [] })));
  test("falls back to dispatch when the re-run is refused", () =>
    fallsBack(() => github({ runs: [run(5)], jobs: { 5: [EVIDENCE] }, rerunStatus: 403 })));

  test("without the Notion settings the body is not read", async () => {
    github();
    await call({ body: JSON.stringify({ data: { id: PAGE } }) });
    assert.ok(!urls().some((u) => u.startsWith("https://api.notion.com/")));
  });

  test("logs one JSON line per call", async () => {
    github({ runs: [run(5)], jobs: { 5: [EVIDENCE] } });
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try { await notionCall(); } finally { console.log = log; }
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).status, "rerun");
  });
});

test("isEvidenceJob matches a segment equal to evidence, any case", () => {
  assert.equal(isEvidenceJob("pipeline / Evidence / evidence / evidence"), true);
  assert.equal(isEvidenceJob("Evidence"), true);
  assert.equal(isEvidenceJob("pipeline / EVIDENCE"), true);
  assert.equal(isEvidenceJob("pipeline / Evidence gate"), false);
  assert.equal(isEvidenceJob("pipeline / Lint"), false);
  assert.equal(isEvidenceJob(undefined), false);
});

test("pageIdFrom and parsePrUrl", () => {
  assert.equal(pageIdFrom({ data: { id: "4328775D-8565-8130-b8bc-dd90a164d72f" } }), "4328775d85658130b8bcdd90a164d72f");
  assert.equal(pageIdFrom({ id: "nope" }), null);
  assert.equal(pageIdFrom(null), null);
  assert.deepEqual(parsePrUrl("https://github.com/o/r/pull/12"), { owner: "o", repo: "r", number: 12 });
  assert.deepEqual(parsePrUrl("https://github.com/o/r/pull/12/files"), { owner: "o", repo: "r", number: 12 });
  assert.equal(parsePrUrl("https://evil.com/o/r/pull/1"), null);
});

test("reports the live version in X-Worker-Version when VERSION is set", async () => {
  assert.equal((await call({ body: "{}" }, { ...env, VERSION: "1.1.0-wd" })).headers.get("X-Worker-Version"), "1.1.0-wd");
  assert.equal((await call({ body: "{}" })).headers.get("X-Worker-Version"), null);
});

describe("GitHub workflow_run route", () => {
  const SECRET = "ghsecret";
  const PAGE_A = "4328775d85658130b8bcdd90a164d72f";
  const PAGE_B = "11111111222233334444555555555555";
  const EVIDENCE = "pipeline / Evidence / evidence / evidence";
  const genv = { ...env, GITHUB_WEBHOOK_SECRET: SECRET, NOTION_TOKEN: "ntok" };
  const body = (over = {}) => ({
    action: "completed",
    repository: { full_name: "o/r" },
    workflow_run: { id: 5, event: "pull_request", conclusion: "failure", run_attempt: 1, head_sha: "abc", pull_requests: [{ number: 7 }], ...over.run },
    ...over.top,
  });
  async function sign(raw, secret = SECRET) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
    return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  async function post(payload, { event = "workflow_run", signature, e = genv } = {}) {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    const headers = { "X-GitHub-Event": event, "X-Hub-Signature-256": signature ?? (await sign(raw)) };
    return worker.fetch(new Request("https://webhook.test/github", { method: "POST", headers, body: raw }), e);
  }
  const PR_BODY = `## Summary\nx\n\n## Evidence\n- https://www.notion.so/Foo-${PAGE_A}?v=9\n- https://app.notion.com/p/${PAGE_B}\n\n## Other\nhttps://www.notion.so/${"2".repeat(32)}`;
  function github({ evidenceConclusion = "failure", statuses = { [PAGE_A]: "Approved", [PAGE_B]: "Approved" }, notionStatus = 200,
    pull = {}, rerunStatus = 201 } = {}) {
    mockFetch((url) => {
      if (url.startsWith("https://api.notion.com/")) {
        const id = url.split("/").pop();
        return new Response(JSON.stringify({ properties: { Status: { type: "status", status: { name: statuses[id] ?? "Not started" } } } }), { status: notionStatus });
      }
      if (/\/pulls\/\d+$/.test(url)) return Response.json({ state: "open", draft: false, head: { sha: "abc" }, body: PR_BODY, ...pull });
      if (url.includes("/actions/runs/5/jobs")) return Response.json({ jobs: [{ id: 50, name: "pipeline / Tests", conclusion: "failure" }, { id: 51, name: EVIDENCE, conclusion: evidenceConclusion }] });
      if (url.endsWith("/rerun")) return new Response(null, { status: rerunStatus });
      return new Response(null, { status: 204 });
    });
  }
  const reruns = () => calls.filter((c) => c.url.endsWith("/rerun"));
  const logged = async (fn) => {
    const lines = [];
    const orig = console.log;
    console.log = (l) => lines.push(l);
    try { await fn(); } finally { console.log = orig; }
    return lines.map((l) => JSON.parse(l));
  };

  test("refuses a missing, malformed or wrong signature and a missing secret, touching nothing", async () => {
    github();
    const raw = JSON.stringify(body());
    assert.equal((await worker.fetch(new Request("https://webhook.test/github", { method: "POST", body: raw }), genv)).status, 401);
    assert.equal((await post(raw, { signature: "sha256=zz" })).status, 401);
    assert.equal((await post(raw, { signature: await sign(raw, "other") })).status, 401);
    assert.equal((await post(raw, { e: { ...genv, GITHUB_WEBHOOK_SECRET: "" }, signature: await sign(raw) })).status, 401);
    assert.equal(calls.length, 0);
  });

  test("the Notion route does not accept a GitHub signature and /github does not accept the header secret", async () => {
    github();
    const res = await worker.fetch(new Request("https://webhook.test/github", { method: "POST", headers: { "X-Webhook-Secret": "s3cret" }, body: "{}" }), genv);
    assert.equal(res.status, 401);
  });

  test("ping and non-matching events answer 200 and do nothing", async () => {
    github();
    assert.equal((await post({ zen: "x" }, { event: "ping" })).status, 200);
    for (const payload of [
      body({ top: { action: "requested" } }),
      body({ run: { event: "push" } }),
      body({ run: { conclusion: "success" } }),
    ]) assert.equal((await post(payload)).status, 200);
    assert.equal((await post(body(), { event: "pull_request" })).status, 200);
    assert.equal(calls.length, 0);
  });

  test("failed evidence job and every linked evidence approved: re-runs only that job", async () => {
    github();
    const res = await post(body());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "rerun", repo: "o/r", pr: 7, run: 5, job: 51 });
    assert.deepEqual(reruns().map((c) => [c.url, c.init.method]), [["https://api.github.com/repos/o/r/actions/jobs/51/rerun", "POST"]]);
    const notion = calls.filter((c) => c.url.startsWith("https://api.notion.com/")).map((c) => c.url.split("/").pop());
    assert.deepEqual(notion, [PAGE_A, PAGE_B]);
  });

  test("evidence still pending: nothing is re-run", async () => {
    github({ statuses: { [PAGE_A]: "Approved", [PAGE_B]: "In review" } });
    const lines = await logged(async () => assert.equal((await post(body())).status, 200));
    assert.equal(reruns().length, 0);
    assert.equal(lines[0].status, "evidence pending");
  });

  test("the approved status property and value are configurable", async () => {
    github({ statuses: { [PAGE_A]: "Done", [PAGE_B]: "Done" } });
    await post(body(), { e: { ...genv, NOTION_APPROVED_STATUS: "Done" } });
    assert.equal(reruns().length, 1);
  });

  test("evidence job that did not fail: nothing is re-run and Notion is not read", async () => {
    github({ evidenceConclusion: "success" });
    assert.equal((await post(body())).status, 200);
    assert.equal(reruns().length, 0);
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.notion.com/")));
  });

  test("a run above the attempt limit is left alone without any lookup", async () => {
    github();
    assert.equal((await post(body({ run: { run_attempt: 4 } }))).status, 200);
    assert.equal(calls.length, 0);
    await post(body({ run: { run_attempt: 3 } }));
    assert.equal(reruns().length, 1);
  });

  test("a Notion error: nothing is re-run, 200 is returned and the failure is logged", async () => {
    github({ notionStatus: 500 });
    const lines = await logged(async () => assert.equal((await post(body())).status, 200));
    assert.equal(reruns().length, 0);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].status, "failed");
    assert.match(lines[0].detail, /notion page lookup: 500/);
  });

  test("a refused re-run still answers 200", async () => {
    github({ rerunStatus: 403 });
    assert.equal((await post(body())).status, 200);
  });

  test("a PR that moved on, closed or draft is left alone", async () => {
    for (const pull of [{ head: { sha: "newer" } }, { state: "closed" }, { draft: true }]) {
      github({ pull });
      await post(body());
    }
    assert.equal(reruns().length, 0);
  });

  test("evidencePageIds reads only the Evidence section, Notion links, path ids, no duplicates", () => {
    assert.deepEqual(evidencePageIds(PR_BODY, "Evidence"), [PAGE_A, PAGE_B]);
    assert.deepEqual(evidencePageIds("### evidence\nhttps://github.com/x/" + PAGE_A + "\nhttps://notion.so/a-" + PAGE_B + ")\nhttps://notion.so/" + PAGE_B, "Evidence"), [PAGE_B]);
    assert.deepEqual(evidencePageIds("no section", "Evidence"), []);
    assert.deepEqual(evidencePageIds(null, "Evidence"), []);
  });
});
