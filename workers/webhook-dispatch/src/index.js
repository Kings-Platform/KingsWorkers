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

const json = (body, status) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/") {
      return json({ error: "method not allowed" }, 405);
    }
    if (!safeEqual(request.headers.get("X-Webhook-Secret"), env.WEBHOOK_SECRET) || !env.WEBHOOK_SECRET) {
      return json({ error: "unauthorized" }, 401);
    }
    const length = Number(request.headers.get("Content-Length") ?? 0);
    if (length > MAX_BODY_BYTES) return json({ error: "payload too large" }, 413);

    const targets = parseTargets(env.TARGETS);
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
  },
};
