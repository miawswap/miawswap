// MiawSwap live token ranking proxy.
//
// Fetches Jupiter's verified-token list server-side, filters it to liquid
// non-stock tokens, ranks it by market cap or 24h volume, and returns a
// compact top-1500 board for the Trade tab. The upstream payload is several
// MB, so phones only download the compact ranked result. Every request is
// deadline-bound and always returns JSON (never a platform 504 page).
const UPSTREAM = "https://lite-api.jup.ag/tokens/v2/tag?query=verified";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const STOCK_TAGS = new Set(["stocks", "xstocks", "equities"]);
const ICON_BASE = "https://static.datapi.jup.ag/token-icons/";
const BUDGET_MS = 30000;
const ATTEMPT_TIMEOUT_MS = 12000;
const MAX_ATTEMPTS = 3;
const CACHE_TTL_MS = 60000;
const cache = new Map(); // sort -> {at, body}
const inflight = new Map(); // sort -> Promise
let lastWarmAt = 0; // chart cache warming throttle (per warm instance)
const WARM_INTERVAL_MS = 9 * 60 * 1000;
const WARM_BUDGET_MS = 20000;
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const sleep = ms => new Promise(r => setTimeout(r, ms));

function budgetErr() { const e = new Error("budget"); e.budget = true; return e; }
function finiteNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function compactNum(v, precision = 8) {
  const n = finiteNum(v, 0);
  return n === 0 ? 0 : Number(n.toPrecision(precision));
}
function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max);
}
function compactIcon(icon) {
  if (typeof icon !== "string" || icon.length > 500) return "";
  // Most verified icons share this long CDN prefix. Returning the suffix
  // (plus iconBase at the top level) keeps a 1,500-row board compact.
  if (icon.startsWith(ICON_BASE)) return "~" + icon.slice(ICON_BASE.length);
  return /^https:\/\//i.test(icon) ? icon : "";
}

async function fetchUpstream(deadline) {
  let lastErr = null;
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    if (deadline - Date.now() < 1500) throw budgetErr();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(),
        Math.min(ATTEMPT_TIMEOUT_MS, Math.max(1000, deadline - Date.now())));
      let r;
      try {
        r = await fetch(UPSTREAM, {
          headers: { "User-Agent": "MiawSwap/1.0", "Accept": "application/json" },
          signal: ctrl.signal,
        });
      } finally { clearTimeout(timer); }
      if (r.status === 429 || r.status >= 500) { lastErr = new Error("HTTP " + r.status); }
      else if (!r.ok) throw new Error("HTTP " + r.status);
      else {
        const j = await r.json();
        if (!Array.isArray(j)) throw new Error("bad upstream shape");
        return j;
      }
    } catch (e) {
      if (/^HTTP 4/.test(e.message)) throw e;
      lastErr = e;
    }
    if (i < MAX_ATTEMPTS - 1) {
      const back = (lastErr && lastErr.message === "HTTP 429" ? 2500 : 800) * (i + 1) + Math.random() * 250;
      if (Date.now() + back > deadline - 1000) break;
      await sleep(back);
    }
  }
  throw lastErr || new Error("upstream");
}

function buildBoard(list, sort) {
  const rows = [];
  for (const t of list) {
    if (!t || !B58.test(t.id || "")) continue;
    const liquidity = finiteNum(t.liquidity, 0);
    // Expanded catalog (Mica: collect many more coins): $500 floor
    // keeps every token with a real tradeable pool while dropping
    // no-liquidity dust. Verified universe at $500 ≈ 1,550 tokens;
    // the GT-merged static catalog carries the long tail beyond it.
    if (liquidity < 500) continue;
    const tags = Array.isArray(t.tags) ? t.tags.map(x => String(x).toLowerCase()) : [];
    if (tags.some(tag => STOCK_TAGS.has(tag))) continue;
    const stats = t.stats24h || {};
    const volume = Math.max(0, finiteNum(stats.buyVolume, 0)) + Math.max(0, finiteNum(stats.sellVolume, 0));
    const decimals = Number.isInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 18 ? t.decimals : 6;
    rows.push({
      m: t.id,
      s: cleanText(t.symbol || "TOKEN", 24) || "TOKEN",
      n: cleanText(t.name || t.symbol || "Token", 64) || "Token",
      i: compactIcon(t.icon),
      d: decimals,
      p: compactNum(t.usdPrice, 8),
      c: compactNum(stats.priceChange, 4),
      v: Math.round(volume),
      mc: Math.round(Math.max(0, finiteNum(t.mcap, 0))),
      l: Math.round(liquidity),
      _liq: liquidity,
    });
  }
  rows.sort((a, b) => {
    const av = sort === "volume" ? a.v : a.mc;
    const bv = sort === "volume" ? b.v : b.mc;
    return (bv - av) || (b._liq - a._liq) || a.s.localeCompare(b.s);
  });
  const tokens = rows.slice(0, 6000).map((t, idx) => ({
    r: idx + 1,
    m: t.m,
    s: t.s,
    n: t.n,
    i: t.i,
    d: t.d,
    p: t.p,
    c: t.c,
    v: t.v,
    mc: t.mc,
    l: t.l,
  }));
  return {
    updatedAt: new Date().toISOString(),
    sort,
    count: tokens.length,
    iconBase: ICON_BASE,
    tokens,
  };
}

