// MiawSwap chart proxy: absorbs upstream rate limits + slow-mobile payloads
// server-side. One small same-origin request per chart need; responses are
// compact and edge-cached. Strict param validation (no open proxy).
//
// Hardening (2026-12-18): every request runs against a 35s upstream budget
// (deadline-aware attempts, 5s per-attempt timeout, max 3 attempts) so the
// handler always returns JSON well inside the 60s function limit instead
// of dying as a non-JSON platform 504. Day-based views whose native daily
// history is thin (<30 candles) fall back to 4h candles aggregated into
// UTC daily candles, then to sibling pools of the same pair/token when the
// pool itself is too new to have history.
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TFS = {
  "1m":{tf:"minute",agg:1,limit:100},
  "5m":{tf:"minute",agg:5,limit:120},
  "15m":{tf:"minute",agg:15,limit:120},
  "1H":{tf:"hour",agg:1,limit:120},
  "4H":{tf:"hour",agg:4,limit:120},
  "1D":{tf:"day",agg:1,limit:120},
  "1W":{tf:"hour",agg:1,limit:168},
  "1M":{tf:"hour",agg:4,limit:186},
  "3M":{tf:"day",agg:1,limit:90},
  "1Y":{tf:"day",agg:1,limit:365},
  "All":{tf:"day",agg:1,limit:1000,paginate:true},
};
const BUDGET_MS = 35000;        // total upstream effort per request
const ATTEMPT_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 4;
const MIN_DAILY = 30;           // below this, daily history counts as thin
const cache = new Map();    // key -> {at, ttl, body}
const inflight = new Map(); // key -> Promise
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r8 = n => (isFinite(n) ? Number(n.toPrecision(6)) : n); // compact numbers for slow links (6 sig digits: chart-grade precision, ~20% fewer wire bytes than 8)
const r4 = n => (isFinite(n) ? Number(n.toPrecision(4)) : n); // volume needs only display precision
function budgetErr() { const e = new Error("budget"); e.budget = true; return e; }

