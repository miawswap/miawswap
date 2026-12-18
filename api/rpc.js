// MiawSwap RPC proxy: absorbs public-RPC rate limits and slow-mobile
// connection problems server-side. The browser talks to this same-origin
// endpoint; the function forwards allowlisted JSON-RPC methods to the
// public Solana RPC with retries, a short read cache, and in-flight
// coalescing. Strict allowlist — not an open proxy.
const UPSTREAM = "https://api.mainnet-beta.solana.com";

const ALLOWED = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getBalance",
  "getTokenAccountsByOwner",
  "getTokenAccountBalance",
  "getTokenSupply",
  "getSupply",
  "getSignaturesForAddress",
  "getTransaction",
  "getSignatureStatuses",
  "getLatestBlockhash",
  "getBlockHeight",
  "getSlot",
  "getEpochInfo", // Orca/Raydium SDKs + CPMM deposit math read epoch info
  "getMinimumBalanceForRentExemption",
  "getFeeForMessage",
  "getRecentPrioritizationFees",
  "simulateTransaction",
  "sendTransaction",
]);
// Burst resilience (1,000 simultaneous users): safe reads get a
// short TTL cache; balances/accounts/transactions are coalesced
// in-flight only (identical concurrent reads share one upstream
// call) but never TTL-cached, so balances stay fresh. Side-effect
// and freshness-critical methods bypass both.
const TTL_MS = {
  getEpochInfo: 5000,          // epoch changes ~2-3 days
  getSlot: 1000,               // ~2.5 slots of slack for display reads
  getBlockHeight: 1000,
  getLatestBlockhash: 1000,    // blockhashes stay valid ~150 slots (~60s); 1s is safe, tx builders re-check on expiry
  getMinimumBalanceForRentExemption: 60000, // rent schedule is near-constant
  getTokenSupply: 5000,
  getSupply: 5000,
  getRecentPrioritizationFees: 2000,
};
const COALESCE_ONLY = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getBalance",
  "getTokenAccountsByOwner",
  "getTokenAccountBalance",
  "getSignaturesForAddress",
  "getTransaction",
  "getSignatureStatuses",
]);
const NO_CACHE = new Set([
  "sendTransaction",
  "simulateTransaction",
  "getFeeForMessage",
]);
const CACHE_TTL_MS = 5000; // fallback for any future cacheable method
const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH = 20;
const ATTEMPT_TIMEOUT_MS = 20000;
const BACKOFF_MS = [400, 1200];