function loadBoard(sort, deadline) {
  const hit = cache.get(sort);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve({ body: hit.body, cache: "hit" });
  if (inflight.has(sort)) return inflight.get(sort);
  const p = (async () => {
    try {
      const body = buildBoard(await fetchUpstream(deadline), sort);
      if (!body.tokens.length) throw new Error("empty board");
      cache.set(sort, { at: Date.now(), body });
      return { body, cache: "miss" };
    } catch (e) {
      if (hit) return { body: hit.body, cache: "stale" };
      throw e;
    } finally { inflight.delete(sort); }
  })();
  inflight.set(sort, p);
  return p;
}

// Chart cache warming: on a ranking refresh (throttled to ~9min), fetch
// the pair bundle for the top 20 tokens through the public chart API so
// pools + 1D/1H candles sit edge-warm before a phone opens them. One
// pair call warms pools, candles, hourly stats, and trades together.
// Bounded (20s budget, 6s per call, 300ms spacing) and rate-limit-safe:
// the chart proxy serializes its own upstream calls.
async function warmTopCharts(host, tokens) {
  if (Date.now() - lastWarmAt < WARM_INTERVAL_MS) return 0;
  lastWarmAt = Date.now();
  const safeHost = /^[a-z0-9.-]+\.vercel\.app$/i.test(host || "") || host === "miawswap.my.id" || host === "www.miawswap.my.id" || host === "catswapdex.vercel.app" ? host : "miawswap.my.id";
  const origin = "https://" + safeHost;
  const deadline = Date.now() + WARM_BUDGET_MS;
  let warmed = 0;
  for (const t of (tokens || []).slice(0, 20)) {
    if (Date.now() > deadline) break;
    const quote = t.m === USDC_MINT ? WSOL_MINT : USDC_MINT;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      try {
        const r = await fetch(`${origin}/api/chart?type=pair&base=${t.m}&quote=${quote}&tf=1D`, { signal: ctrl.signal });
        if (r.ok) warmed++;
        await r.text().catch(() => "");
      } finally { clearTimeout(timer); }
    } catch (_) { /* warming is best-effort */ }
    await sleep(300);
  }
  return warmed;
}

function send(res, status, body, cacheState) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", status === 200
    ? "public, s-maxage=60, stale-while-revalidate=300, stale-if-error=3600"
    : "no-store");
  res.setHeader("X-Cache", cacheState || "none");
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  const deadline = Date.now() + BUDGET_MS;
  try {
    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, { error: "method not allowed" }, "none");
    }
    const u = new URL(req.url, "http://x");
    const sort = u.searchParams.get("sort") || "mcap";
    if (sort !== "mcap" && sort !== "volume") return send(res, 400, { error: "bad sort" }, "none");
    const { body, cache: cs } = await loadBoard(sort, deadline);
    // Optional fast-first slice: ?limit=250 returns the top rows plus the
    // full count, so slow phones paint the board before the full payload.
    const limitRaw = Number(u.searchParams.get("limit") || 0);
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 6000) : 0;
    const outBody = limit && limit < body.tokens.length
      ? { ...body, tokens: body.tokens.slice(0, limit), partial: true }
      : body;
    send(res, 200, outBody, cs);
    // Warming runs AFTER the response: a cache-miss user must never wait
    // on up to 20s of chart prefetching. Best-effort if the runtime
    // freezes the function after send; the daily cron also warms.
    if (cs === "miss" || u.searchParams.get("warm") === "1") {
      warmTopCharts(req.headers && req.headers.host, body.tokens).catch(() => {});
    }
    return;
  } catch (_) {
    return send(res, 502, { error: "ranking unavailable" }, "none");
  }
};
