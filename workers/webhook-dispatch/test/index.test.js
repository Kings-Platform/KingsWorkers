import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { safeEqual, parseTargets, pageIdFrom, parsePrUrl, isEvidenceJob } from "../src/index.js";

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
