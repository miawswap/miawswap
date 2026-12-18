// Build the expanded MiawSwap token catalog: Jupiter verified tokens
// (liquidity >= $500) merged with every token that has a real pool in
// GeckoTerminal's top Solana pools (aggregate reserve >= $1,000).
// Output: catalog/index.json + catalog/chunk-N.json (500 tokens each,
// volume-sorted) + tokens-catalog.json (full list, compat).
// Run: node build-catalog.mjs [gtPages]
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const GT_PAGES = parseInt(process.argv[2] || "150", 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const STOCK = new Set(["stocks", "xstocks", "equities"]);

async function fetchJson(url, tries = 6) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "MiawSwap/1.0", Accept: "application/json" } });
      // GT answers 401/429 when its free-tier window closes: wait it out.
      if (r.status === 401 || r.status === 429 || r.status >= 500) { lastErr = new Error("HTTP " + r.status); await sleep(20000 * (i + 1)); continue; }
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } catch (e) { lastErr = e; await sleep(3000 * (i + 1)); }
  }
  throw lastErr || new Error("fetch failed");
}

const byMint = new Map();
function put(row, prio) {
  const cur = byMint.get(row.m);
  if (!cur) { byMint.set(row.m, { ...row, _prio: prio }); return; }
  // Higher-priority source (Jupiter) wins metadata; liquidity/volume take max.
  if (prio > cur._prio) Object.assign(cur, { s: row.s, n: row.n, i: row.i, d: row.d, _prio: prio });
  cur.l = Math.max(cur.l || 0, row.l || 0);
  cur.v = Math.max(cur.v || 0, row.v || 0);
}

console.log("fetching Jupiter verified list…");
const jup = await fetchJson("https://lite-api.jup.ag/tokens/v2/tag?query=verified");
let jupKept = 0;
for (const t of jup) {
  if (!t || !B58.test(t.id || "")) continue;
  const liq = Number(t.liquidity) || 0;
  if (liq < 500) continue;
  const tags = (t.tags || []).map(x => String(x).toLowerCase());
  if (tags.some(x => STOCK.has(x))) continue;
  const s = t.stats24h || {};
  const vol = (Number(s.buyVolume) || 0) + (Number(s.sellVolume) || 0);
  put({ m: t.id, s: String(t.symbol || "TOKEN").slice(0, 24), n: String(t.name || t.symbol || "Token").slice(0, 64), i: typeof t.icon === "string" && t.icon.startsWith("https://") ? t.icon : "", d: Number.isInteger(t.decimals) ? t.decimals : 6, l: Math.round(liq), v: Math.round(vol) }, 2);
  jupKept++;
}
console.log(`jupiter kept: ${jupKept}`);

// GT caps unauthenticated pagination at page 10 (401 beyond, verified
// 2026-12-18), so scan per-DEX pool lists: 40 DEXes x 10 pages x 20
// pools = up to 8,000 pools, biggest DEXes first.
console.log("fetching GeckoTerminal per-DEX pools…");
const gtAgg = new Map(); // mint -> {reserve, vol, meta}
let gtPools = 0;
const DEX_ORDER = ["raydium", "orca", "raydium-clmm", "meteora", "meteora-dlmm-pro", "meteora-damm-v2", "pumpswap", "pump-fun", "raydium-launchlab", "meteora-dbc", "fluxbeam", "dexlab", "saros-amm", "saros-dlmm", "pancakeswap-v3-solana", "byreal", "manifest", "letsbonk-fun", "boop-fun", "moonshot", "bags-fm", "heaven", "moonit", "token-mill", "defituna", "humidifi", "wavebreak", "daos-fun", "virtuals-solana", "zora", "clanker-solana", "printr-v2", "metadao", "zerofi", "easya-kickstart", "stonkfun", "hadron", "memefun", "jup-lend-amm", "deepswap"];
for (const dex of DEX_ORDER) {
for (let page = 1; page <= 10; page++) {
  let j;
  try { j = await fetchJson(`https://api.geckoterminal.com/api/v2/networks/solana/dexes/${dex}/pools?page=${page}&include=base_token,quote_token`); }
  catch (e) { console.log(`${dex} page ${page} failed: ${e.message} — next DEX`); break; }
  const meta = new Map();
  for (const inc of j.included || []) {
    if (inc.type !== "token") continue;
    const a = inc.attributes || {};
    if (B58.test(a.address || "")) meta.set(a.address, a);
  }
  const pools = j.data || [];
  if (!pools.length) break;
  for (const p of pools) {
    gtPools++;
    const a = p.attributes || {}, rel = p.relationships || {};
    const reserve = parseFloat(a.reserve_in_usd || "0") || 0;
    const vol = parseFloat(a.volume_usd?.h24 || "0") || 0;
    for (const side of ["base_token", "quote_token"]) {
      const mint = (rel[side]?.data?.id || "").replace(/^solana_/, "");
      if (!B58.test(mint)) continue;
      const cur = gtAgg.get(mint) || { reserve: 0, vol: 0, meta: meta.get(mint) || null };
      cur.reserve += reserve; cur.vol += vol;
      if (!cur.meta && meta.get(mint)) cur.meta = meta.get(mint);
      gtAgg.set(mint, cur);
    }
  }
  await sleep(2200); // stay under the GT free-tier rate limit
}
console.log(`  ${dex}: ${gtPools} pools total, ${gtAgg.size} tokens seen`);
}
let gtKept = 0;
for (const [mint, agg] of gtAgg) {
  if (agg.reserve < 500 || !agg.meta) continue;
  const a = agg.meta;
  put({ m: mint, s: String(a.symbol || "TOKEN").slice(0, 24), n: String(a.name || a.symbol || "Token").slice(0, 64), i: typeof a.image_url === "string" && a.image_url.startsWith("https://") ? a.image_url : "", d: Number.isInteger(a.decimals) ? a.decimals : 6, l: Math.round(agg.reserve), v: Math.round(agg.vol) }, 1);
  gtKept++;
}
console.log(`geckoterminal kept (reserve>=1000): ${gtKept}`);

const rows = [...byMint.values()]
  .map(({ _prio, ...r }) => r)
  .sort((a, b) => (b.v - a.v) || (b.l - a.l) || a.s.localeCompare(b.s));
console.log(`total catalog: ${rows.length}`);

fs.mkdirSync(path.join(dir, "catalog"), { recursive: true });
const CHUNK = 500;
const chunks = [];
for (let i = 0; i < rows.length; i += CHUNK) {
  const name = `chunk-${chunks.length}.json`;
  fs.writeFileSync(path.join(dir, "catalog", name), JSON.stringify(rows.slice(i, i + CHUNK)));
  chunks.push(name);
}
fs.writeFileSync(path.join(dir, "catalog", "index.json"), JSON.stringify({ count: rows.length, chunkSize: CHUNK, chunks, updatedAt: new Date().toISOString() }));
fs.writeFileSync(path.join(dir, "tokens-catalog.json"), JSON.stringify(rows));
console.log(`wrote ${chunks.length} chunks + index + tokens-catalog.json`);
