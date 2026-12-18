// MiawSwap quote proxy: burst resilience for simultaneous users.
//
// 1,000 members tapping Swap at once must not become 1,000 upstream
// Jupiter calls. Identical quotes (same mints + amount + slippage +
// fee params) within a 2.5s micro-cache window share ONE upstream
// call, and concurrent identical requests coalesce into a single
// in-flight call. The CDN adds another coalescing layer
// (s-maxage=2 + SWR). Execution re-quotes pass fresh=1 to bypass
// the micro-cache, so the stale-quote guard always sees a live
// quote before signing.
const JUP = "https://lite-api.jup.ag/swap/v1/quote";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MICRO_TTL_MS = 2500;
const cache = new Map();    // key -> {at, text}
const inflight = new Map(); // key -> Promise<{text, cacheState}>
const sleep = ms => new Promise(r => setTimeout(r, ms));

function send(res, status, text, cacheState, fresh) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", status === 200 && !fresh
    ? "public, s-maxage=2, stale-while-revalidate=3, stale-if-error=10"
    : "no-store");
  res.setHeader("X-Cache", cacheState || "bypass");
  res.end(text);
}

async function upstreamQuote(qs) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(400);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetch(`${JUP}?${qs}`, {
        headers: { "User-Agent": "MiawSwap/1.0", Accept: "application/json" },
        signal: ctrl.signal,
      });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) { lastErr = new Error("HTTP " + r.status); continue; }
      return { text, ok: r.ok, status: r.status };
    } catch (e) {
      lastErr = e;
    } finally { clearTimeout(timer); }
  }
  throw lastErr || new Error("quote upstream unavailable");
}

module.exports = async (req, res) => {
  try {
    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, JSON.stringify({ error: "method not allowed" }), "bypass", false);
    }
    const u = new URL(req.url, "http://x");
    const inputMint = u.searchParams.get("inputMint") || "";
    const outputMint = u.searchParams.get("outputMint") || "";
    const amount = u.searchParams.get("amount") || "";
    const slippageBps = u.searchParams.get("slippageBps") || "50";
    const platformFeeBps = u.searchParams.get("platformFeeBps") || "0";
    const onlyDirectRoutes = u.searchParams.get("onlyDirectRoutes") === "true" ? "true" : "false";
    const restrictIntermediateTokens = u.searchParams.get("restrictIntermediateTokens") === "true" ? "true" : "false";
    const maxAccountsRaw = parseInt(u.searchParams.get("maxAccounts") || "64", 10);
    const maxAccounts = Number.isInteger(maxAccountsRaw) && maxAccountsRaw >= 1 && maxAccountsRaw <= 128 ? maxAccountsRaw : 64;
    const fresh = u.searchParams.get("fresh") === "1";
    if (!B58.test(inputMint) || !B58.test(outputMint) || !/^\d{1,20}$/.test(amount)
      || !/^\d{1,5}$/.test(slippageBps) || !/^\d{1,4}$/.test(platformFeeBps)) {
      return send(res, 400, JSON.stringify({ error: "bad params" }), "bypass", fresh);
    }
    const params = new URLSearchParams({
      inputMint, outputMint, amount, slippageBps, platformFeeBps,
      onlyDirectRoutes, restrictIntermediateTokens, maxAccounts: String(maxAccounts),
    });
    const qs = params.toString();
    const key = qs;
    if (!fresh) {
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < MICRO_TTL_MS) {
        return send(res, 200, hit.text, "hit", false);
      }
      if (inflight.has(key)) {
        const shared = await inflight.get(key);
        return send(res, shared.status, shared.text, "coalesced", false);
      }
    }
    const run = (async () => {
      const out = await upstreamQuote(qs);
      if (out.ok && !fresh) {
        try {
          const parsed = JSON.parse(out.text);
          if (parsed && parsed.outAmount != null) cache.set(key, { at: Date.now(), text: out.text });
        } catch (_) { /* never cache non-JSON */ }
      }
      return { text: out.text, status: out.ok ? 200 : out.status, cacheState: fresh ? "bypass" : "miss" };
    })();
    if (!fresh) {
      inflight.set(key, run);
      try {
        const r = await run;
        return send(res, r.status, r.text, r.cacheState, false);
      } finally { if (inflight.get(key) === run) inflight.delete(key); }
    }
    const r = await run;
    return send(res, r.status, r.text, r.cacheState, true);
  } catch (_) {
    return send(res, 502, JSON.stringify({ error: "quote unavailable" }), "bypass", false);
  }
};