const cache = new Map();    // key -> {at, text}
const inflight = new Map(); // key -> Promise<{text, cacheState}>
const sleep = ms => new Promise(r => setTimeout(r, ms));

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id == null ? null : id, error: { code, message } };
}
function send(res, status, text, cacheState) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", cacheState === "hit" ? "private, max-age=5" : "no-store");
  res.setHeader("X-Cache", cacheState || "bypass");
  res.end(text);
}
async function readBody(req) {
  if (req.body != null) {
    const text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return { tooBig: true };
    return { text };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return { tooBig: true };
    chunks.push(chunk);
  }
  return { text: Buffer.concat(chunks).toString("utf8") };
}
async function upstreamOnce(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ATTEMPT_TIMEOUT_MS);
  try {
    const r = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "MiawSwap/1.0" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = await r.text();
    if (r.status === 429 || r.status >= 500) {
      const e = new Error("upstream HTTP " + r.status);
      e.retryable = true;
      throw e;
    }
    if (!r.ok) {
      // Deterministic upstream 4xx (bad params etc.): surface as-is.
      return { text, ok: false };
    }
    return { text, ok: true };
  } finally {
    clearTimeout(timer);
  }
}
async function upstreamWithRetry(payload) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1]);
    try {
      return await upstreamOnce(payload);
    } catch (e) {
      lastErr = e;
      // Network errors / aborts / 429 / 5xx are retryable; anything else
      // thrown here is also a transport problem, so retry it too.
      if (attempt === 2) break;
    }
  }
  throw lastErr || new Error("upstream unavailable");
}
function ttlFor(method) {
  if (NO_CACHE.has(method)) return -1;          // bypass entirely
  if (COALESCE_ONLY.has(method)) return 0;      // in-flight sharing only
  return TTL_MS[method] != null ? TTL_MS[method] : CACHE_TTL_MS;
}
function isCacheable(method) {
  return ALLOWED.has(method) && ttlFor(method) >= 0;
}
async function handleOne(item) {
  const id = item && typeof item === "object" ? (item.id == null ? null : item.id) : null;
  if (!item || typeof item !== "object" || typeof item.method !== "string") {
    return { text: JSON.stringify(rpcError(id, -32600, "Invalid Request")), cacheState: "bypass" };
  }
  if (!ALLOWED.has(item.method)) {
    return { text: JSON.stringify(rpcError(id, -32601, "Method not allowed: " + item.method)), cacheState: "bypass" };
  }
  const payload = { jsonrpc: "2.0", id: id == null ? 1 : id, method: item.method, params: item.params == null ? [] : item.params };
  const ttl = ttlFor(item.method);
  const cacheable = isCacheable(item.method);
  const key = item.method + "|" + JSON.stringify(payload.params);
  if (cacheable) {
    const hit = ttl > 0 ? cache.get(key) : null;
    if (hit && Date.now() - hit.at < ttl) {
      // Preserve the caller's id on cached bodies.
      try {
        const parsed = JSON.parse(hit.text);
        parsed.id = payload.id;
        return { text: JSON.stringify(parsed), cacheState: "hit" };
      } catch (_) { /* fall through to fresh fetch */ }
    }
    if (inflight.has(key)) {
      const shared = await inflight.get(key);
      try {
        const parsed = JSON.parse(shared.text);
        parsed.id = payload.id;
        return { text: JSON.stringify(parsed), cacheState: shared.cacheState };
      } catch (_) {
        return shared;
      }
    }
  }
  const run = (async () => {
    const { text, ok } = await upstreamWithRetry(payload);
    if (cacheable && ttl > 0 && ok) {
      // Only cache successful JSON-RPC results (no error member).
      try {
        const parsed = JSON.parse(text);
        if (parsed && !parsed.error && "result" in parsed) cache.set(key, { at: Date.now(), text });
      } catch (_) { /* non-JSON upstream body: never cache */ }
    }
    return { text, cacheState: cacheable ? "miss" : "bypass" };
  })();
  if (cacheable) {
    inflight.set(key, run);
    try { return await run; } finally { if (inflight.get(key) === run) inflight.delete(key); }
  }
  return run;
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") {
      return send(res, 405, JSON.stringify(rpcError(null, -32600, "POST only")), "bypass");
    }
    let text, tooBig;
    try { ({ text, tooBig } = await readBody(req)); }
    catch (_) { return send(res, 400, JSON.stringify(rpcError(null, -32700, "Parse error")), "bypass"); }
    if (typeof text !== "string") return send(res, 400, JSON.stringify(rpcError(null, -32700, "Parse error")), "bypass");
    if (tooBig) {
      return send(res, 413, JSON.stringify(rpcError(null, -32600, "Request body too large")), "bypass");
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      return send(res, 400, JSON.stringify(rpcError(null, -32700, "Parse error")), "bypass");
    }
    if (Array.isArray(parsed)) {
      if (!parsed.length) return send(res, 400, JSON.stringify(rpcError(null, -32600, "Empty batch")), "bypass");
      if (parsed.length > MAX_BATCH) return send(res, 400, JSON.stringify(rpcError(null, -32600, "Batch too large")), "bypass");
      const out = [];
      let anyHit = false;
      for (const item of parsed) {
        try {
          const r = await handleOne(item);
          if (r.cacheState === "hit") anyHit = true;
          out.push(JSON.parse(r.text));
        } catch (e) {
          out.push(rpcError(item && item.id != null ? item.id : null, -32603, "RPC proxy upstream unavailable"));
        }
      }
      return send(res, 200, JSON.stringify(out), anyHit ? "hit" : "bypass");
    }
    try {
      const r = await handleOne(parsed);
      return send(res, 200, r.text, r.cacheState);
    } catch (e) {
      return send(res, 502, JSON.stringify(rpcError(parsed && parsed.id != null ? parsed.id : null, -32603, "RPC proxy upstream unavailable")), "bypass");
    }
  } catch (e) {
    return send(res, 502, JSON.stringify(rpcError(null, -32603, "RPC proxy error")), "bypass");
  }
};
