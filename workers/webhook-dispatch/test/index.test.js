import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { safeEqual, parseTargets, pageIdFrom, parsePrUrl } from "../src/index.js";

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
  const run = (id, sha, extra = {}) => ({ id, head_sha: sha, status: "completed", conclusion: "failure", pull_requests: [{ number: 7 }], ...extra });

  function github({ prUrl = "https://github.com/o/r/pull/7", runs, rerunStatus = 201, notionStatus = 200 } = {}) {
    mockFetch((url) => {
      if (url.startsWith("https://api.notion.com/")) {
        return new Response(JSON.stringify({ properties: { PR: { type: "url", url: prUrl } } }), { status: notionStatus });
      }
      if (url.includes("/runs?")) return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
      if (url.endsWith("/rerun")) return new Response(null, { status: rerunStatus });
      return new Response(null, { status: 204 });
    });
  }
  const notionCall = (body = { data: { id: "4328775d-8565-8130-b8bc-dd90a164d72f" } }) =>
    call({ body: JSON.stringify(body) }, nenv);
  const urls = () => calls.map((c) => c.url);

  test("re-runs every non-cancelled run of the PR's latest head commit and dispatches nothing", async () => {
    github({ runs: [run(1, "old"), run(5, "new"), run(4, "new", { conclusion: "success" }), run(6, "new", { conclusion: "cancelled" }),
      { ...run(9, "x"), pull_requests: [{ number: 8 }] }] });
    const res = await notionCall();
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).results[0].runs, [5, 4]);
    assert.ok(urls()[0].endsWith(`/pages/${PAGE}`));
    assert.deepEqual(urls().filter((u) => u.endsWith("/rerun")).sort(),
      ["https://api.github.com/repos/o/r/actions/runs/4/rerun", "https://api.github.com/repos/o/r/actions/runs/5/rerun"]);
    assert.ok(!urls().some((u) => u.endsWith("/dispatches")));
  });

  test("does nothing while a run of the head commit is in progress", async () => {
    github({ runs: [run(5, "new"), run(6, "new", { status: "in_progress", conclusion: null })] });
    const body = await (await notionCall()).json();
    assert.equal(body.results[0].status, "in progress");
    assert.ok(!urls().some((u) => u.endsWith("/rerun") || u.endsWith("/dispatches")));
  });

  const fallsBack = async (setup, body) => {
    setup();
    const res = await notionCall(body);
    assert.equal(res.status, 200);
    assert.ok(urls().some((u) => u.endsWith("/actions/workflows/pre-merge.yml/dispatches")));
  };
  test("falls back to dispatch without a page id", () => fallsBack(() => github({ runs: [] }), { hello: 1 }));
  test("falls back to dispatch when the page has no PR URL", () => fallsBack(() => github({ prUrl: null, runs: [] })));
  test("falls back to dispatch when the PR repo is not a target", () => fallsBack(() => github({ prUrl: "https://github.com/evil/r/pull/7", runs: [run(5, "a")] })));
  test("falls back to dispatch when the page cannot be read", () => fallsBack(() => github({ notionStatus: 404, runs: [] })));
  test("falls back to dispatch when the PR has no run", () => fallsBack(() => github({ runs: [] })));
  test("falls back to dispatch when a re-run is refused", () => fallsBack(() => github({ runs: [run(5, "a")], rerunStatus: 403 })));

  test("without the Notion settings the body is not read", async () => {
    github({ runs: [] });
    await call({ body: JSON.stringify({ data: { id: PAGE } }) });
    assert.ok(!urls().some((u) => u.startsWith("https://api.notion.com/")));
  });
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
