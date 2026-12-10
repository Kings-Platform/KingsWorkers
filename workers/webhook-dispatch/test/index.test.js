import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { safeEqual, parseTargets } from "../src/index.js";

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