// Serialize upstream calls per warm instance with spacing: shared egress
// IPs hit the upstream free-tier limit fast when calls burst in parallel.
// Every attempt is deadline-aware: queued or retrying calls whose budget
// has expired fail fast instead of pushing the function into a timeout.
let upChain = Promise.resolve(); let upLastAt = 0;
// Two-lane upstream queue: user-initiated calls always jump ahead of
// queued cache-warming calls. A single FIFO let a 40-call warm burst
// starve a real chart open for 37s (measured 2026-12-18).
const upQueue = []; // {run, resolve, reject, prio}
let upBusy = false;
async function pumpUpstream() {
  if (upBusy) return;
  upBusy = true;
  while (upQueue.length) {
    upQueue.sort((a, b) => a.prio - b.prio);
    const item = upQueue.shift();
    try { item.resolve(await item.run()); } catch (e) { item.reject(e); }
  }
  upBusy = false;
}
function upstream(url, deadline, prio, opts) {
  const maxAttempts = (opts && opts.attempts) || MAX_ATTEMPTS;
  const attemptTimeout = (opts && opts.timeoutMs) || ATTEMPT_TIMEOUT_MS;
  const run = async () => {
    let lastErr = null;
    for (let i = 0; i < maxAttempts; i++) {
      if (deadline - Date.now() < 1200) throw budgetErr();
      // GeckoTerminal free tier allows ~30 calls/min per egress IP;
      // 400ms spacing (150/min) burst straight into 429 windows that
      // made cold Bonk/USDC opens wait 10s+ for an empty window
      // (measured 2026-12-18 16:54 WIB). 1600ms keeps the instance
      // under the limit; the two-lane queue still puts users first.
      const wait = Math.max(0, upLastAt + 1600 - Date.now());
      if (wait) {
        if (wait > deadline - Date.now() - 1000) throw budgetErr();
        await sleep(wait);
      }
      upLastAt = Date.now();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(),
          Math.min(attemptTimeout, Math.max(500, deadline - Date.now())));
        let r;
        try { r = await fetch(url, { headers: { "User-Agent": "MiawSwap/1.0", "Accept": "application/json" }, signal: ctrl.signal }); }
        finally { clearTimeout(timer); }
        if (r.status === 429 || r.status >= 500) { lastErr = new Error("HTTP " + r.status); }
        else if (!r.ok) throw new Error("HTTP " + r.status);
        else return await r.json();
      } catch (e) {
        if (/^HTTP 4/.test(e.message)) throw e;
        lastErr = e;
      }
      if (i < maxAttempts - 1) {
        // 429 windows need longer spacing to reopen; other failures
        // retry sooner. Both schedules stay inside the budget checks.
        // Fast (window) calls pass short schedules so a rate-limited
        // window fails in ~5s, not after a 9s backoff.
        const sched = (lastErr && lastErr.message === "HTTP 429")
          ? ((opts && opts.backoff429) || [2000, 5000, 9000])
          : ((opts && opts.backoff) || [700, 1500, 3000]);
        const back = sched[i] + Math.random() * 300;
        if (Date.now() + back > deadline - 1000) break;
        await sleep(back);
      }
    }
    throw lastErr || new Error("upstream");
  };
  // Burst admission control (1,000 simultaneous opens): if the
  // queue ahead of this call cannot drain inside its deadline,
  // fail fast NOW so the handler returns its partial/degraded
  // response immediately instead of making the user wait out the
  // whole queue drain (harness: cold burst p50 was 33s without
  // this; the client background fill retries moments later).
  const ahead = upQueue.filter(q => q.prio <= (prio || 0)).length + (upBusy ? 1 : 0);
  if (Date.now() + ahead * 1600 > deadline - 1000) return Promise.reject(budgetErr());
  return new Promise((resolve, reject) => {
    upQueue.push({ run, resolve, reject, prio: prio || 0 });
    pumpUpstream();
  });
}
function cached(key, ttlMs, loader, deadline, ttlFn) {
  const hit = cache.get(key);
  const fresh = hit && Date.now() - hit.at < (hit.ttl != null ? hit.ttl : ttlMs);
  if (fresh) return Promise.resolve({ body: hit.body, cache: "hit" });
  if (inflight.has(key)) {
    // Stale-while-revalidate: an expired entry is served instantly
    // while the in-flight refresh continues behind it. Cold upstream
    // chains (rate-limit retries + daily fallbacks) measured 35-48s
    // on 2026-12-18 — no repeat visitor may ever wait on that again.
    if (hit) return Promise.resolve({ body: hit.body, cache: "stale" });
    return inflight.get(key);
  }
  const p = (async () => {
    try {
      const body = await loader(deadline);
      // ttlFn lets degraded/thin bodies expire fast so the next request
      // retries enrichment instead of serving thin data for a full TTL.
      cache.set(key, { at: Date.now(), body, ttl: ttlFn ? ttlFn(body) : ttlMs });
      return { body, cache: "miss" };
    } catch (e) {
      if (hit) return { body: hit.body, cache: "stale" };
      throw e;
    } finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  if (hit) return Promise.resolve({ body: hit.body, cache: "stale" });
  return p;
}
function ohlcvTtlFn(tfKey, baseTtl) {
  return body => {
    const n = body.candles ? body.candles.length : 0;
    if (n < 2) return 10000;
    if (TFS[tfKey].tf === "day" && n < MIN_DAILY) return 15000;
    return baseTtl;
  };
}
function compactPools(j) {
  return (j.data || []).map(p => {
    const a = p.attributes || {}, rel = p.relationships || {};
    return {
      pool: a.address,
      base: rel.base_token?.data?.id || "",
      quote: rel.quote_token?.data?.id || "",
      reserve: parseFloat(a.reserve_in_usd || "0") || 0,
      price: a.token_price_usd != null ? parseFloat(a.token_price_usd) : null,
      chg24: a.price_change_percentage?.h24 != null ? parseFloat(a.price_change_percentage.h24) : null,
      vol24: a.volume_usd?.h24 != null ? parseFloat(a.volume_usd.h24) : null,
    };
  }).filter(p => p.pool);
}
function poolsBodyFor(mint, deadline, prio, fast) {
  // Pools change slowly: 30min instance TTL + stale serving means
  // the pools upstream call almost never sits on a user's path.
  // Fast mode (window opens) caps the retry burn that made a cold
  // Bonk/USDC open wait 33s for an empty window (2026-12-18).
  return cached("pools|" + mint, 1800000, async dl =>
    ({ pools: compactPools(await upstream(`${GT}/tokens/${mint}/pools?page=1`, dl, prio,
      fast ? { attempts: 2, timeoutMs: 3000, backoff429: [1000], backoff: [400] } : undefined)) }), deadline)
    .then(r => r.body);
}
function pickPool(pools, baseMint, quoteMint) {
  let bestPair = null, bestAny = null;
  for (const p of pools) {
    let side = null, other = "";
    if (p.base.endsWith(baseMint)) { side = "base"; other = p.quote; }
    else if (p.quote.endsWith(baseMint)) { side = "quote"; other = p.base; }
    if (!side) continue;
    const rec = { ...p, side };
    if (!bestAny || p.reserve > bestAny.reserve) bestAny = rec;
    if (other.endsWith(quoteMint) && (!bestPair || p.reserve > bestPair.reserve)) bestPair = rec;
  }
  return bestPair || bestAny;
}
// All pools of the exact pair, best reserve first. The window path
// tries the runner-up pool when the top pool's ohlcv fails (a single
// pool endpoint can 404/500 while its sibling serves fine).
function pairPools(pools, baseMint, quoteMint) {
  const out = [];
  for (const p of pools) {
    let side = null, other = "";
    if (p.base.endsWith(baseMint)) { side = "base"; other = p.quote; }
    else if (p.quote.endsWith(baseMint)) { side = "quote"; other = p.base; }
    if (side && other.endsWith(quoteMint)) out.push({ ...p, side });
  }
  return out.sort((a, b) => b.reserve - a.reserve);
}
function cleanCandles(list) {
  return list
    .map(x => [x[0], r8(+x[1]), r8(+x[2]), r8(+x[3]), r8(+x[4]), r4(+x[5] || 0)])
    .filter(x => isFinite(x[4]) && x[4] > 0 && isFinite(x[1]) && isFinite(x[2]) && isFinite(x[3]));
}
// Raw GT candles, ascending. Throws only when the first page fails;
// later pages degrade to what was already collected.
async function loadCandlesRaw(pool, side, tf, agg, limit, paginate, maxPages, deadline, prio, opts) {
  const all = [];
  let before = null;
  for (let page = 0; page < maxPages; page++) {
    let url = `${GT}/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=${limit}&token=${side}`;
    if (before != null) url += `&before_timestamp=${before}`;
    let j;
    try { j = await upstream(url, deadline, prio, opts); } catch (e) { if (page > 0) break; throw e; }
    const list = j.data?.attributes?.ohlcv_list || [];
    if (!list.length) break;
    for (const x of list) all.push(x);
    if (!paginate || list.length < limit) break;
    before = list[list.length - 1][0] - 1;
  }
  return cleanCandles(all.reverse());
}
// 4h candles -> UTC daily candles (open first, high max, low min,
// close last, volume sum). Input ascending.
function aggregateDaily(hours) {
  const byDay = new Map();
  for (const c of hours) {
    const day = c[0] - (c[0] % 86400);
    const cur = byDay.get(day);
    if (!cur) byDay.set(day, [day, c[1], c[2], c[3], c[4], c[5] || 0]);
    else {
      cur[2] = Math.max(cur[2], c[2]);
      cur[3] = Math.min(cur[3], c[3]);
      cur[4] = c[4];
      cur[5] += c[5] || 0;
    }
  }
  return [...byDay.values()].sort((a, b) => a[0] - b[0])
    .map(c => [c[0], r8(c[1]), r8(c[2]), r8(c[3]), r8(c[4]), r4(c[5])]);
}
// Overlay `top` days onto `base` (top wins per UTC day), ascending.
function overlayDaily(base, top) {
  const byDay = new Map();
  for (const c of base) byDay.set(c[0] - (c[0] % 86400), c);
  for (const c of top) byDay.set(c[0] - (c[0] % 86400), c);
  return [...byDay.values()].sort((a, b) => a[0] - b[0]);
}
async function hourlyDaily(pool, side, deadline, prio) {
  const hours = await loadCandlesRaw(pool, side, "hour", 4, 1000, true, 2, deadline, prio);
  return aggregateDaily(hours);
}
// Sibling pools of the same charted token whose daily history can fill
// in for a too-new pool. Ranking: same pair first, then USD-stable
// counters (price series stay comparable), then by reserve. New
// high-reserve pools are often the thinnest, so reserve alone misleads.
const USD_STABLES = [
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
];
async function siblingDaily(pool, side, deadline, prio) {
  const pj = (await cached("poolinfo|" + pool, 3600000, async dl =>
    upstream(`${GT}/pools/${pool}`, dl, prio), deadline)).body;
  const rel = pj.data?.relationships || {};
  const baseMint = (rel.base_token?.data?.id || "").replace(/^solana_/, "");
  const quoteMint = (rel.quote_token?.data?.id || "").replace(/^solana_/, "");
  if (!B58.test(baseMint) || !B58.test(quoteMint)) return [];
  const charted = side === "base" ? baseMint : quoteMint;
  const counter = side === "base" ? quoteMint : baseMint;
  const pools = (await poolsBodyFor(charted, deadline, prio)).pools;
  const cands = [];
  for (const p of pools) {
    if (p.pool === pool) continue;
    let cs = null, other = "";
    if (p.base.endsWith(charted)) { cs = "base"; other = p.quote; }
    else if (p.quote.endsWith(charted)) { cs = "quote"; other = p.base; }
    if (!cs) continue;
    cands.push({
      pool: p.pool, side: cs, reserve: p.reserve,
      samePair: other.endsWith(counter),
      stable: USD_STABLES.some(s => other.endsWith(s)),
    });
  }
  cands.sort((a, b) => (b.samePair - a.samePair) || (b.stable - a.stable) || (b.reserve - a.reserve));
  let best = [];
  for (const c of cands.slice(0, 4)) {
    try {
      let series = await loadCandlesRaw(c.pool, c.side, "day", 1, 365, false, 1,
        Math.min(deadline, Date.now() + 9000), prio);
      if (series.length < MIN_DAILY) {
        const hd = await hourlyDaily(c.pool, c.side, Math.min(deadline, Date.now() + 7000), prio).catch(() => []);
        if (hd.length) series = overlayDaily(hd, series);
      }
      if (series.length > best.length) best = series;
      if (best.length >= 90) break;
    } catch (_) { /* try next candidate; budget errors stop via deadline checks */ }
    if (deadline - Date.now() < 3000) break;
  }
  return best;
}
async function loadDailySeries(pool, side, cfg, deadline, prio) {
  // Sub-deadlines per stage: no single stage may burn the whole budget
  // retrying through a rate-limit window, or the fallback never runs.
  let native = [], nativeErr = null;
  try {
    native = await loadCandlesRaw(pool, side, "day", 1, cfg.limit, !!cfg.paginate, 3,
      Math.min(deadline, Date.now() + 12000), prio);
  } catch (e) { nativeErr = e; }
  if (native.length >= MIN_DAILY) return native;
  let merged = native;
  try {
    const hd = await hourlyDaily(pool, side, Math.min(deadline, Date.now() + 9000), prio);
    if (hd.length) merged = overlayDaily(hd, native);
  } catch (_) { /* keep native; cross-pool may still help */ }
  if (merged.length < MIN_DAILY && deadline - Date.now() > 3000) {
    try {
      const sib = await siblingDaily(pool, side, deadline, prio);
      if (sib.length > merged.length) merged = overlayDaily(sib, merged);
    } catch (_) { /* keep what we have */ }
  }
  // Scale guard: a sibling-pool series must never replace this pool's
  // own price level. If the merged series ends far from the pool's own
  // latest close, the fallback picked a wrong-scale series — keep the
  // pool's own candles instead.
  if (native.length && merged.length) {
    const ownClose = native[native.length - 1][4], mergedClose = merged[merged.length - 1][4];
    if (ownClose > 0 && mergedClose > 0 && Math.abs(mergedClose / ownClose - 1) > 0.5) merged = native;
  }
  if (!merged.length && nativeErr) throw nativeErr;
  return merged.length > cfg.limit ? merged.slice(-cfg.limit) : merged;
}
async function loadCandles(pool, side, cfg, deadline, prio) {
  if (cfg.tf === "day") return loadDailySeries(pool, side, cfg, deadline, prio);
  return loadCandlesRaw(pool, side, cfg.tf, cfg.agg, cfg.limit, !!cfg.paginate, 3, deadline, prio);
}
// Fast first window (progressive history): one native upstream call
// capped at `win` candles with a short sub-deadline — no hourly or
// sibling enrichment chain. On a 2.64 KB/s link the full daily chain
// measured 35-48s server-side; the window paints first and the full
// series follows in the background. Falls back to the full chain
// only when the native call yields <2 candles.
async function loadCandlesWin(pool, side, cfg, win, deadline, prio) {
  const fastDl = Math.min(deadline, Date.now() + 6500);
  try {
    // Fast opts: 2 attempts, 2.6s timeout, short backoff. The old
    // 4-attempt/9s-backoff schedule burned 10.6s returning an empty
    // window on a cold Bonk/USDC open (2026-12-18 16:54 WIB).
    const native = await loadCandlesRaw(pool, side, cfg.tf, cfg.agg, Math.min(win, cfg.limit), false, 1, fastDl, prio || 0,
      { attempts: 2, timeoutMs: 2600, backoff429: [1200], backoff: [400] });
    if (native.length >= 2) return { candles: native, partial: cfg.limit > native.length || cfg.tf === "day" };
  } catch (_) { /* transient upstream failure: fail fast, never chain */ }
  // No full-chain fallback here: under an upstream rate-limit window
  // the enrichment chain measured 37s and still returned empty. The
  // client's full fetch (with its own retry) follows immediately.
  return { candles: [], partial: true, failed: true };
}
// Serve a window from the full-series cache when it exists (fresh or
// stale); otherwise fast-load it. Returns {candles, partial, total}.
async function ohlcvWindow(pool, side, tfKey, win, deadline, prio) {
  const cfg = TFS[tfKey];
  const ttl = cfg.tf === "minute" ? 30000 : 60000;
  const fullKey = `ohlcv|${pool}|${side}|${tfKey}`;
  const hit = cache.get(fullKey);
  if (hit && hit.body && Array.isArray(hit.body.candles) && hit.body.candles.length >= 2) {
    // Kick the SWR refresh behind the window paint.
    cached(fullKey, ttl, async dl => ({ candles: await loadCandles(pool, side, cfg, dl, prio) }), deadline, ohlcvTtlFn(tfKey, ttl)).catch(() => {});
    const all = hit.body.candles;
    return { candles: all.slice(-win), partial: all.length > win, total: all.length };
  }
  const { body } = await cached(`${fullKey}|w${win}`, 30000, async dl => {
    const r = await loadCandlesWin(pool, side, cfg, win, dl, prio);
    return { candles: r.candles, partial: r.partial, total: cfg.limit };
  }, deadline, b => (b.candles && b.candles.length >= 2 ? 30000 : 5000));
  return body;
}
function compactTrades(j) {
  return (j.data || []).slice(0, 30).map(t => {
    const a = t.attributes || {};
    return {
      ts: a.block_timestamp || null,
      from: a.from_token_address || "", to: a.to_token_address || "",
      pf: a.price_from_in_usd != null ? +a.price_from_in_usd : null,
      pt: a.price_to_in_usd != null ? +a.price_to_in_usd : null,
      af: a.from_token_amount != null ? +a.from_token_amount : null,
      at: a.to_token_amount != null ? +a.to_token_amount : null,
      usd: a.volume_in_usd != null ? +a.volume_in_usd : null,
    };
  });
}
function send(res, status, body, cacheState, sMaxAge) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  // sMaxAge 0 = degraded/empty body: never store it at the edge. A
  // cached empty window (s-maxage=30 + SWR) kept serving 0 candles
  // to repeat Bonk/USDC opens while revalidations hit 429s.
  // Good bodies get a long SWR window: the CDN serves stale
  // instantly for up to a day while revalidating behind it, so a
  // cold upstream chain is hidden from every repeat visitor.
  res.setHeader("Cache-Control", status === 200 && sMaxAge > 0
    ? `public, s-maxage=${sMaxAge}, stale-while-revalidate=86400, stale-if-error=86400`
    : "no-store");
  res.setHeader("X-Cache", cacheState || "none");
  res.end(JSON.stringify(body));
}
// Cache warming for the pairs users open most: top mints' 1D+1H
// history (vs USDC, SOL vs USDC) preloaded into the instance cache so
// cold opens hit warm data. Runs opportunistically behind real
// requests (throttled, sequential, short deadlines) and via the
// type=warm cron. Upstream spacing in upstream() keeps it polite.
const WARM_MINTS = [
  "So11111111111111111111111111111111111111112", // SOL
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", // JUP
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", // BONK
  "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", // WIF
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", // RAY
  "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", // PYTH
  "ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82", // BOME
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", // ETH (Portal)
  "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", // cbBTC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", // PENGU
  "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", // Fartcoin
  "METAewgxyPbgwsseH8T16a39CQ5VyVxZi9zXiDPY18m", // MPLX
  "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE", // ORCA
  "Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump", // pippin
  "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5", // MEW
  "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", // POPCAT
  "Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump", // CATE
];
const WARM_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WARM_ORIGIN = process.env.WARM_ORIGIN || "https://miawswap.my.id";
let lastWarmAt = 0, warmBusy = false, warmPromise = null;
// FULL-CATALOG warm list (Mica: "servernya ngumpulin koin itu
// disimpan di server, nanti kalau aku minta permintaan server
// langsung ngasih"): every catalog mint, ordered tier-first —
// top-100 by 24h volume (liquidity-filtered) first, then the
// long tail by volume. Refreshed from the tokens API each warm
// cycle; falls back to the static list when the fetch fails.
async function warmMintList() {
  // Tier A (top-100 by volume) from the live board; the long tail
  // from the static expanded catalog chunks (CDN-cached, cheap).
  // Union, tier-first, so every catalog coin rotates through the
  // warm cache while the top-100 refresh most frequently.
  let tierA = [];
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetch(`${WARM_ORIGIN}/api/tokens?sort=volume&limit=250`, { signal: ctrl.signal });
      if (r.ok) {
        const j = await r.json();
        tierA = (j.tokens || [])
          .filter(t => B58.test(t.m || "") && t.m !== WARM_USDC && (t.l || 0) >= 20000 && (t.v || 0) > 0)
          .sort((a, b) => (b.v || 0) - (a.v || 0))
          .slice(0, 100)
          .map(t => t.m);
      }
    } finally { clearTimeout(timer); }
  } catch (_) { /* catalog order still applies */ }
  const tierASet = new Set(tierA);
  const tail = [];
  try {
    const idx = await fetch(`${WARM_ORIGIN}/catalog/index.json`).then(r => r.ok ? r.json() : null).catch(() => null);
    const chunks = idx && Array.isArray(idx.chunks) ? idx.chunks : [];
    for (const name of chunks) {
      const rows = await fetch(`${WARM_ORIGIN}/catalog/${name}`).then(r => r.ok ? r.json() : []).catch(() => []);
      for (const t of rows || []) {
        if (t && B58.test(t.m || "") && t.m !== WARM_USDC && !tierASet.has(t.m)) tail.push(t.m);
      }
    }
  } catch (_) { /* fall through */ }
  const ranked = [...tierA, ...tail];
  if (ranked.length >= 10) return ranked;
  return WARM_MINTS;
}
// Warming v4 (2026-12-18, Mica: warm ALL 1,076 catalog coins —
// "servernya ngumpulin koin itu disimpan di server, nanti kalau
// aku minta permintaan server langsung ngasih"): self-fetch the
// public open/ohlcv URLs so the CDN edge cache — shared across
// instances and visitors — holds every catalog pair's 1D history
// (win60 + full; 1H for the top-20). Storage is trivial
// (~1,076 × ~4KB ≈ 4MB at the edge).
//
// Rate budget: GeckoTerminal free tier ≈30 calls/min per egress
// IP (Vercel egress is shared, so 429s are intermittent — measured
// 2026-12-18: direct GT call 200 in 1.4s from a clean IP, Vercel
// egress intermittently 429). Warming self-caps at ~15 upstream
// calls/min: batches of 8 mints, 1.5s fetch spacing, upstream
// calls serialized at 1.6s per instance, and every warm upstream
// call queues behind real users (x-miaw-warm → prio 1). A fully
// cold catalog sweep costs ~3,200 upstream calls (1,076×3 + 1H
// extras) ≈ 3.5h at budget; steady-state revalidation costs ~1
// call/pair/rotation (pools cached 30min, CDN hits free), so the
// full rotation runs ≈72 min at 15/min (≈36 min at the 30/min
// ceiling). Tier-A (top-100) slices lead every rotation and are
// re-warmed first; the long tail rotates behind them. Cron starts
// batch 0 twice daily and each batch fire-and-forget dispatches
// the next (135 batches of 8); opportunistic warming behind real
// requests rotates the same slices every 5 min. With
// s-maxage=300 + SWR=86400, one fill keeps a pair instantly
// servable for a day, so after the first full cycle every catalog
// chart open is a single warm-cache request.
async function warmTopPairs(deadline, batchIdx) {
  if (warmBusy) return warmPromise; // join the in-flight warm instead of reporting 0
  warmBusy = true; lastWarmAt = Date.now();
  warmPromise = (async () => {
  let done = 0;
  try {
    const mints = await warmMintList();
    const BATCH_SIZE = 8;
    const totalBatches = Math.max(1, Math.ceil(mints.length / BATCH_SIZE));
    const tierABatches = Math.min(totalBatches, Math.ceil(Math.min(100, mints.length) / BATCH_SIZE));
    // Opportunistic rotation is tier-weighted: every 3rd slice
    // re-warms a top-100 batch, the others sweep the long tail —
    // tier A refreshes ~3x as often per coin as the tail.
    let slice;
    if (batchIdx != null) slice = batchIdx % totalBatches;
    else {
      const c = Math.floor(Date.now() / 300000);
      slice = c % 3 === 0
        ? Math.floor(c / 3) % tierABatches
        : tierABatches + (c % Math.max(1, totalBatches - tierABatches));
    }
    const batch = mints.slice(slice * BATCH_SIZE, slice * BATCH_SIZE + BATCH_SIZE);
    // Chain: dispatch the next batch first (fire-and-forget; the
    // receiving invocation starts on receipt), then warm ours.
    if (batchIdx != null && slice < totalBatches - 1) {
      fetch(`${WARM_ORIGIN}/api/chart?type=warm&batch=${slice + 1}`, { headers: { "x-miaw-warm": "1" } }).catch(() => {});
    }
    for (const mint of batch) {
      if (deadline - Date.now() < 5000) break;
      const tfs = mints.indexOf(mint) < 20 ? ["1D", "1H"] : ["1D"];
      for (const tfKey of tfs) {
        if (deadline - Date.now() < 4000) break;
        // Warm the one-step open bundle first (what users hit),
        // then the full-history ohlcv behind it (background fill).
        let poolInfo = null;
        for (const warmUrl of [
          `${WARM_ORIGIN}/api/chart?type=open&base=${mint}&quote=${WARM_USDC}&tf=${tfKey}`,
          null, // full ohlcv, URL built from the open response
        ]) {
          if (deadline - Date.now() < 4000) break;
          const url = warmUrl || (poolInfo ? `${WARM_ORIGIN}/api/chart?type=ohlcv&pool=${poolInfo.pool}&side=${poolInfo.side}&tf=${tfKey}` : null);
          if (!url) break;
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), Math.min(9000, Math.max(1000, deadline - Date.now() - 1000)));
            try {
              const r = await fetch(url, { signal: ctrl.signal, headers: { "x-miaw-warm": "1" } });
              const j = await r.json().catch(() => null);
              if (j && Array.isArray(j.candles) && j.candles.length >= 2) done++;
              if (warmUrl && j && j.pool) poolInfo = { pool: j.pool, side: j.side };
            } finally { clearTimeout(timer); }
          } catch (_) { /* keep warming the rest */ }
          await sleep(1500);
        }
      }
    }
  } finally { warmBusy = false; }
  return done;
  })();
  return warmPromise;
}
function maybeWarm() {
  if (warmBusy || Date.now() - lastWarmAt < 300000) return;
  // Fire-and-forget behind the live response; the 5-minute cron is
  // the reliable warmer, this just tops up between ticks.
  warmTopPairs(Date.now() + 30000).catch(() => {});
}
module.exports = async (req, res) => {
  const deadline = Date.now() + BUDGET_MS;
  try {
    const u = new URL(req.url, "http://x");
    const type = u.searchParams.get("type") || "";
    if (type === "pools") {
      const mint = u.searchParams.get("mint") || "";
      if (!B58.test(mint)) return send(res, 400, { error: "bad mint" }, "none", 0);
      const { body, cache: cs } = await cached("pools|" + mint, 1800000, async dl =>
        ({ pools: compactPools(await upstream(`${GT}/tokens/${mint}/pools?page=1`, dl)) }), deadline);
      return send(res, 200, body, cs, 1800);
    }
    if (type === "warm") {
      // Cron invocations get nearly the whole function budget: a
      // 10-mint batch with 1.2s spacing needs more than the 35s
      // user-request budget to finish.
      const batchParam = parseInt(u.searchParams.get("batch") || "", 10);
      const done = await warmTopPairs(Date.now() + 55000, isNaN(batchParam) ? null : batchParam);
      return send(res, 200, { warmed: done }, "none", 0);
    }
    if (type === "ohlcv") {
      const pool = u.searchParams.get("pool") || "", side = u.searchParams.get("side") || "";
      const tfKey = u.searchParams.get("tf") || "1D";
      const win = parseInt(u.searchParams.get("win") || "0", 10);
      if (!B58.test(pool) || (side !== "base" && side !== "quote") || !TFS[tfKey]) return send(res, 400, { error: "bad params" }, "none", 0);
      maybeWarm();
      if (win > 0) {
        const body = await ohlcvWindow(pool, side, tfKey, Math.min(win, 120), deadline);
        return send(res, 200, body, "win", body.candles && body.candles.length >= 2 ? 300 : 0);
      }
      const ttl = TFS[tfKey].tf === "minute" ? 30000 : 60000;
      const { body, cache: cs } = await cached(`ohlcv|${pool}|${side}|${tfKey}`, ttl, async dl =>
        ({ candles: await loadCandles(pool, side, TFS[tfKey], dl) }), deadline, ohlcvTtlFn(tfKey, ttl));
      const thinDay = TFS[tfKey].tf === "day" && body.candles.length < MIN_DAILY;
      return send(res, 200, body, cs, (body.candles.length && !thinDay) ? 300 : 0);
    }
    if (type === "trades") {
      const pool = u.searchParams.get("pool") || "";
      if (!B58.test(pool)) return send(res, 400, { error: "bad pool" }, "none", 0);
      try {
        const { body, cache: cs } = await cached("trades|" + pool, 20000, async dl =>
          ({ trades: compactTrades(await upstream(`${GT}/pools/${pool}/trades?trade_volume_in_usd_greater_than=0`, dl)) }), deadline);
        return send(res, 200, body, cs, 20);
      } catch (_) {
        return send(res, 200, { trades: [], degraded: true }, "none", 10);
      }
    }
    if (type === "pair" || type === "open") {
      // type=open is the ONE-STEP chart open (Mica: "langkahnya
      // kebanyakan, biar satu langkah aja"): a single response with
      // pool + win60 candles + header stats, so the client paints
      // history after exactly one round trip. Full history and
      // trades follow in the background without blocking paint.
      const isOpen = type === "open";
      const base = u.searchParams.get("base") || "", quote = u.searchParams.get("quote") || "";
      const tfKey = u.searchParams.get("tf") || "1D";
      const win = isOpen ? 60 : parseInt(u.searchParams.get("win") || "0", 10);
      if (!B58.test(base) || !B58.test(quote) || !TFS[tfKey]) return send(res, 400, { error: "bad params" }, "none", 0);
      // Warming self-fetches carry x-miaw-warm: their upstream calls
      // queue behind real users (prio 1) in the two-lane queue.
      const prio = req.headers && req.headers["x-miaw-warm"] ? 1 : 0;
      if (!prio) maybeWarm();
      const { body, cache: cs } = await cached(`${isOpen ? "open" : "pair"}|${base}|${quote}|${tfKey}|w${win > 0 ? Math.min(win, 120) : 0}`, 120000, async dl => {
        // Sub-loaders are individually cached so a flaky upstream call
        // doesn't discard the parts that already succeeded. Window
        // opens fail pools fast (no 16s 429-retry burn). A pools
        // upstream failure (GT 429 window on shared egress) retries
        // once with the patient schedule, then degrades to a 200
        // empty bundle — never a 502: the client paints its forming
        // candle and retries behind it (live 2026-12-18: cold
        // instances returned 502 while type=pools on a warm instance
        // worked).
        let poolsBody;
        try { poolsBody = await poolsBodyFor(base, dl, prio, win > 0); }
        catch (_) {
          try { poolsBody = await poolsBodyFor(base, dl, prio, false); }
          catch (_) { return { pool: null, candles: [], trades: [], degraded: true, partial: true }; }
        }
        const p = pickPool(poolsBody.pools, base, quote);
        if (!p) return { pool: null };
        const ttl = TFS[tfKey].tf === "minute" ? 30000 : 60000;
        const cKey = `ohlcv|${p.pool}|${p.side}|${tfKey}`;
        const loadC = () => cached(cKey, ttl, async d2 =>
          ({ candles: await loadCandles(p.pool, p.side, TFS[tfKey], d2, prio) }), dl, ohlcvTtlFn(tfKey, ttl))
          .catch(() => ({ body: { candles: [] } }));
        let candles, partial = false;
        if (win > 0) {
          // Fast window: native-only candles, no enrichment chain —
          // the client paints these, then the full bundle follows.
          // If the top pool's window fails, try the runner-up pool
          // of the same pair before degrading to an empty chart.
          const winN = Math.min(win, 120);
          let w = await ohlcvWindow(p.pool, p.side, tfKey, winN, dl, prio).catch(() => ({ candles: [] }));
          candles = w.candles || []; partial = !!w.partial;
          if (candles.length < 2 && dl - Date.now() > 2500) {
            for (const alt of pairPools(poolsBody.pools, base, quote).slice(1, 3)) {
              const aw = await ohlcvWindow(alt.pool, alt.side, tfKey, winN, dl, prio).catch(() => ({ candles: [] }));
              if (aw.candles && aw.candles.length >= 2) { candles = aw.candles; partial = !!aw.partial; break; }
              if (dl - Date.now() < 2500) break;
            }
          }
        } else {
          candles = (await loadC()).body.candles;
        }
        if (win === 0 && candles.length < 2 && dl - Date.now() > 8000) {
          // One retry after a short pause: rate-limit windows are brief,
          // and an empty chart is the worst outcome for the pair bundle.
          // (Window requests skip this: they must fail fast; the
          // client's full fetch retries behind the forming chart.)
          await sleep(2000);
          cache.delete(cKey);
          candles = (await loadC()).body.candles;
        }
        // Wrong-series guard: the last candle must sit near this pool's
        // own current price. A series from another pool/token (or the
        // wrong side) lands orders of magnitude away; never serve it —
        // reload once, then degrade honestly instead of charting lies.
        const sane = cs => !cs.length || !(p.price > 0) || Math.abs(cs[cs.length - 1][4] / p.price - 1) <= 0.5;
        if (win === 0 && !sane(candles) && dl - Date.now() > 8000) {
          cache.delete(cKey);
          candles = (await loadC()).body.candles;
        }
        if (!sane(candles)) candles = [];
        // Optional enrichments only while budget remains: candles are the
        // critical payload; hourly stats must not push the bundle
        // toward the function limit on a rate-limited upstream. Trades
        // are no longer bundled (the client loads them via type=trades):
        // they added ~7KB raw to every pair open on slow links.
        // Open mode: header stats come from the 1H cache when it
        // exists (never blocking paint on an enrichment upstream
        // call); a background load fills it for the next open.
        let hourly = [];
        if (isOpen) {
          const hHit = cache.get(`ohlcv|${p.pool}|${p.side}|1H`);
          if (hHit && hHit.body && Array.isArray(hHit.body.candles)) hourly = hHit.body.candles;
          cached(`ohlcv|${p.pool}|${p.side}|1H`, 60000, async d2 =>
            ({ candles: await loadCandles(p.pool, p.side, TFS["1H"], d2, prio) }), dl).catch(() => {});
        } else if (win === 0) {
          hourly = dl - Date.now() > 6000 ? (await cached(`ohlcv|${p.pool}|${p.side}|1H`, 60000, async d2 =>
            ({ candles: await loadCandles(p.pool, p.side, TFS["1H"], d2) }), dl)
            .catch(() => ({ body: { candles: [] } }))).body.candles : [];
        }
        const last24 = hourly.slice(-24);
        return {
          pool: p.pool, side: p.side,
          price: p.price, chg24: p.chg24, vol24: p.vol24, reserve: p.reserve,
          hi24: last24.length ? Math.max(...last24.map(c => c[2])) : null,
          lo24: last24.length ? Math.min(...last24.map(c => c[3])) : null,
          vol24h: last24.length ? last24.reduce((s2, c) => s2 + (c[5] || 0), 0) : null,
          candles, trades: [], degraded: candles.length < 2, partial,
        };
      }, deadline, b => (b.degraded || !b.pool ? 5000 : 120000));
      return send(res, 200, body, cs, body.degraded ? 0 : 300);
    }
    return send(res, 400, { error: "bad type" }, "none", 0);
  } catch (e) {
    return send(res, 502, { error: "upstream unavailable" }, "none", 0);
  }
};
