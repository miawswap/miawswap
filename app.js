// Last-resort error surface: never fail silently.
window.addEventListener("error", (e)=>{
  try{ const st=document.getElementById("swapStatus"); if(st && st.textContent.startsWith("Loading")){ st.className="status err"; st.textContent="Something failed to start: "+(e.message||"unknown error")+". Please reload the page."; } }catch(_){}
});
const safeInit = (label, fn)=>{ try{ const r=fn(); if(r&&r.catch) r.catch(err=>console.error(label,err)); }catch(err){ console.error(label,err); } };
// Vercel Web Analytics queue stub (CSP-safe: no inline script). The deferred
// /_vercel/insights/script.js tag at the end of index.html drains this queue
// and records pageviews; it loads after parsing, off the first-paint path.
window.va = window.va || function(){ (window.vaq = window.vaq || []).push(arguments); };
// Slow-link mode (2026-12-18): Mica's connection drops to ~1-3 KB/s.
// Estimate effective bandwidth from navigator.connection plus measured
// fetch throughput; below ~5 KB/s the app sheds background work
// (prefetch off, ranking auto-refresh paused, tick polling slowed,
// quote probes skipped) so user-initiated requests get the pipe.
const linkMeter={kbps:null, samples:0};
function noteLinkSample(bytes, ms){
  if(!(bytes>0)||!(ms>50)) return;
  const kbps=bytes/(ms/1000)/1000;
  linkMeter.kbps=linkMeter.kbps==null?kbps:linkMeter.kbps*0.6+kbps*0.4;
  linkMeter.samples++;
}
function estLinkKbps(){
  const c=navigator.connection;
  let est=linkMeter.kbps;
  if(c&&isFinite(c.downlink)&&c.downlink>0){ const nkbps=c.downlink*125; est=est==null?nkbps:Math.min(est,nkbps*2); }
  return est;
}
function isSlowLink(){
  const c=navigator.connection;
  if(c&&(c.saveData||/(^|-)2g$/.test(c.effectiveType||""))) return true;
  const est=estLinkKbps();
  return est!=null&&est<5;
}
window.__miawLink={estKbps:()=>estLinkKbps(), slow:()=>isSlowLink()};

// Startup is dependency-free: no vendor imports block first paint or interactivity.
// web3.js (318 KB), Wallet Standard (2.6 KB) and the token-deploy bundle (3.9 MB)
// are all lazy-loaded via dynamic import() only when actually needed.
const RPC_URL = "https://api.mainnet-beta.solana.com";
// All RPC traffic goes through the same-origin /api/rpc proxy first (it
// retries + caches server-side, which survives public-RPC rate limits on
// slow mobile connections), then falls back to the direct public RPC.
// Identical in-flight calls are coalesced into one promise. Jupiter API
// calls stay direct (they are not Solana RPC).
const rpcInflight = new Map();
const rpcSleep = ms => new Promise(r => setTimeout(r, ms));
function rpcProxyUrl(){
  try{ return window.location.origin + "/api/rpc"; }catch(_){ return "/api/rpc"; }
}
function rpcWsUrl(){ return RPC_URL.replace(/^http/, "ws"); }
// Diagnosis hook: if the RPC proxy ever rejects a method as not-allowed
// again, record the method name here so the cause is visible in the
// console/debug global instead of only inside a transient status line.
window.__miawswapRpc = { lastMethodNotAllowed: null, history: [] };
function noteRpcMethodNotAllowed(method, message){
  try{
    const entry = { method: method || null, message: String(message || ""), at: new Date().toISOString() };
    window.__miawswapRpc.lastMethodNotAllowed = entry;
    window.__miawswapRpc.history.push(entry);
    if(window.__miawswapRpc.history.length > 10) window.__miawswapRpc.history.shift();
    console.warn("[MiawSwap] RPC method not allowed:", entry.method, entry.message);
  }catch(_){}
}
function scanRpcErrorForNotAllowed(payload, errObj){
  try{
    const msg = errObj && errObj.message ? String(errObj.message) : "";
    const m = msg.match(/Method not allowed:\s*([A-Za-z0-9_]+)/);
    if(m) noteRpcMethodNotAllowed((payload && payload.method) || m[1], msg);
  }catch(_){}
}
// Fetch wrapper handed to web3.js Connections so SDK-driven RPC calls
// (Orca/Raydium/token libs) get the same not-allowed diagnosis as rpcCall.
async function miawswapRpcFetch(url, opts){
  const r = await fetch(url, opts);
  try{
    if(r && r.clone){
      const j = await r.clone().json().catch(()=>null);
      if(j){
        let payload = null;
        try{ payload = opts && opts.body ? JSON.parse(opts.body) : null; }catch(_){}
        const items = Array.isArray(j) ? j : [j];
        const reqs = Array.isArray(payload) ? payload : [payload];
        items.forEach((item, i)=>{ if(item && item.error) scanRpcErrorForNotAllowed(reqs[i] || reqs[0], item.error); });
      }
    }
  }catch(_){}
  return r;
}
async function rpcFetchOnce(url, payload){
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(()=>ctrl.abort(), 25000) : null;
  try{
    const r = await fetch(url, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload), signal: ctrl ? ctrl.signal : undefined});
    if(!r.ok){ const e = new Error("RPC HTTP "+r.status); e.status = r.status; throw e; }
    const j = await r.json();
    if(j.error){ scanRpcErrorForNotAllowed(payload, j.error); const e = new Error(j.error.message || "RPC error"); e.rpcError = j.error; throw e; }
    return j.result;
  }finally{ if(timer) clearTimeout(timer); }
}
function rpcRetryable(e){
  if(!e || e.rpcError) return false;
  if(e.status === 429 || e.status >= 500 || e.status === 404) return true;
  const m = String(e.message || e).toLowerCase();
  return e.name === "AbortError" || m.includes("failed to fetch") || m.includes("network") || m.includes("load failed");
}
async function rpcCall(method, params=[]){
  const key = method + "|" + JSON.stringify(params);
  if(rpcInflight.has(key)) return rpcInflight.get(key);
  const p = (async ()=>{
    const payload = {jsonrpc:"2.0", id:1, method, params};
    const proxy = rpcProxyUrl();
    let lastErr = null;
    // Attempt 1: proxy. Attempt 2: proxy again after 600ms (retryable
    // failures only). Attempt 3: direct public RPC after 1500ms.
    try{ return await rpcFetchOnce(proxy, payload); }
    catch(e){ lastErr = e; if(e.rpcError) throw e; }
    if(rpcRetryable(lastErr)){
      await rpcSleep(600);
      try{ return await rpcFetchOnce(proxy, payload); }
      catch(e){ lastErr = e; if(e.rpcError) throw e; }
    }
    await rpcSleep(1500);
    try{ return await rpcFetchOnce(RPC_URL, payload); }
    catch(e){ lastErr = e; if(e.rpcError) throw e; }
    throw lastErr || new Error("RPC error");
  })();
  rpcInflight.set(key, p);
  try{ return await p; }finally{ if(rpcInflight.get(key) === p) rpcInflight.delete(key); }
}
// Confirm a sent transaction by polling signature statuses. Throws when
// the chain reports an error (a landed-but-failed tx must never read as
// success) and throws a distinct "unconfirmed" error on timeout so the
// UI can say "sent, check the explorer" instead of "failed".
async function confirmSig(conn, sig, timeoutMs=90000){
  const t0=Date.now();
  let delay=600;
  while(Date.now()-t0<timeoutMs){
    let st=null;
    try{
      const r=await conn.getSignatureStatuses([sig],{searchTransactionHistory:true});
      st=r&&r.value?r.value[0]:null;
    }catch(_){ /* transient RPC trouble: keep polling */ }
    if(st){
      if(st.err) throw new Error("Transaction failed on-chain: "+JSON.stringify(st.err)+". No swap/transfer was applied; only the network fee was spent.");
      if(st.confirmationStatus==="confirmed"||st.confirmationStatus==="finalized") return sig;
    }
    await rpcSleep(delay);
    delay=Math.min(2000, Math.round(delay*1.4));
  }
  const e=new Error("Transaction sent but not confirmed yet — it may still land. Check the transaction link before retrying so you do not double-send.");
  e.unconfirmed=true; e.signature=sig;
  throw e;
}
// Lightweight public-key stand-in so UI code never needs web3.js just to show an address.
class LitePubkey{
  constructor(address){ this._a = String(address); }
  toBase58(){ return this._a; }
  toString(){ return this._a; }
}
let W3=null, w3Promise=null, Connection, VersionedTransaction, PublicKey, connection=null;
function adoptWeb3(m){
  W3=m; ({ Connection, VersionedTransaction, PublicKey } = m);
  if(!connection) connection = new Connection(rpcProxyUrl(), {commitment:"confirmed", wsEndpoint: rpcWsUrl(), fetch: miawswapRpcFetch});
  if(!PK2) PK2 = PublicKey;
  return m;
}
function ensureWeb3(){
  if(W3) return Promise.resolve(W3);
  if(TL && umiWeb3) return Promise.resolve(adoptWeb3(umiWeb3));
  if(!w3Promise){
    w3Promise = import("./vendor/solana-web3-1.95.3.mjs").then(adoptWeb3).catch(e=>{ w3Promise=null; throw e; });
  }
  return w3Promise;
}
let wsGetWallets=null, wsPromise=null;
function ensureWalletStandard(){
  if(wsGetWallets) return Promise.resolve(wsGetWallets);
  if(!wsPromise){
    wsPromise = import("./vendor/wallet-standard-app-1.1.1.mjs").then(m=>{
      wsGetWallets = m.getWallets;
      try{ wsGetWallets().on("register", ()=>{ if(!$("walletScrim").classList.contains("hidden")) renderWalletModal(); autoTried=false; tryAutoReconnect(); }); }catch(_){}
      return wsGetWallets;
    }).catch(e=>{ wsPromise=null; throw e; });
  }
  return wsPromise;
}
// Token-deploy libraries (3.9 MB Umi/Metaplex bundle) are lazy-loaded only when the
// Deploy Token tab is first opened, so Swap/Liquidity start instantly on slow connections.
let TL=null, tlPromise=null;
let umiWeb3, splToken, createUmi, createGenericFile, createV1, TokenStandard, findMetadataPda, mplTokenMetadata, irysUploader, fromWeb3JsPublicKey, toWeb3JsTransaction, fromWeb3JsTransaction, toWeb3JsInstruction, signerIdentity;
let Tx2, Kp2, SP2, PK2=null; // PK2 set from web3.js or the token bundle, whichever loads first
function ensureTokenLibs(){
  if(TL) return Promise.resolve(TL);
  if(!tlPromise){
    tlPromise=import("./vendor/token-libs-1.4.2.mjs").then(m=>{
      TL=m;
      ({ web3:umiWeb3, splToken, createUmi, createGenericFile, createV1, TokenStandard, findMetadataPda, mplTokenMetadata, irysUploader, fromWeb3JsPublicKey, toWeb3JsTransaction, fromWeb3JsTransaction, toWeb3JsInstruction, signerIdentity } = m);
      ({ Transaction:Tx2, Keypair:Kp2, SystemProgram:SP2, PublicKey:PK2 } = umiWeb3);
      if(!W3) adoptWeb3(umiWeb3);
      return m;
    }).catch(e=>{ tlPromise=null; throw e; });
  }
  return tlPromise;
}
async function loadTokenToolsUI(){
  const box=$("deployLoadState");
  try{ await ensureExtra(); }catch(_){
    box.classList.remove("hidden"); box.className="status err";
    box.innerHTML=`Token tools failed to load (connection too slow). Swap keeps working — check your connection and try again. <button id="deployRetryBtn" class="btn-ghost btn-inline" type="button" style="margin-top:8px">Retry</button>`;
    $("deployRetryBtn").onclick=loadTokenToolsUI;
    return;
  }
  renderMyTokens(); updateCosts(); loadBurnMenu();
  if(TL){ box.classList.add("hidden"); return; }
  box.classList.remove("hidden"); box.className="status";
  box.textContent="Loading token tools… (one-time download of about 4 MB — Swap and Liquidity keep working meanwhile)";
  try{
    await ensureTokenLibs();
    box.classList.add("hidden");
    renderMyTokens(); updateCosts(); loadBurnMenu();
  }catch(e){
    box.className="status err";
    box.innerHTML=`Token tools failed to load (${esc(e?.message||e)}). Check your connection and try again. <button id="deployRetryBtn" class="btn-ghost btn-inline" type="button" style="margin-top:8px">Retry</button>`;
    $("deployRetryBtn").onclick=loadTokenToolsUI;
  }
}

const TOKENS = [
  { symbol:"WIF", name:"dogwifhat", mint:"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/485a5bf35f136e6a00400c38e1f9a40dd1289c98bbe52eed6da47378f065c4bc.webp" },
  { symbol:"SOL", name:"Wrapped SOL", mint:"So11111111111111111111111111111111111111112", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/79a96c7b893fd899512411dd07a8adf6f9e26dd135989f51d46ddb50f0b8bb6c.webp" },
  { symbol:"USDC", name:"USD Coin", mint:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/6c4e5669d2a438653105399865445682e4a6cb51e19e1e61dc97578cd27bb9b2.webp" },
  { symbol:"USDT", name:"USDT", mint:"Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/36574a5ee2cd469e059d070180985e59fbd57c82a54ea95763fab39973174100.webp" },
  { symbol:"JUP", name:"Jupiter", mint:"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/12254fdd34fa9a0ad62075bd3872df61e28584f9519fe00c744b71b514d4c3d7.webp" },
  { symbol:"Bonk", name:"Bonk", mint:"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", decimals:5, icon:"https://static.datapi.jup.ag/token-icons/7461f749f396872bdba0559323970190e22056d87f08792ce597c00f3c23a6d0.webp" },
  { symbol:"RAY", name:"Raydium", mint:"4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/e3a3487516776ef5cd3166a0861525d053845b5aa0cf27442a56ca65e673b265.webp" },
  { symbol:"ORCA", name:"Orca", mint:"orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/d5683b4fa77f40958afeec2fa8ab1a381225a148649cffe9a4e26f700a1c8642.webp" },
  { symbol:"PYTH", name:"Pyth Network", mint:"HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/2e7287e5e03af0bdcbc4e442da5f687d3b5d28836b958a926302a5aff7d6accd.webp" },
  { symbol:"RENDER", name:"Render Token", mint:"rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/aca530a6e0393e07e52c06c30a61cf29367377a6dc8c70abcf75cbcc42996c98.webp" },
  { symbol:"HNT", name:"Helium Network Token", mint:"hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/fd5b33a3b7de86b741034fee63fcb323405b0f2091e8e1175d5f748f584f9b69.webp" },
  { symbol:"DRIFT", name:"Drift", mint:"DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/f530405202b54cf915f02a7c2175e5b0a14bff03695f838c5c8097bf5de75b95.webp" },
  { symbol:"KMNO", name:"Kamino", mint:"KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/43e704d18752ae331e0d07834a12a706db060d19401f2569473b4175e5ae4b61.webp" },
  { symbol:"TNSR", name:"Tensor", mint:"TNSRxcUxoT9xBG3de7PiJyTDYu7kskLqcpddxnEJAS6", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/dd24c7955b85e74fb8a16dd63c2d11622ff13c9a180528da25db0f77144d9369.webp" },
  { symbol:"POPCAT", name:"Popcat", mint:"7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/7079c4bc49c3527b333c9c483335c7d80c052f3e66d94f903ce1a2cbaecdf553.webp" },
  { symbol:"MEW", name:"cat in a dogs world", mint:"MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5", decimals:5, icon:"https://static.datapi.jup.ag/token-icons/8bd01f49ee8db292698a2fcc3e7e4b94921ef777c61eeaed0c2e6183f30de8ab.webp" },
  { symbol:"BOME", name:"BOOK OF MEME", mint:"ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/229cf3c3db8648b2e7a9ce4eb3914607f9ecc9db1107d04d65ab06e7691d24d8.webp" },
  { symbol:"PENGU", name:"Pudgy Penguins", mint:"2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/108a00de537962c1ee525997222af5639243507d92d4a7a116deb77226f7bf87.webp" },
  { symbol:"Fartcoin", name:"Fartcoin", mint:"9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/9143de2479fd1d3cb732b764234b75fd68a505993b7ff091d20eace5147452d2.webp" },
  { symbol:"TRUMP", name:"OFFICIAL TRUMP", mint:"6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/e142362a7cf11f8765782343c1de0087c7c046c5a0b0a3ad2c301719858ff769.webp" },
  { symbol:"MELANIA", name:"Melania Meme", mint:"FUAfBo2jgks6gB4Z4LfZkqSZgzNucisEHqnNebaRxM1P", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/0d5df63e8c379957343aa395607d159821c2de26d829ec1c37e03b78ed6c0d1f.webp" },
  { symbol:"JTO", name:"JITO", mint:"jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/bf538113a88b4c81f55db4ba06f20bbc5430ea4591a151c3084434f8eb63a783.webp" },
  { symbol:"JLP", name:"Jupiter Perps", mint:"27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/440e487b2a189574be366562c5ec3a60fdcbaf1fb00dd26b26cddaa641a0a74a.webp" },
  { symbol:"mSOL", name:"Marinade staked SOL (mSOL)", mint:"mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/c73f9421b78a9a3ca5438304bc7f9ba1b5d81711f4aebd153edefb570b06ee7f.webp" },
  { symbol:"JitoSOL", name:"Jito Staked SOL", mint:"J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/86932ec91f48cf380c8b694112b68ec9c18528deecfb82b11a88dadd927c2c6e.webp" },
  { symbol:"bSOL", name:"BlazeStake Staked SOL (bSOL)", mint:"bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/53d12a01031e6a967a309bead982697a1b6f97099e8abd02c0f6cb2da31d522c.webp" },
  { symbol:"INF", name:"Infinity", mint:"5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/2edf428f8e86f7039a20f1d865c4650871b90b25a5be695444ea817d7aed1c46.webp" },
  { symbol:"SAMO", name:"Samoyed Coin", mint:"7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/8e008b0036b20448684d95fcf628724ebc98d92893fa94e4bd19b7ef65434e75.webp" },
  { symbol:"PONKE", name:"PONKE", mint:"5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/1b83d1dd220d6670dde58f48b376384dff8b60818f91a39a9692e430422e0971.webp" },
  { symbol:"SLERF", name:"SLERF", mint:"9999FVbjHioTcoJpoBiSjpxHW6xEn3witVuXKqBh2RFQ", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/6bd36ed8c2138aec89f804e723b00a8d0e21668194a1818ddf092640021cf8d3.webp" },
  { symbol:"MYRO", name:"MYRO", mint:"Bm3dgkZrjH7eaz1GBH1R2ZHkp7nZUoPNJhjekoxepump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/7d617b53e7d5500672d8864a5dfb4fe2f55655a1e691d5b1b9f6470f922c5e7e.webp" },
  { symbol:"WEN", name:"Wen", mint:"WENWENvqqNya429ubCdR81ZmD69brwQaaBYY6p3LCpk", decimals:5, icon:"https://static.datapi.jup.ag/token-icons/eeedb7dd67e4b846b8f920ef1d2134979f8fa41119f5f1a3f3f2f2bde2205fb9.webp" },
  { symbol:"MANEKI", name:"MANEKI", mint:"25hAyBQfoDhfWx9ay6rarbgvWGwDdNqcHsXS3jQ3mTDJ", decimals:5, icon:"https://static.datapi.jup.ag/token-icons/228e353a781c7b842de8d47bece0f357a5581af9ae68473fe869cd2a3132c0dc.webp" },
  { symbol:"GIGA", name:"GIGACHAD", mint:"63LfDmNb3MQ8mw9MtZ2To9bEA2M71kZUUGq5tiJxcqj9", decimals:5, icon:"https://static.datapi.jup.ag/token-icons/403e372a3ace5fb0cb2842ed2998a3bd54b1498949e972dde611dc4c0ec90000.webp" },
  { symbol:"RETARDIO", name:"RETARDIO", mint:"6ogzHhzdrQr9Pgv6hZ2MNze7UrzBMAFyBBWUYp1Fhitx", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/c76c0f7e53295c34fee4427384f25983a61b6c67859e9d048de92ff06fc93fdf.webp" },
  { symbol:"MOTHER", name:"MOTHER IGGY", mint:"3S8qX1MsMqRbiwKg2cQyx7nis1oHMgaCuc9c4VfvVdPN", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/0446a9dbe4ff9b41b01cfadbfaf63ca4a87e27dbef5e0194985dc89284a6b9c9.webp" },
  { symbol:"DADDY", name:"DADDY TATE", mint:"4Cnk9EPnW5ixfLZatCPJjDB1PUtcRpVVgTQukm9epump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/787039f7c2cb9bf42b634372ae9c518162806cd5db41c28c23fa6fe21af1767a.webp" },
  { symbol:"ai16z", name:"ai16z", mint:"HeLp6NuQkmYB4pYWo2zYs22mESHXPQYzXbB8n4V98jwC", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/d5739ecb6c1811c7650a21a3c5f81a5a8df6c886d8c6370387f4658febca2787.webp" },
  { symbol:"GOAT", name:"Goatseus Maximus", mint:"CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/2bd800361149bd09265f9efaa3b18af5b77d36fbe663b26722dcc8c767acf9bb.webp" },
  { symbol:"MOODENG", name:"Moo Deng", mint:"ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/911b984c8fa854db598e3b91185a41cd30d59c1f865bc575903e5d0e77374aee.webp" },
  { symbol:"Pnut", name:"Peanut the Squirrel", mint:"2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/5784b74a9393d10d2f965f42d99534050420d91d0193737d886b83c318d6e48f.webp" },
  { symbol:"ACT", name:"Act I : The AI Prophecy", mint:"GJAFwWjJ3vnTsrQVabjBVK2TYB1YtRCQXRDfDgUnpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/84d0759ddb5daa3fbcfebd3e1157cb9c95fe0a1dfd1747f4d2dacd2ee3d42b86.webp" },
  { symbol:"ZEREBRO", name:"zerebro", mint:"8x5VqbHA8D7NkD52uNuS5nnt3PwA8pLD34ymskeSo2Wn", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/4040ecb166b7941b473ee964ca30a4a97da33df51392193659cdcf5e69c4ea9a.webp" },
  { symbol:"swarms", name:"swarms", mint:"74SBV4zDXxTRgv1pEMoECskKBkZHc2yGPnc7GYVepump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/a49dbf6e3e6aa5b6d0c8a16e464de45b760076dbdd1d9d840a2644b461cd929a.webp" },
  { symbol:"arc", name:"AI Rig Complex", mint:"61V8vBaqAGMpgDQi4JcAwo1dmBGHsyhzodcPqnEVpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/6c443b6ad093810fec9d4514c1255614b41762268f48d839d0e9a04c62ff3429.webp" },
  { symbol:"GRASS", name:"Grass", mint:"Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/09039fb552ac7e321d6e578a256cf4fa27608c89939548718de592ee79a3eeef.webp" },
  { symbol:"IO", name:"IO", mint:"BZLbGTNCSFfoth2GYDtwr7e4imWzpR5jqcUuGEwr646K", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/3d65d3ff67cc6ec857f306eaa4b50ee0431008bf222b5a9d57b363c8a2509c32.webp" },
  { symbol:"ZEX", name:"Zeta", mint:"ZEXy1pqteRu3n13kdyh4LwPQknkFk3GzmMYMuNadWPo", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/416cc2908b2a30661c0f9609f134b1450d0eb0381e9a898b603372aee88e0e69.webp" },
  { symbol:"VINE", name:"Vine Coin", mint:"6AJcP7wuLwmRYLBNbi825wgguaPsWzPBEHcHndpRpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/ee7ed21b3ea902ba55c91596cf0f3659bbcc5aed290388afa8d474e7e5f3708c.webp" },
  { symbol:"LIBRA", name:"Libra", mint:"7Zt2KUh5mkpEpPGcNcFy51aGkh9Ycb5ELcqRH1n2GmAe", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/8ba51fd34b0e87d03f44cc862d337a2b00cbe5f410b5f2268e6c9c493bd50533.webp" },
  { symbol:"jellyjelly", name:"jelly-my-jelly", mint:"FeR8VBqNRSUD5NtXAj2n3j1dAHkZHfyDktKuLXD4pump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/38d5b88e48f516a52fbb30570c80a75c760a45d3fd2e2d7bfd1cba02a76f7b91.webp" },
  { symbol:"House", name:"Housecoin", mint:"DitHyRMQiSDhn5cnKMJV2CDDt6sVct96YrECiM49pump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/d44602f7769e3f04b298a91d9e2c5cc76f35f5b5c94c31b58534936adc31d05f.webp" },
  { symbol:"USELESS", name:"USELESS COIN", mint:"Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/126d2391e1015ee211c2b8e1ef02f369e318064ea7fe588f9c14a679e4656d5b.webp" },
  { symbol:"CHILLGUY", name:"Just a chill guy", mint:"Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/9057dd173fafb3f912ae303a00eee7d44ff00c30034814d1a964a716171768c5.webp" },
  { symbol:"DOG", name:"DOG (Bitcoin)", mint:"dog1viwbb2vWDpER5FrJ4YFG6gq6XuyFohUe9TXN65u", decimals:5, icon:"https://metadata.runemine.com/doggotothemoon.jpg" },
  { symbol:"CAT", name:"Simon's Cat", mint:"3joMReCCSESngJEpFLoKR2dNcChjSRCDtybQet5uSpse", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/aa43787ac698c367bb0af1c39a6cd3d4e8e40aada49ab5ec5325987a0210a67e.webp" },
  { symbol:"FWOG", name:"FWOG", mint:"A8C3xuqscfmyLrte3VmTqrAq8kgMASius9AFNANwpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/66fb772dd7852fda741938eba4d0c3c697eb378a4869edb29f63c410e2a7893c.webp" },
  { symbol:"SIGMA", name:"SIGMA", mint:"5SVG3T9CNQsm2kEwzbRq6hASqh1oGfjqTtLXYUibpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/08d658f43b40d2b1a5a262dd46414eccd76125cecf0ebbdb96399b975fd83570.webp" },
  { symbol:"GRIFFAIN", name:"test griffain.com", mint:"KENJSUYLASHUMfHyy5o4Hp2FdNqZg1AsUPhfH2kYvEP", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/ea687c126a28e2c39232596f9016d72b0d76803e3999970667432d6542c8db9f.webp" },
  { symbol:"NEIRO", name:"Neiro", mint:"CTg3ZgYx79zrE1MteDVkmkcGniiFrK1hJ6yiabropump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/54e6b317cc8c7feec2f4bacbb9e9e3d8336b0d4709fb74795bf2fe1d692537de.webp" },
  { symbol:"MUMU", name:"Mumu the Bull", mint:"hf34pZHnV4entu9bdp4pFEmeKpivEUeSUhASgWopump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/eaf9cadf6e09b608ea4931d70f2118e6d15f8fb88ea3b2f8e9f54e0443af7b2d.webp" },
  { symbol:"POPDOG", name:"PopDog", mint:"EATGZHJViJsk7nEKkrdJicwNbfpkJfAtmrEmrjXR8NBj", decimals:6, icon:"https://res.cloudinary.com/dsknxrxol/image/upload/v1760033457/IMG_2135_wjmrov.jpg" },
  { symbol:"SPX", name:"SPX6900 (Wormhole)", mint:"J3NKxxXZcnNiMjKw9hYb2K4LUxgwB6t1FtPtQVsv3KFr", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/e4ee7d1a003285378a2fd01cb53c3fed5c4456abfac42865d38e1b5464cd05e4.webp" },
  { symbol:"BNSOL", name:"Binance Staked SOL", mint:"BNso1VUJnh4zcfpZa6986Ea66P6TCp59hvtNJ8b1X85", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/c33c48da06be748e53348f0251470fa78ddfe67779c9523cccf9747dbc0ec7e3.webp" },
  { symbol:"jlUSDC", name:"Jupiter Lend USDC", mint:"9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/db90c0e786d0b573d40f56bdd724d58c1ffa89c169ad03d237751c981cb5a454.webp" },
  { symbol:"JupSOL", name:"Jupiter Staked SOL", mint:"jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/f65f73e25b3eadcdd65ac25be847bf9d2766822164fb118b37bb3824ee3cb69b.webp" },
  { symbol:"dfdvSOL", name:"DeFi Development Corp Staked SOL", mint:"sctmB7GPi5L2Q5G9tUSzXvhZ4YiDMEGcRov9KfArQpx", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/dc98e4fa616c265c7cc8a9723a041ad4c8cdb5a58328ae5fcf34074784c9a641.webp" },
  { symbol:"sctmSOL", name:"Sanctum Staked SOL", mint:"sctmAy9zFfZznZUWxEMgGtF6PHZ3gwoiCGcfwRua1AZ", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/152baed7b1ae12e84936c6360aa7d5d3f34c9efe67949a67745849cd1f85c27e.webp" },
  { symbol:"dynoSOL", name:"dynoSOL", mint:"DYNoyS3x5qgbccZg7RPXagm4xQzfnm5iwd9o8pMyJtdE", decimals:9, icon:"https://ycfcqd4kivi3yuj7dy6djscn2a7mql24ntvvufef7ltbqri5fila.arweave.net/wIooD4pFUbxRPx48NMhN0D7IL1xs61oUhfrmGEUdKhY" },
  { symbol:"PSOL", name:"Phantom Staked SOL", mint:"pSo1f9nQXWgXibFtKf7NWYxb5enAM4qfP6UJSiXRQfL", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/7142e56ae7a80ee56b0fc2a029d78712e60cf32e41c7cdc6399bd5f683a31816.webp" },
  { symbol:"dSOL", name:"Drift Staked SOL", mint:"Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/1ce19df9a911d57687ff7ebb29deb8614ace8bb6fe16718e422ca4b0b9420d8d.webp" },
  { symbol:"vSOL", name:"The Vault", mint:"vSoLxydx6akxyMD9XEcPvGYNGq6Nn66oqVb3UkGkei7", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/8167938976b10fdeaa23501d6dfa44375837922ef80ccf2af1c2d780a1800225.webp" },
  { symbol:"JSOL", name:"JPOOL Solana Token", mint:"7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/d7cc7f558e2c242fb8242838a3b1d576a4cb076ace8ca5d02bfff2088c565801.webp" },
  { symbol:"xSHIN", name:"Shinobi Performance Pool Token", mint:"xSoL18r4U1k2ALa4yF857VDZJqCKecLtty92nscre3o", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/7b21f8912ff73810012479c3c931402eef5b7bd7ecb916a4349c5f5d106aeb54.webp" },
  { symbol:"pdSOL", name:"Phase Delegation Staked SOL", mint:"aeroXvCT6tjGVNyTvZy86tFDwE4sYsKCh7FbNDcrcxF", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/f7d4781b553ba72ecc760adbbbe57192066dc167ccc4a3b610849a9f7cb45c48.webp" },
  { symbol:"bbSOL", name:"BybitSOL", mint:"Bybit2vBJGhPF52GBdNaQfUJ6ZpThSgHBobjWZpLPb4B", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/d1e7d54b03de0072ef651dc22daf3eb73a4424cda32b6c13ff80d1884ed789df.webp" },
  { symbol:"jagSOL", name:"JagPool Staked SOL", mint:"jag58eRBC1c88LaAsRPspTMvoKJPbnzw9p9fREzHqyV", decimals:9, icon:"https://www.jagpool.xyz/images/jagSOL.png" },
  { symbol:"gtSOL", name:"Gate Wrapped SOL", mint:"gateMurAxe4YFoUR6J63gXGKtkbTfdkMdLjZrCmThFP", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/b5fcd5caef5a06239b1e54f3b8a31a28fd9dc0e0f5c71f3fc76f459c089efe8f.webp" },
  { symbol:"JUICED", name:"JUICED", mint:"7GxATsNMnaC88vdwd2t3mwrFuQwwGvmYPrUQ4D6FotXk", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/5aa15c4ea205b4d6032f78b0e25b7a355820258039f920cf37c180cd83535893.webp" },
  { symbol:"jlUSDGO", name:"jupiter lend USDGO", mint:"7bMB32TVrWYSmH95uSPvhBEZBdq3MTPqmVqxkDdyxHPu", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/8a67bed6e5695ac1c16dc31d788730a027db40dbcc5c3621b5e7438c873831b0.webp" },
  { symbol:"USDG", name:"Global Dollar", mint:"2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/234d4d10c9356ac40b3f8a4dac8cb363beec75ba2f9c8a18157742494193b4d7.webp" },
  { symbol:"STKESOL", name:"STKE SOL", mint:"stke7uu3fXHsGqKVVjKnkmj65LRPVrqr4bLG2SJg7rh", decimals:9, icon:"https://img.solstrategies.io/stkesol.png" },
  { symbol:"PUMP", name:"Pump", mint:"pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/e426066c7221bda4e28418128a96a2bf9075656abcc82c2955326acda605feec.webp" },
  { symbol:"hSOL", name:"Helius Staked SOL", mint:"he1iusmfkpAdwvxLNGV8Y1iSbj4rUy6yMhEA3fotn9A", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/fee768d5c21a3a7f13ac6af3fe900ed1a253b25fc5a9f4b93ff97157505a1caa.webp" },
  { symbol:"PYUSD", name:"PayPal USD", mint:"2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/0817b3345e648b1663385bac48eb086877635ee27639c3d5da2a4d9dfd8603b1.webp" },
  { symbol:"WBTC", name:"Wrapped BTC (Portal)", mint:"3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/010fb6db6c343cd0f90214ab1770278012d0c58a091d1f64715343817dbfb27e.webp" },
  { symbol:"fwdSOL", name:"Forward Industries Staked SOL", mint:"cPQPBN7WubB3zyQDpzTK2ormx1BMdAym9xkrYUJsctm", decimals:9, icon:"https://arweave.net/sCrxsrKza0FmAjP5ijzBGyLasIK9mYJFNUy04fNNAeA" },
  { symbol:"USD1", name:"World Liberty Financial USD", mint:"USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/88442ab76430d8bdbdf23d94fa00f823b15c7e094efde0704ea990e6ab181564.webp" },
  { symbol:"jlWSOL", name:"Jupiter Lend WSOL", mint:"2uQsyo1fXXQkDtcpXnLofWy88PxcvnfH2L8FPSE62FVU", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/c3a84b712ad82bbe4b0659052abc59891327dd0e55967e6d8467d9163f3a5384.webp" },
  { symbol:"definSOL", name:"Definity Staked SOL", mint:"DEF1NXSZ8Th9n28hYBayrFtx9bj1EwwTiy3mhHEB9oyA", decimals:9, icon:"https://definity.finance/logo_s4_6.png" },
  { symbol:"cbBTC", name:"Coinbase Wrapped BTC", mint:"cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/f67b80a3c422478855cc97f72c1fb65b625bd6542c28164ddbcc9ef3f3286e1f.webp" },
  { symbol:"JupUSD", name:"Jupiter USD", mint:"JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/79c60f6a9a467e34cf7fe86805854fb096f6aeace622fa3b2d0764d7af1a72d4.webp" },
  { symbol:"jlUSDT", name:"Jupiter Lend USDT", mint:"Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/b04abbb87641426834f635f6a7990e9d4484d620322daede3fbf35a8b1c5e248.webp" },
  { symbol:"japanSOL", name:"JapanSOL", mint:"JApan7h6JoKBXwSGzaNmTanfY3sBWDiirWp2gqZkMGtH", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/64dfbfa344b55879074f2eba715822424d67c4db346cde65b6f3776771255ed7.webp" },
  { symbol:"ETH", name:"Ether (Portal)", mint:"7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/c575a248bb3d2411cfcf5483e768987eac04333b8ccf4ddf1ab11ca1970fa28b.webp" },
  { symbol:"rkuSOL", name:"Raiku Staked SOL", mint:"rkubjTrZYioRSeXwDnhwGQzvW3qkcin72JSxUt3WMVp", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/604e66d4bd7ad49566ea53d625739e3c6c4aaa8176be111a8669b48211216518.webp" },
  { symbol:"USX", name:"USX", mint:"6FrrzDk5mQARGc1TDYoyVnSyRdds1t4PbtohCD6p3tgG", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/642812e6e42a34ff0ebecb3095afbf4ed7fd1e62ec5fea1f229433ceb0721ce0.webp" },
  { symbol:"hyloSOL", name:"Hylo Staked SOL", mint:"hy1oXYgrBW6PVcJ4s6s2FKavRdwgWTXdfE69AxT7kPT", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/68947154c22d282447c65bb05c9e1ce6e9b2468ed8ced4360f9feb0f4786861a.webp" },
  { symbol:"OUSD", name:"OpenUSD", mint:"ousd2mJsPEckLHcSCDxyKD7NDGARZcfLbDZkKiatYHB", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/0f573711212790ad2b096360c478c7519bc2327ad061160f0430c9d5f20126f0.webp" },
  { symbol:"sUSDai", name:"Staked USDai", mint:"sUSDai6Y3GxysDEtA9BVcEFTaog6UZpYUVxJiMhAKYE", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/72ae39efa81b0503ef8a14570b8125564d5fa3cce86cd79cd974de81fdf813f6.webp" },
  { symbol:"USDe", name:"USDe", mint:"DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/4a16c65fbea39a23901da133d2e4034b237b4574246793602ec127cdc75a1e5d.webp" },
  { symbol:"USDGO", name:"USDGO", mint:"72puLt71H93Z9CzHuBRTwFpL4TG3WZUhnoCC7p8gxigu", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/02af1aa60e65f77a4fb39995bb5027a169aece72e52bf0cb3c8758689426296c.webp" },
  { symbol:"HYPE", name:"HYPE", mint:"98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/8c473135396a43b2aa5b6507c5037853d981d3a3df4cbaead8c725fff7999e37.webp" },
  { symbol:"ANTFUN", name:"AntFun", mint:"CWZ6BsdnjkDVTGkmL6bGbJXXig6ceef12KvyGQW14cMt", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/4d92677a7b5f8215c241f6ba0cf78de899e61bdff1cd50393716069bd1bf7d34.webp" },
  { symbol:"CASH", name:"CASH", mint:"CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/e07668d8a8ea5a081c4fc0c41f1dcb8e9151f3aa8d26b496f300030e50a97931.webp" },
  { symbol:"ZEC", name:"Zcash", mint:"A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/5ee583f3a90e08b9daab08fb05bf0a1b86e6c7692eb876ef9f0ea10bf684ae39.webp" },
  { symbol:"TRX", name:"TRON", mint:"GbbesPbaYh5uiAZSYNXTc7w9jty1rpg3P9L4JeN4LkKc", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/af1e9f2aeb768f3d7805a59e7c6d97076f339d8ee09187179b5af34dcbc607d1.webp" },
  { symbol:"DBR", name:"deBridge", mint:"DBRiDgJAMsM95moTzJs7M9LnkGErpbv9v6CUR1DXnUu5", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/d26a9a5472520acb5bf9dd4ca092163839d3d1ae186d446e0fb2166ff84902cc.webp" },
  { symbol:"stSOL", name:"Lido Staked SOL", mint:"7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/4a6ae113f33ea529866fbdeccc669d3860ce356ae150057d33467225dd1caa54.webp" },
  { symbol:"STONK", name:"STONK", mint:"6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/12b7823a6dffc95fa3f846621da55ac12f116e9605ef16f914ed231cc7e780e4.webp" },
  { symbol:"CARDS", name:"Collector Crypt", mint:"CARDSccUMFKoPRZxt5vt3ksUbxEFEcnZ3H2pd3dKxYjp", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/534911ccb30a062cb36fe0e4bc6a6156096fbac3daae922136b2519784339ada.webp" },
  { symbol:"MET", name:"Meteora", mint:"METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/4999dd927e2f6fc30872298caf9843230446ce3f8dd581014a04a298504f1681.webp" },
  { symbol:"YZY", name:"YZY", mint:"DrZ26cKJDksVRWib3DVVsjo9eeXccc7hKhDJviiYEEZY", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/e3f9c4d16bfcd6c45ecbce837e550fe1a8a67c42240997eea735bde7175dfe48.webp" },
  { symbol:"MPLX", name:"Metaplex Token", mint:"METAewgxyPbgwsseH8T16a39CQ5VyVxZi9zXiDPY18m", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/aa247fe581e28f54e285d4a37fb4f6ebba675a60067e43083d63d88bbcf149f0.webp" },
  { symbol:"USDS", name:"USDS", mint:"USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/04ae75993182b0082dfc1bbb54c2c466b4d61c0b8d3c6e38ac03fae862731b10.webp" },
  { symbol:"BC", name:"BCGame Coin", mint:"BCNT4t3rv5Hva8RnUtJUJLnxzeFAabcYp8CghC1SmWin", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/d541a22bfef9e57bbdf2a316f5c1f61fbc2d31e776d0f45c07aac8395a3a9487.webp" },
  { symbol:"BIRB", name:"Moonbirds", mint:"G7vQWurMkMMm2dU3iZpXYFTHT9Biio4F4gZCrwFpKNwG", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/784de16fb5e64d95d6eefd57f9a56e67c28372c67694497904bb78b37125840a.webp" },
  { symbol:"ORE", name:"ORE", mint:"oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp", decimals:11, icon:"https://static.datapi.jup.ag/token-icons/59b26424e6d3fba9e7aa6d2e24f4dba306740163d3a00e73f87ffd1689ebd056.webp" },
  { symbol:"HODL", name:"HODL", mint:"Hh3oTaqDCKKfdBgsQEvxp9sUwyNf8x9qmKqEMLBWpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/4142a837a7d56ea7b4b260c6a7551c1d5c3281e81dc1c25d429ab41f46a69bcf.webp" },
  { symbol:"CRED", name:"Credible Finance", mint:"CREDBHvVqREBCAxMihzr8D1nepHMr2gmQoZWpmgGmeta", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/4a68d91a8032bf2871c7c8d8c865fb92d312aea5adf7e234294799703257ee94.webp" },
  { symbol:"pippin", name:"Pippin", mint:"Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/f4dec9372a617da7bb49e16cf10777e29d24d9c7c65cb5270f35c7815097e9ab.webp" },
  { symbol:"BP", name:"Backpack", mint:"BPxxfRCXkUVhig4HS1Lh7kZqV6SPJhzfEk4x6fVBjPCy", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/2336683fadbe8e29c80aa89749602226145d97673ea0f05e5e791313c3409f48.webp" },
  { symbol:"CATE", name:"Cate", mint:"Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/d14933195c1912474987bb7c583a6e82e6fb6c442787de4e41a3106c88c8df2b.webp" },
  { symbol:"VIRTUAL", name:"Virtual Protocol", mint:"3iQL8BFS2vE7mww4ehAqQHAsbmRNCrPxizWAT2Zfyr9y", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/c5c501d14b4c08c6bb7ed9419da7d30cf12396b69d4f58afd8522c5a0eabda50.webp" },
  { symbol:"Ban", name:"Comedian", mint:"9PR7nCP9DpcUotnDPVLUBUZKu5WAYkwrCUx9wDnSpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/1b5e908d4203ac7aa1ac8a63871baef4dcfcb0e03d1014e2ac697a15a1db3e6c.webp" },
  { symbol:"neet", name:"NotInEmploymentEducationTraining", mint:"Ce2gx9KGXJ6C9Mp5b5x1sn9Mg87JwEbrQby4Zqo3pump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/0205466f57b54eba4c783ecba7fe7353a2fb9e2bbc12daf8675ae12abef6a0b8.webp" },
  { symbol:"TROLL", name:"TROLL", mint:"5UUH9RTDiSpq6HKS6bp4NdU9PNJpXRXuiw6ShBTBhgH2", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/d156878cdc5d1ed967323d5ac73de0c4618d0c7b5d25dffefa5f585a8ab05662.webp" },
  { symbol:"META", name:"MetaDAO", mint:"METAwkXcqyXKy1AtsSgJ8JiUHwGCafnZL38n3vYmeta", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/04fb5ec41a1a09d7074bb43048ff1720ff28cb879771b24f5820b20b28d41d9a.webp" },
  { symbol:"ALCH", name:"Alchemist AI", mint:"HNg5PYJmtqcmzXrv6S9zP1CDKk5BgDuyFBxbvNApump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/8a88c6db61864e2f66afb3353fb4ba989f61c3ec189b414b4659f086ab2d3c82.webp" },
  { symbol:"wNEAR", name:"Wrapped NEAR fungible token", mint:"3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/29d166e9674c83c35ee37a1eef72c9b68f0efe216cfa3afe761de318990b104d.webp" },
  { symbol:"2Z", name:"DoubleZero", mint:"J6pQQ3FAcJQeWPPGppWRb4nM8jU3wLyYbRrLh7feMfvd", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/7820288e5e30283a94bdaeab826a57129c003b5b8692f018c4082634b84033ea.webp" },
  { symbol:"SANC", name:"Sanctum", mint:"CLoUDKc4Ane7HeQcPpE3YHnznRxhMimJ4MyaUqyHFzAu", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/70fa4a76f302c483536ae16a94429e1942d8312f7aa55bbe2e5a737fcd18acdf.webp" },
  { symbol:"ANSEM", name:"The Black Bull", mint:"9cRCn9rGT8V2imeM2BaKs13yhMEais3ruM3rPvTGpump", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/510af3dbeae5584cb642ce07f7ffd3cb856999e54df4dad0182944e898687d51.webp" },
  { symbol:"EURC", name:"EURC", mint:"HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/43592c5e88da583ff4f7139ab14f31219dc43ab594e8acf3eb0c73edab5e98d7.webp" },
  { symbol:"wXRP", name:"Wrapped XRP", mint:"6UpQcMAb5xMzxc7ZfPaVMgx3KqsvKZdT5U718BzD5We2", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/a41ab7e24752f8355a4b6f453fb10666b566777c2d94b10f210dc33e3d40f9d4.webp" },
  { symbol:"UMBRA", name:"Umbra", mint:"PRVT6TB7uss3FrUd2D9xs2zqDBsa3GbMJMwCQsgmeta", decimals:6, icon:"https://static.datapi.jup.ag/token-icons/29670dac2edba1f496c9c4f6881936e8ea099fc5aab008c9ec5e0e9dabeb900f.webp" },
  { symbol:"XMR", name:"Monero", mint:"WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp", decimals:12, icon:"https://static.datapi.jup.ag/token-icons/be812c8e2647efc86c05585321cb1385a3a45303b216ca8e345844552d3d6466.webp" },
  { symbol:"PEPE", name:"Pepe", mint:"PEPEqnuuCDbBC89p1u9vpnP1KQ2oj1xTcQBsjt9X55m", decimals:4, icon:"https://static.datapi.jup.ag/token-icons/51ab1675f99edcf8d17c436269a234349abf81c543693d2ed85f439dcbd5a5f1.webp" },
  { symbol:"DOGE", name:"Dogecoin", mint:"DoGEV7LASBkQbibMc5k5vKnTZoMg423GpJ5QtJEGfm7R", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/2a81172f5a740992ab884cd496d37f3b43997aa0e85e8e85bcf6bafe01969d84.webp" },
  { symbol:"LINK", name:"Chainlink Token", mint:"LinkhB3afbBKb2EQQu7s7umdZceV3wcvAUJhQAfQ23L", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/9eccb0fc53e764ca9b879561093ea9bbb014b45e5b1c37b225204c3b6fe86889.webp" },
  { symbol:"INJ", name:"Injective", mint:"1NJMqVM4PadjuzYmeB7zV7q7DV8oB3ExaQCd9x6KsLz", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/e0d8c3f48debb8e188cb7cbffdf6f26a8d9562e0b42cd0d2c5839f3a92164eed.webp" },
  { symbol:"UNI", name:"Uniswap", mint:"uniHfuPhEQSrtpzXpJZDCSq53yaejKKpNhFUiKoHKHV", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/4a46e2bc602e5e32a70fce401116e336ea8764e27baa3c9257a4943cc0adcaf2.webp" },
  { symbol:"ARB", name:"Arbitrum", mint:"ARBzQTYDCW2KnVEjs1Mc81LekB1ibVFZKbSVmorkoT9d", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/a674152de8b5b6660979fa16ab7dfb4eb1cbb14854cb6b60995a7d81ebfe6938.webp" },
  { symbol:"ONDO", name:"Ondo", mint:"ondohH8Vssxiqcy5u6Efi4AYN17KZrzQtv2a91dnrgW", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/372a668364d40c87d6ea9eb38e1fffb1421f7b2cd8dcee1a7065c04838809f23.webp" },
  { symbol:"ENA", name:"Ethena", mint:"72QvBVwpxqmheEPfaCwWSWqEFsUy3rhWt6JhQBMNTwD1", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/d48556c2347f0bad3a6c78c9d15aac0142c87a68eb24fcdde75edd4580e68481.webp" },
  { symbol:"AVAX", name:"AVAX", mint:"avaxGHCq3T7hoxd73oY2KY9hJSTaeMibXvHy5KNzh5D", decimals:9, icon:"https://static.datapi.jup.ag/token-icons/336dfcf0447a3e76ff975a3460e356dfdfe70d0b4b9f7b30de37169bc357a627.webp" },
  { symbol:"SHIB", name:"SHIBA INU", mint:"shib5gSoVKPjwkXrxRk7SbQFzb2R9rQB3TgQWYX4RwW", decimals:4, icon:"https://static.datapi.jup.ag/token-icons/2958af3114a6bbd63fbb32fa2e558fd26f997155250535dccc530ac0fa7fcc30.webp" },
  { symbol:"SUI", name:"Sui", mint:"suifhC9gU1VbJAPYPTBkHJyyyStKGLLYPVDTmPoqbvA", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/c51160ccc950274d3b536bec1ed215bb8d3475c1965b792c3dd2a5e9aad9f323.webp" },
  { symbol:"AAVE", name:"Aave", mint:"AavE1kKKnesPw4MuRJmJ9jZs9QzEE8CPxQ3ViczUDfc1", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/997b6b29ae3a36194dbc748283647f07f415bae7603039af2d59e1b84ff7cd9c.webp" },
  { symbol:"TBTC", name:"Threshold Bitcoin", mint:"6DNSN2BJsaPFdFFc1zP37kkeNe4Usc1Sqkzr9C9vPWcU", decimals:8, icon:"https://static.datapi.jup.ag/token-icons/1b236558d2e58c8e3ba19e3b103e244bc2bb7abf33382204f4292d9db72c584f.webp" },
];
let priceByMint={};
let marketData={}; // mint -> {usdPrice, priceChange24h, liquidity} (Market board)
const priceAttemptAt=new Map();
const bySymbol = Object.fromEntries(TOKENS.map(t=>[t.symbol,t]));
// Custom tokens added by mint search (persisted so they survive reloads)
const CUSTOM_TOKENS_KEY = "solana-dex-custom-tokens";
function loadCustomTokens(){ try{ const v=JSON.parse(localStorage.getItem(CUSTOM_TOKENS_KEY)||"[]"); return Array.isArray(v)?v:[]; }catch(_){ return []; } }
function saveCustomTokens(list){ try{ localStorage.setItem(CUSTOM_TOKENS_KEY, JSON.stringify(list)); }catch(_){} }
function registerToken(rec){
  let key=rec.symbol;
  if(bySymbol[key] && bySymbol[key].mint!==rec.mint) key=rec.symbol+"-"+rec.mint.slice(0,4);
  if(!bySymbol[key]){ const r={symbol:key,name:rec.name||rec.symbol,mint:rec.mint,decimals:rec.decimals,icon:rec.icon||null,verified:!!rec.verified,custom:true,pinned:rec.pinned!==false,mine:!!rec.mine}; TOKENS.push(r); bySymbol[key]=r; }
  else { if(rec.pinned!==undefined) bySymbol[key].pinned=rec.pinned!==false; if(rec.mine) bySymbol[key].mine=true; }
  if(rec.price!=null && isFinite(rec.price)) priceByMint[rec.mint]=rec.price;
  return key;
}
function addCustomToken(rec){
  const key=registerToken(rec);
  const list=loadCustomTokens().filter(t=>t.mint!==rec.mint);
  list.unshift({symbol:rec.symbol,name:rec.name,mint:rec.mint,decimals:rec.decimals,icon:rec.icon||null,verified:!!rec.verified,pinned:rec.pinned!==false,mine:!!rec.mine});
  saveCustomTokens(list.slice(0,50));
  return key;
}
safeInit("custom tokens", ()=>{ loadCustomTokens().forEach(t=>registerToken(t)); });
// Extended token catalog: several thousand tradeable tokens in
// /catalog/chunk-N.json (500 each, volume-sorted), lazy-fetched the
// first time the token picker opens (startup payload unchanged).
// Chunk 0 resolves the catalog promise so the picker paints fast;
// remaining chunks stream in behind it and merge incrementally —
// search scans whatever is loaded and prioritizes finishing the
// load when a query finds nothing yet. Selecting a catalog token
// registers it into TOKENS for the session.
let catalogTokens=null, catalogPromise=null, catalogChunksLeft=0, catalogAllPromise=null;
function totalTokensCount(){
  if(!catalogTokens) return TOKENS.length;
  const s=new Set(TOKENS.map(t=>t.mint));
  catalogTokens.forEach(t=>s.add(t.mint));
  return s.size;
}
function mapCatalogRows(arr, known){
  const expandIcon=i=>typeof i==="string"&&i.startsWith("~")?"https://static.datapi.jup.ag/token-icons/"+i.slice(1):(i||null);
  return (Array.isArray(arr)?arr:[]).filter(e=>e&&e.m&&!known.has(e.m)).map(e=>({symbol:e.s||"TOKEN",name:e.n||e.s||"Token",mint:e.m,decimals:(e.d!=null?e.d:6),icon:expandIcon(e.i),verified:true,catalog:true,liquidity:e.l||0,volume:e.v||0}));
}
function ensureCatalog(){
  if(catalogTokens) return Promise.resolve(catalogTokens);
  if(!catalogPromise){
    catalogPromise=(async()=>{
      const known=new Set(TOKENS.map(t=>t.mint));
      catalogTokens=[];
      let chunks=["chunk-0.json"];
      try{
        const idx=await fetch("/catalog/index.json").then(r=>{ if(!r.ok) throw new Error("catalog idx "+r.status); return r.json(); });
        if(idx&&Array.isArray(idx.chunks)&&idx.chunks.length) chunks=idx.chunks;
      }catch(_){ /* single-chunk fallback below */ }
      catalogChunksLeft=chunks.length;
      const loadChunk=async name=>{
        const arr=await fetch("/catalog/"+name).then(r=>{ if(!r.ok) throw new Error("catalog "+r.status); return r.json(); });
        const rows=mapCatalogRows(arr, known);
        rows.forEach(t=>known.add(t.mint));
        catalogTokens.push(...rows);
        catalogChunksLeft--;
        const st=$("statTokens"); if(st) st.textContent=String(totalTokensCount());
        return rows;
      };
      // First chunk unblocks the picker; the rest stream behind it.
      try{ await loadChunk(chunks[0]); }catch(_){ catalogTokens=[]; catalogChunksLeft=0; return catalogTokens; }
      catalogAllPromise=(async()=>{
        for(const name of chunks.slice(1)){
          try{ await loadChunk(name); }catch(_){ catalogChunksLeft--; }
        }
        return catalogTokens;
      })();
      catalogAllPromise.catch(()=>{});
      return catalogTokens;
    })().catch(()=>{ catalogTokens=[]; return catalogTokens; });
  }
  return catalogPromise;
}
// Search helper: when a query finds nothing in the loaded chunks
// and more chunks are still streaming, finish the load first so an
// obscure long-tail token is findable on the first search.
async function ensureCatalogComplete(){
  await ensureCatalog();
  if(catalogChunksLeft>0&&catalogAllPromise) await catalogAllPromise.catch(()=>{});
  return catalogTokens||[];
}
function registerCatalogToken(t){
  let key=t.symbol;
  if(bySymbol[key] && bySymbol[key].mint!==t.mint) key=t.symbol+"-"+t.mint.slice(0,4);
  if(!bySymbol[key]){ const r={symbol:key,name:t.name,mint:t.mint,decimals:t.decimals,icon:t.icon||null,verified:true,catalog:true}; TOKENS.push(r); bySymbol[key]=r; }
  return key;
}
const JUP = "https://lite-api.jup.ag/swap/v1";
const RPC = RPC_URL; // connection is created lazily by ensureWeb3()
// Platform fee: 0.2% of output plus a 10% share of the routed pool fee
// (Meteora-style protocol share), paid in the output token to the site
// owner's Solana wallet. The pool-fee share is estimated per quote (see
// estimatePoolFeeBps) and added on top of the 0.2% base; the combined
// platform fee is capped at 0.5%. Applies to swaps; filled limit orders
// carry the 0.2% base only (the pool fee at fill time is unknowable when
// the order is placed). Liquidity deposits/withdrawals and token creation
// carry no platform fee (token creation has its own service fee).
const PLATFORM_FEE_BPS = 20;
const POOL_FEE_SHARE_PCT = 10; // MiawSwap takes 10% of the routed pool fee
const PLATFORM_FEE_TOTAL_CAP_BPS = 50;
const POOL_FEE_FALLBACK_BPS = 30; // used only when spot prices cannot be fetched
const PLATFORM_FEE_WALLET = "CQwSPbwuNdKmrfPoeeA8febtc8F1ZA9w1bz9eRim9yzm"; // public address, safe to ship
const CREATE_FEE_LAMPORTS = 30000000; // 0.03 SOL token-creation service fee, paid to PLATFORM_FEE_WALLET in the creation tx
const ATA_PROGRAM_ID_STR = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
// Limit orders carry the same 0.2% platform fee, collected on fill through
// Jupiter's Referral Program (the limit-order program only accepts a referral
// token account as fee account — verified by simulation 2026-12-18). The
// referral account is the PDA for name "catswap" under Jupiter's "Limit
// Order" referral project, partner = PLATFORM_FEE_WALLET. Fees accrue in
// per-mint referral token accounts and are claimed by the partner wallet via
// referral.jup.ag. Jupiter's own fill fee (0.1%, 0.03% stable pairs) is
// separate and charged by Jupiter, not MiawSwap.
const REFERRAL_PROGRAM_ID_STR = "REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3";
const LIMIT_ORDER_REFERRAL_PROJECT = "45ruCyfdRkWpRNGEqWzjCiXRHkZs8WXCLQ67Pnpye7Hp";
const LIMIT_ORDER_REFERRAL_NAME = "catswap";
const JUPITER_FILL_FEE_BPS = 10; // Jupiter's own limit-order fill fee (0.1%; 0.03% stable pairs)
const mintProgramCache = new Map();
async function mintTokenProgram(mint){
  if(mintProgramCache.has(mint)) return mintProgramCache.get(mint);
  let prog = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  try{ const r = await rpcCall("getAccountInfo",[mint,{encoding:"base64"}]); if(r && r.value && r.value.owner) prog = r.value.owner; }catch(_){}
  mintProgramCache.set(mint, prog);
  return prog;
}
// Jupiter pays the platform fee into a token account of the OUTPUT mint owned
// by the fee wallet. Derive that ATA and check whether it exists yet.
async function feeAccountFor(outMint){
  await ensureWeb3();
  const progStr = await mintTokenProgram(outMint);
  const ownerPk = new PublicKey(PLATFORM_FEE_WALLET), mintPk = new PublicKey(outMint), progPk = new PublicKey(progStr);
  const [ata] = PublicKey.findProgramAddressSync([ownerPk.toBuffer(), progPk.toBuffer(), mintPk.toBuffer()], new PublicKey(ATA_PROGRAM_ID_STR));
  let exists = false;
  try{ const r = await rpcCall("getAccountInfo",[ata.toBase58(),{encoding:"base64"}]); exists = !!(r && r.value); }catch(_){ exists = false; }
  return {ata, ataStr: ata.toBase58(), exists, progPk, mintPk, ownerPk};
}
// CreateIdempotent for the fee ATA, paid by the swapping user (rent ~0.002 SOL,
// refundable to the fee wallet if the account is ever closed). Idempotent, so
// it is safe even if the account appears between the check and execution.
function createFeeAtaIx(fee, payerPk){
  return new W3.TransactionInstruction({programId: new PublicKey(ATA_PROGRAM_ID_STR), keys: [
    {pubkey: payerPk, isSigner: true, isWritable: true},
    {pubkey: fee.ata, isSigner: false, isWritable: true},
    {pubkey: fee.ownerPk, isSigner: false, isWritable: false},
    {pubkey: fee.mintPk, isSigner: false, isWritable: false},
    {pubkey: W3.SystemProgram.programId, isSigner: false, isWritable: false},
    {pubkey: fee.progPk, isSigner: false, isWritable: false},
  ], data: new Uint8Array([1])});
}
// ---- Limit-order platform fee (Jupiter Referral Program) ----
// Anchor discriminators (sha256("global:<ix>")[0..8]), verified byte-for-byte
// against @jup-ag/referral-sdk output on 2026-12-18.
const REFERRAL_IX_INIT_ACCOUNT = new Uint8Array([0xf1,0xbe,0x6b,0x1a,0xf4,0xec,0x77,0xe5]); // initialize_referral_account_with_name
const REFERRAL_IX_INIT_TOKEN_ACCOUNT = new Uint8Array([0x7d,0x12,0x46,0x5f,0x56,0xb3,0xdd,0xbe]); // initialize_referral_token_account
// Derive the referral token account that receives limit-order fees for an
// output mint, and check the one-time setup state. The limit-order program
// rejects any fee account that is not an initialized referral token account
// (simulation: plain ATA and V2 ATA -> ConstraintTokenOwner 2015;
// uninitialized PDA -> AccountNotInitialized 3012), so missing accounts are
// initialized in the order transaction itself, paid by the order maker —
// the same pattern as the swap fee ATA. Partner is not a signer for either
// init instruction, so no action by the fee wallet is needed.
async function limitOrderFeeAccount(outMint){
  await ensureWeb3();
  const referPk = new PublicKey(REFERRAL_PROGRAM_ID_STR);
  const projectPk = new PublicKey(LIMIT_ORDER_REFERRAL_PROJECT);
  const mintPk = new PublicKey(outMint);
  const progPk = new PublicKey(await mintTokenProgram(outMint));
  const enc = new TextEncoder();
  const [refAcct] = PublicKey.findProgramAddressSync([enc.encode("referral"), projectPk.toBuffer(), enc.encode(LIMIT_ORDER_REFERRAL_NAME)], referPk);
  const [refTok] = PublicKey.findProgramAddressSync([enc.encode("referral_ata"), refAcct.toBuffer(), mintPk.toBuffer()], referPk);
  let refAcctExists = false, refTokExists = false, partnerOk = false;
  const ra = await rpcCall("getAccountInfo",[refAcct.toBase58(),{encoding:"base64"}]);
  if(ra && ra.value){
    refAcctExists = true;
    // Referral account layout: 8-byte discriminator, then partner pubkey.
    try{
      const bytes = Uint8Array.from(atob(ra.value.data[0]), c=>c.charCodeAt(0));
      partnerOk = new PublicKey(bytes.subarray(8,40)).toBase58() === PLATFORM_FEE_WALLET;
    }catch(_){ partnerOk = false; }
  }
  const rt = await rpcCall("getAccountInfo",[refTok.toBase58(),{encoding:"base64"}]);
  refTokExists = !!(rt && rt.value);
  return {refAcct, refTok, refTokStr: refTok.toBase58(), refAcctExists, refTokExists, partnerOk, mintPk, progPk, projectPk, referPk};
}
function initReferralAccountIx(fee, payerPk){
  const name = new TextEncoder().encode(LIMIT_ORDER_REFERRAL_NAME);
  const data = new Uint8Array(8+4+name.length);
  data.set(REFERRAL_IX_INIT_ACCOUNT, 0);
  new DataView(data.buffer).setUint32(8, name.length, true);
  data.set(name, 12);
  return new W3.TransactionInstruction({programId: fee.referPk, keys: [
    {pubkey: payerPk, isSigner: true, isWritable: true},
    {pubkey: new PublicKey(PLATFORM_FEE_WALLET), isSigner: false, isWritable: false},
    {pubkey: fee.projectPk, isSigner: false, isWritable: false},
    {pubkey: fee.refAcct, isSigner: false, isWritable: true},
    {pubkey: W3.SystemProgram.programId, isSigner: false, isWritable: false},
  ], data});
}
function initReferralTokenAccountIx(fee, payerPk){
  return new W3.TransactionInstruction({programId: fee.referPk, keys: [
    {pubkey: payerPk, isSigner: true, isWritable: true},
    {pubkey: fee.projectPk, isSigner: false, isWritable: false},
    {pubkey: fee.refAcct, isSigner: false, isWritable: false},
    {pubkey: fee.refTok, isSigner: false, isWritable: true},
    {pubkey: fee.mintPk, isSigner: false, isWritable: false},
    {pubkey: W3.SystemProgram.programId, isSigner: false, isWritable: false},
    {pubkey: fee.progPk, isSigner: false, isWritable: false},
  ], data: REFERRAL_IX_INIT_TOKEN_ACCOUNT});
}
// Prepend setup instructions to a Jupiter-built versioned transaction and
// raise its compute-unit limit (the referral inits overflow the 100k limit
// Jupiter sets on createOrder transactions — verified by simulation).
async function prependIxsToVersionedTx(b64Tx, extraIxs, cuLimit){
  await ensureWeb3();
  const txBuf = Uint8Array.from(atob(b64Tx), c=>c.charCodeAt(0));
  const tx = VersionedTransaction.deserialize(txBuf);
  const altAccounts = [];
  for(const l of (tx.message.addressTableLookups||[])){
    const res = await connection.getAddressLookupTable(l.accountKey);
    if(res && res.value) altAccounts.push(res.value);
  }
  const decompiled = W3.TransactionMessage.decompile(tx.message, {addressLookupTableAccounts: altAccounts});
  decompiled.instructions = decompiled.instructions.map(ix=>{
    if(ix.programId.toBase58()==="ComputeBudget111111111111111111111111111111" && ix.data[0]===2){
      const d = new Uint8Array(ix.data); new DataView(d.buffer, d.byteOffset).setUint32(1, cuLimit, true);
      return new W3.TransactionInstruction({programId: ix.programId, keys: ix.keys, data: d});
    }
    return ix;
  });
  decompiled.instructions.unshift(...extraIxs);
  return new VersionedTransaction(decompiled.compileToV0Message(altAccounts));
}
function ixFromJupiter(ix){
  return new W3.TransactionInstruction({programId: new PublicKey(ix.programId),
    keys: ix.accounts.map(a=>({pubkey: new PublicKey(a.pubkey), isSigner: !!a.isSigner, isWritable: !!a.isWritable})),
    data: Uint8Array.from(atob(ix.data), c=>c.charCodeAt(0))});
}
// Build the swap transaction via /swap-instructions so a missing fee ATA can be
// created in the same transaction. Falls back to /swap (feeAccount set), with
// the create-ATA instruction prepended by decompiling when needed.
async function buildSwapTx(fresh, outMint){
  await ensureWeb3();
  const payerPk = new PublicKey(pubkey.toBase58());
  const fee = await feeAccountFor(outMint);
  const body = {quoteResponse: fresh, userPublicKey: pubkey.toBase58(), feeAccount: fee.ataStr, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto"};
  try{
    const r = await fetch(`${JUP}/swap-instructions`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
    if(!r.ok) throw new Error("Swap service HTTP " + r.status);
    const d = await r.json();
    if(!d.swapInstruction) throw new Error("The swap service did not return instructions.");
    const ixs = [];
    (d.computeBudgetInstructions||[]).forEach(ix=>ixs.push(ixFromJupiter(ix)));
    if(!fee.exists) ixs.push(createFeeAtaIx(fee, payerPk));
    (d.setupInstructions||[]).forEach(ix=>ixs.push(ixFromJupiter(ix)));
    if(d.tokenLedgerInstruction) ixs.push(ixFromJupiter(d.tokenLedgerInstruction));
    ixs.push(ixFromJupiter(d.swapInstruction));
    if(d.cleanupInstruction) ixs.push(ixFromJupiter(d.cleanupInstruction));
    (d.otherInstructions||[]).forEach(ix=>ixs.push(ixFromJupiter(ix)));
    const altAccounts = [];
    for(const a of (d.addressLookupTableAddresses||[])){
      const res = await connection.getAddressLookupTable(new PublicKey(a));
      if(res && res.value) altAccounts.push(res.value);
    }
    const bh = await connection.getLatestBlockhash("confirmed");
    const msg = new W3.TransactionMessage({payerKey: payerPk, recentBlockhash: bh.blockhash, instructions: ixs}).compileToV0Message(altAccounts);
    return {tx: new VersionedTransaction(msg), feeSetupNeeded: !fee.exists};
  }catch(e){
    const r = await fetch(`${JUP}/swap`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
    if(!r.ok) throw new Error("Swap service HTTP " + r.status + " (" + (e?.message||e) + ")");
    const d = await r.json();
    if(!d.swapTransaction) throw new Error("The swap service did not return a transaction.");
    const txBuf = Uint8Array.from(atob(d.swapTransaction), c=>c.charCodeAt(0));
    let tx = VersionedTransaction.deserialize(txBuf);
    if(!fee.exists){
      const altAccounts = [];
      for(const l of (tx.message.addressTableLookups||[])){
        const res = await connection.getAddressLookupTable(l.accountKey);
        if(res && res.value) altAccounts.push(res.value);
      }
      const decompiled = W3.TransactionMessage.decompile(tx.message, {addressLookupTableAccounts: altAccounts});
      decompiled.instructions.unshift(createFeeAtaIx(fee, payerPk));
      tx = new VersionedTransaction(decompiled.compileToV0Message(altAccounts));
    }
    return {tx, feeSetupNeeded: !fee.exists};
  }
}

const $ = id => document.getElementById(id);
const fmt = (n, d=6) => {
  if (!isFinite(n)) return "—";
  return Number(n).toLocaleString("en-US",{maximumFractionDigits:d});
};
const fmtUsd = n => isFinite(n) ? "$" + Number(n).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}) : "—";
const fmtPrice = p => {
  if(!isFinite(p)) return "—";
  if(p>=1) return fmtUsd(p);
  return "$" + Number(p).toPrecision(4);
};
const short = a => a ? a.slice(0,4)+"…"+a.slice(-4) : "";
// Escape untrusted strings (wallet names etc.) before any innerHTML use
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
// Only allow wallet icons that are data:image/ URIs or https: URLs
function safeIconSrc(icon){
  if(typeof icon !== "string") return null;
  if(/^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);/i.test(icon)) return icon;
  if(/^https:\/\//i.test(icon)) return icon;
  return null;
}

// Token circle colors
const TOKEN_COLORS = { SOL:"#3a3a3a", USDC:"#2775ca", USDT:"#26a17b", JUP:"#c8a24a", RAY:"#5b8cff", PYTH:"#8a5cf6", WIF:"#e08bb0", BONK:"#e0a13e" };
function tokenColor(sym){
  const key = String(sym).toUpperCase();
  if(TOKEN_COLORS[key]) return TOKEN_COLORS[key];
  let h=0; for(const c of key) h=(h*31 + c.charCodeAt(0))%360;
  return `hsl(${h},65%,55%)`;
}
const initials = sym => String(sym).replace(/[^A-Za-z0-9]/g,"").slice(0,3).toUpperCase() || "?";
function tokenIconHTML(t){
  const sym=t&&t.symbol?t.symbol:"?";
  const fallback=`<span class="tinitials">${esc(initials(sym))}</span>`;
  const icon=safeIconSrc(t&&t.icon);
  if(icon) return `<span class="tcircle ticon" style="background:${tokenColor(sym)}">${fallback}<img src="${esc(icon)}" alt="" loading="lazy" decoding="async"></span>`;
  return `<span class="tcircle" style="background:${tokenColor(sym)}">${fallback}</span>`;
}
function circleHTML(sym){ return tokenIconHTML(bySymbol[sym]||{symbol:sym}); }
function bindTokenIconFallbacks(root){
  (root||document).querySelectorAll(".tcircle.ticon img").forEach(img=>{
    if(img.complete && img.naturalWidth===0){ img.remove(); return; }
    img.onerror=()=>img.remove();
  });
}
// MiawSwap cat brand mark for Trade loading/empty states (symbol defined in index.html)
const CAT_MARK='<svg class="catmark" aria-hidden="true"><use href="#miaw-cat"/></svg>';
function brandMsg(text, extra){ return `<p class="chart-msg brand-msg">${CAT_MARK}<span>${esc(text)}${extra||""}</span></p>`; }

// Toast
let toastTimer=null;
function toast(msg){
  const t=$("toast"); t.textContent=msg; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer=setTimeout(()=>t.classList.remove("show"),2600);
}

// Selection state
let inSym="SOL", outSym="USDC", liqASym="SOL", liqBSym="USDC";
function renderTokenBtn(id, sym){
  $(id).innerHTML = `${circleHTML(sym)}<span>${esc(sym)}</span><span class="caret">▾</span>`;
  bindTokenIconFallbacks($(id));
}
function renderAllTokenBtns(){
  renderTokenBtn("inTokenBtn",inSym); renderTokenBtn("outTokenBtn",outSym);
  renderTokenBtn("liqTokenABtn",liqASym); renderTokenBtn("liqTokenBBtn",liqBSym);
  if($("tradeTokenBtn")){ try{ renderTokenBtn("tradeTokenBtn",tradeBaseSym); }catch(_){} }
}
safeInit("token buttons", renderAllTokenBtns);

// USD helpers
function usdOf(sym, amt){
  const t=bySymbol[sym]; if(!t) return null;
  const p=priceByMint[t.mint];
  if(p==null || !isFinite(amt)) return null;
  return amt*p;
}
function updateUsdLines(){
  const inAmt=parseFloat(String($("inAmount").value).replace(",","."));
  const iu=usdOf(inSym,inAmt);
  $("inUsd").textContent = iu!=null ? "≈ "+fmtUsd(iu) : "≈ —";
  if(lastOutAmt!=null){
    const ou=usdOf(outSym,lastOutAmt);
    if(ou!=null) $("outUsd").textContent="≈ "+fmtUsd(ou);
  }
  const aAmt=parseFloat(String($("liqAmountA").value).replace(",","."));
  const au=usdOf(liqASym,aAmt);
  $("liqUsdA").textContent = au!=null ? "≈ "+fmtUsd(au) : "≈ —";
  if(liqBAmountNum!=null){
    const bu=usdOf(liqBSym,liqBAmountNum);
    if(bu!=null) $("liqUsdB").textContent="≈ "+fmtUsd(bu);
  }
}

// Token picker
let pickerTarget=null;
function openPicker(target){
  pickerTarget=target;
  $("pickerScrim").classList.remove("hidden");
  $("pickerSearch").value="";
  renderPicker("");
  ensureCatalog().then(()=>{ if(!$("pickerScrim").classList.contains("hidden")) renderPicker($("pickerSearch").value); });
  setTimeout(()=>$("pickerSearch").focus(),50);
}
function closePicker(){ $("pickerScrim").classList.add("hidden"); pickerTarget=null; }
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
let pickerLookupSeq = 0, pickerLookupTimer = null;
function circleFor(t){ return tokenIconHTML(t); }
function tokenRowHTML(t, opts={}){
  const badge = opts.lookup
    ? (t.verified ? '<span class="badge badge-ok">Verified</span>' : '<span class="badge badge-warn">Unverified token — verify the mint</span>')
    : ((t.mine ? '<span class="badge badge-ok">Your token</span> ' : '') + (t.custom && !t.verified ? '<span class="badge badge-warn">Unverified</span>' : '') + (t.catalog ? '<span class="badge badge-ok">Verified</span>' : ''));
  const price = opts.price!=null && isFinite(opts.price) ? `<span class="pprice">${fmtUsd(opts.price)}</span>` : '';
  return `<button class="prow" type="button" data-sym="${esc(t.symbol)}" data-mint="${esc(t.mint)}">
      ${circleFor(t)}
      <span><span class="psym">${esc(t.symbol)}</span> ${badge}<br><span class="pname">${esc(t.name)}</span></span>
      <span class="pmint">${esc(short(t.mint))}</span>${price}
    </button>`;
}
function yourCoinPickerRowHTML(t){
  const price=priceByMint[t.mint];
  return `<div class="yrow" data-mint="${esc(t.mint)}">${tokenRowHTML(t,{price})}<button class="yrm" type="button" data-rm="${esc(t.mint)}" aria-label="Remove ${esc(t.symbol)} from Your coins">✕</button></div>`;
}
function bindPickerRows(){
  bindTokenIconFallbacks($("pickerList"));
  const listEl=$("pickerList");
  if(listEl.dataset.delegated) return;
  listEl.dataset.delegated="1";
  listEl.addEventListener("click",e=>{
    const rm=e.target.closest?e.target.closest("[data-rm]"):null;
    if(rm){ e.stopPropagation(); removeYourCoin(rm.dataset.rm); return; }
    const b=e.target.closest?e.target.closest(".prow"):null;
    if(!b) return;
    const mint=b.dataset.mint;
    const local=TOKENS.find(t=>t.mint===mint);
    if(local){ selectToken(local.symbol); return; }
    const cat=(catalogTokens||[]).find(t=>t.mint===mint);
    if(cat){ selectToken(registerCatalogToken(cat)); return; }
    const rec=pickerLookupResult;
    if(rec && rec.mint===mint){ selectToken(addCustomToken(rec)); }
  });
}
let pickerLookupResult=null;
let pickerRenderToken=0;
function renderPicker(filter){
  const raw=String(filter||"").trim();
  const f=raw.toLowerCase();
  pickerLookupResult=null;
  clearTimeout(pickerLookupTimer);
  const seq=++pickerLookupSeq;
  const token=++pickerRenderToken;
  // Exact local mint match wins immediately
  const exactMint = TOKENS.find(t=>t.mint===raw) || (catalogTokens||[]).find(t=>t.mint===raw);
  if(exactMint){
    $("pickerList").innerHTML = tokenRowHTML(exactMint,{price:priceByMint[exactMint.mint]});
    bindPickerRows(); return;
  }
  if(BASE58_RE.test(raw)){
    $("pickerList").innerHTML = '<p class="note" style="text-align:center;padding:16px">Looking up mint…</p>';
    pickerLookupTimer=setTimeout(()=>lookupMint(raw, seq), 250);
    return;
  }
  const match=t=>!f || t.symbol.toLowerCase().includes(f) || t.name.toLowerCase().includes(f) || t.mint.toLowerCase().includes(f);
  const yours=yourCoins().filter(match);
  const yourMints=new Set(yours.map(t=>t.mint));
  const localList=TOKENS.filter(t=>match(t)&&!yourMints.has(t.mint));
  const localMints=new Set(localList.map(t=>t.mint));
  const catList=(catalogTokens||[]).filter(t=>match(t)&&!yourMints.has(t.mint)&&!localMints.has(t.mint));
  // Long-tail search: if nothing matched yet and catalog chunks are
  // still streaming, finish loading them and re-render once.
  if(f&&!catList.length&&catalogChunksLeft>0){
    ensureCatalogComplete().then(()=>{ if(token===pickerRenderToken) renderPicker(raw); }).catch(()=>{});
  }
  const list=localList.concat(catList);
  const MAX_ROWS=250;
  const shown=list.slice(0,MAX_ROWS);
  const listEl=$("pickerList");
  let head="";
  if(yours.length){
    head+='<p class="yc-title">Your coins</p>'+yours.map(yourCoinPickerRowHTML).join("");
  }
  if(list.length) head+=`<p class="yc-title">All tokens · ${totalTokensCount().toLocaleString()} tokens</p>`;
  if(!head&&!shown.length){
    listEl.innerHTML='<p class="note" style="text-align:center;padding:16px">No tokens match your search. Paste a mint address to add any Solana token.</p>';
    bindPickerRows();
  }else{
    // Chunked rows (60/frame): typing never waits on a 250-row build.
    listEl.innerHTML=head;
    let i=0;
    const step=()=>{
      if(token!==pickerRenderToken) return;
      const slice=shown.slice(i,i+60);
      listEl.insertAdjacentHTML("beforeend", slice.map(t=>tokenRowHTML(t)).join(""));
      i+=60;
      if(i<shown.length){ requestAnimationFrame(step); return; }
      if(list.length>shown.length) listEl.insertAdjacentHTML("beforeend", `<p class="note" style="text-align:center;padding:10px 16px">Showing ${shown.length} of ${list.length.toLocaleString()} — keep typing to narrow the list.</p>`);
      bindPickerRows();
    };
    requestAnimationFrame(step);
  }
  const needPrice=yours.some(t=>priceByMint[t.mint]==null&&Date.now()-(priceAttemptAt.get(t.mint)||0)>60000);
  if(needPrice) ensurePrices(yours.map(t=>t.symbol)).then(()=>{ if(!$("pickerScrim").classList.contains("hidden")&&pickerLookupSeq===seq) renderPicker($("pickerSearch").value); }).catch(()=>{});
}
async function fetchMintRecord(mint){
  let rec=null;
  // 1) Jupiter tokens search
  try{
    const r=await fetch("https://lite-api.jup.ag/tokens/v2/search?query="+encodeURIComponent(mint));
    if(r.ok){
      const arr=await r.json();
      const hit=(Array.isArray(arr)?arr:[]).find(t=>t.id===mint);
      if(hit) rec={symbol:hit.symbol||"TOKEN",name:hit.name||hit.symbol||"Unknown token",mint,decimals:hit.decimals??6,icon:hit.icon||null,verified:!!hit.isVerified || (hit.tags||[]).includes("verified"),price:hit.usdPrice};
    }
  }catch(_){}
  // 2) RPC fallback: parsed mint + Metaplex metadata
  if(!rec){
    const info=await rpcCall("getAccountInfo",[mint,{encoding:"jsonParsed"}]);
    const parsed=info?.value?.data?.parsed;
    if(!parsed || parsed.type!=="mint") throw new Error("not a mint");
    rec={symbol:"TOKEN",name:"Unknown token",mint,decimals:parsed.info.decimals??6,icon:null,verified:false,price:null};
    try{
      const meta=await Promise.race([fetchMetaplexMeta(mint), new Promise(r=>setTimeout(()=>r(null),6000))]);
      if(meta){ if(meta.symbol) rec.symbol=meta.symbol; if(meta.name) rec.name=meta.name; }
    }catch(_){}
    try{
      const pr=await fetch("https://lite-api.jup.ag/price/v3?ids="+encodeURIComponent(mint));
      if(pr.ok){ const pj=await pr.json(); const p=pj?.[mint]?.usdPrice; if(p!=null) rec.price=p; }
    }catch(_){}
  }
  return rec;
}
async function lookupMint(mint, seq){
  try{
    const rec=await fetchMintRecord(mint);
    if(seq!==pickerLookupSeq) return;
    pickerLookupResult=rec;
    $("pickerList").innerHTML = tokenRowHTML(rec,{lookup:true,price:rec.price}) +
      '<p class="note" style="text-align:center;padding:8px 16px">Tap the token to add it to your list.</p>';
    bindPickerRows();
  }catch(e){
    if(seq!==pickerLookupSeq) return;
    $("pickerList").innerHTML = '<p class="note" style="text-align:center;padding:16px">Invalid mint address — no token found for this mint. Check the address and try again.</p>';
  }
}
async function fetchMetaplexMeta(mint){
  const W3m=await ensureWeb3();
  const metaProgram=new W3m.PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
  const enc=new TextEncoder();
  const [pda]=W3m.PublicKey.findProgramAddressSync([enc.encode("metadata"),metaProgram.toBuffer(),new W3m.PublicKey(mint).toBuffer()],metaProgram);
  const info=await rpcCall("getAccountInfo",[pda.toBase58(),{encoding:"base64"}]);
  const b64=info?.value?.data?.[0]; if(!b64) return null;
  const bytes=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
  let off=1+32+32; // key + updateAuthority + mint
  const readStr=()=>{ const len=bytes[off]|(bytes[off+1]<<8)|(bytes[off+2]<<16)|(bytes[off+3]<<24); off+=4; const str=new TextDecoder().decode(bytes.slice(off,off+len)).replace(/\0/g,"").trim(); off+=len; return str; };
  const name=readStr(); const symbol=readStr();
  return {name,symbol};
}
function selectToken(sym){
  setTimeout(refreshInBal,50);
  if(pickerTarget==="in"){ if(sym===outSym) outSym=inSym; inSym=sym; renderAllTokenBtns(); fetchQuote(); }
  else if(pickerTarget==="out"){ if(sym===inSym) inSym=outSym; outSym=sym; renderAllTokenBtns(); fetchQuote(); }
  else if(pickerTarget==="liqA"){ if(sym===liqBSym) liqBSym=liqASym; liqASym=sym; renderAllTokenBtns(); fetchLiq(); }
  else if(pickerTarget==="liqB"){ if(sym===liqASym) liqASym=liqBSym; liqBSym=sym; renderAllTokenBtns(); fetchLiq(); }
  else if(pickerTarget==="trade"){ closePicker(); openTrade(sym); return; }
  closePicker();
}
$("inTokenBtn").onclick=()=>openPicker("in");
$("outTokenBtn").onclick=()=>openPicker("out");
$("liqTokenABtn").onclick=()=>openPicker("liqA");
$("liqTokenBBtn").onclick=()=>openPicker("liqB");
$("pickerClose").onclick=closePicker;
$("pickerScrim").addEventListener("click",e=>{ if(e.target===$("pickerScrim")) closePicker(); });
document.addEventListener("keydown",e=>{ if(e.key==="Escape") closePicker(); });
let pickerSearchTimer=0;
$("pickerSearch").addEventListener("input",()=>{ clearTimeout(pickerSearchTimer); pickerSearchTimer=setTimeout(()=>renderPicker($("pickerSearch").value),100); });

// Tabs
function setTab(which){
  $("tabTrade").classList.toggle("active", which==="trade");
  $("tabSwap").classList.toggle("active", which==="swap");
  $("tabLiq").classList.toggle("active", which==="liq");
  $("tabDeploy").classList.toggle("active", which==="deploy");
  $("panelTrade").classList.toggle("hidden", which!=="trade");
  $("panelSwap").classList.toggle("hidden", which!=="swap");
  $("panelLiq").classList.toggle("hidden", which!=="liq");
  $("panelDeploy").classList.toggle("hidden", which!=="deploy");
  $("mainLayout").classList.toggle("trade-mode", which==="trade");
  revalidateWalletSession();
  // Paint the tab switch first; heavy panel init runs after the frame
  // so taps feel instant on low-end phones (2026-12-18 responsiveness).
  requestAnimationFrame(()=>setTimeout(()=>{
    if(which==="deploy"){ loadTokenToolsUI(); }
    if(which==="trade"){ initTrade(); kickLiveAnim(); if(typeof liveChart!=="undefined"&&liveChart.key) pollLivePrice(); }
    if(which==="liq"){ setLiqSegment(liqSegment); }
  },0));
}
$("tabTrade").onclick=()=>setTab("trade");
$("tabSwap").onclick=()=>setTab("swap");
$("tabLiq").onclick=()=>setTab("liq");
$("tabDeploy").onclick=()=>setTab("deploy");

// Wallet — Wallet Standard discovery + legacy injected providers (all Solana wallets)
let pubkey = null;
let activeWallet = null; // {kind:'standard'|'legacy', name, wallet?, provider?, account?}
let lastSolBalance = null; // SOL (ui) from the last successful balance read
let walletReadingAccount = false; // connected, but the account read is still settling
// Wallet diagnostics: why the last connect/read attempt ended the way it did.
window.__miawswapWallet = {state:"disconnected", wallet:null, address:null, lastError:null, updatedAt:null};
function walletDebug(state, extra={}){
  try{ Object.assign(window.__miawswapWallet, {state, wallet:activeWallet?.name||extra.wallet||null, address:pubkey?pubkey.toBase58():(extra.address||null), updatedAt:new Date().toISOString()}, extra); }catch(_){}
}
function walletAddrString(v){
  if(!v) return "";
  if(typeof v==="string") return v;
  if(typeof v.address==="string") return v.address;
  try{ if(typeof v.toBase58==="function") return v.toBase58(); }catch(_){}
  try{ const s=v.toString(); return s && s!=="[object Object]" ? s : ""; }catch(_){ return ""; }
}
function pickSolanaAccount(accounts){
  const list = accounts||[];
  return list.find(a=> (a.chains||[]).some(c=>String(c).startsWith("solana:")) && walletAddrString(a)) || list.find(a=>walletAddrString(a)) || null;
}
const SITE_URL = "https://miawswap.my.id";
const WALLET_KEY = "solana-dex-wallet";
const isMobileUA = /Android|iPhone|iPad/i.test(navigator.userAgent);
const browseLinks = {
  Phantom: "https://phantom.app/ul/browse/" + encodeURIComponent(SITE_URL) + "?ref=" + encodeURIComponent(SITE_URL),
  Solflare: "https://solflare.com/ul/v1/browse/" + encodeURIComponent(SITE_URL) + "?ref=" + encodeURIComponent(SITE_URL),
  Backpack: "https://backpack.app/ul/v1/browse/" + encodeURIComponent(SITE_URL) + "?ref=" + encodeURIComponent(SITE_URL),
};
const installLinks = { Phantom:"https://phantom.app", Solflare:"https://solflare.com", Backpack:"https://backpack.app" };

function isSolanaStandardWallet(w){
  const chains = w?.chains || [];
  const feats = w?.features || {};
  return chains.some(c=>String(c).startsWith("solana:")) && !!feats["standard:connect"] && !!feats["solana:signTransaction"];
}
function standardChain(w){
  const chains = w?.chains || [];
  if(chains.includes("solana:mainnet")) return "solana:mainnet";
  return chains.find(c=>String(c).startsWith("solana:")) || "solana:mainnet";
}
function legacyProviders(){
  const out=[];
  const add=(name,p)=>{ if(p && typeof p.connect==="function" && typeof p.signTransaction==="function") out.push({kind:"legacy",name,provider:p}); };
  add("Phantom", window.phantom?.solana);
  add("Solflare", window.solflare);
  add("Backpack", window.backpack);
  add("Glow", window.glowSolana);
  if(window.solana && !out.some(o=>o.provider===window.solana)){
    const p=window.solana;
    add(p.isPhantom?"Phantom":p.isSolflare?"Solflare":p.isBackpack?"Backpack":"Solana Wallet", p);
  }
  return out;
}
function discoverWallets(){
  const list=[];
  try{
    if(wsGetWallets) for(const w of wsGetWallets().get()){
      if(isSolanaStandardWallet(w)) list.push({kind:"standard",name:w.name,wallet:w,icon:w.icon});
    }
  }catch(_){}
  for(const l of legacyProviders()){
    if(!list.some(x=>x.name.toLowerCase()===l.name.toLowerCase())) list.push(l);
  }
  return list;
}
function walletIconHTML(w){
  const src = safeIconSrc(w.icon);
  if(src) return `<img class="wicon" src="${esc(src)}" alt="">`;
  return `<span class="wletter">${esc((w.name||"?").slice(0,1).toUpperCase())}</span>`;
}
function setConnectedUI(){
  const btn=$("connectBtn");
  if(pubkey && activeWallet){
    const addr=pubkey.toBase58();
    $("walletText").textContent = `Connected with ${activeWallet.name}: ${short(addr)}`;
    // The header button always shows the truncated address once connected —
    // never a bare "Connected" label and never blank.
    btn.textContent = short(addr);
    btn.title = addr;
    btn.setAttribute("aria-label", `Wallet connected: ${addr}. Open account menu`);
    walletDebug("connected");
  }else if(walletReadingAccount){
    $("walletText").textContent = "Connected — reading account…";
    $("walletDetail").textContent = "";
    btn.textContent = "Connected — reading account…";
    btn.title = "";
    btn.setAttribute("aria-label", "Wallet connected, reading account");
    walletDebug("reading-account");
  }else{
    $("walletText").textContent = "Wallet not connected. Quotes are visible without a wallet.";
    $("walletDetail").textContent = "";
    btn.textContent = "Connect Wallet";
    btn.title = "";
    btn.setAttribute("aria-label", "Connect wallet");
    walletDebug("disconnected");
  }
  refreshInBal();
  try{ resetBurnMenu(); resetToolMenus(); resetLockMenu(); }catch(_){}
  try{ poolsBrowseCache.at=0; if(!$("panelLiq").classList.contains("hidden") && liqSegment==="pools") loadPoolsBrowse(); }catch(_){}
  try{ loadActivity(); }catch(_){}
  if(tradeInited){ refreshTradeBalances(); renderTradePortfolio(); if(tradeType==="limit") loadLimitOrders(); }
}
function setWalletReadingUI(name){
  walletReadingAccount = true;
  walletDebug("reading-account", {wallet:name||null});
  setConnectedUI();
}
async function refreshBalance(){
  refreshLiqMax().catch(()=>{});
  if(!pubkey) return;
  const addr=pubkey.toBase58();
  try{
    const balRes = await rpcCall("getBalance", [addr, {commitment:"confirmed"}]);
    if(!pubkey || pubkey.toBase58()!==addr) return; // account switched mid-read
    const lamports = balRes?.value ?? 0;
    lastSolBalance = lamports/1e9;
    $("walletDetail").textContent = `Address: ${addr} · Balance: ${fmt(lastSolBalance,6)} SOL`;
    const mb=$("walletMenuBal"); if(mb) mb.textContent = `${fmt(lastSolBalance,6)} SOL`;
    if(!$("panelDeploy").classList.contains("hidden")){ renderMyTokens(); if(!$("deployBurnSection").classList.contains("hidden")) loadBurnMenu(); if(!$("deployMintSection").classList.contains("hidden")) loadToolMenu("mint"); if(!$("deployRevokeSection").classList.contains("hidden")) loadToolMenu("revoke"); }
  }catch(e){
    if(!pubkey || pubkey.toBase58()!==addr) return;
    $("walletDetail").textContent = `Address: ${addr} · Balance failed to load (RPC busy), try reloading.`;
    const mb=$("walletMenuBal"); if(mb) mb.textContent = "Balance failed to load";
  }
}
function applyWalletAccount(addr, account){
  const a=walletAddrString(addr) || walletAddrString(account);
  if(!a) return false;
  if(account && activeWallet) activeWallet.account = account;
  pubkey = new LitePubkey(a);
  walletReadingAccount = false;
  setConnectedUI(); refreshBalance();
  return true;
}
function onAccountsChanged(accounts){
  if(!activeWallet) return;
  // Some wallets emit "change" without an accounts payload (features-only
  // change); re-read the wallet's current accounts in that case.
  const list = accounts?.length ? accounts : (activeWallet.wallet?.accounts || []);
  const acc = pickSolanaAccount(list);
  if(!acc){ disconnectWallet(false); return; }
  applyWalletAccount(acc.address, acc);
}
function attachStandardWalletEvents(entry){
  const ev = entry.wallet.features["standard:events"];
  if(ev?.on && !entry.wallet.__dexListening){
    entry.wallet.__dexListening = true;
    ev.on("change", (chg)=>{ if(activeWallet?.wallet===entry.wallet) onAccountsChanged(chg?.accounts); });
  }
}
function attachLegacyWalletEvents(entry){
  const p = entry.provider;
  if(p.on && !p.__dexListening){
    p.__dexListening = true;
    p.on("accountChanged", (newPk)=>{
      if(activeWallet?.provider!==p) return;
      const a = walletAddrString(newPk) || walletAddrString(p.publicKey);
      if(!a){ disconnectWallet(false); return; }
      applyWalletAccount(a);
    });
    p.on("disconnect", ()=>{ if(activeWallet?.provider===p) disconnectWallet(false); });
  }
}
// One re-read of the account after a connect that resolved without one
// (in-app browsers sometimes settle accounts a beat after connect()).
async function rereadStandardAccount(entry){
  await rpcSleep(400);
  let acc = pickSolanaAccount(entry.wallet.accounts);
  if(acc) return acc;
  try{
    const res = await entry.wallet.features["standard:connect"].connect({silent:true});
    acc = pickSolanaAccount(res?.accounts) || pickSolanaAccount(entry.wallet.accounts);
  }catch(e){ walletDebug("account-reread-failed", {wallet:entry.name, lastError:String(e?.message||e)}); }
  return acc;
}
async function rereadLegacyAccount(entry){
  await rpcSleep(400);
  const p = entry.provider;
  let a = walletAddrString(p.publicKey);
  if(a) return a;
  try{
    const res = await p.connect({onlyIfTrusted:true});
    a = walletAddrString(res?.publicKey) || walletAddrString(p.publicKey);
  }catch(e){ walletDebug("account-reread-failed", {wallet:entry.name, lastError:String(e?.message||e)}); }
  return a;
}
async function connectWallet(entry, silent=false){
  try{
    if(entry.kind==="standard"){
      attachStandardWalletEvents(entry); // listen before connect so no account change is missed
      const res = await entry.wallet.features["standard:connect"].connect(silent?{silent:true}:{});
      let acc = pickSolanaAccount(res?.accounts) || pickSolanaAccount(entry.wallet.accounts);
      if(!acc){
        // Connect resolved but no account is readable yet: say so in the UI
        // and re-read once instead of leaving a blank/failed state.
        setWalletReadingUI(entry.name);
        acc = await rereadStandardAccount(entry);
      }
      if(!acc) throw new Error("Wallet connected but returned no Solana account. Open your wallet, make sure a Solana account is selected, then tap Connect Wallet again.");
      activeWallet = {kind:"standard", name:entry.name, wallet:entry.wallet, account:acc};
      pubkey = new LitePubkey(walletAddrString(acc));
    }else{
      const p = entry.provider;
      attachLegacyWalletEvents(entry);
      let res;
      if(silent && p.isConnected && p.publicKey){ res = {publicKey:p.publicKey}; }
      else if(silent){ res = await p.connect({onlyIfTrusted:true}); }
      else { res = await p.connect(); }
      let a = walletAddrString(res?.publicKey) || walletAddrString(p.publicKey);
      if(!a){
        setWalletReadingUI(entry.name);
        a = await rereadLegacyAccount(entry);
      }
      if(!a) throw new Error("Wallet connected but returned no public key. Open your wallet, make sure a Solana account is selected, then tap Connect Wallet again.");
      activeWallet = {kind:"legacy", name:entry.name, provider:p};
      pubkey = new LitePubkey(a);
    }
    walletReadingAccount = false;
    localStorage.setItem(WALLET_KEY, entry.name);
    setConnectedUI(); closeWalletModal();
    await refreshBalance();
    if(!silent){
      $("swapStatus").className="status ok";
      $("swapStatus").textContent=`${entry.name} connected (${short(pubkey.toBase58())}). Check the quote, then press Swap Now to sign in your wallet.`;
    }
    return true;
  }catch(e){
    walletReadingAccount = false;
    walletDebug("connect-failed", {wallet:entry?.name||null, lastError:String(e?.message||e)});
    if(!activeWallet || !pubkey) setConnectedUI();
    if(!silent){
      $("swapStatus").className="status err";
      $("swapStatus").textContent="Wallet connection cancelled/failed: "+(e?.message||e);
    }
    return false;
  }
}
async function disconnectWallet(notify=true){
  try{
    if(activeWallet?.kind==="standard"){ await activeWallet.wallet.features["standard:disconnect"]?.disconnect?.(); }
    else if(activeWallet?.provider?.disconnect){ await activeWallet.provider.disconnect(); }
  }catch(_){}
  activeWallet=null; pubkey=null; walletReadingAccount=false; lastSolBalance=null;
  localStorage.removeItem(WALLET_KEY);
  setConnectedUI(); closeWalletModal(); refreshLiqMax().catch(()=>{});
  if(notify){ $("swapStatus").className="status"; $("swapStatus").textContent="Wallet disconnected. Quotes stay live without a wallet."; }
}
function walletMenuBalancesHTML(){
  const rows=[];
  if(lastSolBalance!=null) rows.push(`<div class="row"><span>SOL balance</span><b id="walletMenuBal">${fmt(lastSolBalance,6)} SOL</b></div>`);
  else rows.push(`<div class="row"><span>SOL balance</span><b id="walletMenuBal">Loading…</b></div>`);
  try{
    const toks=Object.entries(tradeBalances||{}).filter(([,v])=>v!=null&&Number(v)>0).slice(0,5);
    for(const [mint,v] of toks) rows.push(`<div class="row"><span>${esc(tokenByMint(mint).symbol)}</span><b>${fmt(Number(v),6)}</b></div>`);
  }catch(_){}
  return rows.join("");
}
async function copyWalletAddress(){
  if(!pubkey) return;
  const addr=pubkey.toBase58();
  const btn=$("walletCopyAddr");
  try{
    if(navigator.clipboard?.writeText) await navigator.clipboard.writeText(addr);
    else{
      const ta=document.createElement("textarea"); ta.value=addr; ta.style.position="fixed"; ta.style.opacity="0";
      document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    if(btn) btn.textContent="Copied ✓";
  }catch(_){
    if(btn) btn.textContent="Copy failed — long-press the address";
  }
  setTimeout(()=>{ const b=$("walletCopyAddr"); if(b) b.textContent="Copy address"; }, 2000);
}
function renderWalletModal(){
  const wallets = discoverWallets();
  const listEl = $("walletList"), noneEl = $("walletNone");
  let html = "";
  if(activeWallet && pubkey){
    const addr=pubkey.toBase58();
    html += `<div class="pool-detail" style="margin:0 0 10px">
      <div class="row"><span>${walletIconHTML(activeWallet)} ${esc(activeWallet.name)} connected</span><b>${esc(short(addr))}</b></div>
      <div class="row"><span>Address</span><b style="word-break:break-all;text-align:right">${esc(addr)}</b></div>
      ${walletMenuBalancesHTML()}
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-ghost btn-inline" type="button" id="walletCopyAddr">Copy address</button>
        <a class="btn-ghost btn-inline" href="https://solscan.io/account/${esc(addr)}" target="_blank" rel="noopener" style="text-decoration:none">View on Solscan ↗</a>
        <button class="btn-ghost btn-inline" type="button" id="walletDisconnect">Disconnect</button>
      </div>
    </div>`;
  }
  html += wallets.map((w,i)=>`
    <button class="prow" type="button" data-wi="${i}">
      ${walletIconHTML(w)}
      <span><span class="psym">${esc(w.name)}</span><br><span class="pname">${w.kind==="standard"?"Wallet Standard":"Detected in browser"}</span></span>
      <span class="wtag">${activeWallet?.name===w.name?"Connected":"Detected"}</span>
    </button>`).join("");
  listEl.innerHTML = html;
  listEl.querySelectorAll("[data-wi]").forEach(b=>b.onclick=()=>connectWallet(wallets[Number(b.dataset.wi)]));
  const dc = $("walletDisconnect"); if(dc) dc.onclick=()=>disconnectWallet();
  const cp = $("walletCopyAddr"); if(cp) cp.onclick=()=>copyWalletAddress();
  if(activeWallet && pubkey) refreshBalance();
  if(!wallets.length){
    const rows = ["Phantom","Solflare","Backpack"].map(n=>{
      const href = isMobileUA ? browseLinks[n] : installLinks[n];
      const sub = isMobileUA ? "Open this DEX in the app" : "Get the wallet";
      const tag = isMobileUA ? "Open app ↗" : "Install ↗";
      return `<a class="prow" href="${href}" style="text-decoration:none;color:inherit"><span class="wletter">${n[0]}</span><span><span class="psym">${n}</span><br><span class="pname">${sub}</span></span><span class="wopen">${tag}</span></a>`;
    }).join("");
    noneEl.innerHTML = `<p class="note" style="margin:12px 0 8px">No Solana wallet detected in this browser. ${isMobileUA?"Tap a wallet to open this DEX inside its app, then connect there.":"Install a wallet extension, then press Connect Wallet again."}</p>` + rows;
  }else{
    noneEl.innerHTML = isMobileUA ? `<p class="note" style="margin:12px 0 0">Using a different wallet app? Open this DEX from that wallet's built-in browser to connect it here.</p>` : "";
  }
}
async function openWalletModal(){
  $("walletScrim").classList.remove("hidden");
  renderWalletModal();
  if(!wsGetWallets){
    $("walletList").innerHTML = `<p class="note" style="padding:8px 2px">Loading wallet…</p>`;
    try{ await ensureWalletStandard(); }catch(_){}
    if(!$("walletScrim").classList.contains("hidden")) renderWalletModal();
  }
}
function closeWalletModal(){ $("walletScrim").classList.add("hidden"); }
$("connectBtn").onclick = openWalletModal;
$("walletClose").onclick = closeWalletModal;
$("walletScrim").addEventListener("click",e=>{ if(e.target===$("walletScrim")) closeWalletModal(); });
document.addEventListener("keydown",e=>{ if(e.key==="Escape") closeWalletModal(); });
let autoTried=false;
let autoReconnectTimer=null;
async function tryAutoReconnect(){
  if(pubkey) return;
  const saved = localStorage.getItem(WALLET_KEY);
  if(!saved) return;
  try{ await ensureWalletStandard(); }catch(_){}
  const entry = discoverWallets().find(w=>w.name.toLowerCase()===saved.toLowerCase());
  if(!entry){
    // In-app browsers (Solflare/Phantom) may inject or register the wallet
    // after first paint. Keep looking for a few seconds instead of giving up.
    walletDebug("auto-reconnect-waiting", {wallet:saved, lastError:"saved wallet not discovered yet"});
    if(!autoReconnectTimer){
      let tries=0;
      autoReconnectTimer=setInterval(()=>{
        tries++;
        if(pubkey || tries>12){ clearInterval(autoReconnectTimer); autoReconnectTimer=null; return; }
        tryAutoReconnect();
      }, 1000);
    }
    return;
  }
  if(autoTried) return;
  autoTried = true;
  const ok = await connectWallet(entry, true);
  if(!ok) walletDebug("auto-reconnect-failed", {wallet:saved});
}
// Reconnect in idle time so it never competes with first paint or the first quote.
if(localStorage.getItem(WALLET_KEY)){
  if("requestIdleCallback" in window) requestIdleCallback(()=>tryAutoReconnect(), {timeout:4000});
  else setTimeout(tryAutoReconnect, 1500);
}

// ---- Wallet session health (single source of truth for "can we sign?") ----
// `pubkey` alone is NOT proof of a live signing session: after an in-app
// browser reload (e.g. a service-worker update), a silent/onlyIfTrusted
// reconnect can resolve with a public key while the wallet's signing session
// is still down (Solflare in-app browser) — balances render from RPC reads,
// then signing throws the wallet's raw "Not connected". Every signing action
// therefore goes through ensureWalletConnected(), and the signing wrappers
// retry once after an interactive reconnect on session errors.
function walletSessionHealthy(){
  if(!pubkey || !activeWallet) return false;
  const addr = pubkey.toBase58();
  if(activeWallet.kind==="standard"){
    const accs = activeWallet.wallet?.accounts || [];
    return accs.some(a=>walletAddrString(a)===addr);
  }
  const p = activeWallet.provider;
  if(!p) return false;
  if(typeof p.isConnected==="boolean" && !p.isConnected) return false;
  return walletAddrString(p.publicKey)===addr;
}
function isWalletSessionError(e){
  const m = String(e?.message||e||"");
  return /not connected|wallet.*disconnect|session.*(expired|invalid)|no wallet connected/i.test(m);
}
async function ensureWalletConnected(){
  if(walletSessionHealthy()) return true;
  const name = activeWallet?.name || localStorage.getItem(WALLET_KEY);
  if(name){
    try{ await ensureWalletStandard(); }catch(_){}
    const entry = discoverWallets().find(w=>w.name.toLowerCase()===String(name).toLowerCase());
    if(entry){
      // Interactive (non-silent) connect: this is the step that actually
      // re-establishes the signing session. Runs inside the user's tap.
      autoTried = false;
      const ok = await connectWallet(entry, false);
      if(ok && walletSessionHealthy()) return true;
      if(ok && pubkey && activeWallet?.kind==="standard") return true;
    }
  }
  walletDebug("session-unhealthy", {lastError:"ensureWalletConnected could not re-establish the session"});
  openWalletModal();
  return false;
}
async function signWithSessionRetry(signFn){
  try{ return await signFn(); }
  catch(e){
    if(!isWalletSessionError(e)) throw e;
    walletDebug("session-expired", {lastError:String(e?.message||e)});
    const ok = await ensureWalletConnected();
    if(!ok) throw new Error("Wallet session expired. Tap Connect Wallet, approve the connection in your wallet, then try again.");
    return await signFn();
  }
}
let revalidatingSession = false;
async function revalidateWalletSession(){
  if(revalidatingSession || !pubkey || !activeWallet) return;
  if(walletSessionHealthy()) return;
  revalidatingSession = true;
  try{
    walletDebug("session-unhealthy", {});
    const entry = discoverWallets().find(w=>w.name.toLowerCase()===(activeWallet.name||"").toLowerCase());
    if(entry){ autoTried = false; await connectWallet(entry, true).catch(()=>false); }
  }catch(_){}finally{ revalidatingSession = false; }
}
document.addEventListener("visibilitychange", ()=>{ if(!document.hidden) revalidateWalletSession(); });
window.addEventListener("focus", ()=>revalidateWalletSession());

async function signSwapTransaction(tx){
  return signWithSessionRetry(async()=>{
    if(!activeWallet) throw new Error("No wallet connected.");
    if(activeWallet.kind==="standard"){
      const feat = activeWallet.wallet.features["solana:signTransaction"];
      const outputs = await feat.signTransaction({transaction: tx.serialize(), account: activeWallet.account, chain: standardChain(activeWallet.wallet)});
      const signed = outputs?.[0]?.signedTransaction;
      if(!signed) throw new Error("Wallet did not return a signed transaction.");
      return signed;
    }
    const signedTx = await activeWallet.provider.signTransaction(tx);
    return signedTx.serialize();
  });
}

// Swap settings: slippage, max price impact guard, route options (persisted)
const SETTINGS_KEY="solana-dex-swap-settings";
const swapSettings = (()=>{ 
  const d={slippageBps:50, maxImpactPct:10, directOnly:false, restrictIntermediate:true, maxAccounts:64};
  try{
    const s={...d, ...JSON.parse(localStorage.getItem(SETTINGS_KEY)||"{}")};
    if(!s._impact10){ s.maxImpactPct=10; s._impact10=1; }
    // Clamp stored values: a corrupt/oversized slippage would make every
    // quote fail (or worse, execute at a dangerous tolerance).
    s.slippageBps=Math.min(5000,Math.max(1,Math.round(Number(s.slippageBps)||50)));
    s.maxImpactPct=Math.min(100,Math.max(0.1,Number(s.maxImpactPct)||10));
    s.maxAccounts=[32,64,128].includes(Number(s.maxAccounts))?Number(s.maxAccounts):64;
    s.directOnly=!!s.directOnly; s.restrictIntermediate=!!s.restrictIntermediate;
    try{localStorage.setItem(SETTINGS_KEY,JSON.stringify(s));}catch(_){}
    return s;
  }catch(_){ return d; }
})();
let slippageBps = swapSettings.slippageBps;
let signingInProgress=false;
function saveSettings(){ try{ localStorage.setItem(SETTINGS_KEY, JSON.stringify(swapSettings)); }catch(_){} }
function impactPctOf(q){ const v=Number(q?.priceImpactPct); return isFinite(v)? v*100 : null; }
function impactClass(p){ if(p==null) return ""; if(p<0.1) return "impact-ok"; if(p<=1) return "impact-warn"; return "impact-bad"; }
function impactExceeded(q){ const p=impactPctOf(q); return p!=null && p>swapSettings.maxImpactPct; }
function applyImpactGuard(){
  $("maxImpactText").textContent = fmt(swapSettings.maxImpactPct,4)+"%";
  updateSwapValidation();
}
function updateSettingsSummary(){
  const el=$("settingsSummary"); if(el) el.textContent=`Slippage ${fmt(slippageBps/100,4)}% · Max impact ${fmt(swapSettings.maxImpactPct,4)}%`;
}
function renderSettingsUI(){
  document.querySelectorAll(".slip-chip").forEach(c=>c.classList.toggle("active", Number(c.dataset.bps)===slippageBps));
  if(!document.querySelector(".slip-chip.active")) $("slipCustom").value=String(slippageBps/100); else $("slipCustom").value="";
  let matched=false;
  document.querySelectorAll(".impact-chip").forEach(c=>{ const on=Number(c.dataset.pct)===swapSettings.maxImpactPct; c.classList.toggle("active",on); if(on) matched=true; });
  $("impactCustom").value = matched? "" : String(swapSettings.maxImpactPct);
  $("optDirect").checked = !!swapSettings.directOnly;
  $("optRestrict").checked = !!swapSettings.restrictIntermediate;
  $("optMaxAccounts").value = String(swapSettings.maxAccounts);
  $("maxImpactText").textContent = fmt(swapSettings.maxImpactPct,4)+"%";
  updateSettingsSummary();
}
document.querySelectorAll(".slip-chip").forEach(ch=>{
  ch.onclick=()=>{
    slippageBps=Number(ch.dataset.bps); swapSettings.slippageBps=slippageBps;
    saveSettings(); renderSettingsUI(); fetchQuote();
  };
});
$("slipCustom").addEventListener("input",()=>{
  const v=parseFloat($("slipCustom").value.replace(",","."));
  if(isFinite(v)&&v>0){ slippageBps=Math.min(5000,Math.max(1,Math.round(v*100))); swapSettings.slippageBps=slippageBps; saveSettings(); document.querySelectorAll(".slip-chip").forEach(c=>c.classList.remove("active")); updateSettingsSummary(); fetchQuote(); }
});
document.querySelectorAll(".impact-chip").forEach(ch=>{
  ch.onclick=()=>{
    swapSettings.maxImpactPct=Number(ch.dataset.pct);
    saveSettings(); renderSettingsUI(); applyImpactGuard();
    if(lastQuote && !impactExceeded(lastQuote)) fetchQuote();
  };
});
$("impactCustom").addEventListener("input",()=>{
  const v=parseFloat($("impactCustom").value.replace(",","."));
  if(isFinite(v)&&v>0){ swapSettings.maxImpactPct=Math.min(100,v); saveSettings(); document.querySelectorAll(".impact-chip").forEach(c=>c.classList.remove("active")); $("maxImpactText").textContent=fmt(swapSettings.maxImpactPct,4)+"%"; updateSettingsSummary(); applyImpactGuard(); if(lastQuote && !impactExceeded(lastQuote)) fetchQuote(); }
});
$("optDirect").addEventListener("change",()=>{ swapSettings.directOnly=$("optDirect").checked; saveSettings(); fetchQuote(); });
$("optRestrict").addEventListener("change",()=>{ swapSettings.restrictIntermediate=$("optRestrict").checked; saveSettings(); fetchQuote(); });
$("optMaxAccounts").addEventListener("change",()=>{ swapSettings.maxAccounts=Number($("optMaxAccounts").value); saveSettings(); fetchQuote(); });
safeInit("settings UI", ()=>{
  renderSettingsUI();
  const tg=$("settingsToggle"), body=$("settingsBody");
  if(tg&&body) tg.onclick=()=>{
    const open=body.classList.toggle("hidden")===false;
    tg.setAttribute("aria-expanded", String(open));
  };
  // Collapsible sections: open on desktop, collapsed on mobile.
  const desktop=window.matchMedia&&window.matchMedia("(min-width: 881px)").matches;
  ["pfWrap","tradesSec","activitySec"].forEach(id=>{ const el=$(id); if(el&&desktop) el.open=true; });
});

// Quote
let lastQuote=null, quoteTimer=null, lastOutAmt=null, lastQuoteBase=null, quoteSeq=0;
function toBaseUnits(amountStr, decimals){
  // Exact decimal-string conversion (float math loses base units on
  // large amounts, e.g. 123456789.123456 at 6 decimals).
  let clean=String(amountStr).trim().replace(/\s+/g,"");
  // Comma handling: "0,5" is a decimal comma (id-ID keyboards); "1,234.5" uses thousands separators.
  if(clean.includes(",")&&!clean.includes(".")) clean=clean.replace(",",".");
  else clean=clean.replace(/,/g,"");
  if(!/^\d*(\.\d*)?$/.test(clean)||clean===""||clean===".") return null;
  const [i,f=""]=clean.split(".");
  const frac=(f+"0".repeat(decimals)).slice(0,decimals);
  try{
    const v=BigInt(i||"0")*10n**BigInt(decimals)+(frac?BigInt(frac):0n);
    return v>0n?v.toString():null;
  }catch(_){ return null; }
}
// Swap amount validation + Max computation (fix 2026-12-18): Max for SOL
// reserves only what the swap actually needs — output-token ATA rent when
// that account does not exist yet, plus network and priority fee buffers —
// instead of a flat 0.005 SOL that zeroed small balances and produced a
// misleading "No SOL balance" toast.
let SOL_RESERVE_ATA_LAMPORTS=754475;         // ATA rent (165 bytes) — refreshed live below; was 2,039,280 before Solana's rent reduction
safeInit("ata rent refresh", ()=>{ rpcCall("getMinimumBalanceForRentExemption",[165]).then(v=>{ if(Number(v)>0) SOL_RESERVE_ATA_LAMPORTS=Number(v); }).catch(()=>{}); });
const SOL_RESERVE_NETWORK_LAMPORTS=50000;    // 0.00005 SOL network fee buffer
const SOL_RESERVE_PRIORITY_LAMPORTS=100000;  // 0.0001 SOL priority fee buffer
let sellMaxState=null; // {key,balanceUi,maxUi,maxRawStr,maxStr,reserveUi,ataExists}
const userAtaCache=new Map(); // owner|mint -> {exists,at}
function sellMaxKey(){ return pubkey? pubkey.toBase58()+"|"+inSym+"|"+outSym : null; }
function currentSellMax(){ return sellMaxState && sellMaxState.key===sellMaxKey()? sellMaxState : null; }
function rawToUiStr(rawStr, decimals){
  let s=String(rawStr);
  if(!decimals) return s;
  s=s.padStart(decimals+1,"0");
  const whole=s.slice(0,-decimals), frac=s.slice(-decimals).replace(/0+$/,"");
  return frac? whole+"."+frac : whole;
}
function amountBaseOf(){
  const inTok=bySymbol[inSym]; if(!inTok) return null;
  const base=toBaseUnits($("inAmount").value, inTok.decimals);
  if(!base) return null;
  try{ return BigInt(base)>0n? base : null; }catch(_){ return null; }
}
function swapAmountState(){
  const base=amountBaseOf();
  const max=currentSellMax();
  let over=false;
  if(base&&max){ try{ over=BigInt(base)>BigInt(max.maxRawStr); }catch(_){} }
  return {base, valid:!!base, max, over};
}
async function userOutputAtaExists(outTok){
  if(outTok.mint===WSOL_MINT) return true; // SOL output unwraps; no ATA rent reserve
  const key=pubkey.toBase58()+"|"+outTok.mint;
  const hit=userAtaCache.get(key);
  if(hit && Date.now()-hit.at<30000) return hit.exists;
  let exists=false;
  try{
    await ensureWeb3();
    const progStr=await mintTokenProgram(outTok.mint);
    const ownerPk=new PublicKey(pubkey.toBase58());
    const [ata]=PublicKey.findProgramAddressSync([ownerPk.toBuffer(), new PublicKey(progStr).toBuffer(), new PublicKey(outTok.mint).toBuffer()], new PublicKey(ATA_PROGRAM_ID_STR));
    const r=await rpcCall("getAccountInfo",[ata.toBase58(),{encoding:"base64"}]);
    exists=!!(r&&r.value);
  }catch(_){ exists=false; }
  userAtaCache.set(key,{exists,at:Date.now()});
  return exists;
}
async function computeSellMax(){
  const inTok=bySymbol[inSym], outTok=bySymbol[outSym];
  if(!inTok||!outTok||!pubkey) return null;
  if(inTok.mint===WSOL_MINT){
    const r=await rpcCall("getBalance",[pubkey.toBase58(),{commitment:"confirmed"}]);
    const lamports=Math.max(0,Math.floor(Number(r?.value??0)));
    const ataExists=await userOutputAtaExists(outTok);
    const reserve=(ataExists?0:SOL_RESERVE_ATA_LAMPORTS)+SOL_RESERVE_NETWORK_LAMPORTS+SOL_RESERVE_PRIORITY_LAMPORTS;
    const maxLamports=Math.max(0,lamports-reserve);
    return {key:sellMaxKey(), balanceUi:lamports/1e9, maxUi:maxLamports/1e9, maxRawStr:String(maxLamports), maxStr:rawToUiStr(String(maxLamports),9), reserveUi:reserve/1e9, ataExists};
  }
  const res=await rpcCall("getTokenAccountsByOwner",[pubkey.toBase58(),{mint:inTok.mint},{encoding:"jsonParsed"}]);
  let raw=0n, dec=inTok.decimals;
  (res?.value||[]).forEach(acc=>{
    const ta=acc?.account?.data?.parsed?.info?.tokenAmount;
    if(ta){ try{ raw+=BigInt(ta.amount||"0"); }catch(_){} if(ta.decimals!=null) dec=ta.decimals; }
  });
  // Normalize to the catalog decimals used by amountBaseOf().
  if(dec<inTok.decimals) raw*=10n**BigInt(inTok.decimals-dec);
  else if(dec>inTok.decimals) raw/=10n**BigInt(dec-inTok.decimals);
  const maxStr=rawToUiStr(raw.toString(), inTok.decimals);
  return {key:sellMaxKey(), balanceUi:Number(maxStr), maxUi:Number(maxStr), maxRawStr:raw.toString(), maxStr, reserveUi:0, ataExists:true};
}
function clearQuotePanel(){
  $("outAmount").textContent="—";
  $("outUsd").textContent="Enter an amount to see your quote.";
  $("rateText").textContent="Enter an amount to see your quote";
  $("routeText").textContent="—";
  ["minText","impactText","platformFeeText","poolFeeShareText","platformFeeTotalText","poolFeeText","quoteTime"].forEach(id=>{ const el=$(id); if(el) el.textContent="—"; });
  const rows=$("quoteRows"); if(rows) rows.classList.add("hidden");
  const det=$("quoteDetails"); if(det) det.classList.add("hidden");
  lastOutAmt=null;
}
function showQuotePanel(){
  const rows=$("quoteRows"); if(rows) rows.classList.remove("hidden");
  const det=$("quoteDetails"); if(det) det.classList.remove("hidden");
}
function updateSwapValidation(){
  const btn=$("swapBtn"); if(!btn) return;
  const st=$("swapStatus");
  const inTok=bySymbol[inSym];
  const vs=swapAmountState();
  if(signingInProgress){ btn.disabled=true; return; }
  if(!vs.valid){
    btn.disabled=true;
    clearQuotePanel();
    if(st){ st.className="status"; st.textContent="Enter an amount to see a live quote."; }
    return;
  }
  if(vs.over&&vs.max){
    btn.disabled=true;
    if(st){ st.className="status err"; st.textContent= inTok.mint===WSOL_MINT? `Exceeds available balance (max ~${fmt(vs.max.maxUi,6)} SOL after fees)` : `Exceeds available balance (max ~${fmt(vs.max.maxUi,6)} ${inTok.symbol})`; }
    return;
  }
  const quoteMatches=!!(lastQuote&&lastQuoteBase===vs.base);
  if(quoteMatches&&impactExceeded(lastQuote)){
    btn.disabled=true;
    const p=impactPctOf(lastQuote);
    if(st){ st.className="status err"; st.textContent=`Price impact ${fmt(p,4)}% exceeds your max ${fmt(swapSettings.maxImpactPct,4)}%. Swap is blocked — reduce the amount, pick a deeper pool, or raise your max price impact in Swap settings.`; }
    return;
  }
  btn.disabled=!quoteMatches;
  if(!quoteMatches&&st&&(st.textContent.startsWith("Exceeds")||st.textContent.startsWith("Enter an amount"))){
    st.className="status"; st.textContent="Fetching live quote…";
  }
}
async function jupQuoteRaw(inTok,outTok,amountBase,bps,feeBps,signal,fresh){
  const params=new URLSearchParams({inputMint:inTok.mint,outputMint:outTok.mint,amount:amountBase,slippageBps:String(bps),platformFeeBps:String(feeBps),onlyDirectRoutes:String(!!swapSettings.directOnly),restrictIntermediateTokens:String(!!swapSettings.restrictIntermediate),maxAccounts:String(swapSettings.maxAccounts||64)});
  // Quotes go through the same-origin proxy: identical quotes from
  // many simultaneous users coalesce into one upstream Jupiter
  // call (2.5s micro-cache). fresh=1 (execution re-quote) bypasses
  // the micro-cache so signing always sees a live quote.
  if(fresh) params.set("fresh","1");
  const url=`/api/quote?${params.toString()}`;
  const r=await fetch(url, signal?{signal}:undefined);
  if(!r.ok) throw new Error("Quote HTTP "+r.status);
  return r.json();
}
// Spot prices for the pool-fee estimate, fetched in parallel with the
// first quote (independent request) instead of after it.
async function feeSpotPrices(inTok,outTok,signal){
  // Slow links: reuse the prices the tick poll already maintains
  // instead of spending a separate request (~0.4KB + an RTT).
  if(isSlowLink()){
    const pin=priceByMint[inTok.mint], pout=priceByMint[outTok.mint];
    if(pin>0&&pout>0) return {pin,pout};
  }
  try{
    const r=await fetch("https://lite-api.jup.ag/price/v3?ids="+encodeURIComponent(inTok.mint+","+outTok.mint), signal?{signal}:undefined);
    if(r.ok){ const d=await r.json(); return {pin:d?.[inTok.mint]?.usdPrice, pout:d?.[outTok.mint]?.usdPrice}; }
  }catch(e){ if(e&&e.name==="AbortError") throw e; }
  return {pin:null,pout:null};
}
// The tiny-probe pool fee barely moves minute to minute; cache it per
// pair for 30s so repeat quotes skip one whole request on slow links.
const tinyFeeCache=new Map(); // inMint|outMint -> {at, tinyFeeBps}
// Estimate the routed pool fee (bps) for a quote. Jupiter's routePlan does
// not report per-pool fee amounts, and its priceImpactPct already bundles
// pool fees with slippage (verified live 2026-12-18: gross shortfall vs
// spot ≈ impact), so the pool fee is isolated with a tiny probe quote:
// at ~1/1000 of the trade size slippage is negligible, so the tiny
// quote's shortfall vs the spot rate is ≈ the pool fee. The main quote's
// shortfall minus the slippage part (impact − tiny fee) is computed too
// and the larger estimate wins. priceImpactPct is a fraction (0.0051 =
// 0.51%), so bps = value × 10000. Falls back to 30 bps only when spot
// prices cannot be fetched at all.
async function estimatePoolFeeBps(inTok,outTok,amountBase,firstQuote,signal,pricesP){
  const clampPool=v=>Math.min(200,Math.max(0,v));
  const {pin,pout}=await (pricesP||feeSpotPrices(inTok,outTok,signal));
  if(!(pin>0&&pout>0)) return {poolFeeBps:POOL_FEE_FALLBACK_BPS, fallback:true};
  const spotRate=pin/pout; // output UI units per 1 input UI unit
  const inUi=Number(amountBase)/Math.pow(10,inTok.decimals);
  const spotOutBase=inUi*spotRate*Math.pow(10,outTok.decimals);
  const grossOut=Number(firstQuote.outAmount)+Number(firstQuote.platformFee?.amount||0);
  const grossShortfallBps=spotOutBase>0? (spotOutBase-grossOut)/spotOutBase*10000 : 0;
  const impactBps=Math.abs(Number(firstQuote.priceImpactPct)||0)*10000;
  let tinyFeeBps=null;
  const amtNum=Number(amountBase);
  const tinyKey=inTok.mint+"|"+outTok.mint;
  const tinyHit=tinyFeeCache.get(tinyKey);
  if(tinyHit&&Date.now()-tinyHit.at<(isSlowLink()?300000:30000)) tinyFeeBps=tinyHit.tinyFeeBps;
  else if(isSlowLink()){
    // Slow links: skip the tiny probe request entirely; the
    // gross-shortfall estimate below still bounds the pool fee and
    // the final Jupiter quote reports the exact platform fee.
    tinyFeeBps=null;
  }
  else if(isFinite(amtNum)&&amtNum>=100000){
    try{
      const tinyBase=String(Math.max(1000,Math.floor(amtNum/1000)));
      const tq=await jupQuoteRaw(inTok,outTok,tinyBase,50,0,signal);
      const tinyRate=(Number(tq.outAmount)/Math.pow(10,outTok.decimals))/(Number(tinyBase)/Math.pow(10,inTok.decimals));
      if(tinyRate>0){ tinyFeeBps=(spotRate-tinyRate)/spotRate*10000; tinyFeeCache.set(tinyKey,{at:Date.now(),tinyFeeBps}); }
    }catch(e){ if(e&&e.name==="AbortError") throw e; }
  }
  const slippageBpsEst=Math.max(0, impactBps-Math.max(tinyFeeBps??0,0));
  let poolFeeBps=clampPool(grossShortfallBps-slippageBpsEst);
  if(tinyFeeBps!=null) poolFeeBps=clampPool(Math.max(poolFeeBps,tinyFeeBps));
  return {poolFeeBps, grossShortfallBps, impactBps, tinyFeeBps};
}
function feeBreakdown(q){
  const est=q?._feeEst||{poolFeeBps:0};
  const shareBps=Math.round((est.poolFeeBps||0)*POOL_FEE_SHARE_PCT/100);
  const totalBps=Math.min(PLATFORM_FEE_TOTAL_CAP_BPS, PLATFORM_FEE_BPS+shareBps);
  return {poolFeeBps:est.poolFeeBps||0, shareBps, totalBps, fallback:!!est.fallback};
}
// Two-pass quote: quote once at the 0.2% base fee, estimate the routed
// pool fee from that route, then re-quote with base + 10% pool-fee share
// (capped at 0.5% total) and use the second quote everywhere.
async function jupQuote(inTok,outTok,amountBase,bps,signal,fresh){
  const pricesP=feeSpotPrices(inTok,outTok,signal);
  pricesP.catch(()=>{}); // awaited below; avoid unhandled rejection if the quote fails first
  const first=await jupQuoteRaw(inTok,outTok,amountBase,bps,PLATFORM_FEE_BPS,signal,fresh);
  const est=await estimatePoolFeeBps(inTok,outTok,amountBase,first,signal,pricesP);
  const shareBps=Math.round(est.poolFeeBps*POOL_FEE_SHARE_PCT/100);
  const totalBps=Math.min(PLATFORM_FEE_TOTAL_CAP_BPS, PLATFORM_FEE_BPS+shareBps);
  if(totalBps<=PLATFORM_FEE_BPS){ first._feeEst=est; return first; }
  const second=await jupQuoteRaw(inTok,outTok,amountBase,bps,totalBps,signal,fresh);
  second._feeEst=est;
  return second;
}
function feeTextParts(q,outTok){
  const fb=feeBreakdown(q);
  const pfAmt=q.platformFee&&q.platformFee.amount!=null?Number(q.platformFee.amount)/Math.pow(10,outTok.decimals):null;
  const baseAmt=pfAmt!=null? pfAmt*PLATFORM_FEE_BPS/fb.totalBps : null;
  const shareAmt=pfAmt!=null? pfAmt-baseAmt : null;
  return {fb, pfAmt, baseAmt, shareAmt,
    base:`0.2%${baseAmt!=null?` · ≈ ${fmt(baseAmt,6)} ${outTok.symbol}`:""}`,
    share:`10% of pool fee (≈ ${fmt(fb.shareBps/100,4)}%)${shareAmt!=null?` · ≈ ${fmt(shareAmt,6)} ${outTok.symbol}`:""}`,
    total:`${fmt(fb.totalBps/100,4)}%${pfAmt!=null?` · ≈ ${fmt(pfAmt,6)} ${outTok.symbol}`:""}`};
}
let quoteAbort=null;
async function fetchQuote(){
  const seq=++quoteSeq;
  // Cancel any in-flight quote chain: on slow links stale requests
  // otherwise keep consuming bandwidth long after the amount changed.
  if(quoteAbort) quoteAbort.abort();
  quoteAbort=("AbortController" in window)?new AbortController():null;
  const signal=quoteAbort?quoteAbort.signal:undefined;
  const inTok=bySymbol[inSym], outTok=bySymbol[outSym];
  ensureSelectedPrices();
  const base=amountBaseOf();
  if(inTok.symbol===outTok.symbol){
    lastQuote=null; lastQuoteBase=null; clearQuotePanel(); updateSwapValidation();
    $("outUsd").textContent="Pick two different tokens.";
    $("swapStatus").className="status err"; $("swapStatus").textContent="Input and output tokens must differ.";
    $("swapBtn").disabled=true;
    return;
  }
  if(!base){
    lastQuote=null; lastQuoteBase=null; clearQuotePanel(); updateSwapValidation(); return;
  }
  if(lastQuoteBase!==base){ // hide stale details until the quote for this amount lands
    lastQuote=null; lastQuoteBase=null; clearQuotePanel(); updateSwapValidation();
    if(!swapAmountState().over){ $("swapStatus").className="status"; $("swapStatus").textContent="Fetching live quote…"; }
  }
  try{
    const q=await jupQuote(inTok,outTok,base,slippageBps,signal);
    if(seq!==quoteSeq) return; // a newer amount/pair superseded this quote
    lastQuote=q; lastQuoteBase=base; showQuotePanel();
    const outAmt=Number(q.outAmount)/Math.pow(10,outTok.decimals);
    const inAmtNum=Number(base)/Math.pow(10,inTok.decimals);
    lastOutAmt=outAmt;
    const minAmt=Number(q.otherAmountThreshold)/Math.pow(10,outTok.decimals);
    $("outAmount").textContent=fmt(outAmt, outTok.decimals>6?6:outTok.decimals);
    const route=quoteRouteText(q);
    $("routeText").textContent=route;
    $("rateText").textContent=`1 ${inTok.symbol} ≈ ${fmt(outAmt/inAmtNum,6)} ${outTok.symbol}`;
    $("minText").textContent=`${fmt(minAmt,6)} ${outTok.symbol}`;
    const impact=impactPctOf(q);
    $("impactText").textContent=impact!=null? fmt(impact,4)+"%" : "—";
    $("impactText").className=impactClass(impact);
    const ft=feeTextParts(q,outTok);
    $("poolFeeText").textContent=`≈ ${fmt(ft.fb.poolFeeBps/100,4)}% · included in route: ${route}`;
    $("platformFeeText").textContent = ft.base;
    $("poolFeeShareText").textContent = ft.share;
    $("platformFeeTotalText").textContent = ft.total;
    $("quoteTime").textContent=new Date().toLocaleTimeString("en-US");
    const ou=usdOf(outSym,outAmt);
    $("outUsd").textContent = ou!=null ? "≈ "+fmtUsd(ou) : `1 ${inTok.symbol} ≈ ${fmt(outAmt/inAmtNum,6)} ${outTok.symbol}`;
    updateUsdLines();
    applyImpactGuard();
    if(!impactExceeded(q)&&!swapAmountState().over){
      $("swapStatus").className="status";
      $("swapStatus").textContent= pubkey ? "Live quote ready. Press Swap Now to sign in your wallet." : "Live quote ready. Connect your wallet to execute the swap.";
    }
  }catch(e){
    if(seq!==quoteSeq||(e&&e.name==="AbortError")) return;
    lastQuote=null; lastQuoteBase=null; clearQuotePanel(); applyImpactGuard();
    $("outUsd").textContent="Quote failed to load.";
    $("swapStatus").className="status err";
    $("swapStatus").textContent="Failed to fetch quote: "+(e?.message||e)+". Try again in a moment.";
  }
}
function scheduleQuote(){ clearTimeout(quoteTimer); quoteTimer=setTimeout(fetchQuote,350); }
$("inAmount").addEventListener("input",()=>{
  if(quoteAbort) quoteAbort.abort(); // stale chain dies on first keystroke
  updateUsdLines();
  if(!swapAmountState().valid){ lastQuote=null; lastQuoteBase=null; }
  updateSwapValidation();
  scheduleQuote();
});

// Swap "Max" + sell-balance label (validation fix 2026-12-18)
async function refreshInBal(){
  const el=$("inBal"); if(!el) return;
  if(!pubkey){ el.textContent=""; sellMaxState=null; updateSwapValidation(); return; }
  const t=bySymbol[inSym];
  try{
    const s=await computeSellMax();
    if(s&&s.key===sellMaxKey()){ sellMaxState=s; el.textContent=`Balance: ${fmt(s.balanceUi,6)} ${t.symbol}`; }
  }catch(_){ el.textContent=""; }
  updateSwapValidation();
}
$("maxBtn").onclick=async()=>{
  if(!pubkey){ openWalletModal(); return; }
  const t=bySymbol[inSym];
  let s=null;
  try{ s=await computeSellMax(); }catch(_){ toast("Balance failed to load — try again"); return; }
  if(!s){ toast("Balance failed to load — try again"); return; }
  sellMaxState=s;
  $("inBal").textContent=`Balance: ${fmt(s.balanceUi,6)} ${t.symbol}`;
  if(s.maxRawStr==="0"){
    if(t.mint===WSOL_MINT) toast(`Balance too small to swap: ~${fmt(s.reserveUi,6)} SOL must stay for account rent + network fees`);
    else toast(`No ${t.symbol} balance to sell`);
    updateSwapValidation();
    return;
  }
  $("inAmount").value=s.maxStr;
  $("inAmount").dispatchEvent(new Event("input",{bubbles:true}));
};
$("flipBtn").onclick=()=>{
  const prevOutRaw=lastQuote&&lastQuote.outAmount!=null?String(lastQuote.outAmount):null;
  const prevOutDec=bySymbol[outSym]?bySymbol[outSym].decimals:6;
  [inSym,outSym]=[outSym,inSym];
  lastQuote=null; lastQuoteBase=null; clearQuotePanel();
  renderAllTokenBtns(); refreshInBal();
  if(prevOutRaw) $("inAmount").value=rawToUiStr(prevOutRaw, prevOutDec);
  updateSwapValidation();
  fetchQuote();
};
setInterval(()=>{ if(!$("panelSwap").classList.contains("hidden")&&document.visibilityState==="visible"&&amountBaseOf()) fetchQuote(); },15000);
safeInit("first quote", fetchQuote);
// Warm the signing library in idle time (cached after first load) so Swap feels instant.
if("requestIdleCallback" in window) requestIdleCallback(()=>{ ensureWeb3().catch(()=>{}); }, {timeout:8000});
else setTimeout(()=>{ ensureWeb3().catch(()=>{}); }, 4000);

// Swap execution — pre-sign confirmation sheet first
let pendingConfirm = null; // {quote, inTok, outTok, base, shownOut, slippageBps}
function quoteRouteText(q){ const n=(q.routePlan||[]).length; return n?`Best route · ${n} hop${n>1?"s":""}`:"Best route"; }
function openConfirm(){
  const q = lastQuote; if(!q) return;
  const inTok=bySymbol[inSym], outTok=bySymbol[outSym];
  const base=toBaseUnits($("inAmount").value, inTok.decimals);
  const inAmt=Number(base)/Math.pow(10,inTok.decimals);
  const outAmt=Number(q.outAmount)/Math.pow(10,outTok.decimals);
  const minAmt=Number(q.otherAmountThreshold)/Math.pow(10,outTok.decimals);
  const impact=impactPctOf(q);
  pendingConfirm = {quote:q, inTok, outTok, base, shownOut:outAmt, slippageBps};
  $("cfSell").textContent = `${fmt(inAmt,6)} ${inTok.symbol}`;
  $("cfReceive").textContent = `≈ ${fmt(outAmt,6)} ${outTok.symbol}`;
  $("cfMin").textContent = `${fmt(minAmt,6)} ${outTok.symbol}`;
  $("cfRoute").textContent = quoteRouteText(q);
  const cfFt=feeTextParts(q,outTok);
  $("cfPlatformFee").textContent = `${cfFt.base} (included above)`;
  $("cfPoolFeeShare").textContent = `${cfFt.share} (included above)`;
  $("cfPlatformFeeTotal").textContent = `${cfFt.total} (included above)`;
  // One-time fee-account setup disclosure: if the fee wallet has no token
  // account for this output mint yet, this swap creates it (~0.002 SOL rent).
  const fsRow = $("cfFeeSetupRow");
  fsRow.classList.add("hidden");
  pendingConfirm.feeSetupNeeded = null;
  feeAccountFor(outTok.mint).then(f=>{
    if(pendingConfirm && pendingConfirm.quote===q){
      pendingConfirm.feeSetupNeeded = !f.exists;
      if(!f.exists){ $("cfFeeSetup").textContent = `~${fmt(SOL_RESERVE_ATA_LAMPORTS/1e9,6)} SOL rent (refundable, one-time)`; fsRow.classList.remove("hidden"); }
    }
  }).catch(()=>{});
  $("cfImpact").textContent = impact!=null? fmt(impact,4)+"%" : "—";
  $("cfImpact").className = impactClass(impact);
  $("cfMaxImpact").textContent = fmt(swapSettings.maxImpactPct,4)+"%";
  const exceeded = impactExceeded(q);
  $("confirmSignBtn").disabled = exceeded;
  $("cfImpactWarn").classList.toggle("hidden", !exceeded);
  if(exceeded) $("cfImpactWarn").textContent = `Price impact ${fmt(impact,4)}% exceeds your max ${fmt(swapSettings.maxImpactPct,4)}%. Confirm is blocked — reduce the amount or raise your max price impact in Swap settings.`;
  const mintSensitive = outTok.custom || outTok.verified===false;
  $("cfMint").textContent = mintSensitive ? outTok.mint : short(outTok.mint);
  $("cfMint").title = outTok.mint;
  $("cfMint").classList.toggle("cfmint-full", !!mintSensitive);
  const mw=$("cfMintWarn");
  if(mw){ mw.classList.toggle("hidden", !mintSensitive); if(mintSensitive) mw.textContent = "Unverified/custom token — check the full mint address above matches the token you intend to receive before signing."; }
  $("confirmScrim").classList.remove("hidden");
}
function closeConfirm(){ $("confirmScrim").classList.add("hidden"); pendingConfirm=null; }
$("confirmClose").onclick=closeConfirm;
$("confirmCancelBtn").onclick=closeConfirm;
$("confirmScrim").addEventListener("click",e=>{ if(e.target===$("confirmScrim")) closeConfirm(); });
document.addEventListener("keydown",e=>{ if(e.key==="Escape") closeConfirm(); });

$("swapBtn").onclick=async()=>{
  const st=$("swapStatus");
  const vs=swapAmountState();
  if(!vs.valid){ st.className="status err"; st.textContent="Enter an amount."; return; }
  if(vs.over&&vs.max){
    const inTok=bySymbol[inSym];
    st.className="status err";
    st.textContent= inTok.mint===WSOL_MINT? `Exceeds available balance (max ~${fmt(vs.max.maxUi,6)} SOL after fees)` : `Exceeds available balance (max ~${fmt(vs.max.maxUi,6)} ${inTok.symbol})`;
    return;
  }
  if(!await ensureWalletConnected()){
    st.className="status err"; st.textContent="Connect your wallet first to execute the swap — approve the connection in your wallet, then press Swap Now again. The quote above stays live without a wallet.";
    return;
  }
  if(!lastQuote){ st.className="status err"; st.textContent="Quote not ready yet. Wait for the live quote, then try again."; return; }
  openConfirm();
};

$("confirmSignBtn").onclick=async()=>{
  const st= tradeExec? $("tradeStatus") : $("swapStatus");
  const pc = pendingConfirm;
  if(!pc){ closeConfirm(); return; }
  closeConfirm();
  signingInProgress=true; applyImpactGuard();
  try{
    // Fresh quote at confirm time; abort if output fell beyond the chosen slippage vs the shown quote
    st.className="status"; st.textContent="Re-checking the live price before signing…";
    const fresh = await jupQuote(pc.inTok, pc.outTok, pc.base, pc.slippageBps, undefined, true);
    if(impactExceeded(fresh)){
      lastQuote = fresh; fetchQuote();
      st.className="status err";
      st.textContent=`Price impact on the fresh quote is ${fmt(impactPctOf(fresh),4)}%, above your max ${fmt(swapSettings.maxImpactPct,4)}%. Swap cancelled — nothing was signed. Reduce the amount or raise your max price impact.`;
      return;
    }
    const freshOut = Number(fresh.outAmount)/Math.pow(10,pc.outTok.decimals);
    const floor = pc.shownOut * (1 - pc.slippageBps/10000);
    if(!(freshOut >= floor)){
      lastQuote = fresh; lastOutAmt = freshOut; fetchQuote();
      st.className="status err";
      st.textContent=`Price moved: you would now receive ≈ ${fmt(freshOut,6)} ${pc.outTok.symbol}, below the ${fmt(pc.shownOut,6)} ${pc.outTok.symbol} shown (beyond your ${(pc.slippageBps/100).toFixed(2)}% slippage). Swap cancelled — nothing was signed. Review the new quote and try again.`;
      return;
    }
    st.textContent="Preparing the swap transaction…";
    if(!W3) st.textContent="Loading signing tools…";
    const built=await buildSwapTx(fresh, pc.outTok.mint);
    const tx=built.tx;
    if(built.feeSetupNeeded) st.textContent="This swap also creates the platform fee account for "+pc.outTok.symbol+` (~${fmt(SOL_RESERVE_ATA_LAMPORTS/1e9,6)} SOL one-time rent). Waiting for signature…`;
    st.textContent=`Waiting for signature in ${activeWallet?.name||"your wallet"}… review the transaction details before approving.`;
    const signedBytes=await signSwapTransaction(tx);
    st.textContent="Sending transaction to mainnet…";
    const sig=await connection.sendRawTransaction(signedBytes,{skipPreflight:false,maxRetries:3});
    st.innerHTML=`Transaction sent. Waiting for confirmation…<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    await confirmSig(connection, sig);
    st.className="status ok";
    st.innerHTML=`✅ Swap confirmed on mainnet.<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    refreshActivityAfterTx(sig);
    if(pubkey) userAtaCache.delete(pubkey.toBase58()+"|"+pc.outTok.mint); // output ATA may have just been created
    refreshBalance(); refreshInBal(); fetchQuote();
    if(tradeExec){ refreshTradeAfterExec(); }
  }catch(e){
    st.className="status err";
    if(e&&e.unconfirmed&&e.signature){
      st.innerHTML=`Swap sent but not confirmed yet — it may still land. Do not resend yet.<br><a href="https://solscan.io/tx/${e.signature}" target="_blank" rel="noopener">View transaction ↗</a>`;
      refreshActivityAfterTx(e.signature);
    }else{
      st.textContent="Swap failed/cancelled: "+(e?.message||e)+". No funds move if the transaction was not sent; check the transaction explorer if you already approved in your wallet.";
    }
  }finally{ signingInProgress=false; applyImpactGuard(); tradeExec=false; }
};

// Liquidity — direct on-chain pools, fully non-custodial: tokens go into the pool
// contract (Orca Whirlpool or Raydium CPMM) and the LP position lands in the user's
// wallet. This site never holds funds or keys. Venue SDK bundles lazy-load only when
// their flow is first used (Raydium ~865 KB, Orca ~1.8 MB), so Swap startup stays
// instant. Orca pool creation costs rent only (≈0.015 SOL) vs Raydium CPMM ≈0.19 SOL.
const RAY_API="https://api-v3.raydium.io";
const CPMM_PROGRAM_ID="CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const ORCA_PROGRAM_ID="whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const ORCA_CONFIG="2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ";
const ORCA_SPACINGS=[1,2,4,8,16,64,96,128,256,32896];
const ORCA_FEE_PCT={1:0.01,2:0.02,4:0.04,8:0.08,16:0.16,64:0.30,96:0.65,128:1,256:2,32896:1};
const CPMM_CREATE_SOL=0.19; // 0.15 protocol fee + ~0.04 rent
const WSOL_MINT="So11111111111111111111111111111111111111112";
const TOKEN_PROGRAM_ID_STR="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM_ID_STR="TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const NET_FEE_SOL=0.000005; // typical Solana network fee per transaction (display estimate)
const ATA_PROGRAM_ID="ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
let liqQuote=null, liqBAmountNum=null, liqTimer=null;
let liqPriceBperA=null, liqPriceKey=""; // current B-per-A ratio for Max pairing
let liqPool=null; // best existing pool for the pair ({venue:"cpmm"|"orca",...}) or null
let liqPoolKey="";
let liqPoolKnown=false; // false until a pool lookup succeeds (never guess "create" on a failed lookup)
let liqSegment="pools";
let liqSlippageBps=100;
let liqFeeRate=2500; // CPMM create-pool fee tier (tradeFeeRate, 2500 = 0.25%)
let liqVenue="orca"; // create-pool venue: "orca" (cheapest, default) | "cpmm"
let liqOrcaSpacing=64; // Orca create-pool fee tier by tick spacing (64 = 0.30%)
let liqBusy=false;
let liqSeq=0;
let liqBManualDirty=false;
let RL=null, rlPromise=null, raydiumInst=null;
let OL=null, olPromise=null, orcaCtx=null, orcaClient=null, orcaCtxOwner="";
let orcaRentCache=null;
let LW3=null, lconn=null; // liquidity uses the shared web3.js vendor instance
let lpLoadedAt=0;
let orcaPositions=[];

function ensureRaydiumLibs(){
  if(RL) return Promise.resolve(RL);
  if(!rlPromise){
    rlPromise=import("./vendor/raydium-libs-0.2.88.mjs").then(m=>{ RL=m; return m; }).catch(e=>{ rlPromise=null; throw e; });
  }
  return rlPromise;
}
async function ensureRaydium(){
  const m=await ensureRaydiumLibs();
  if(!LW3){
    LW3=await import("./vendor/solana-web3-1.95.3.mjs");
    lconn=new LW3.Connection(rpcProxyUrl(), {commitment:"confirmed", wsEndpoint: rpcWsUrl(), fetch: miawswapRpcFetch});
  }
  if(!raydiumInst){
    raydiumInst=await m.Raydium.load({connection:lconn, cluster:"mainnet", owner: pubkey?new LW3.PublicKey(pubkey.toBase58()):undefined, disableLoadToken:true, disableFeatureCheck:true});
  }else if(pubkey){
    try{ raydiumInst.setOwner(new LW3.PublicKey(pubkey.toBase58())); }catch(_){}
  }
  return raydiumInst;
}
function pkCmp(x,y){
  const a=x.toBuffer(), b=y.toBuffer();
  for(let i=0;i<32;i++){ if(a[i]!==b[i]) return a[i]<b[i]?-1:1; }
  return 0;
}
function ensureOrcaLibs(){
  if(OL) return Promise.resolve(OL);
  if(!olPromise){
    olPromise=import("./vendor/orca-libs-0.22.0.mjs").then(m=>{ OL=m; return m; }).catch(e=>{ olPromise=null; throw e; });
  }
  return olPromise;
}
async function ensureOrca(){
  const m=await ensureOrcaLibs();
  if(!LW3){
    LW3=await import("./vendor/solana-web3-1.95.3.mjs");
    lconn=new LW3.Connection(rpcProxyUrl(), {commitment:"confirmed", wsEndpoint: rpcWsUrl(), fetch: miawswapRpcFetch});
  }
  const ownerStr=pubkey.toBase58();
  if(!orcaCtx || orcaCtxOwner!==ownerStr){
    const ownerPk=new LW3.PublicKey(ownerStr);
    // Dummy wallet: the SDK only builds instructions; signing stays in the user's wallet.
    const wallet={publicKey:ownerPk, signTransaction:async tx=>tx, signAllTransactions:async txs=>txs};
    orcaCtx=m.WhirlpoolContext.from(lconn, wallet, undefined, undefined, {userDefaultBuildOptions:{maxSupportedTransactionVersion:"legacy"}});
    orcaClient=m.buildWhirlpoolClient(orcaCtx);
    orcaCtxOwner=ownerStr;
  }
  return m;
}
// ---- Extra bundle loader (2026-12-18 slow-link split) ----
// The liquidity/chart/deploy/trade code lives in app-extra.min.js,
// loaded after the swap core is interactive so first visits on
// 2-5 KB/s links reach a usable swap form in seconds instead of
// waiting for the full bundle. Stubs below are replaced by the real
// definitions when the extra script executes (classic-script function
// redeclaration); each stub loads the bundle, then re-dispatches.
let extraLoaded=false, extraPromise=null;
function ensureExtra(){
  if(extraLoaded) return Promise.resolve();
  if(extraPromise) return extraPromise;
  extraPromise=new Promise((resolve,reject)=>{
    const s=document.createElement("script");
    s.src="./app-extra.min.js"; s.async=true;
    s.onload=()=>{ extraLoaded=true; resolve(); };
    s.onerror=()=>{ extraPromise=null; reject(new Error("extra bundle failed to load")); };
    document.head.appendChild(s);
  });
  return extraPromise;
}
function initTrade(){ ensureExtra().then(()=>initTrade()).catch(()=>{}); }
function setLiqSegment(seg){ ensureExtra().then(()=>setLiqSegment(seg)).catch(()=>{}); }
function fetchLiq(){ ensureExtra().then(()=>fetchLiq()).catch(()=>{}); }
function openTrade(sym,opts){ ensureExtra().then(()=>openTrade(sym,opts)).catch(()=>{}); }
function refreshActivityAfterTx(sig){ ensureExtra().then(()=>refreshActivityAfterTx(sig)).catch(()=>{}); }
function refreshLiqMax(force){ return ensureExtra().then(()=>refreshLiqMax(force)); }
function refreshTradeAfterExec(){ ensureExtra().then(()=>refreshTradeAfterExec()).catch(()=>{}); }
function kickLiveAnim(){}
function pollLivePrice(){}
// Offline / very-slow indicator: cached shell + last data stay usable;
// live updates resume automatically on reconnect.
function setNetOffline(off){
  const el=$("netPill");
  if(el) el.classList.toggle("hidden",!off);
  document.body.classList.toggle("net-offline",!!off);
}
window.addEventListener("offline",()=>setNetOffline(true));
window.addEventListener("online",()=>{
  setNetOffline(false);
  ensureExtra().catch(()=>{});
  if(typeof liveChart!=="undefined"&&liveChart.key){ pollLivePrice(); kickLiveAnim(); }
  fetchQuote();
});
if(navigator.onLine===false) setNetOffline(true);
// Core is interactive: hide the boot progress bar and stream the
// extra bundle in during idle time (tab taps also trigger it).
safeInit("boot bar", ()=>{ const b=$("bootBar"); if(b) b.remove(); const m=$("bootMsg"); if(m) m.remove(); });
safeInit("extra preload", ()=>{
  // Slow links: don't spend the pipe on the extra bundle during idle;
  // it loads on the first Trade/Liquidity/Deploy tab tap instead, so
  // the swap form owns the connection from first paint.
  if(isSlowLink()) return;
  const load=()=>ensureExtra().catch(()=>{});
  if("requestIdleCallback" in window) requestIdleCallback(load,{timeout:3000});
  else setTimeout(load,1200);
});
// Shared state/helpers used by the swap core (moved above the split):
function tokenByMint(mintStr){
  const t=TOKENS.find(x=>x.mint===mintStr);
  if(t) return t;
  return {symbol: mintStr===WSOL_MINT? "SOL" : short(mintStr), mint:mintStr, decimals:mintDecimalsCache[mintStr]??6};
}
// Your coins — pasted/custom tokens pinned at the top of the token picker
function yourCoins(){ return TOKENS.filter(t=>t.custom&&t.pinned!==false); }
function setCoinPinned(mint, pinned){
  const list=loadCustomTokens();
  list.forEach(t=>{ if(t.mint===mint) t.pinned=pinned; });
  saveCustomTokens(list);
  const tok=TOKENS.find(t=>t.mint===mint); if(tok) tok.pinned=pinned;
}
function removeYourCoin(mint){
  setCoinPinned(mint,false);
  if(!$("pickerScrim").classList.contains("hidden")) renderPicker($("pickerSearch").value);
  toast("Removed from Your coins");
}
function enforcePinnedCap(){
  const list=loadCustomTokens();
  const pinned=list.filter(t=>t.pinned!==false);
  if(pinned.length<=20) return;
  const overflow=new Set(pinned.slice(20).map(t=>t.mint));
  list.forEach(t=>{ if(overflow.has(t.mint)) t.pinned=false; });
  saveCustomTokens(list);
  TOKENS.forEach(t=>{ if(overflow.has(t.mint)) t.pinned=false; });
}
async function fetchPriceBatch(tokens){
  const uniq=[]; const seen=new Set();
  (tokens||[]).forEach(t=>{ if(t&&t.mint&&!seen.has(t.mint)){ seen.add(t.mint); uniq.push(t); } });
  const out={};
  for(let i=0;i<uniq.length;i+=50){
    const chunk=uniq.slice(i,i+50);
    const ids=chunk.map(t=>t.mint).join(",");
    const r=await fetch("https://lite-api.jup.ag/price/v3?ids="+encodeURIComponent(ids));
    if(!r.ok) throw new Error("HTTP "+r.status);
    const data=await r.json();
    chunk.forEach(t=>{
      const m=data?.[t.mint];
      if(m&&m.usdPrice!=null){
        priceByMint[t.mint]=m.usdPrice;
        out[t.mint]={usdPrice:m.usdPrice, priceChange24h:m.priceChange24h, liquidity:m.liquidity, stats24h:{priceChange:m.priceChange24h}};
        marketData[t.mint]=out[t.mint];
      }
      priceAttemptAt.set(t.mint, Date.now());
    });
  }
  return out;
}
async function ensurePrices(symbols){
  const now=Date.now();
  const wanted=(symbols||[]).map(sym=>bySymbol[sym]).filter(t=>t&&priceByMint[t.mint]==null&&now-(priceAttemptAt.get(t.mint)||0)>60000);
  if(!wanted.length) return;
  try{ await fetchPriceBatch(wanted); updateUsdLines(); }catch(_){}
}
function ensureSelectedPrices(){ ensurePrices([inSym,outSym,liqASym,liqBSym]); }
let tradeBaseSym="SOL", tradeQuoteSym="USDC";
let tradeSide="buy", tradeType="market", tradeTf="1D";
let tradeInited=false, tradeExec=false, tradeSeq=0, tradeQuoteSeq=0;
let tradeQuoteData=null, tradePoolInfo=null, tradeLastPrice=null;
let tradeBalances={}; // mint -> ui amount (connected wallet)
let tradeSolBal=null;
let tradePrefill=null; // {side, solAmt?, pct?} applied after balances load
const mintDecimalsCache={};
// === EXTRA BUNDLE SPLIT === (build-bundles.mjs splits app.js here;
// everything below ships in app-extra.min.js, loaded lazily)
// --- Lightweight base58 + PDA derivation (no web3.js needed for pool lookup) ---
const B58_ALPH="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58decode(s){
  let n=0n;
  for(const c of s){ const i=B58_ALPH.indexOf(c); if(i<0) throw new Error("bad base58"); n=n*58n+BigInt(i); }
  let hex=n.toString(16); if(hex.length%2) hex="0"+hex;
  const bytes=hex==="00"?new Uint8Array(0):Uint8Array.from(hex.match(/../g).map(h=>parseInt(h,16)));
  let zeros=0; while(zeros<s.length&&s[zeros]==="1") zeros++;
  const out=new Uint8Array(zeros+bytes.length); out.set(bytes,zeros); return out;
}
function b58encode(bytes){
  let n=0n; for(const b of bytes) n=(n<<8n)|BigInt(b);
  let s=""; while(n>0n){ s=B58_ALPH[Number(n%58n)]+s; n/=58n; }
  let zeros=0; while(zeros<bytes.length&&bytes[zeros]===0) zeros++;
  return "1".repeat(zeros)+s;
}
function powmod(a,e,p){ let r=1n; a%=p; while(e>0n){ if(e&1n) r=(r*a)%p; a=(a*a)%p; e>>=1n; } return r; }
function edOnCurve(bytes){
  const p=(1n<<255n)-19n;
  const d=37095705934669439343138083508754565189542113879843219016388785533085940283555n;
  let y=0n; for(let i=31;i>=0;i--) y=(y<<8n)|BigInt(bytes[i]); y&=(1n<<255n)-1n;
  if(y>=p) return false;
  const y2=(y*y)%p; const u=(y2-1n+p)%p; const v=(d*y2+1n)%p;
  if(u===0n) return true;
  if(v===0n) return false;
  return powmod((u*v)%p,(p-1n)/2n,p)===1n;
}
async function findPdaStr(seeds, programId){
  const pid=b58decode(programId); const marker=new TextEncoder().encode("ProgramDerivedAddress");
  for(let bump=255;bump>=0;bump--){
    const parts=[...seeds, new Uint8Array([bump]), pid, marker];
    const total=parts.reduce((s,x)=>s+x.length,0); const buf=new Uint8Array(total); let o=0;
    for(const x of parts){ buf.set(x,o); o+=x.length; }
    const h=new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    if(!edOnCurve(h)) return b58encode(h);
  }
  throw new Error("PDA derivation failed");
}
function u16le(d,o){ return d[o]|(d[o+1]<<8); }
function i32le(d,o){ return d[o]|(d[o+1]<<8)|(d[o+2]<<16)|(d[o+3]<<24); }
function u64le(d,o){ let v=0n; for(let i=7;i>=0;i--) v=(v<<8n)|BigInt(d[o+i]); return v; }
function u128le(d,o){ return u64le(d,o)|(u64le(d,o+8)<<64n); }
function b64ToBytes(b64){ const bin=atob(b64); const out=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i); return out; }
function whirlpoolPriceBperA(sqrtPriceX64, decA, decB){
  const hi=Number(sqrtPriceX64>>64n), lo=Number(sqrtPriceX64&((1n<<64n)-1n))/18446744073709551616;
  const sp=hi+lo;
  return sp*sp*Math.pow(10, decA-decB);
}
async function lookupOrcaPool(a,b){
  // Mint order in a whirlpool is byte order (mintA < mintB).
  const bytesA=b58decode(a.mint), bytesB=b58decode(b.mint);
  let cmp=0; for(let i=0;i<32;i++){ if(bytesA[i]!==bytesB[i]){ cmp=bytesA[i]<bytesB[i]?-1:1; break; } }
  const mintA=cmp<0?a:b, mintB=cmp<0?b:a;
  const enc=s=>new TextEncoder().encode(s);
  const pdas=[];
  for(const spacing of ORCA_SPACINGS){
    const seed=new Uint8Array(2); seed[0]=spacing&0xff; seed[1]=(spacing>>8)&0xff;
    pdas.push(await findPdaStr([enc("whirlpool"), b58decode(ORCA_CONFIG), b58decode(mintA.mint), b58decode(mintB.mint), seed], ORCA_PROGRAM_ID));
  }
  const infos=await rpcCall("getMultipleAccounts",[pdas,{encoding:"base64"}]);
  const found=[];
  (infos?.value||[]).forEach((info,i)=>{
    if(!info||info.owner!==ORCA_PROGRAM_ID||!info.data) return;
    const d=b64ToBytes(info.data[0]);
    if(d.length<653) return;
    found.push({
      venue:"orca", id:pdas[i],
      tickSpacing:u16le(d,41), feeRate:u16le(d,45)/1000000,
      liquidity:u128le(d,49), sqrtPrice:u128le(d,65), tickCurrentIndex:i32le(d,81),
      mintA:{address:b58encode(d.slice(101,133)), decimals:mintA.decimals},
      vaultA:b58encode(d.slice(133,165)),
      mintB:{address:b58encode(d.slice(181,213)), decimals:mintB.decimals},
      vaultB:b58encode(d.slice(213,245)),
    });
  });
  if(!found.length) return null;
  // TVL from vault balances × live USD prices (chunked: some RPCs cap accounts per call)
  const vaults=[]; found.forEach(p=>{ vaults.push(p.vaultA,p.vaultB); });
  const vValues=[];
  for(let i=0;i<vaults.length;i+=10){
    const part=await rpcCall("getMultipleAccounts",[vaults.slice(i,i+10),{encoding:"base64"}]);
    vValues.push(...(part?.value||[]));
  }
  const vInfos={value:vValues};
  try{ await fetchPriceBatch([a,b]); }catch(_){}
  const priceA=priceByMint[a.mint], priceB=priceByMint[b.mint];
  found.forEach((p,i)=>{
    const va=vInfos?.value?.[i*2], vb=vInfos?.value?.[i*2+1];
    p.mintAmountA=va? Number(u64le(b64ToBytes(va.data[0]),64))/Math.pow(10,mintA.decimals) : 0;
    p.mintAmountB=vb? Number(u64le(b64ToBytes(vb.data[0]),64))/Math.pow(10,mintB.decimals) : 0;
    const pa=mintA.mint===a.mint?priceA:priceB, pb=mintA.mint===a.mint?priceB:priceA;
    p.tvl=(pa!=null&&pb!=null)? p.mintAmountA*pa+p.mintAmountB*pb : null;
  });
  found.sort((x,y)=>((y.tvl??-1)-(x.tvl??-1)) || (y.liquidity>x.liquidity?1:-1));
  return found[0];
}
async function orcaRentCosts(){
  if(orcaRentCache) return orcaRentCache;
  const [r653,r165,r82]=await Promise.all([653,165,82].map(n=>rpcCall("getMinimumBalanceForRentExemption",[n])));
  const rate=(r653-r82)/(653-82); // lamports per byte (current rent schedule)
  const scale=rate/2575; // measured constants below were taken at 2,575 lamports/byte
  const c={
    pool:r653, vault:r165, ata:r165, mint:r82,
    tick:Math.round(1920960*scale), // dynamic tick array init (measured on mainnet)
    position:Math.round(3953280*scale), // position account incl. tick-expansion deposit (refundable on close)
    rate,
  };
  c.createTotal=c.pool+2*c.vault+3*c.tick+c.position+c.mint+c.ata+10000; // + 2 network fees
  c.depositBase=c.position+c.mint+c.ata+5000;
  orcaRentCache=c;
  return c;
}
function solStr(lamports){ return fmt(lamports/1e9,6)+" SOL"; }
async function lookupCpmmPool(a,b){
  const url=`${RAY_API}/pools/info/mint?mint1=${a.mint}&mint2=${b.mint}&poolType=standard&poolSortField=default&sortType=desc&pageSize=100&page=1`;
  const r=await fetch(url);
  if(!r.ok) throw new Error("Pool API HTTP "+r.status);
  const j=await r.json();
  const list=(j?.data?.data||[]).filter(p=>p.programId===CPMM_PROGRAM_ID);
  list.sort((x,y)=>(y.tvl||0)-(x.tvl||0));
  return list[0]||null;
}
function liqStatusMsg(text, cls="status"){
  const st=$("liqStatus"); st.className=cls; st.innerHTML=text;
}
async function fetchLiq(){
  const a=bySymbol[liqASym], b=bySymbol[liqBSym];
  ensureSelectedPrices();
  const base=toBaseUnits($("liqAmountA").value,a.decimals);
  if(a.symbol===b.symbol){ $("liqAmountB").textContent="—"; $("liqRatio").textContent="Pick two different tokens."; liqBAmountNum=null; return; }
  if(!base){ $("liqAmountB").textContent="—"; $("liqRatio").textContent="Enter a valid Token A amount."; liqBAmountNum=null; return; }
  const aAmt=Number(base)/Math.pow(10,a.decimals);
  // Pool lookup (light API call; the SDK loads only when you add/create/withdraw)
  const pairKey=a.mint+"|"+b.mint;
  if(liqPoolKey && pairKey!==liqPoolKey) liqBManualDirty=false;
  const seq=++liqSeq;
  try{
    const [cpmmRes, orcaRes]=await Promise.allSettled([lookupCpmmPool(a,b), lookupOrcaPool(a,b)]);
    if(seq!==liqSeq) return; // a newer pair/amount superseded this lookup
    const cpmmPool=cpmmRes.status==="fulfilled"? cpmmRes.value : undefined;
    const orcaPool=orcaRes.status==="fulfilled"? orcaRes.value : undefined;
    if(cpmmPool) cpmmPool.venue="cpmm";
    const candidates=[cpmmPool, orcaPool].filter(Boolean);
    candidates.sort((x,y)=>((y.tvl??-1)-(x.tvl??-1)));
    liqPool=candidates[0]||null;
    liqPoolKey=pairKey;
    // "No pool" is only trusted when both lookups succeeded; a found pool is usable
    // even if the other venue's lookup failed.
    liqPoolKnown = !!liqPool || (cpmmRes.status==="fulfilled" && orcaRes.status==="fulfilled");
    if(!liqPoolKnown) $("liqPoolState").textContent="Pool lookup failed — will retry";
  }catch(e){
    liqPool=null; liqPoolKey=pairKey; liqPoolKnown=false;
    $("liqPoolState").textContent="Pool lookup failed — will retry";
  }
  try{
    let bAmt=null, ratioNote="";
    if(liqPool){
      const p=liqPool;
      const isOrca=p.venue==="orca";
      const aIsMintA = p.mintA.address===a.mint;
      const resA = aIsMintA? Number(p.mintAmountA) : Number(p.mintAmountB);
      const resB = aIsMintA? Number(p.mintAmountB) : Number(p.mintAmountA);
      let priceBperA=null; // ui B per ui A (user orientation)
      if(isOrca){
        const raw=whirlpoolPriceBperA(p.sqrtPrice, p.mintA.decimals, p.mintB.decimals); // mintB per mintA
        priceBperA = aIsMintA? raw : (raw>0? 1/raw : null);
        if(priceBperA>0) bAmt=aAmt*priceBperA;
      }else if(resA>0){ priceBperA=resB/resA; bAmt=aAmt*priceBperA; }
      $("liqPoolVenueLabel").textContent=isOrca? "Best pool · Cheapest" : "Best pool · Standard";
      $("liqPoolState").textContent=`Found · ${short(p.id)}`;
      $("liqPoolState").title=p.id;
      $("liqPoolTvl").textContent=p.tvl!=null? fmtUsd(p.tvl) : "—";
      $("liqPoolFee").textContent=p.feeRate!=null? fmt(p.feeRate*100,4)+"%" : "—";
      $("liqPoolPrice").textContent=priceBperA>0? `1 ${a.symbol} ≈ ${fmt(priceBperA,6)} ${b.symbol}` : "—";
      liqPriceBperA=priceBperA>0?priceBperA:null; liqPriceKey=pairKey;
      $("liqVenueWrap").classList.add("hidden");
      $("liqFeeTierWrap").classList.add("hidden");
      $("liqBManualWrap").classList.add("hidden");
      $("liqCreateFeeRow").classList.add("hidden");
      $("liqSaveRow").classList.add("hidden");
      $("liqDirectBtn").textContent="Add Liquidity";
      ratioNote=isOrca? "pool price" : "pool ratio";
      if(isOrca){
        $("liqLp").textContent="Full-range position (NFT in your wallet)";
        const depUsd=usdOf(a.symbol,aAmt);
        $("liqShare").textContent=(depUsd!=null&&p.tvl>0)? `≈ ${fmt(depUsd*2/(p.tvl+depUsd*2)*100,4)}%` : "Proportional to your deposit";
      }else{
        // LP + share estimates from pool reserves
        const lpSupply=Number(p.lpAmount);
        if(bAmt!=null && isFinite(lpSupply) && lpSupply>0 && resA>0){
          const lpEst=aAmt*lpSupply/resA;
          $("liqLp").textContent=`≈ ${fmt(lpEst,6)} LP`;
          $("liqShare").textContent=`≈ ${fmt(lpEst/(lpSupply+lpEst)*100,4)}%`;
        }else{
          $("liqLp").textContent="Calculated by the pool at execution";
          $("liqShare").textContent="Proportional to your deposit";
        }
      }
    }else{
      $("liqPoolVenueLabel").textContent="Best pool";
       $("liqPoolState").textContent="No pool yet for this pair";
      $("liqPoolTvl").textContent="—";
      $("liqPoolFee").textContent=(liqVenue==="orca"? fmt(ORCA_FEE_PCT[liqOrcaSpacing],4) : fmt(liqFeeRate/10000,4))+"% (new pool)";
      $("liqPoolPrice").textContent="Set by your first deposit";
      $("liqVenueWrap").classList.remove("hidden");
      $("liqFeeTierWrap").classList.remove("hidden");
      $("liqFeeChipsCpmm").classList.toggle("hidden", liqVenue!=="cpmm");
      $("liqFeeChipsOrca").classList.toggle("hidden", liqVenue!=="orca");
      $("liqBManualWrap").classList.remove("hidden");
      $("liqCreateFeeRow").classList.remove("hidden");
      $("liqDirectBtn").textContent="Create Pool + Add Liquidity";
      // Live Orca rent costs for the comparison (falls back to the static ≈0.015 SOL)
      orcaRentCosts().then(c=>{
        if(liqPool) return;
        const total=c.createTotal/1e9, save=CPMM_CREATE_SOL-total;
        $("venueOrcaCost").textContent=`Create + first deposit ≈ ${fmt(total,4)} SOL (rent only, no protocol fee)`;
        $("venueOrcaSave").textContent=`Save ≈ ${fmt(save,4)} SOL vs standard pool`;
        if(liqVenue==="orca"){
          $("liqCreateFeeVal").textContent=`≈ ${fmt(total,4)} SOL (rent only)`;
          $("liqSaveVal").textContent=`≈ ${fmt(save,4)} SOL`;
        }
      }).catch(()=>{});
      if(liqVenue==="orca"){
        $("liqCreateFeeVal").textContent="≈ 0.015 SOL (rent only)";
        $("liqSaveRow").classList.remove("hidden");
        $("liqSaveVal").textContent="≈ 0.176 SOL";
      }else{
        $("liqCreateFeeVal").textContent="0.15 SOL fee + ~0.04 SOL rent (standard pool)";
        $("liqSaveRow").classList.add("hidden");
      }
      ratioNote="initial pool price";
      let jupB=null;
      try{
        const q=await jupQuoteRaw(a,b,base,50,0);
        liqQuote=q;
        jupB=Number(q.outAmount)/Math.pow(10,b.decimals);
      }catch(_){ liqQuote=null; }
      const manualRaw=toBaseUnits($("liqAmountBInput").value, b.decimals);
      if(manualRaw && liqBManualDirty){
        bAmt=Number(manualRaw)/Math.pow(10,b.decimals);
        ratioNote="your initial price";
      }else if(jupB!=null){
        bAmt=jupB;
        if(document.activeElement!==$("liqAmountBInput")) $("liqAmountBInput").value=String(jupB);
        ratioNote="live market price (initial pool price)";
      }else if(manualRaw){
        bAmt=Number(manualRaw)/Math.pow(10,b.decimals);
        ratioNote="your initial price";
      }
      if(bAmt==null){
        liqBAmountNum=null; liqPriceBperA=null; liqPriceKey=pairKey;
        $("liqAmountB").textContent="—";
        $("liqRatio").textContent="No market price yet — enter the Token B amount to set the initial price.";
        $("liqShare").textContent="100% (first liquidity provider)";
        $("liqLp").textContent="—";
        updateUsdLines(); refreshLiqMax();
        if(!liqBusy) liqStatusMsg("This token has no swap route yet, so there is no market price. Enter the Token B amount above to set your pool's starting price, then press Create Pool + Add Liquidity.");
        return;
      }
      $("liqShare").textContent="100% (first liquidity provider)";
      $("liqLp").textContent= liqVenue==="orca"? "Full-range position NFT (100% of the pool)" : `≈ ${fmt(Math.sqrt(aAmt*bAmt),6)} LP`;
    }
    if(bAmt==null || !isFinite(bAmt)) throw new Error("ratio unavailable");
    liqBAmountNum=bAmt; liqPriceBperA=bAmt/aAmt; liqPriceKey=pairKey;
    $("liqAmountB").textContent=fmt(bAmt,6);
    $("liqRatio").textContent=`1 ${a.symbol} ≈ ${fmt(bAmt/aAmt,6)} ${b.symbol} · ${ratioNote} · updated ${new Date().toLocaleTimeString("en-US")}`;
    const bu=usdOf(liqBSym,bAmt);
    $("liqUsdB").textContent = bu!=null ? "≈ "+fmtUsd(bu) : "≈ —";
    let totalUsd=null;
    try{
      if(a.symbol==="USDC") totalUsd=aAmt*2;
      else if(b.symbol==="USDC") totalUsd=bAmt*2;
      else{
        const qu=await jupQuoteRaw(a,bySymbol.USDC,base,50,0);
        totalUsd=(Number(qu.outAmount)/1e6)*2;
      }
    }catch(_){}
    $("liqTotal").textContent= totalUsd? fmtUsd(totalUsd)+" (both sides estimate)" : `${fmt(aAmt,6)} ${a.symbol} + ${fmt(bAmt,6)} ${b.symbol}`;
    updateUsdLines();
    if(!liqBusy){
      if(!liqPoolKnown) liqStatusMsg("Pool lookup failed (network). It retries automatically — or press the button to retry now.", "status err");
      else liqStatusMsg(liqPool
        ? `Pool found (${liqPool.venue==="orca"?"cheapest":"standard"} venue). Press Add Liquidity to deposit directly here — your LP position goes to your wallet.`
        : `No pool for this pair yet. Press Create Pool + Add Liquidity to create one on the ${liqVenue==="orca"?"cheapest pool (≈0.015 SOL)":"standard pool (0.19 SOL)"} directly here.`);
    }
    if(pubkey && Date.now()-lpLoadedAt>60000) loadLpPositions().catch(()=>{});
    refreshLiqMax();
  }catch(e){
    liqBAmountNum=null; liqPriceBperA=null;
    $("liqAmountB").textContent="—"; $("liqRatio").textContent="Ratio failed to load.";
    liqStatusMsg("Failed to load liquidity data: "+esc(e?.message||e), "status err");
    refreshLiqMax();
  }
}
$("liqAmountA").addEventListener("input",()=>{ updateUsdLines(); clearTimeout(liqTimer); liqTimer=setTimeout(fetchLiq,300); });
$("liqAmountBInput").addEventListener("input",()=>{ liqBManualDirty=true; clearTimeout(liqTimer); liqTimer=setTimeout(fetchLiq,300); });
setInterval(()=>{ if(!$("panelLiq").classList.contains("hidden")&&document.visibilityState==="visible") fetchLiq(); },15000);
safeInit("first liquidity quote", fetchLiq);

// Liquidity "Max" buttons (2026-12-18): per-side maximum depositable amounts,
// mirroring the swap Max. Token side max = wallet balance. SOL side max =
// SOL + WSOL balance minus the reserves the action still needs (missing
// token-account rents, Orca position rent / pool-creation cost, network +
// priority buffers). The paired side is capped so its slippage-inflated need
// (estimate × (1+slippage)) still fits its balance, so a Max amount never
// fails the deposit flow's own balance checks.
const LIQ_FEE_BUFFER_LAMPORTS=SOL_RESERVE_NETWORK_LAMPORTS+SOL_RESERVE_PRIORITY_LAMPORTS;
let liqMaxState=null, liqMaxBusy=false;
function liqMaxMath(o){
  // o: {solLamports, wsolRaw, balARaw, balBRaw, aIsSol, bIsSol,
  //     reserveLamports, slipBps, priceBperA, decA, decB, createMode}
  const solLamports=BigInt(o.solLamports||0), wsolRaw=BigInt(o.wsolRaw||0), reserve=BigInt(o.reserveLamports||0);
  const rentShort=solLamports<reserve;
  const solCap=rentShort?0n:(solLamports+wsolRaw-reserve);
  const capA=o.aIsSol?solCap:BigInt(o.balARaw||0);
  const capB=o.bIsSol?solCap:BigInt(o.balBRaw||0);
  const slipBps=BigInt(Math.max(0,Math.round(o.slipBps||0)));
  // Create-pool deposits are exact amounts (no slippage cap); existing-pool
  // paired needs are slippage-inflated by the flow, so reserve headroom.
  const pairedCap=cap=> o.createMode? cap : (cap*10000n/(10000n+slipBps))*998n/1000n;
  const inputMaxA=capA, inputMaxB=capB;
  const pairedMaxA=pairedCap(capA), pairedMaxB=pairedCap(capB);
  const decA=o.decA, decB=o.decB;
  let aMaxTap=null, bMaxTap=null, limiting=null;
  const price=o.priceBperA;
  if(price>0&&isFinite(price)){
    // Scaled-integer ratio math (price is a float; raw amounts stay exact).
    const SCALE=10n**15n, pScaled=BigInt(Math.round(price*1e15));
    const bEstFromA=aRaw=> pScaled>0n? aRaw*pScaled*10n**BigInt(decB)/(SCALE*10n**BigInt(decA)) : 0n;
    const aFromB=bRaw=> pScaled>0n? bRaw*SCALE*10n**BigInt(decA)/(pScaled*10n**BigInt(decB)) : 0n;
    // Bump A by single raw units while the B estimate stays within its cap,
    // so integer granularity does not strand the paired side below its max.
    const bumpToCap=aRaw=>{ let guard=0; while(aRaw<inputMaxA&&bEstFromA(aRaw)<pairedMaxB&&bEstFromA(aRaw+1n)<=pairedMaxB&&guard++<100000) aRaw+=1n; return aRaw; };
    // A Max: A = inputMaxA; paired B estimate capped at pairedMaxB.
    let aRaw=inputMaxA, cappedByB=false;
    let bEstRaw=bEstFromA(aRaw);
    if(bEstRaw>pairedMaxB){ aRaw=bumpToCap(aFromB(pairedMaxB)); bEstRaw=bEstFromA(aRaw); cappedByB=true; }
    aMaxTap={aRaw:aRaw.toString(), bEstRaw:bEstRaw.toString(), cappedByB};
    // B Max: B estimate = pairedMaxB; A follows, capped at inputMaxA.
    let aRaw2=aFromB(pairedMaxB), cappedByA=false;
    if(aRaw2>inputMaxA){ aRaw2=inputMaxA; cappedByA=true; } else aRaw2=bumpToCap(aRaw2);
    let bEstRaw2=bEstFromA(aRaw2); if(bEstRaw2>pairedMaxB) bEstRaw2=pairedMaxB;
    bMaxTap={aRaw:aRaw2.toString(), bEstRaw:bEstRaw2.toString(), cappedByA};
    limiting = bEstFromA(inputMaxA)<=pairedMaxB? "A":"B";
  }
  return {rentShort, reserveLamports:reserve.toString(), solCapRaw:solCap.toString(),
    inputMaxA:inputMaxA.toString(), inputMaxB:inputMaxB.toString(),
    pairedMaxA:pairedMaxA.toString(), pairedMaxB:pairedMaxB.toString(),
    aMaxTap, bMaxTap, limiting};
}
function liqMaxHelperTexts(m, a, b, solUi){
  if(!m||!a||!b) return {aText:"Connect wallet to see your max", bText:"Connect wallet to see your max"};
  const reserveUi=Number(m.reserveLamports)/1e9;
  let aText=`Max: ${fmt(Number(m.inputMaxA)/Math.pow(10,a.decimals),6)} ${a.symbol}`;
  let bText=`Max: ${fmt(Number(m.pairedMaxB)/Math.pow(10,b.decimals),6)} ${b.symbol}`;
  if(a.mint===WSOL_MINT&&reserveUi>0) aText+=` · keeps ≈${fmt(reserveUi,4)} SOL for rent + fees`;
  if(b.mint===WSOL_MINT&&reserveUi>0) bText+=` · keeps ≈${fmt(reserveUi,4)} SOL for rent + fees`;
  if(m.limiting==="B") aText+=` · Limited by your ${b.symbol} balance`;
  if(m.limiting==="A") bText+=` · Limited by your ${a.symbol} balance`;
  if(m.rentShort){
    const need=` · Needs ≈${fmt(reserveUi,4)} SOL for rent/fees — you have ${fmt(solUi,4)} SOL`;
    aText+=need; bText+=need;
  }
  return {aText, bText};
}
async function liqTokenBalanceRaw(owner, mint){
  const res=await rpcCall("getTokenAccountsByOwner",[owner,{mint},{encoding:"jsonParsed"}]);
  let raw=0n;
  (res?.value||[]).forEach(acc=>{ const ta=acc?.account?.data?.parsed?.info?.tokenAmount; if(ta){ try{ raw+=BigInt(ta.amount||"0"); }catch(_){} } });
  return raw;
}
async function liqAtaExists(owner, mint, prog){
  const ata=await findPdaStr([b58decode(owner), b58decode(prog), b58decode(mint)], ATA_PROGRAM_ID);
  const r=await rpcCall("getAccountInfo",[ata,{encoding:"base64"}]);
  return !!(r&&r.value);
}
async function liqMissingTickCount(){
  try{
    const p=liqPool; if(!p||p.venue!=="orca") return 0;
    const spacing=p.tickSpacing;
    const starts=[...new Set([-443636,443636,p.tickCurrentIndex].map(t=>Math.floor(t/(88*spacing))*(88*spacing)))];
    const enc=s=>new TextEncoder().encode(s);
    const pdas=[]; for(const s of starts) pdas.push(await findPdaStr([enc("tick_array"), b58decode(p.id), enc(String(s))], ORCA_PROGRAM_ID));
    const infos=await rpcCall("getMultipleAccounts",[pdas,{encoding:"base64"}]);
    return (infos?.value||[]).filter(x=>!x).length;
  }catch(_){ return 3; } // conservative: assume all three tick arrays are new
}
async function computeLiqMaxState(){
  const a=bySymbol[liqASym], b=bySymbol[liqBSym];
  if(!a||!b||!pubkey) return null;
  const owner=pubkey.toBase58();
  const [balRes, balA, balB, wsolBal, mintInfos]=await Promise.all([
    rpcCall("getBalance",[owner,{commitment:"confirmed"}]),
    liqTokenBalanceRaw(owner,a.mint), liqTokenBalanceRaw(owner,b.mint), liqTokenBalanceRaw(owner,WSOL_MINT),
    rpcCall("getMultipleAccounts",[[a.mint,b.mint],{encoding:"base64"}]),
  ]);
  const solLamports=BigInt(Math.max(0,Math.floor(Number(balRes?.value??0))));
  const progA=mintInfos?.value?.[0]?.owner||TOKEN_PROGRAM_ID_STR;
  const progB=mintInfos?.value?.[1]?.owner||TOKEN_PROGRAM_ID_STR;
  const [ataA, ataB]=await Promise.all([liqAtaExists(owner,a.mint,progA), liqAtaExists(owner,b.mint,progB)]);
  const createMode=!liqPool;
  let reserve=0n;
  if(liqPool&&liqPool.venue==="cpmm"){
    let missing=(ataA?0:1)+(ataB?0:1)+1; // LP token account counts as new unless found
    const lpMint=liqPool.lpMint?.address;
    if(lpMint && await liqAtaExists(owner,lpMint,TOKEN_PROGRAM_ID_STR)) missing-=1;
    reserve=BigInt(missing*SOL_RESERVE_ATA_LAMPORTS+LIQ_FEE_BUFFER_LAMPORTS);
  }else if(liqPool&&liqPool.venue==="orca"){
    const costs=await orcaRentCosts(); const ticks=await liqMissingTickCount();
    reserve=BigInt(costs.depositBase+ticks*costs.tick+LIQ_FEE_BUFFER_LAMPORTS);
  }else if(liqVenue==="orca"){
    const costs=await orcaRentCosts();
    reserve=BigInt(costs.createTotal+LIQ_FEE_BUFFER_LAMPORTS);
  }else{
    const missing=(ataA?0:1)+(ataB?0:1)+1;
    reserve=BigInt(150000000+50000000+missing*SOL_RESERVE_ATA_LAMPORTS+LIQ_FEE_BUFFER_LAMPORTS);
  }
  const pairKey=a.mint+"|"+b.mint;
  const price=(liqPriceKey===pairKey&&liqPriceBperA>0)? liqPriceBperA : null;
  const m=liqMaxMath({solLamports:solLamports.toString(), wsolRaw:wsolBal.toString(),
    balARaw:balA.toString(), balBRaw:balB.toString(),
    aIsSol:a.mint===WSOL_MINT, bIsSol:b.mint===WSOL_MINT,
    reserveLamports:reserve.toString(), slipBps:liqSlippageBps,
    priceBperA:price, decA:a.decimals, decB:b.decimals, createMode});
  return {...m, key:owner+"|"+pairKey+"|"+(liqPool?liqPool.id:liqVenue)+"|"+liqSlippageBps,
    solUi:Number(solLamports)/1e9, priceBperA:price, createMode, at:Date.now()};
}
async function refreshLiqMax(force){
  const elA=$("liqMaxTextA"), elB=$("liqMaxTextB"); if(!elA||!elB) return;
  const a=bySymbol[liqASym], b=bySymbol[liqBSym];
  if(!pubkey){ liqMaxState=null; const t=liqMaxHelperTexts(null,a,b,0); elA.textContent=t.aText; elB.textContent=t.bText; return; }
  if(liqMaxBusy) return;
  const key=pubkey.toBase58()+"|"+(a?a.mint:"")+"|"+(b?b.mint:"")+"|"+(liqPool?liqPool.id:liqVenue)+"|"+liqSlippageBps;
  if(!force&&liqMaxState&&liqMaxState.key===key&&Date.now()-liqMaxState.at<20000){
    const t=liqMaxHelperTexts(liqMaxState,a,b,liqMaxState.solUi); elA.textContent=t.aText; elB.textContent=t.bText; return;
  }
  liqMaxBusy=true;
  try{
    const s=await computeLiqMaxState();
    if(s&&pubkey&&s.key.startsWith(pubkey.toBase58())){
      liqMaxState=s; const t=liqMaxHelperTexts(s,a,b,s.solUi); elA.textContent=t.aText; elB.textContent=t.bText;
    }
  }catch(_){ /* keep the last helper text on RPC hiccups */ }
  liqMaxBusy=false;
}
async function liqMaxTap(side){
  if(!pubkey){ openWalletModal(); return; }
  const a=bySymbol[liqASym], b=bySymbol[liqBSym];
  let s=null;
  try{ s=await computeLiqMaxState(); }catch(_){ toast("Balance failed to load — try again"); return; }
  if(!s){ toast("Balance failed to load — try again"); return; }
  liqMaxState=s;
  const t=liqMaxHelperTexts(s,a,b,s.solUi); $("liqMaxTextA").textContent=t.aText; $("liqMaxTextB").textContent=t.bText;
  if(s.rentShort){ toast(`Not enough SOL for rent/fees: need ≈${fmt(Number(s.reserveLamports)/1e9,4)} SOL, wallet has ${fmt(s.solUi,4)} SOL`); return; }
  const setA=rawStr=>{ $("liqAmountA").value=rawToUiStr(rawStr,a.decimals); $("liqAmountA").dispatchEvent(new Event("input",{bubbles:true})); };
  const setB=rawStr=>{ $("liqAmountBInput").value=rawToUiStr(rawStr,b.decimals); liqBManualDirty=true; $("liqAmountBInput").dispatchEvent(new Event("input",{bubbles:true})); };
  if(side==="A"){
    if(BigInt(s.inputMaxA)<=0n){ toast(a.mint===WSOL_MINT? `Balance too small: ~${fmt(Number(s.reserveLamports)/1e9,4)} SOL must stay for rent + fees` : `No ${a.symbol} balance`); return; }
    if(s.aMaxTap){
      setA(s.aMaxTap.aRaw);
      if(s.createMode&&(s.aMaxTap.cappedByB||liqBManualDirty)) setB(s.aMaxTap.bEstRaw);
      if(s.aMaxTap.cappedByB) toast(`Limited by your ${b.symbol} balance`);
    }else{ setA(s.inputMaxA); toast("Pool ratio still loading — Token B will follow when it arrives"); }
  }else{
    if(BigInt(s.pairedMaxB)<=0n){ toast(b.mint===WSOL_MINT? `Balance too small: ~${fmt(Number(s.reserveLamports)/1e9,4)} SOL must stay for rent + fees` : `No ${b.symbol} balance`); return; }
    if(s.createMode){
      if(s.bMaxTap){ setB(s.bMaxTap.bEstRaw); setA(s.bMaxTap.aRaw); if(s.bMaxTap.cappedByA) toast(`Limited by your ${a.symbol} balance`); }
      else setB(s.inputMaxB);
    }else if(s.bMaxTap){
      setA(s.bMaxTap.aRaw);
      if(s.bMaxTap.cappedByA) toast(`Limited by your ${a.symbol} balance`);
    }else toast("Pool ratio still loading — try Max again in a moment");
  }
}
$("liqMaxBtnA").onclick=()=>liqMaxTap("A");
$("liqMaxBtnB").onclick=()=>liqMaxTap("B");

// Liquidity slippage + create-pool fee tier chips
document.querySelectorAll(".liqslip-chip").forEach(ch=>{
  ch.onclick=()=>{ liqSlippageBps=Number(ch.dataset.bps); document.querySelectorAll(".liqslip-chip").forEach(c=>c.classList.toggle("active",c===ch)); $("liqSlipCustom").value=""; refreshLiqMax(); };
});
$("liqSlipCustom").addEventListener("input",()=>{
  const v=parseFloat($("liqSlipCustom").value.replace(",","."));
  if(isFinite(v)&&v>0){ liqSlippageBps=Math.min(5000,Math.max(1,Math.round(v*100))); document.querySelectorAll(".liqslip-chip").forEach(c=>c.classList.remove("active")); refreshLiqMax(); }
});
document.querySelectorAll(".liqfee-chip").forEach(ch=>{
  ch.onclick=()=>{ liqFeeRate=Number(ch.dataset.rate); document.querySelectorAll(".liqfee-chip").forEach(c=>c.classList.toggle("active",c===ch)); fetchLiq(); };
});
document.querySelectorAll(".orcafee-chip").forEach(ch=>{
  ch.onclick=()=>{ liqOrcaSpacing=Number(ch.dataset.spacing); document.querySelectorAll(".orcafee-chip").forEach(c=>c.classList.toggle("active",c===ch)); fetchLiq(); };
});
function setLiqVenue(v){
  liqVenue=v;
  $("venueOrcaBtn").classList.toggle("active", v==="orca");
  $("venueCpmmBtn").classList.toggle("active", v==="cpmm");
  fetchLiq();
}
$("venueOrcaBtn").onclick=()=>setLiqVenue("orca");
$("venueCpmmBtn").onclick=()=>setLiqVenue("cpmm");

// --- Direct liquidity transaction helpers ---
function liqMintRow(tok){
  const sensitive = tok.custom || tok.verified===false;
  return sensitive ? `${esc(tok.symbol)} · ${esc(tok.mint)}` : `${esc(tok.symbol)} · ${esc(short(tok.mint))}`;
}
async function ataStates(ownerPk, entries){
  // entries: [{mint, programId}] -> Map mint -> {ata, exists, amountRaw:BN, programId}
  const atas=entries.map(e=>RL.getAssociatedTokenAddressSync(new LW3.PublicKey(e.mint), ownerPk, false, new LW3.PublicKey(e.programId)));
  const infos=await lconn.getMultipleAccountsInfo(atas);
  const map=new Map();
  entries.forEach((e,i)=>{
    const info=infos[i];
    let amountRaw=new RL.BN(0);
    if(info && info.data && info.data.length>=72){
      // SPL token account amount: u64 little-endian at offset 64
      amountRaw=new RL.BN(0);
      for(let k=7;k>=0;k--) amountRaw=amountRaw.mul(new RL.BN(256)).add(new RL.BN(info.data[64+k]));
    }
    map.set(e.mint, {ata:atas[i], exists:!!info, amountRaw, programId:e.programId});
  });
  return map;
}
async function sendLiqTx(tx, extraSigners=[]){
  const bh=await lconn.getLatestBlockhash("confirmed");
  tx.recentBlockhash=bh.blockhash; tx.feePayer=new LW3.PublicKey(pubkey.toBase58());
  if(extraSigners.length) tx.partialSign(...extraSigners);
  const signedBytes=await walletSignTx2(tx);
  const sig=await lconn.sendRawTransaction(signedBytes,{skipPreflight:false,maxRetries:3});
  liqStatusMsg(`Transaction sent. Waiting for confirmation…<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`);
  await confirmSig(lconn, sig);
  refreshActivityAfterTx(sig);
  return sig;
}
function addComputeBudget(tx, units){
  try{ tx.add(LW3.ComputeBudgetProgram.setComputeUnitLimit({units})); }catch(_){}
}
// Wrap SOL side: create WSOL ATA if needed, transfer lamports, sync. Returns lamports wrapped.
function addWrapSol(tx, ownerPk, wsolState, needRaw){
  const need=needRaw.toNumber();
  if(!wsolState.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, wsolState.ata, ownerPk, new LW3.PublicKey(WSOL_MINT), RL.TOKEN_PROGRAM_ID));
  const have=wsolState.amountRaw.toNumber();
  const wrap=Math.max(0, need-have);
  if(wrap>0){
    tx.add(LW3.SystemProgram.transfer({fromPubkey:ownerPk, toPubkey:wsolState.ata, lamports:wrap}));
    tx.add(RL.createSyncNativeInstruction(wsolState.ata));
  }
  return wrap;
}
async function checkSolForFees(ownerPk, wrapLamports, newAtaCount, extraLamports=0){
  const bal=await lconn.getBalance(ownerPk);
  const need=wrapLamports + newAtaCount*SOL_RESERVE_ATA_LAMPORTS + 10000 + extraLamports;
  if(bal<need) throw new Error(`Not enough SOL: need ≈ ${(need/1e9).toFixed(4)} SOL (deposit wrap + account rent + fees${extraLamports?", incl. pool creation":""}), wallet has ${(bal/1e9).toFixed(4)} SOL.`);
  return bal;
}

async function directDeposit(a,b,aAmtUi,aAmtStr){
  const raydium=await ensureRaydium();
  const ownerPk=new LW3.PublicKey(pubkey.toBase58());
  liqStatusMsg("Loading pool data from chain…");
  const {poolInfo,poolKeys,rpcData}=await raydium.cpmm.getPoolInfoFromRpc(liqPool.id);
  const epochInfo=await lconn.getEpochInfo();
  const baseIn = poolInfo.mintA.address===a.mint;
  const poolInfoCalc={...poolInfo, lpAmount: Number(rpcData.lpAmount.toString())/Math.pow(10,poolInfo.lpMint.decimals)};
  const slip=new RL.Percent(liqSlippageBps,10000);
  const calc=raydium.cpmm.computePairAmount({poolInfo:poolInfoCalc, baseReserve:rpcData.baseReserve, quoteReserve:rpcData.quoteReserve, amount:aAmtStr, slippage:slip, epochInfo, baseIn});
  const inputRaw=new RL.BN(toBaseUnits(aAmtStr, a.decimals));
  const maxInRaw=calc.inputAmountFee.amount;
  const anotherRaw=calc.anotherAmount.amount;
  const maxAnotherRaw=calc.maxAnotherAmount.amount;
  const lpEst=calc.liquidity;
  const lpTarget=lpEst.mul(new RL.BN(10000-liqSlippageBps)).div(new RL.BN(10000));
  const maxA = baseIn? maxInRaw : maxAnotherRaw;
  const maxB = baseIn? maxAnotherRaw : maxInRaw;
  const needA = baseIn? inputRaw : anotherRaw;
  const needB = baseIn? anotherRaw : inputRaw;
  const mintA=new LW3.PublicKey(poolInfo.mintA.address), mintB=new LW3.PublicKey(poolInfo.mintB.address), lpMint=new LW3.PublicKey(poolInfo.lpMint.address);
  const states=await ataStates(ownerPk,[
    {mint:poolInfo.mintA.address, programId:poolInfo.mintA.programId},
    {mint:poolInfo.mintB.address, programId:poolInfo.mintB.programId},
    {mint:poolInfo.lpMint.address, programId:TOKEN_PROGRAM_ID_STR},
  ]);
  const stA=states.get(poolInfo.mintA.address), stB=states.get(poolInfo.mintB.address), stLp=states.get(poolInfo.lpMint.address);
  // Balance checks (SOL side can draw on native SOL via wrapping)
  const solBal=await lconn.getBalance(ownerPk);
  const checkSide=(st, need, maxNeed, mintAddr, sym)=>{
    if(mintAddr===WSOL_MINT){
      const avail=st.amountRaw.toNumber()+solBal;
      if(avail<maxNeed.toNumber()+10000) throw new Error(`Not enough SOL: deposit needs up to ${fmt(maxNeed.toNumber()/1e9,6)} SOL plus fees, wallet has ${fmt(solBal/1e9,6)} SOL${st.amountRaw.gtn(0)?` + ${fmt(st.amountRaw.toNumber()/1e9,6)} WSOL`:""}.`);
    }else if(st.amountRaw.lt(need)){
      const dec = mintAddr===a.mint? a.decimals : b.decimals;
      throw new Error(`Not enough ${sym}: need ≈ ${fmt(need.toNumber()/Math.pow(10,dec),6)} ${sym}, wallet has ${fmt(st.amountRaw.toNumber()/Math.pow(10,dec),6)} ${sym}.`);
    }
  };
  checkSide(stA, needA, maxA, poolInfo.mintA.address, baseIn?a.symbol:b.symbol);
  checkSide(stB, needB, maxB, poolInfo.mintB.address, baseIn?b.symbol:a.symbol);
  const newAtas=[stA,stB,stLp].filter(s=>!s.exists).length;
  const aUi=aAmtUi, bUi=Number(anotherRaw.toString())/Math.pow(10,b.decimals);
  const lpDec=poolInfo.lpMint.decimals;
  const sharePct=Number(lpEst.toString())/(Number(rpcData.lpAmount.toString())+Number(lpEst.toString()))*100;
  const ok=await askConfirm("Confirm Add Liquidity", `
    <div class="confirm-rows">
      <div class="row"><span>Deposit</span><b>${fmt(aUi,6)} ${esc(a.symbol)} + ≈ ${fmt(bUi,6)} ${esc(b.symbol)}</b></div>
      <div class="row"><span>Max ${esc(b.symbol)} (slippage cap)</span><b>${fmt(Number(maxAnotherRaw.toString())/Math.pow(10,b.decimals),6)} ${esc(b.symbol)}</b></div>
      <div class="row"><span>LP tokens (estimated / minimum)</span><b>≈ ${fmt(Number(lpEst.toString())/Math.pow(10,lpDec),6)} / ${fmt(Number(lpTarget.toString())/Math.pow(10,lpDec),6)} LP</b></div>
      <div class="row"><span>Pool share after deposit</span><b>≈ ${fmt(sharePct,4)}%</b></div>
      <div class="row"><span>Pool fee tier</span><b>${fmt(poolInfo.feeRate!=null? poolInfo.feeRate*100 : (rpcData.configInfo?.tradeFeeRate||0)/10000,4)}%</b></div>
      <div class="row"><span>Slippage tolerance</span><b>${fmt(liqSlippageBps/100,2)}%</b></div>
      <div class="row"><span>Pool</span><b style="word-break:break-all">${esc(poolInfo.id)}</b></div>
      <div class="row"><span>Token A</span><b style="word-break:break-all">${liqMintRow(a)}</b></div>
      <div class="row"><span>Token B</span><b style="word-break:break-all">${liqMintRow(b)}</b></div>
      <div class="row"><span>Costs</span><b>network ~0.000005 SOL${newAtas?` + rent ~${fmt(newAtas*SOL_RESERVE_ATA_LAMPORTS/1e9,6)} SOL (${newAtas} new account${newAtas>1?"s":""}, refundable)`:""}</b></div>
    </div>
    <p class="note" style="margin-top:12px">Your tokens go into the pool contract and LP tokens land in your wallet. This site never holds your funds. Liquidity carries impermanent-loss risk. Review the transaction in your wallet before approving.</p>`, "Confirm & Sign");
  if(!ok){ liqStatusMsg("Cancelled — nothing was signed."); return; }
  liqStatusMsg("Building the deposit transaction…");
  const tx=new LW3.Transaction();
  addComputeBudget(tx, 400000);
  let wrapLamports=0;
  if(poolInfo.mintA.address===WSOL_MINT) wrapLamports+=addWrapSol(tx, ownerPk, stA, maxA);
  else if(!stA.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, stA.ata, ownerPk, mintA, new LW3.PublicKey(poolInfo.mintA.programId)));
  if(poolInfo.mintB.address===WSOL_MINT) wrapLamports+=addWrapSol(tx, ownerPk, stB, maxB);
  else if(!stB.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, stB.ata, ownerPk, mintB, new LW3.PublicKey(poolInfo.mintB.programId)));
  if(!stLp.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, stLp.ata, ownerPk, lpMint, RL.TOKEN_PROGRAM_ID));
  await checkSolForFees(ownerPk, wrapLamports, newAtas);
  tx.add(RL.makeDepositCpmmInInstruction(
    new LW3.PublicKey(poolInfo.programId), ownerPk, new LW3.PublicKey(poolKeys.authority), new LW3.PublicKey(poolInfo.id),
    stLp.ata, stA.ata, stB.ata, new LW3.PublicKey(poolKeys.vault.A), new LW3.PublicKey(poolKeys.vault.B),
    mintA, mintB, lpMint, lpTarget, maxA, maxB
  ));
  // Unwrap leftover SOL if the WSOL account was created in this transaction
  if(poolInfo.mintA.address===WSOL_MINT && !stA.exists) tx.add(RL.createCloseAccountInstruction(stA.ata, ownerPk, ownerPk, [], RL.TOKEN_PROGRAM_ID));
  if(poolInfo.mintB.address===WSOL_MINT && !stB.exists) tx.add(RL.createCloseAccountInstruction(stB.ata, ownerPk, ownerPk, [], RL.TOKEN_PROGRAM_ID));
  liqStatusMsg(`Waiting for signature in ${esc(activeWallet?.name||"your wallet")}… review the transaction details before approving.`);
  const sig=await sendLiqTx(tx);
  liqStatusMsg(`✅ Liquidity added on mainnet. LP tokens are in your wallet.<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`, "status ok");
  refreshBalance(); fetchLiq(); loadLpPositions().catch(()=>{});
}

async function directCreatePool(a,b,aAmtUi,base){
  const raydium=await ensureRaydium();
  const ownerPk=new LW3.PublicKey(pubkey.toBase58());
  liqStatusMsg("Preparing pool creation…");
  // Initial price: user's manual Token B amount if set, else a fresh Jupiter ratio
  let bRawStr=null;
  const manualRaw=toBaseUnits($("liqAmountBInput").value, b.decimals);
  if(manualRaw && liqBManualDirty) bRawStr=manualRaw;
  else{
    try{ const q=await jupQuoteRaw(a,b,base,50,0); bRawStr=q.outAmount; }catch(_){ bRawStr=manualRaw; }
  }
  if(!bRawStr) throw new Error("Enter the Token B amount to set the new pool's initial price (this token has no market price yet).");
  const bAmtUi=Number(bRawStr)/Math.pow(10,b.decimals);
  const aRaw=new RL.BN(base), bRaw=new RL.BN(bRawStr);
  // CPMM requires mint0 < mint1 (byte order)
  const pkA=new LW3.PublicKey(a.mint), pkB=new LW3.PublicKey(b.mint);
  const aFirst = pkCmp(pkA,pkB)<0;
  const m0=aFirst?pkA:pkB, m1=aFirst?pkB:pkA;
  const amt0=aFirst?aRaw:bRaw, amt1=aFirst?bRaw:aRaw;
  const tok0=aFirst?a:b, tok1=aFirst?b:a;
  // Mint programs (classic SPL vs Token-2022)
  const mintInfos=await lconn.getMultipleAccountsInfo([m0,m1]);
  if(!mintInfos[0]||!mintInfos[1]) throw new Error("One of the token mints was not found on-chain.");
  const prog0=mintInfos[0].owner, prog1=mintInfos[1].owner;
  // Fee config for the chosen tier
  const configs=await raydium.api.getCpmmConfigs();
  const feeConfig=configs.filter(c=>c.tradeFeeRate===liqFeeRate).sort((x,y)=>x.index-y.index)[0] || configs[0];
  const createFeeLamports=Number(feeConfig.createPoolFee||150000000);
  const keys=RL.getCreatePoolKeys({programId:RL.CREATE_CPMM_POOL_PROGRAM, configId:new LW3.PublicKey(feeConfig.id), mintA:m0, mintB:m1});
  const existingPool=await lconn.getAccountInfo(keys.poolId);
  if(existingPool){ liqStatusMsg("A CPMM pool for this pair and fee tier already exists. Refreshing pool data…", "status err"); fetchLiq(); return; }
  // Token-2022 mint-extension PDAs (included when they exist on-chain)
  let supperMintEx=[];
  const exCandidates=[];
  if(prog0.toBase58()===TOKEN_2022_PROGRAM_ID_STR) exCandidates.push(RL.getPdaMintExAccountCp(RL.CREATE_CPMM_POOL_PROGRAM, m0).publicKey);
  if(prog1.toBase58()===TOKEN_2022_PROGRAM_ID_STR) exCandidates.push(RL.getPdaMintExAccountCp(RL.CREATE_CPMM_POOL_PROGRAM, m1).publicKey);
  if(exCandidates.length){
    const exInfos=await lconn.getMultipleAccountsInfo(exCandidates);
    supperMintEx=exCandidates.filter((_,i)=>!!exInfos[i]);
  }
  const states=await ataStates(ownerPk,[
    {mint:m0.toBase58(), programId:prog0.toBase58()},
    {mint:m1.toBase58(), programId:prog1.toBase58()},
    {mint:keys.lpMint.toBase58(), programId:TOKEN_PROGRAM_ID_STR},
  ]);
  const st0=states.get(m0.toBase58()), st1=states.get(m1.toBase58()), stLp=states.get(keys.lpMint.toBase58());
  const solBal=await lconn.getBalance(ownerPk);
  const checkCreateSide=(st, amt, mintAddr, tok)=>{
    if(mintAddr===WSOL_MINT){
      if(st.amountRaw.toNumber()+solBal < amt.toNumber()+createFeeLamports+50000000) throw new Error(`Not enough SOL: pool creation needs your ${fmt(amt.toNumber()/1e9,6)} SOL deposit + ${(createFeeLamports/1e9).toFixed(2)} SOL creation fee + ~0.05 SOL rent/fees. Wallet has ${fmt(solBal/1e9,6)} SOL.`);
    }else if(st.amountRaw.lt(amt)){
      throw new Error(`Not enough ${tok.symbol}: need ${fmt(amt.toNumber()/Math.pow(10,tok.decimals),6)} ${tok.symbol}, wallet has ${fmt(st.amountRaw.toNumber()/Math.pow(10,tok.decimals),6)} ${tok.symbol}.`);
    }
  };
  checkCreateSide(st0, amt0, m0.toBase58(), tok0);
  checkCreateSide(st1, amt1, m1.toBase58(), tok1);
  const newAtas=[st0,st1,stLp].filter(s=>!s.exists).length;
  const lpEstUi=Math.sqrt(aAmtUi*bAmtUi);
  const ok=await askConfirm("Confirm Create Pool + Add Liquidity", `
    <div class="confirm-rows">
      <div class="row"><span>Initial liquidity</span><b>${fmt(aAmtUi,6)} ${esc(a.symbol)} + ${fmt(bAmtUi,6)} ${esc(b.symbol)}</b></div>
      <div class="row"><span>Initial price</span><b>1 ${esc(a.symbol)} ≈ ${fmt(bAmtUi/aAmtUi,6)} ${esc(b.symbol)}</b></div>
      <div class="row"><span>LP tokens received</span><b>≈ ${fmt(lpEstUi,6)} LP (100% of the pool)</b></div>
      <div class="row"><span>Pool fee tier</span><b>${fmt(feeConfig.tradeFeeRate/10000,4)}%</b></div>
      <div class="row"><span>Pool creation fee</span><b>${fmt(createFeeLamports/1e9,4)} SOL</b></div>
      <div class="row"><span>Rent (pool, vaults, LP mint)</span><b>≈ 0.04 SOL</b></div>
      <div class="row"><span>Account rent${newAtas?` (${newAtas} new)`:""}</span><b>${newAtas?`≈ ${fmt(newAtas*SOL_RESERVE_ATA_LAMPORTS/1e9,6)} SOL (refundable)`:"0 — accounts exist"}</b></div>
      <div class="row"><span>Network fee</span><b>~0.000005 SOL</b></div>
      <div class="row"><span>New pool</span><b style="word-break:break-all">${esc(keys.poolId.toBase58())}</b></div>
      <div class="row"><span>Token A</span><b style="word-break:break-all">${liqMintRow(a)}</b></div>
      <div class="row"><span>Token B</span><b style="word-break:break-all">${liqMintRow(b)}</b></div>
    </div>
    <p class="note" style="margin-top:12px">This creates a standard pool and deposits your liquidity in one transaction. LP tokens land in your wallet; this site never holds your funds. The initial price comes from the amounts above — check it matches the market before signing, or arbitrageurs will take the difference.</p>`, "Confirm & Sign");
  if(!ok){ liqStatusMsg("Cancelled — nothing was signed."); return; }
  liqStatusMsg("Building the pool-creation transaction…");
  const tx=new LW3.Transaction();
  addComputeBudget(tx, 600000);
  let wrapLamports=0;
  if(m0.toBase58()===WSOL_MINT) wrapLamports+=addWrapSol(tx, ownerPk, st0, amt0);
  else if(!st0.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, st0.ata, ownerPk, m0, prog0));
  if(m1.toBase58()===WSOL_MINT) wrapLamports+=addWrapSol(tx, ownerPk, st1, amt1);
  else if(!st1.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, st1.ata, ownerPk, m1, prog1));
  // NOTE: do NOT pre-create the LP ATA here — the LP mint does not exist until
  // CPMM initialize runs, and initialize creates the LP ATA via CPI. Pre-creating
  // it fails with IncorrectProgramId (audit 2026-12-18).
  await checkSolForFees(ownerPk, wrapLamports, newAtas, createFeeLamports+40000000);
  tx.add(RL.makeCreateCpmmPoolInInstruction(
    RL.CREATE_CPMM_POOL_PROGRAM, ownerPk, new LW3.PublicKey(feeConfig.id), keys.authority, keys.poolId,
    m0, m1, keys.lpMint, st0.ata, st1.ata, stLp.ata, keys.vaultA, keys.vaultB,
    RL.CREATE_CPMM_POOL_FEE_ACC, prog0, prog1, keys.observationId,
    amt0, amt1, new RL.BN(Math.floor(Date.now()/1000)), supperMintEx
  ));
  if(m0.toBase58()===WSOL_MINT && !st0.exists) tx.add(RL.createCloseAccountInstruction(st0.ata, ownerPk, ownerPk, [], RL.TOKEN_PROGRAM_ID));
  if(m1.toBase58()===WSOL_MINT && !st1.exists) tx.add(RL.createCloseAccountInstruction(st1.ata, ownerPk, ownerPk, [], RL.TOKEN_PROGRAM_ID));
  liqStatusMsg(`Waiting for signature in ${esc(activeWallet?.name||"your wallet")}… review the transaction details before approving.`);
  const sig=await sendLiqTx(tx);
  liqStatusMsg(`✅ Pool created and liquidity added on mainnet. Pool: ${short(keys.poolId.toBase58())} — LP tokens are in your wallet.<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`, "status ok");
  refreshBalance(); fetchLiq(); loadLpPositions().catch(()=>{});
}

// --- Orca Whirlpool liquidity (cheapest venue: rent only, no protocol fee) ---
function rawToUiStr(rawStr, dec){
  const s=String(rawStr).padStart(dec+1,"0");
  return dec? s.slice(0,-dec)+"."+s.slice(-dec) : s;
}
function ataPk(ownerPk, mintPk, programPk){
  return LW3.PublicKey.findProgramAddressSync([ownerPk.toBuffer(), programPk.toBuffer(), mintPk.toBuffer()], new LW3.PublicKey(ATA_PROGRAM_ID))[0];
}
function createAtaIx(payerPk, ata, ownerPk, mintPk, programPk){
  return new LW3.TransactionInstruction({
    programId:new LW3.PublicKey(ATA_PROGRAM_ID),
    keys:[
      {pubkey:payerPk,isSigner:true,isWritable:true},
      {pubkey:ata,isSigner:false,isWritable:true},
      {pubkey:ownerPk,isSigner:false,isWritable:false},
      {pubkey:mintPk,isSigner:false,isWritable:false},
      {pubkey:LW3.SystemProgram.programId,isSigner:false,isWritable:false},
      {pubkey:programPk,isSigner:false,isWritable:false},
    ],
    data:new Uint8Array([1]), // createIdempotent
  });
}
async function ataStatesBig(ownerPk, entries){
  // entries: [{mint (string), programId (string)}] -> Map mint -> {ata, exists, amountRaw:BigInt}
  const atas=entries.map(e=>ataPk(ownerPk, new LW3.PublicKey(e.mint), new LW3.PublicKey(e.programId)));
  const infos=await lconn.getMultipleAccountsInfo(atas);
  const map=new Map();
  entries.forEach((e,i)=>{
    const info=infos[i];
    let amountRaw=0n;
    if(info && info.data && info.data.length>=72) amountRaw=u64le(info.data,64);
    map.set(e.mint, {ata:atas[i], exists:!!info, amountRaw});
  });
  return map;
}
async function mintPrograms(mintStrs){
  const infos=await lconn.getMultipleAccountsInfo(mintStrs.map(m=>new LW3.PublicKey(m)));
  const out={};
  mintStrs.forEach((m,i)=>{ out[m]=infos[i]? infos[i].owner.toBase58() : TOKEN_PROGRAM_ID_STR; });
  return out;
}
function orcaTxFromBuilders(builders, computeUnits=900000){
  const tx=new LW3.Transaction();
  addComputeBudget(tx, computeUnits);
  const signers=[]; const cleanups=[];
  for(const b of builders){
    if(!b) continue;
    const set=typeof b.compressIx==="function"? b.compressIx(false) : b;
    for(const ix of (set.instructions||[])) tx.add(ix);
    cleanups.push(...(set.cleanupInstructions||[]));
    signers.push(...(set.signers||[]));
  }
  for(const ix of cleanups) tx.add(ix);
  return {tx, signers};
}
async function orcaMissingTickArrays(poolAddr, spacing, ticks){
  const starts=[...new Set(ticks.map(t=>OL.TickUtil.getStartTickIndex(t, spacing)))];
  const pdas=starts.map(s=>OL.PDAUtil.getTickArray(OL.ORCA_WHIRLPOOL_PROGRAM_ID, poolAddr, s).publicKey);
  const infos=await lconn.getMultipleAccountsInfo(pdas);
  return infos.filter(x=>!x).length;
}
function orcaQuoteWithBounds(pool, inputMintPk, uiAmountStr, tickLower, tickUpper, tokenExtensionCtx){
  const slipPct=OL.Percentage.fromFraction(liqSlippageBps,10000);
  const q0=OL.increaseLiquidityQuoteByInputToken(inputMintPk, new OL.Decimal(uiAmountStr), tickLower, tickUpper, slipPct, pool, tokenExtensionCtx);
  const boundPct=OL.Percentage.fromFraction(Math.max(liqSlippageBps,100),10000);
  const {lowerBound:[minSqrtPrice], upperBound:[maxSqrtPrice]}=OL.PriceMath.getSlippageBoundForSqrtPrice(pool.getData().sqrtPrice, boundPct);
  return {...q0, minSqrtPrice, maxSqrtPrice};
}
async function orcaCheckBalances(ownerPk, pdata, quote, tokA, tokB, rentLamports){
  const progs=await mintPrograms([pdata.tokenMintA.toBase58(), pdata.tokenMintB.toBase58()]);
  const states=await ataStatesBig(ownerPk,[
    {mint:pdata.tokenMintA.toBase58(), programId:progs[pdata.tokenMintA.toBase58()]},
    {mint:pdata.tokenMintB.toBase58(), programId:progs[pdata.tokenMintB.toBase58()]},
  ]);
  const solBal=await lconn.getBalance(ownerPk);
  const check=(st, maxRawBN, mintAddr, tok)=>{
    const maxRaw=BigInt(maxRawBN.toString());
    if(mintAddr===WSOL_MINT){
      const avail=st.amountRaw+BigInt(solBal);
      if(avail<maxRaw+BigInt(rentLamports)+10000n) throw new Error(`Not enough SOL: deposit needs up to ${fmt(Number(maxRaw)/1e9,6)} SOL + ≈${fmt(rentLamports/1e9,4)} SOL rent/fees, wallet has ${fmt(solBal/1e9,6)} SOL${st.amountRaw>0n?` + ${fmt(Number(st.amountRaw)/1e9,6)} WSOL`:""}.`);
    }else if(st.amountRaw<maxRaw){
      throw new Error(`Not enough ${tok.symbol}: need up to ${fmt(Number(maxRaw)/Math.pow(10,tok.decimals),6)} ${tok.symbol}, wallet has ${fmt(Number(st.amountRaw)/Math.pow(10,tok.decimals),6)} ${tok.symbol}.`);
    }
  };
  check(states.get(pdata.tokenMintA.toBase58()), quote.tokenMaxA, pdata.tokenMintA.toBase58(), tokA);
  check(states.get(pdata.tokenMintB.toBase58()), quote.tokenMaxB, pdata.tokenMintB.toBase58(), tokB);
  if(solBal<rentLamports+10000) throw new Error(`Not enough SOL for rent/fees: need ≈ ${fmt(rentLamports/1e9,4)} SOL, wallet has ${fmt(solBal/1e9,6)} SOL.`);
  return states;
}

async function orcaDeposit(a,b,aAmtUi,aAmtStr){
  await ensureOrca();
  const ownerPk=new LW3.PublicKey(pubkey.toBase58());
  liqStatusMsg("Loading pool data from chain…");
  const pool=await orcaClient.getPool(new LW3.PublicKey(liqPool.id));
  const pdata=pool.getData();
  const [tickLower, tickUpper]=OL.TickUtil.getFullRangeTickIndex(pdata.tickSpacing);
  const tokenExtensionCtx=await OL.TokenExtensionUtil.buildTokenExtensionContext(orcaCtx.fetcher, pdata, OL.IGNORE_CACHE);
  const quote=orcaQuoteWithBounds(pool, new LW3.PublicKey(a.mint), aAmtStr, tickLower, tickUpper, tokenExtensionCtx);
  const aIsMintA=pdata.tokenMintA.toBase58()===a.mint;
  const tokA=aIsMintA?a:b, tokB=aIsMintA?b:a;
  const costs=await orcaRentCosts();
  const missingTicks=await orcaMissingTickArrays(pool.getAddress(), pdata.tickSpacing, [tickLower, tickUpper, pdata.tickCurrentIndex]);
  const rentLamports=costs.depositBase+missingTicks*costs.tick;
  await orcaCheckBalances(ownerPk, pdata, quote, tokA, tokB, rentLamports);
  const estA=Number(quote.tokenEstA.toString())/Math.pow(10,tokA.decimals);
  const estB=Number(quote.tokenEstB.toString())/Math.pow(10,tokB.decimals);
  const maxA=Number(quote.tokenMaxA.toString())/Math.pow(10,tokA.decimals);
  const maxB=Number(quote.tokenMaxB.toString())/Math.pow(10,tokB.decimals);
  const ok=await askConfirm("Confirm Add Liquidity — Cheapest pool", `
    <div class="confirm-rows">
      <div class="row"><span>Deposit (estimated)</span><b>${fmt(estA,6)} ${esc(tokA.symbol)} + ${fmt(estB,6)} ${esc(tokB.symbol)}</b></div>
      <div class="row"><span>Max spend (slippage cap)</span><b>${fmt(maxA,6)} ${esc(tokA.symbol)} + ${fmt(maxB,6)} ${esc(tokB.symbol)}</b></div>
      <div class="row"><span>Position</span><b>Full-range (works like classic LP)</b></div>
      <div class="row"><span>Pool fee tier</span><b>${fmt(pdata.feeRate/10000,4)}%</b></div>
      <div class="row"><span>Slippage tolerance</span><b>${fmt(liqSlippageBps/100,2)}%</b></div>
      <div class="row"><span>Pool</span><b style="word-break:break-all">${esc(pool.getAddress().toBase58())}</b></div>
      <div class="row"><span>Token A</span><b style="word-break:break-all">${liqMintRow(a)}</b></div>
      <div class="row"><span>Token B</span><b style="word-break:break-all">${liqMintRow(b)}</b></div>
      <div class="row"><span>Position rent (refundable on close)</span><b>≈ ${solStr(costs.position+costs.mint+costs.ata)}</b></div>
      ${missingTicks?`<div class="row"><span>Tick array rent (${missingTicks} new)</span><b>≈ ${solStr(missingTicks*costs.tick)}</b></div>`:""}
      <div class="row"><span>Network fee</span><b>~0.000005 SOL</b></div>
    </div>
    <p class="note" style="margin-top:12px">Your tokens go into the pool contract and a position NFT lands in your wallet. Swaps route across all pools, so this liquidity earns fees from trades routed here. This site never holds your funds. Liquidity carries impermanent-loss risk.</p>`, "Confirm & Sign");
  if(!ok){ liqStatusMsg("Cancelled — nothing was signed."); return; }
  liqStatusMsg("Building the deposit transaction…");
  const initBuilder=await pool.initTickArrayForTicks([tickLower, tickUpper, pdata.tickCurrentIndex], ownerPk);
  const {positionMint, tx:openBuilder}=await pool.openPosition(tickLower, tickUpper, quote, ownerPk, ownerPk);
  const {tx, signers}=orcaTxFromBuilders([initBuilder, openBuilder]);
  liqStatusMsg(`Waiting for signature in ${esc(activeWallet?.name||"your wallet")}… review the transaction details before approving.`);
  const sig=await sendLiqTx(tx, signers);
  liqStatusMsg(`✅ Liquidity added. Position NFT: ${short(positionMint.toBase58())} — it is in your wallet.<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`, "status ok");
  refreshBalance(); fetchLiq(); loadLpPositions().catch(()=>{});
}

async function orcaCreatePool(a,b,aAmtUi,base){
  await ensureOrca();
  const ownerPk=new LW3.PublicKey(pubkey.toBase58());
  liqStatusMsg("Preparing pool creation…");
  let bRawStr=null;
  const manualRaw=toBaseUnits($("liqAmountBInput").value, b.decimals);
  if(manualRaw && liqBManualDirty) bRawStr=manualRaw;
  else{
    try{ const q=await jupQuoteRaw(a,b,base,50,0); bRawStr=q.outAmount; }catch(_){ bRawStr=manualRaw; }
  }
  if(!bRawStr) throw new Error("Enter the Token B amount to set the new pool's initial price (this token has no market price yet).");
  const bAmtUi=Number(bRawStr)/Math.pow(10,b.decimals);
  const pkA=new LW3.PublicKey(a.mint), pkB=new LW3.PublicKey(b.mint);
  const aFirst=pkCmp(pkA,pkB)<0;
  const mintA=aFirst?pkA:pkB, mintB=aFirst?pkB:pkA;
  const tokA=aFirst?a:b, tokB=aFirst?b:a;
  const rawA=aFirst?base:bRawStr, rawB=aFirst?bRawStr:base;
  const spacing=liqOrcaSpacing;
  const poolPda=OL.PDAUtil.getWhirlpool(OL.ORCA_WHIRLPOOL_PROGRAM_ID, OL.ORCA_WHIRLPOOLS_CONFIG, mintA, mintB, spacing);
  const existing=await lconn.getAccountInfo(poolPda.publicKey);
  if(existing){ liqStatusMsg("A pool for this pair and fee tier already exists. Refreshing pool data…", "status err"); fetchLiq(); return; }
  const priceBperA=(Number(rawB)/Math.pow(10,tokB.decimals))/(Number(rawA)/Math.pow(10,tokA.decimals));
  if(!(priceBperA>0)||!isFinite(priceBperA)) throw new Error("Initial price could not be computed from the amounts. Check both amounts.");
  const costs=await orcaRentCosts();
  const saveSol=CPMM_CREATE_SOL-costs.createTotal/1e9;
  // Balance checks
  const progs=await mintPrograms([mintA.toBase58(), mintB.toBase58()]);
  const states=await ataStatesBig(ownerPk,[
    {mint:mintA.toBase58(), programId:progs[mintA.toBase58()]},
    {mint:mintB.toBase58(), programId:progs[mintB.toBase58()]},
  ]);
  const solBal=await lconn.getBalance(ownerPk);
  const checkCreate=(st, rawStr, mintAddr, tok)=>{
    const raw=BigInt(rawStr);
    if(mintAddr===WSOL_MINT){
      if(st.amountRaw+BigInt(solBal)<raw+BigInt(costs.createTotal)) throw new Error(`Not enough SOL: pool creation needs your ${fmt(Number(raw)/1e9,6)} SOL deposit + ≈${fmt(costs.createTotal/1e9,4)} SOL rent/fees. Wallet has ${fmt(solBal/1e9,6)} SOL.`);
    }else if(st.amountRaw<raw){
      throw new Error(`Not enough ${tok.symbol}: need ${fmt(Number(raw)/Math.pow(10,tok.decimals),6)} ${tok.symbol}, wallet has ${fmt(Number(st.amountRaw)/Math.pow(10,tok.decimals),6)} ${tok.symbol}.`);
    }
  };
  checkCreate(states.get(mintA.toBase58()), rawA, mintA.toBase58(), tokA);
  checkCreate(states.get(mintB.toBase58()), rawB, mintB.toBase58(), tokB);
  if(solBal<costs.createTotal) throw new Error(`Not enough SOL for pool rent/fees: need ≈ ${fmt(costs.createTotal/1e9,4)} SOL, wallet has ${fmt(solBal/1e9,6)} SOL.`);
  const ok=await askConfirm("Confirm Create Pool + Add Liquidity — Cheapest pool", `
    <div class="confirm-rows">
      <div class="row"><span>Initial liquidity</span><b>${fmt(aAmtUi,6)} ${esc(a.symbol)} + ${fmt(bAmtUi,6)} ${esc(b.symbol)}</b></div>
      <div class="row"><span>Initial price</span><b>1 ${esc(a.symbol)} ≈ ${fmt(bAmtUi/aAmtUi,6)} ${esc(b.symbol)}</b></div>
      <div class="row"><span>Position</span><b>Full-range NFT (100% of the pool)</b></div>
      <div class="row"><span>Pool fee tier</span><b>${fmt(ORCA_FEE_PCT[spacing],4)}%${spacing===32896?" (Splash)":""}</b></div>
      <div class="row"><span>Pool + vaults rent</span><b>≈ ${solStr(costs.pool+2*costs.vault)}</b></div>
      <div class="row"><span>Tick arrays rent (3)</span><b>≈ ${solStr(3*costs.tick)}</b></div>
      <div class="row"><span>Position rent (refundable on close)</span><b>≈ ${solStr(costs.position+costs.mint+costs.ata)}</b></div>
      <div class="row"><span>Network fees (2 transactions)</span><b>~0.00001 SOL</b></div>
      <div class="row"><span>Total creation cost</span><b>≈ ${solStr(costs.createTotal)}</b></div>
      <div class="row"><span>Standard pool would cost</span><b>0.19 SOL</b></div>
      <div class="row"><span>You save</span><b style="color:var(--accent2)">≈ ${fmt(saveSol,4)} SOL</b></div>
      <div class="row"><span>New pool</span><b style="word-break:break-all">${esc(poolPda.publicKey.toBase58())}</b></div>
      <div class="row"><span>Token A</span><b style="word-break:break-all">${liqMintRow(a)}</b></div>
      <div class="row"><span>Token B</span><b style="word-break:break-all">${liqMintRow(b)}</b></div>
    </div>
    <p class="note" style="margin-top:12px">Two wallet signatures: first creates the pool, then deposits your first liquidity. Swaps route across all pools, so your token becomes tradeable here right away. The initial price comes from the amounts above — check it matches the market before signing, or arbitrageurs will take the difference.</p>`, "Confirm & Sign");
  if(!ok){ liqStatusMsg("Cancelled — nothing was signed."); return; }
  // Tx 1: create pool + tick arrays
  liqStatusMsg("Building the pool-creation transaction (1 of 2)…");
  let createBuilder, initialTick;
  if(spacing===32896){
    const res=await orcaClient.createSplashPool(OL.ORCA_WHIRLPOOLS_CONFIG, mintA, mintB, new OL.Decimal(String(priceBperA)), ownerPk);
    createBuilder=res.tx;
    initialTick=OL.TickUtil.getInitializableTickIndex(OL.PriceMath.priceToTickIndex(new OL.Decimal(String(priceBperA)), tokA.decimals, tokB.decimals), spacing);
  }else{
    initialTick=OL.TickUtil.getInitializableTickIndex(OL.PriceMath.priceToTickIndex(new OL.Decimal(String(priceBperA)), tokA.decimals, tokB.decimals), spacing);
    const res=await orcaClient.createPool(OL.ORCA_WHIRLPOOLS_CONFIG, mintA, mintB, spacing, initialTick, ownerPk);
    createBuilder=res.tx;
  }
  const [tickLower, tickUpper]=OL.TickUtil.getFullRangeTickIndex(spacing);
  const tickStarts=[...new Set([tickLower, tickUpper, initialTick].map(t=>OL.TickUtil.getStartTickIndex(t, spacing)))];
  const tickIxs=tickStarts.map(startTick=>OL.WhirlpoolIx.initDynamicTickArrayIx(orcaCtx.program, {
    startTick, whirlpool:poolPda.publicKey, funder:ownerPk, idempotent:true,
    tickArrayPda:OL.PDAUtil.getTickArray(OL.ORCA_WHIRLPOOL_PROGRAM_ID, poolPda.publicKey, startTick),
  }));
  const built1=orcaTxFromBuilders([createBuilder, ...tickIxs]);
  liqStatusMsg(`Waiting for signature 1 of 2 in ${esc(activeWallet?.name||"your wallet")}… this creates the pool.`);
  const sig1=await sendLiqTx(built1.tx, built1.signers);
  liqStatusMsg(`Pool created. Adding your first liquidity (2 of 2)…<br><a href="https://solscan.io/tx/${sig1}" target="_blank" rel="noopener">View pool creation ↗</a>`);
  // Tx 2: first full-range deposit
  try{
    const pool=await orcaClient.getPool(poolPda.publicKey);
    const pdata=pool.getData();
    const tokenExtensionCtx=await OL.TokenExtensionUtil.buildTokenExtensionContext(orcaCtx.fetcher, pdata, OL.IGNORE_CACHE);
    const quote=orcaQuoteWithBounds(pool, mintA, rawToUiStr(rawA, tokA.decimals), tickLower, tickUpper, tokenExtensionCtx);
    const {positionMint, tx:openBuilder}=await pool.openPosition(tickLower, tickUpper, quote, ownerPk, ownerPk);
    const built2=orcaTxFromBuilders([openBuilder]);
    liqStatusMsg(`Waiting for signature 2 of 2 in ${esc(activeWallet?.name||"your wallet")}… this deposits your liquidity.`);
    const sig2=await sendLiqTx(built2.tx, built2.signers);
    liqStatusMsg(`✅ Pool created and liquidity added. Pool: ${short(poolPda.publicKey.toBase58())} · Position NFT: ${short(positionMint.toBase58())}<br><a href="https://solscan.io/tx/${sig1}" target="_blank" rel="noopener">Pool creation ↗</a> · <a href="https://solscan.io/tx/${sig2}" target="_blank" rel="noopener">Liquidity deposit ↗</a>`, "status ok");
  }catch(e){
    liqStatusMsg(`Pool created (${short(poolPda.publicKey.toBase58())}) but the first deposit did not complete: ${esc(e?.message||e)}. Press Add Liquidity to deposit into your new pool — no second creation cost.<br><a href="https://solscan.io/tx/${sig1}" target="_blank" rel="noopener">View pool creation ↗</a>`, "status err");
  }
  refreshBalance(); fetchLiq(); loadLpPositions().catch(()=>{});
}

$("liqDirectBtn").onclick=async()=>{
  if(liqBusy) return;
  const a=bySymbol[liqASym], b=bySymbol[liqBSym];
  if(!await ensureWalletConnected()){
    liqStatusMsg("Connect your wallet first to add liquidity — approve the connection in your wallet, then try again. Quotes and pool data stay visible without a wallet.", "status err");
    return;
  }
  const base=toBaseUnits($("liqAmountA").value, a.decimals);
  if(!base){ liqStatusMsg("Enter a valid Token A amount first.", "status err"); return; }
  if(liqBAmountNum==null){ liqStatusMsg("Wait for the live ratio to load, then try again.", "status err"); return; }
  const aAmtUi=Number(base)/Math.pow(10,a.decimals);
  liqBusy=true; $("liqDirectBtn").disabled=true;
  try{
    if(!liqPoolKnown){
      liqStatusMsg("Checking whether a pool exists for this pair…");
      await fetchLiq();
      if(!liqPoolKnown) throw new Error("Pool lookup failed (network). Check your connection and try again — creating a pool is only offered after a successful lookup confirms none exists.");
    }
    const venue=liqPool? liqPool.venue : liqVenue;
    if(venue==="orca" && !OL) liqStatusMsg("Loading liquidity tools… (one-time download of about 1.8 MB)");
    if(venue==="cpmm" && !RL) liqStatusMsg("Loading liquidity tools… (one-time download of about 900 KB)");
    if(liqPool && liqPool.venue==="orca") await orcaDeposit(a,b,aAmtUi,String($("liqAmountA").value).trim());
    else if(liqPool) await directDeposit(a,b,aAmtUi,String($("liqAmountA").value).trim());
    else if(liqVenue==="orca") await orcaCreatePool(a,b,aAmtUi,base);
    else await directCreatePool(a,b,aAmtUi,base);
  }catch(e){
    liqStatusMsg("Liquidity action failed/cancelled: "+esc(e?.message||e)+". No funds move if the transaction was not sent; check the transaction explorer if you already approved in your wallet.", "status err");
  }finally{ liqBusy=false; $("liqDirectBtn").disabled=false; }
};

// --- On-chain LP positions + withdraw ---
// Shared position fetchers (My Liquidity, Pools browse, Lock Liquidity).
async function fetchHeldTokenAccounts(){
  if(!pubkey) return [];
  const owner=pubkey.toBase58();
  const fetchAccounts=async(prog)=>{
    const res=await rpcCall("getTokenAccountsByOwner",[owner,{programId:prog},{encoding:"jsonParsed"}]);
    return (res?.value||[]).map(v=>({mint:v.account.data.parsed.info.mint, amountRaw:v.account.data.parsed.info.tokenAmount.amount, decimals:v.account.data.parsed.info.tokenAmount.decimals})).filter(t=>t.amountRaw!=="0");
  };
  const [c1,c2]=await Promise.all([fetchAccounts(TOKEN_PROGRAM_ID_STR), fetchAccounts(TOKEN_2022_PROGRAM_ID_STR).catch(()=>[])]);
  return [...c1,...c2];
}
async function fetchCpmmPositions(held){
  held=held||await fetchHeldTokenAccounts();
  const positions=[];
  for(let i=0;i<held.length;i+=30){
    const chunk=held.slice(i,i+30);
    const r=await fetch(`${RAY_API}/pools/info/lp-mints?ids=${chunk.map(t=>t.mint).join(",")}`);
    if(!r.ok) continue;
    const j=await r.json();
    for(const p of (j?.data||[])){
      if(p.programId!==CPMM_PROGRAM_ID) continue;
      const heldRec=chunk.find(t=>t.mint===p.lpMint.address);
      if(heldRec) positions.push({pool:p, held:heldRec});
    }
  }
  return positions;
}
// Light cheapest-pool position scan (PDA derivation + account reads, no SDK):
// returns Map poolId -> {count, liquidity} for position NFTs in the wallet.
async function fetchOrcaPositionPools(held){
  const map=new Map();
  if(!pubkey) return map;
  held=held||await fetchHeldTokenAccounts();
  const candidates=held.filter(t=>t.amountRaw==="1"&&t.decimals===0).slice(0,50);
  if(!candidates.length) return map;
  const pdas=[];
  for(const t of candidates) pdas.push(await findPdaStr([new TextEncoder().encode("position"), b58decode(t.mint)], ORCA_PROGRAM_ID));
  const infos=await rpcCall("getMultipleAccounts",[pdas,{encoding:"base64"}]);
  (infos?.value||[]).forEach(info=>{
    if(!info||info.owner!==ORCA_PROGRAM_ID||!info.data) return;
    const d=b64ToBytes(info.data[0]);
    if(d.length<88) return;
    const poolId=b58encode(d.slice(8,40));
    const prev=map.get(poolId)||{count:0,liquidity:0n};
    prev.count++; prev.liquidity+=u128le(d,72);
    map.set(poolId,prev);
  });
  return map;
}
async function loadLpPositions(){
  const el=$("lpPositions");
  if(!pubkey){ el.innerHTML='<div class="empty">Connect your wallet to load your on-chain LP positions.</div>'; return; }
  lpLoadedAt=Date.now();
  el.innerHTML='<div class="empty">Reading LP tokens from your wallet…</div>';
  const held=await fetchHeldTokenAccounts();
  if(!held.length){ el.innerHTML='<div class="empty">No LP positions in this wallet yet. Add liquidity in the Create Pool menu and your position will appear here.</div>'; return; }
  const positions=await fetchCpmmPositions(held);
  const symOf=m=> m.address===WSOL_MINT? "SOL" : (m.symbol||short(m.address));
  const cpmmHtml=positions.map(({pool:p,held:h},idx)=>{
    const lpUi=Number(h.amountRaw)/Math.pow(10,h.decimals);
    const supply=Number(p.lpAmount);
    const share=isFinite(supply)&&supply>0? lpUi/supply : null;
    const outA=share!=null? share*Number(p.mintAmountA) : null;
    const outB=share!=null? share*Number(p.mintAmountB) : null;
    return `<div class="pos">
      <h4>${esc(symOf(p.mintA))} / ${esc(symOf(p.mintB))} <span class="vbadge">Standard</span> <span class="note" style="margin-top:0">· fee ${fmt(p.feeRate*100,4)}%</span></h4>
      <div class="note" style="margin-top:0">
        LP balance: ${fmt(lpUi,6)} LP${share!=null?` · pool share ${fmt(share*100,4)}%`:""}<br>
        ${outA!=null?`Underlying: ≈ ${fmt(outA,6)} ${esc(symOf(p.mintA))} + ${fmt(outB,6)} ${esc(symOf(p.mintB))}${p.tvl!=null?` (≈ ${fmtUsd(share*p.tvl)})`:""}<br>`:""}
        Pool: ${esc(short(p.id))}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="chip" type="button" data-add="${idx}">Add liquidity</button>
        <button class="chip" type="button" data-wd="${idx}" data-pct="25">Withdraw 25%</button>
        <button class="chip" type="button" data-wd="${idx}" data-pct="50">50%</button>
        <button class="chip" type="button" data-wd="${idx}" data-pct="75">75%</button>
        <button class="chip" type="button" data-wd="${idx}" data-pct="100">100%</button>
        <button class="chip" type="button" data-lock="${idx}">🔒 Lock LP</button>
      </div>
    </div>`;
  }).join("");
  el.innerHTML=(cpmmHtml||"")+'<div id="orcaPosWrap"><div class="empty">Checking positions…</div></div>';
  el.querySelectorAll("[data-wd]").forEach(btn=>{
    btn.onclick=()=>withdrawLp(positions[Number(btn.dataset.wd)], Number(btn.dataset.pct));
  });
  el.querySelectorAll("[data-add]").forEach(btn=>{
    btn.onclick=()=>{ const p=positions[Number(btn.dataset.add)].pool; setLiqPairFromMints(p.mintA.address,p.mintA.decimals,p.mintA.symbol,p.mintB.address,p.mintB.decimals,p.mintB.symbol); };
  });
  el.querySelectorAll("[data-lock]").forEach(btn=>{
    btn.onclick=()=>{ lockState.preselectPoolId=positions[Number(btn.dataset.lock)].pool.id; setLiqSegment("lock"); };
  });
  loadOrcaPositions(held, positions.length>0).catch(()=>{});
}

async function mintDecimals(mintStr){
  if(mintDecimalsCache[mintStr]!=null) return mintDecimalsCache[mintStr];
  const known=TOKENS.find(t=>t.mint===mintStr);
  if(known){ mintDecimalsCache[mintStr]=known.decimals; return known.decimals; }
  const info=await rpcCall("getAccountInfo",[mintStr,{encoding:"base64"}]);
  const dec=info?.value? b64ToBytes(info.value.data[0])[44] : 6;
  mintDecimalsCache[mintStr]=dec;
  return dec;
}
async function loadOrcaPositions(held, hasCpmm){
  const wrap=$("orcaPosWrap");
  if(!wrap) return;
  const candidates=held.filter(t=>t.amountRaw==="1"&&t.decimals===0).slice(0,50);
  if(!candidates.length){
    wrap.innerHTML=hasCpmm? "" : '<div class="empty">No LP positions found in this wallet.</div>';
    return;
  }
  await ensureOrca();
  const pdas=candidates.map(t=>OL.PDAUtil.getPosition(OL.ORCA_WHIRLPOOL_PROGRAM_ID, new LW3.PublicKey(t.mint)).publicKey);
  const posRecord=await orcaClient.getPositions(pdas);
  const found=[];
  pdas.forEach((pda,i)=>{
    const pos=posRecord[pda.toBase58()];
    if(pos) found.push({position:pos, address:pda, mint:candidates[i].mint});
  });
  orcaPositions=found;
  if(!found.length){
    wrap.innerHTML=hasCpmm? "" : '<div class="empty">No LP positions found in this wallet.</div>';
    return;
  }
  const poolCache=new Map();
  const cards=[];
  for(let idx=0; idx<found.length; idx++){
    const {position, address, mint}=found[idx];
    const pdata=position.getData();
    const poolKey=pdata.whirlpool.toBase58();
    if(!poolCache.has(poolKey)) poolCache.set(poolKey, await orcaClient.getPool(pdata.whirlpool));
    const pool=poolCache.get(poolKey);
    const poolData=pool.getData();
    const tokA=tokenByMint(poolData.tokenMintA.toBase58()), tokB=tokenByMint(poolData.tokenMintB.toBase58());
    tokA.decimals=await mintDecimals(tokA.mint); tokB.decimals=await mintDecimals(tokB.mint);
    found[idx].tokA=tokA; found[idx].tokB=tokB; found[idx].poolId=poolKey;
    let underlying="";
    try{
      const tokenExtensionCtx=await OL.TokenExtensionUtil.buildTokenExtensionContext(orcaCtx.fetcher, poolData, OL.IGNORE_CACHE);
      const slip=OL.Percentage.fromFraction(100,10000);
      const dq=OL.decreaseLiquidityQuoteByLiquidity(pdata.liquidity, slip, position, pool, tokenExtensionCtx);
      const fees=OL.collectFeesQuote({position:pdata, whirlpool:poolData, tickLower:position.getLowerTickData(), tickUpper:position.getUpperTickData(), tokenExtensionCtx});
      const estA=Number(dq.tokenEstA.add(fees.feeOwedA).toString())/Math.pow(10,tokA.decimals);
      const estB=Number(dq.tokenEstB.add(fees.feeOwedB).toString())/Math.pow(10,tokB.decimals);
      const usdA=usdOf(tokA.symbol, estA), usdB=usdOf(tokB.symbol, estB);
      underlying=`Underlying + fees: ≈ ${fmt(estA,6)} ${esc(tokA.symbol)} + ${fmt(estB,6)} ${esc(tokB.symbol)}${usdA!=null&&usdB!=null?` (≈ ${fmtUsd(usdA+usdB)})`:""}<br>`;
    }catch(_){}
    const [fullLo, fullHi]=OL.TickUtil.getFullRangeTickIndex(poolData.tickSpacing);
    const rangeLabel=(pdata.tickLowerIndex===fullLo&&pdata.tickUpperIndex===fullHi)? "Full-range" : "Concentrated range";
    cards.push(`<div class="pos">
      <h4>${esc(tokA.symbol)} / ${esc(tokB.symbol)} <span class="vbadge">Cheapest</span> <span class="note" style="margin-top:0">· fee ${fmt(poolData.feeRate/10000,4)}% · ${rangeLabel}</span></h4>
      <div class="note" style="margin-top:0">
        ${underlying}
        Position NFT: ${esc(short(mint))} · Pool: ${esc(short(poolKey))}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="chip" type="button" data-addo="${idx}">Add liquidity</button>
        <button class="chip" type="button" data-wdo="${idx}" data-pct="25">Withdraw 25%</button>
        <button class="chip" type="button" data-wdo="${idx}" data-pct="50">50%</button>
        <button class="chip" type="button" data-wdo="${idx}" data-pct="75">75%</button>
        <button class="chip" type="button" data-wdo="${idx}" data-pct="100">Close 100%</button>
      </div>
    </div>`);
  }
  wrap.innerHTML=cards.join("");
  wrap.querySelectorAll("[data-wdo]").forEach(btn=>{
    btn.onclick=()=>withdrawOrca(orcaPositions[Number(btn.dataset.wdo)], Number(btn.dataset.pct));
  });
  wrap.querySelectorAll("[data-addo]").forEach(btn=>{
    btn.onclick=()=>{ const r=orcaPositions[Number(btn.dataset.addo)]; if(r?.tokA&&r?.tokB) setLiqPairFromMints(r.tokA.mint,r.tokA.decimals,r.tokA.symbol,r.tokB.mint,r.tokB.decimals,r.tokB.symbol); };
  });
}

async function withdrawOrca(posRec, pct){
  if(liqBusy) return;
  if(!await ensureWalletConnected()){ liqStatusMsg("Connect your wallet first — approve the connection in your wallet, then try again.", "status err"); return; }
  liqBusy=true;
  try{
    await ensureOrca();
    const ownerPk=new LW3.PublicKey(pubkey.toBase58());
    liqStatusMsg("Loading position data from chain…");
    const position=await orcaClient.getPosition(posRec.address);
    if(!position) throw new Error("Position not found on-chain. Refresh positions and try again.");
    const pdata=position.getData();
    const pool=await orcaClient.getPool(pdata.whirlpool);
    const poolData=pool.getData();
    const tokA=tokenByMint(poolData.tokenMintA.toBase58()), tokB=tokenByMint(poolData.tokenMintB.toBase58());
    tokA.decimals=await mintDecimals(tokA.mint); tokB.decimals=await mintDecimals(tokB.mint);
    const slip=OL.Percentage.fromFraction(liqSlippageBps,10000);
    const tokenExtensionCtx=await OL.TokenExtensionUtil.buildTokenExtensionContext(orcaCtx.fetcher, poolData, OL.IGNORE_CACHE);
    const liqBurn=pdata.liquidity.mul(new OL.BN(pct)).div(new OL.BN(100));
    const dq=OL.decreaseLiquidityQuoteByLiquidity(liqBurn, slip, position, pool, tokenExtensionCtx);
    let fees={feeOwedA:new OL.BN(0), feeOwedB:new OL.BN(0)};
    try{ fees=OL.collectFeesQuote({position:pdata, whirlpool:poolData, tickLower:position.getLowerTickData(), tickUpper:position.getUpperTickData(), tokenExtensionCtx}); }catch(_){}
    const estA=Number(dq.tokenEstA.add(fees.feeOwedA).toString())/Math.pow(10,tokA.decimals);
    const estB=Number(dq.tokenEstB.add(fees.feeOwedB).toString())/Math.pow(10,tokB.decimals);
    const minA=Number(dq.tokenMinA.toString())/Math.pow(10,tokA.decimals);
    const minB=Number(dq.tokenMinB.toString())/Math.pow(10,tokB.decimals);
    const costs=await orcaRentCosts();
    const ok=await askConfirm(pct===100? "Confirm Close Position" : "Confirm Withdraw Liquidity", `
      <div class="confirm-rows">
        <div class="row"><span>${pct===100?"Close position":"Withdraw"}</span><b>${pct}% of position</b></div>
        <div class="row"><span>You receive (estimated, incl. fees)</span><b>≈ ${fmt(estA,6)} ${esc(tokA.symbol)} + ${fmt(estB,6)} ${esc(tokB.symbol)}</b></div>
        <div class="row"><span>Minimum received (before fees)</span><b>${fmt(minA,6)} ${esc(tokA.symbol)} + ${fmt(minB,6)} ${esc(tokB.symbol)}</b></div>
        <div class="row"><span>Slippage tolerance</span><b>${fmt(liqSlippageBps/100,2)}%</b></div>
        <div class="row"><span>Pool</span><b style="word-break:break-all">${esc(pool.getAddress().toBase58())}</b></div>
        <div class="row"><span>Position NFT</span><b style="word-break:break-all">${esc(posRec.mint)}</b></div>
        <div class="row"><span>Costs</span><b>network ~0.000005 SOL${pct===100?` · position rent ≈ ${solStr(costs.position+costs.mint+costs.ata)} refunded`:""}</b></div>
      </div>
      <p class="note" style="margin-top:12px">${pct===100?"Closing burns the position NFT, returns all liquidity + fees, and refunds the position rent.":"Liquidity is removed and earned fees are collected to your wallet."} This site never holds your funds.</p>`, "Confirm & Sign");
    if(!ok){ liqStatusMsg("Cancelled — nothing was signed."); return; }
    const sigs=[];
    if(pct===100){
      const builders=await pool.closePosition(posRec.address, slip);
      for(let i=0;i<builders.length;i++){
        const {tx, signers}=orcaTxFromBuilders([builders[i]]);
        liqStatusMsg(`Waiting for signature ${i+1} of ${builders.length} in ${esc(activeWallet?.name||"your wallet")}…`);
        sigs.push(await sendLiqTx(tx, signers));
      }
    }else{
      if(liqBurn.isZero()) throw new Error("Position liquidity too small to withdraw partially.");
      const decBuilder=await position.decreaseLiquidity({liquidityAmount:liqBurn, tokenMinA:dq.tokenMinA, tokenMinB:dq.tokenMinB});
      const feeBuilder=await position.collectFees(true);
      const {tx, signers}=orcaTxFromBuilders([decBuilder, feeBuilder]);
      liqStatusMsg(`Waiting for signature in ${esc(activeWallet?.name||"your wallet")}… review the transaction details before approving.`);
      sigs.push(await sendLiqTx(tx, signers));
    }
    liqStatusMsg(`✅ ${pct===100?"Position closed":"Liquidity withdrawn"}. Tokens are back in your wallet.<br>${sigs.map(s=>`<a href="https://solscan.io/tx/${s}" target="_blank" rel="noopener">View transaction ↗</a>`).join(" · ")}`, "status ok");
    refreshBalance(); fetchLiq(); loadLpPositions().catch(()=>{});
  }catch(e){
    liqStatusMsg("Withdraw failed/cancelled: "+esc(e?.message||e)+". No funds move if the transaction was not sent; check the transaction explorer if you already approved in your wallet.", "status err");
  }finally{ liqBusy=false; }
}
$("lpRefreshBtn").onclick=()=>{ loadLpPositions().catch(e=>{ $("lpPositions").innerHTML='<div class="empty">Failed to load positions: '+esc(e?.message||e)+'</div>'; }); };

// ---------- Liquidity menus: Pools | Create Pool | My Liquidity | 🔒 Lock ----------
// Surfaces the existing pool lookup / deposit / withdraw flows as labeled
// menus, and adds LP locking (standard-pool LP tokens -> incinerator).
const INCINERATOR="1nc1nerator11111111111111111111111111111111";
// Timed LP locks run on the Jupiter Lock escrow program (audited, no
// protocol fee): LP tokens sit in a vesting escrow until the unlock date.
// MiawSwap charges a flat 0.01 SOL service fee on timed-lock creation
// (disclosed on the confirm screen); unlocking costs only the network fee.
const JUP_LOCK_PROGRAM_ID="LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn";
const JUP_LOCK_ESCROW_DISC_B58="hteFiUjrzUz"; // VestingEscrow account discriminator (base58)
const MIAW_LOCK_FEE_LAMPORTS=10000000; // 0.01 SOL
let JUP_ESCROW_RENT=1091800;  // 296-byte escrow account, refreshed live
let JUP_META_RENT=581950;     // lock label (metadata) account, refreshed live
const JUP_DISC_CREATE=new Uint8Array([0xb5,0x9b,0x68,0xb7,0xb6,0x80,0x23,0x2f]); // create_vesting_escrow_v2
const JUP_DISC_CLAIM=new Uint8Array([0xe5,0x57,0x2e,0xa2,0x15,0x9d,0xe7,0x72]);  // claim_v2
const JUP_DISC_META=new Uint8Array([0x5d,0x4e,0x21,0x67,0xad,0x7d,0x46,0x00]);   // create_vesting_escrow_metadata
function u64le(v){ const b=new Uint8Array(8); let x=BigInt(v); for(let i=0;i<8;i++){ b[i]=Number(x&255n); x>>=8n; } return b; }
function borshStr(s){ const e=new TextEncoder().encode(s); const b=new Uint8Array(4+e.length); new DataView(b.buffer).setUint32(0,e.length,true); b.set(e,4); return b; }
function concatBytes(parts){ let n=0; parts.forEach(p=>n+=p.length); const out=new Uint8Array(n); let o=0; parts.forEach(p=>{ out.set(p,o); o+=p.length; }); return out; }
function b64ToBytes(b64){ const bin=atob(b64); const out=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i); return out; }
function readU64le(bytes,off){ let x=0n; for(let i=7;i>=0;i--) x=(x<<8n)|BigInt(bytes[off+i]); return x; }
let poolsBrowseCache={at:0,pools:[]};
let poolsSeq=0;
let poolDetailState=null;
const lpLockedCache=new Map(); // lpMint -> {at, lockedRaw, permRaw, timedRaw, supplyRaw, pct, permPct, timedPct}
let lockState={positions:[],sel:null,locked:null,executing:false,preselectPoolId:"",type:"permanent",days:7,customTs:0,solLamports:null,myLocks:[],myLocksLoaded:false,unlocking:false};
let lockSeq=0;

function setLiqSegment(seg){
  liqSegment=seg;
  document.querySelectorAll("[data-lseg]").forEach(b=>{ const on=b.dataset.lseg===seg; b.classList.toggle("active",on); b.setAttribute("aria-selected",on?"true":"false"); if(on) b.scrollIntoView&&b.scrollIntoView({block:"nearest",inline:"center",behavior:"smooth"}); });
  $("liqPoolsSection").classList.toggle("hidden",seg!=="pools");
  $("liqCreateSection").classList.toggle("hidden",seg!=="create");
  $("liqMySection").classList.toggle("hidden",seg!=="myliq");
  $("liqLockSection").classList.toggle("hidden",seg!=="lock");
  if(seg==="pools") loadPoolsBrowse();
  if(seg==="create") fetchLiq();
  if(seg==="myliq") loadLpPositions().catch(e=>{ $("lpPositions").innerHTML='<div class="empty">Failed to load positions: '+esc(e?.message||e)+'</div>'; });
  if(seg==="lock") loadLockMenu();
}
document.querySelectorAll("[data-lseg]").forEach(b=>b.onclick=()=>setLiqSegment(b.dataset.lseg));
$("poolsRefreshBtn").onclick=()=>loadPoolsBrowse(true);
$("poolsCreateBtn").onclick=()=>setLiqSegment("create");

function setLiqPairFromMints(mintA,decA,symA,mintB,decB,symB){
  const keyA=mintA===WSOL_MINT?"SOL":registerToken({symbol:symA||short(mintA),name:symA||short(mintA),mint:mintA,decimals:decA,custom:true,pinned:false});
  const keyB=mintB===WSOL_MINT?"SOL":registerToken({symbol:symB||short(mintB),name:symB||short(mintB),mint:mintB,decimals:decB,custom:true,pinned:false});
  liqASym=keyA; liqBSym=keyB; liqBManualDirty=false;
  renderAllTokenBtns(); setLiqSegment("create"); fetchLiq();
  toast(`${bySymbol[keyA].symbol} / ${bySymbol[keyB].symbol} selected — set your amounts to add liquidity.`);
}
function poolSymForMint(mint,apiSymbol){
  if(mint===WSOL_MINT) return "SOL";
  const known=TOKENS.find(t=>t.mint===mint);
  if(known) return known.symbol;
  const created=loadMyTokens().find(t=>t.mint===mint);
  if(created) return created.symbol;
  return apiSymbol||short(mint);
}
async function fetchLpLocked(lpMint,force=false){
  const cached=lpLockedCache.get(lpMint);
  if(!force && cached && Date.now()-cached.at<60000) return cached;
  const [supRes,accRes]=await Promise.all([
    rpcCall("getTokenSupply",[lpMint]).catch(()=>null),
    rpcCall("getTokenAccountsByOwner",[INCINERATOR,{mint:lpMint},{encoding:"jsonParsed"}]).catch(()=>null),
  ]);
  const supplyRaw=supRes?.value?.amount?BigInt(supRes.value.amount):null;
  let permRaw=0n;
  (accRes?.value||[]).forEach(a=>{ permRaw+=BigInt(a.account.data.parsed.info.tokenAmount.amount||"0"); });
  // Timed locks: Jupiter Lock escrows for this LP mint. Escrow token-account
  // balances are the LP still locked (claimed/cancelled amounts have left).
  // ATA derivation is done manually so Pools browsing never downloads the
  // token bundle just to read locked percentages.
  let timedRaw=null;
  try{
    const Pk=PK2||(typeof LW3!=="undefined"&&LW3.PublicKey)||null;
    if(Pk){
      const escrows=await rpcCall("getProgramAccounts",[JUP_LOCK_PROGRAM_ID,{filters:[
        {memcmp:{offset:0,bytes:JUP_LOCK_ESCROW_DISC_B58}},
        {memcmp:{offset:40,bytes:lpMint}},
      ],dataSlice:{offset:0,length:0}}]);
      timedRaw=0n;
      if(Array.isArray(escrows)&&escrows.length){
        const mintPk=new Pk(lpMint);
        const tokenProg=new Pk(TOKEN_PROGRAM_ID_STR);
        const ataProg=new Pk("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
        const atas=escrows.map(e=>Pk.findProgramAddressSync([new Pk(e.pubkey).toBuffer(),tokenProg.toBuffer(),mintPk.toBuffer()],ataProg)[0].toBase58());
        for(let i=0;i<atas.length;i+=100){
          const infos=await rpcCall("getMultipleAccounts",[atas.slice(i,i+100),{encoding:"base64"}]).catch(()=>null);
          (infos?.value||[]).forEach(info=>{
            if(info&&info.data&&info.data[0]){ const b=b64ToBytes(info.data[0]); if(b.length>=72) timedRaw+=readU64le(b,64); }
          });
        }
      }
    }
  }catch(_){ timedRaw=null; }
  const lockedRaw=permRaw+(timedRaw||0n);
  const pctOf=v=>(supplyRaw&&supplyRaw>0n)? Number(v*10000n/supplyRaw)/100 : null;
  const rec={at:Date.now(),lockedRaw,permRaw,timedRaw,supplyRaw,pct:pctOf(lockedRaw),permPct:pctOf(permRaw),timedPct:timedRaw!=null?pctOf(timedRaw):null};
  lpLockedCache.set(lpMint,rec);
  return rec;
}
function lockedBreakdownText(locked){
  if(!locked||locked.pct==null) return "—";
  if(locked.timedRaw!=null&&locked.timedRaw>0n) return `${fmt(locked.pct,2)}% of LP supply (permanent ${fmt(locked.permPct||0,2)}% + timed ${fmt(locked.timedPct||0,2)}%)`;
  if(locked.timedRaw==null) return `${fmt(locked.pct,2)}% of LP supply (permanent; timed locks could not be read)`;
  return `${fmt(locked.pct,2)}% of LP supply`;
}
function poolsBrowsePairs(){
  const pairs=[]; const seen=new Set();
  const add=(a,b)=>{ if(!a||!b||a.mint===b.mint) return; const k=[a.mint,b.mint].sort().join("|"); if(!seen.has(k)){ seen.add(k); pairs.push([a,b]); } };
  const sol=bySymbol.SOL, usdc=bySymbol.USDC;
  add(sol,usdc);
  ["WIF","Bonk","POPCAT","MEW","JUP","RAY","ORCA","PYTH","BOME","PENGU","mSOL","JitoSOL"].forEach(s=>{ if(bySymbol[s]) add(bySymbol[s],sol); });
  loadMyTokens().forEach(t=>{ if(t?.mint) add({symbol:t.symbol,name:t.name,mint:t.mint,decimals:t.decimals},sol); });
  TOKENS.filter(t=>t.custom&&!t.mine).slice(0,4).forEach(t=>add(t,sol));
  return pairs.slice(0,16);
}
function normalizePool(p,cpmmPos,orcaPos){
  const isOrca=p.venue==="orca";
  const mintA=isOrca?p.mintA.address:p.mintA.address;
  const mintB=isOrca?p.mintB.address:p.mintB.address;
  const decA=isOrca?p.mintA.decimals:p.mintA.decimals;
  const decB=isOrca?p.mintB.decimals:p.mintB.decimals;
  const symA=poolSymForMint(mintA,p.mintA?.symbol), symB=poolSymForMint(mintB,p.mintB?.symbol);
  let price=null;
  if(isOrca){ const raw=whirlpoolPriceBperA(p.sqrtPrice,decA,decB); price=raw>0?raw:null; }
  else if(Number(p.mintAmountA)>0) price=Number(p.mintAmountB)/Number(p.mintAmountA);
  let yours=null;
  if(cpmmPos){
    const lpUi=Number(cpmmPos.held.amountRaw)/Math.pow(10,cpmmPos.held.decimals);
    const supply=Number(p.lpAmount);
    yours={kind:"cpmm",lpUi,share:(isFinite(supply)&&supply>0)?lpUi/supply:null};
  }else if(orcaPos){ yours={kind:"orca",count:orcaPos.count}; }
  return {
    id:p.id, venue:p.venue, mintA, mintB, decA, decB, symA, symB, price,
    tvl:p.tvl??null, feePct:p.feeRate!=null?p.feeRate*100:null,
    amtA:Number(p.mintAmountA)||0, amtB:Number(p.mintAmountB)||0,
    lpMint:isOrca?null:p.lpMint.address, locked:null, yours,
  };
}
async function loadPoolsBrowse(force=false){
  const listEl=$("poolsList"); if(!listEl) return;
  $("statTokens").textContent=String(totalTokensCount());
  if(!force && poolsBrowseCache.pools.length && Date.now()-poolsBrowseCache.at<60000){ renderPoolsList(); return; }
  const seq=++poolsSeq;
  const pairs=poolsBrowsePairs();
  const st=$("poolsStatus");
  st.className="status"; st.textContent=`Scanning pools for ${pairs.length} tracked pairs…`;
  listEl.innerHTML="";
  let cpmmByPool=new Map(), orcaPosPools=new Map();
  if(pubkey){
    try{
      const held=await fetchHeldTokenAccounts();
      const cpmmPos=await fetchCpmmPositions(held).catch(()=>[]);
      cpmmByPool=new Map(cpmmPos.map(p=>[p.pool.id,p]));
      orcaPosPools=await fetchOrcaPositionPools(held).catch(()=>new Map());
    }catch(_){}
  }
  if(seq!==poolsSeq) return;
  const pools=[];
  let done=0;
  const scanPair=async([a,b])=>{
    const [cpmmRes,orcaRes]=await Promise.allSettled([lookupCpmmPool(a,b),lookupOrcaPool(a,b)]);
    done++; if(seq===poolsSeq) st.textContent=`Scanning pools… ${done}/${pairs.length} pairs`;
    const cpmm=cpmmRes.status==="fulfilled"?cpmmRes.value:null;
    const orca=orcaRes.status==="fulfilled"?orcaRes.value:null;
    if(cpmm){ cpmm.venue="cpmm"; pools.push(normalizePool(cpmm,cpmmByPool.get(cpmm.id),null)); }
    if(orca){ pools.push(normalizePool(orca,null,orcaPosPools.get(orca.id))); }
  };
  for(let i=0;i<pairs.length;i+=4){
    if(seq!==poolsSeq) return;
    await Promise.all(pairs.slice(i,i+4).map(scanPair));
  }
  if(seq!==poolsSeq) return;
  pools.sort((x,y)=>(y.tvl??-1)-(x.tvl??-1));
  await Promise.all(pools.filter(p=>p.venue==="cpmm"&&p.lpMint).map(async p=>{ p.locked=await fetchLpLocked(p.lpMint).catch(()=>null); }));
  if(seq!==poolsSeq) return;
  poolsBrowseCache={at:Date.now(),pools};
  $("statPools").textContent=String(pools.length);
  $("statTokens").textContent=String(totalTokensCount());
  renderPoolsList();
  st.className=pools.length?"status ok":"status";
  st.textContent=pools.length?`Found ${pools.length} pools across ${pairs.length} tracked pairs. Tap a pool for details.`:"No pools found for tracked pairs yet. Create the first pool from the Create Pool menu.";
}
function poolYoursText(p){
  if(!p.yours) return pubkey?"—":"Connect wallet";
  if(p.yours.kind==="cpmm") return p.yours.share!=null?`${fmt(p.yours.share*100,4)}% share`:`${fmt(p.yours.lpUi,4)} LP`;
  return `${p.yours.count} position${p.yours.count===1?"":"s"}`;
}
function poolLockedText(p){
  if(p.venue!=="cpmm") return "n/a · NFT position";
  if(!p.locked||p.locked.pct==null) return "—";
  return `${fmt(p.locked.pct,2)}%`;
}
function renderPoolsList(){
  const listEl=$("poolsList"); if(!listEl) return;
  const pools=poolsBrowseCache.pools;
  if(!pools.length){ listEl.innerHTML='<div class="empty">No pools to show yet — press Refresh pools.</div>'; return; }
  listEl.innerHTML=pools.map((p,i)=>`
    <button class="pool-card" type="button" data-pool="${i}">
      <h4>${esc(p.symA)} / ${esc(p.symB)} <span class="vbadge">${p.venue==="orca"?"Cheapest":"Standard"}</span>${p.yours?' <span class="badge good">Your position</span>':""}</h4>
      <div class="pool-meta">
        <div><div class="pl">Price</div><div class="pv">${p.price>0?`1 ${esc(p.symA)} ≈ ${fmt(p.price,6)} ${esc(p.symB)}`:"—"}</div></div>
        <div><div class="pl">Liquidity</div><div class="pv">${p.tvl!=null?fmtUsd(p.tvl):"—"}</div></div>
        <div><div class="pl">Fee tier</div><div class="pv">${p.feePct!=null?fmt(p.feePct,4)+"%":"—"}</div></div>
        <div><div class="pl">LP locked</div><div class="pv">${esc(poolLockedText(p))}</div></div>
        <div><div class="pl">Your position</div><div class="pv">${esc(poolYoursText(p))}</div></div>
        <div><div class="pl">Pool</div><div class="pv">${esc(short(p.id))}</div></div>
      </div>
    </button>`).join("");
  listEl.querySelectorAll("[data-pool]").forEach(btn=>btn.onclick=()=>renderPoolDetail(pools[Number(btn.dataset.pool)]));
}
function renderPoolDetail(p){
  poolDetailState=p;
  const el=$("poolDetail"); if(!el) return;
  const lockedRow=p.venue==="cpmm"
    ? `<div class="row"><span>LP locked</span><b>${esc(lockedBreakdownText(p.locked))}</b></div>`
    : `<div class="row"><span>LP locked</span><b>Not applicable — cheapest-pool positions are NFTs (locking by NFT burn is not offered; closing is the exit)</b></div>`;
  el.innerHTML=`
    <div class="pool-detail">
      <h4 style="margin:0 0 6px;font-size:.98rem;font-weight:800">${esc(p.symA)} / ${esc(p.symB)} <span class="vbadge">${p.venue==="orca"?"Cheapest pool":"Standard pool"}</span></h4>
      <div class="rows" style="border-top:0;margin-top:0;padding-top:0">
        <div class="row"><span>Price</span><b>${p.price>0?`1 ${esc(p.symA)} ≈ ${fmt(p.price,6)} ${esc(p.symB)}`:"—"}</b></div>
        <div class="row"><span>Liquidity (TVL)</span><b>${p.tvl!=null?fmtUsd(p.tvl):"—"}</b></div>
        <div class="row"><span>Reserves</span><b>${fmt(p.amtA,4)} ${esc(p.symA)} + ${fmt(p.amtB,4)} ${esc(p.symB)}</b></div>
        <div class="row"><span>Fee tier (paid to LPs)</span><b>${p.feePct!=null?fmt(p.feePct,4)+"%":"—"}</b></div>
        ${lockedRow}
        <div class="row"><span>Your position</span><b>${esc(poolYoursText(p))}</b></div>
        <div class="row"><span>Pool address</span><b class="mono">${esc(p.id)}</b></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <button class="btn-cta btn-inline" type="button" data-pd="add" style="flex:1;min-width:140px">Add Liquidity</button>
        <button class="btn-ghost btn-inline" type="button" data-pd="remove">Remove Liquidity</button>
        ${p.venue==="cpmm"?'<button class="btn-ghost btn-inline" type="button" data-pd="lock">🔒 Lock LP</button>':""}
        <button class="btn-ghost btn-inline" type="button" data-pd="trade">Trade</button>
      </div>
      <p class="note">Add deposits into this pool directly here. Remove takes you to My Liquidity, where your position's withdraw options live.</p>
    </div>`;
  el.querySelector('[data-pd="add"]').onclick=()=>setLiqPairFromMints(p.mintA,p.decA,p.symA,p.mintB,p.decB,p.symB);
  el.querySelector('[data-pd="remove"]').onclick=()=>{
    setLiqSegment("myliq");
    toast(p.yours?"Your position is below — pick a withdraw percentage.":"You have no position in this pool yet. Add liquidity first, then withdraw from My Liquidity.");
  };
  const lockBtn=el.querySelector('[data-pd="lock"]');
  if(lockBtn) lockBtn.onclick=()=>{
    if(!p.yours){ toast("You hold no LP tokens for this pool yet. Add liquidity first, then lock your LP tokens."); return; }
    lockState.preselectPoolId=p.id; setLiqSegment("lock");
  };
  el.querySelector('[data-pd="trade"]').onclick=()=>{
    const baseMint=p.mintA===WSOL_MINT?p.mintB:p.mintA;
    const baseSym=p.mintA===WSOL_MINT?p.symB:p.symA;
    const baseDec=p.mintA===WSOL_MINT?p.decB:p.decA;
    const key=registerToken({symbol:baseSym,name:baseSym,mint:baseMint,decimals:baseDec,custom:true,pinned:false});
    openTrade(key);
  };
  el.scrollIntoView&&el.scrollIntoView({behavior:"smooth",block:"nearest"});
}
// --- Lock Liquidity (standard-pool LP tokens -> incinerator) ---
function lockStatus(cls,msg){ const st=$("lockStatus"); if(st){ st.className="status "+cls; st.innerHTML=msg; } }
function resetLockMenu(){
  if(!$("lockPositionSelect")) return;
  lockState={positions:[],sel:null,locked:null,executing:false,preselectPoolId:"",type:lockState.type||"permanent",days:lockState.days||7,customTs:lockState.customTs||0,solLamports:null,myLocks:[],myLocksLoaded:false,unlocking:false};
  $("lockPositionSelect").innerHTML=`<option value="">${pubkey?"Loading your LP positions…":"Connect wallet to load your LP positions"}</option>`;
  $("lockAmount").value="";
  renderLockTypeUI();
  renderLockSummary(); refreshLockCalc(); renderMyLocks();
  if(pubkey && !$("panelLiq").classList.contains("hidden") && liqSegment==="lock") loadLockMenu();
  else lockStatus("",pubkey?"Pick one of your standard-pool LP positions to lock.":"Connect your wallet to load your LP positions.");
}
function lockUnlockTs(){
  if(lockState.days==="custom") return lockState.customTs||0;
  return Math.floor(Date.now()/1000)+Number(lockState.days||7)*86400;
}
function fmtUnlockDate(ts){
  const d=new Date(ts*1000);
  const wib=d.toLocaleString("en-GB",{timeZone:"Asia/Jakarta",day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
  const utc=d.toLocaleString("en-GB",{timeZone:"UTC",day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
  return `${wib} WIB (${utc} UTC)`;
}
function renderLockTypeUI(){
  const timed=lockState.type==="timed";
  document.querySelectorAll("[data-locktype]").forEach(b=>{ const on=b.dataset.locktype===lockState.type; b.classList.toggle("active",on); b.setAttribute("aria-selected",on?"true":"false"); });
  $("lockTimedBox")?.classList.toggle("hidden",!timed);
  $("lockCustomBox")?.classList.toggle("hidden",!(timed&&lockState.days==="custom"));
  document.querySelectorAll(".lock-days-chip").forEach(c=>c.classList.toggle("active",String(lockState.days)===c.dataset.days));
  const warn=$("lockWarnNote");
  if(warn){
    warn.innerHTML=timed
      ? `<b>Timed locks cannot be withdrawn or cancelled before the unlock date.</b> Your LP tokens sit in an on-chain escrow (Jupiter Lock program) until then — nobody, including MiawSwap, can move them early. After the unlock date you claim them back in My Timed Locks below.`
      : `<b>Locking is permanent and cannot be undone.</b> Locked LP tokens go to the incinerator address <span class="mono">${INCINERATOR}</span> and can never be recovered or used to withdraw. Only lock liquidity you intend to leave in the pool forever.`;
  }
  const info=$("lockUnlockInfo");
  if(info&&timed){
    const ts=lockUnlockTs();
    info.innerHTML=ts>0?`Unlock date: <b>${esc(fmtUnlockDate(ts))}</b>`:`Pick an unlock date in the future.`;
  }
}
async function loadLockMenu(){
  const sel=$("lockPositionSelect"); if(!sel) return;
  const seq=++lockSeq;
  if(!pubkey){
    lockState.positions=[]; lockState.sel=null; lockState.locked=null;
    sel.innerHTML=`<option value="">Connect wallet to load your LP positions</option>`;
    renderLockSummary(); refreshLockCalc();
    lockStatus("","Connect your wallet to load your LP positions.");
    return;
  }
  lockStatus("","Reading your LP positions…");
  rpcCall("getBalance",[pubkey.toBase58()]).then(r=>{ lockState.solLamports=r?.value??null; refreshLockCalc(); }).catch(()=>{});
  rpcCall("getMinimumBalanceForRentExemption",[296]).then(v=>{ if(Number(v)>0) JUP_ESCROW_RENT=Number(v); }).catch(()=>{});
  rpcCall("getMinimumBalanceForRentExemption",[98]).then(v=>{ if(Number(v)>0) JUP_META_RENT=Number(v); }).catch(()=>{});
  loadMyLocks().catch(()=>{});
  try{
    const positions=await fetchCpmmPositions();
    if(seq!==lockSeq) return;
    lockState.positions=positions;
    if(!positions.length){
      sel.innerHTML=`<option value="">No standard-pool LP positions in this wallet</option>`;
      lockState.sel=null; lockState.locked=null;
      renderLockSummary(); refreshLockCalc();
      lockStatus("","No standard-pool LP tokens found. Add liquidity to a standard pool first (Create Pool menu), or check My Liquidity for cheapest-pool NFT positions — those exit by closing, not locking.");
      return;
    }
    sel.innerHTML=positions.map((pos,i)=>{
      const p=pos.pool;
      const lpUi=Number(pos.held.amountRaw)/Math.pow(10,pos.held.decimals);
      const supply=Number(p.lpAmount);
      const share=(isFinite(supply)&&supply>0)?` · ${fmt(lpUi/supply*100,4)}% share`:"";
      return `<option value="${i}">${esc(poolSymForMint(p.mintA.address,p.mintA.symbol))} / ${esc(poolSymForMint(p.mintB.address,p.mintB.symbol))} — ${fmt(lpUi,4)} LP${share}</option>`;
    }).join("");
    let idx=positions.findIndex(pos=>pos.pool.id===lockState.preselectPoolId);
    if(idx<0) idx=0;
    lockState.preselectPoolId="";
    sel.value=String(idx);
    await selectLockPosition(idx,seq);
  }catch(e){ if(seq===lockSeq) lockStatus("err","Could not load LP positions: "+esc(e?.message||e)); }
}
async function selectLockPosition(idx,seq){
  seq=seq??++lockSeq;
  const pos=lockState.positions[idx];
  if(!pos) return;
  lockState.sel=pos;
  lockStatus("","Reading locked-LP data from chain…");
  try{
    lockState.locked=await fetchLpLocked(pos.pool.lpMint.address,true);
    if(seq!==lockSeq) return;
    renderLockSummary(); refreshLockCalc();
    lockStatus("","Ready — enter an LP amount or tap a percentage, then press the lock button.");
  }catch(e){ if(seq===lockSeq){ renderLockSummary(); refreshLockCalc(); lockStatus("err","Could not read locked-LP data: "+esc(e?.message||e)); } }
}
function renderLockSummary(){
  const el=$("lockSummary"); if(!el) return;
  const pos=lockState.sel;
  if(!pos){
    el.innerHTML=`<div class="rows"><div class="row"><span>Pool</span><b>—</b></div><div class="row"><span>Your LP balance</span><b>${pubkey?"—":"Connect wallet"}</b></div><div class="row"><span>LP locked now</span><b>—</b></div></div>`;
    return;
  }
  const p=pos.pool;
  const lpUi=Number(pos.held.amountRaw)/Math.pow(10,pos.held.decimals);
  const supply=Number(p.lpAmount);
  const share=(isFinite(supply)&&supply>0)?lpUi/supply:null;
  el.innerHTML=`<div class="rows">
    <div class="row"><span>Pool</span><b>${esc(poolSymForMint(p.mintA.address,p.mintA.symbol))} / ${esc(poolSymForMint(p.mintB.address,p.mintB.symbol))} · ${esc(short(p.id))}</b></div>
    <div class="row"><span>Your LP balance</span><b>${fmt(lpUi,6)} LP${share!=null?` · ${fmt(share*100,4)}% of pool`:""}</b></div>
    <div class="row"><span>Underlying value</span><b>${share!=null&&p.tvl!=null?`≈ ${fmtUsd(share*p.tvl)}`:"—"}</b></div>
    <div class="row"><span>LP locked now</span><b>${esc(lockedBreakdownText(lockState.locked))}</b></div>
    <div class="row"><span>Destination</span><b>${lockState.type==="timed"?(lockUnlockTs()>0?"On-chain timed-lock escrow (unlock "+esc(fmtUnlockDate(lockUnlockTs()))+")":"On-chain timed-lock escrow (pick an unlock date)"):`<span class="mono">${INCINERATOR}</span>`}</b></div>
  </div>`;
}
function timedLockCostLamports(){
  // escrow rent + escrow token-account rent + lock-label rent + MiawSwap fee + network (2 signatures)
  return JUP_ESCROW_RENT + SOL_RESERVE_ATA_LAMPORTS + JUP_META_RENT + MIAW_LOCK_FEE_LAMPORTS + 10000;
}
function refreshLockCalc(){
  const el=$("lockCalc"), btn=$("lockBtn"); if(!el||!btn) return null;
  const pos=lockState.sel;
  const timed=lockState.type==="timed";
  let amountRaw=null, err="";
  if(!pubkey) err="Connect your wallet first.";
  else if(!pos) err="Select an LP position first.";
  else{
    amountRaw=parseSupply($("lockAmount").value,pos.held.decimals);
    if($("lockAmount").value.trim() && !amountRaw) err="Enter an amount greater than 0.";
    else if(amountRaw && amountRaw>BigInt(pos.held.amountRaw)) err=`You only hold ${fmtRawAmount(pos.held.amountRaw,pos.held.decimals)} LP.`;
  }
  let unlockTs=0;
  if(timed){
    unlockTs=lockUnlockTs();
    if(!err && unlockTs<=Math.floor(Date.now()/1000)+60) err="Pick an unlock date at least a few minutes in the future.";
    if(!err && lockState.solLamports!=null && lockState.solLamports<timedLockCostLamports())
      err=`Not enough SOL for the timed lock: need ≈ ${fmt(timedLockCostLamports()/1e9,4)} SOL (rent + lock fee + network), wallet has ${fmt(lockState.solLamports/1e9,4)} SOL.`;
  }
  const locked=lockState.locked;
  const afterPct=(locked&&locked.supplyRaw&&locked.supplyRaw>0n&&amountRaw)? Number((locked.lockedRaw+amountRaw)*10000n/locked.supplyRaw)/100 : null;
  const lpAfter=pos&&amountRaw?BigInt(pos.held.amountRaw)-amountRaw:(pos?BigInt(pos.held.amountRaw):0n);
  const feeRows=timed?`
    <div class="row"><span>Unlock date</span><b>${unlockTs>0?esc(fmtUnlockDate(unlockTs)):"—"}</b></div>
    <div class="row"><span>Escrow account rent (refundable on close)</span><b>≈ ${fmt(JUP_ESCROW_RENT/1e9,6)} SOL</b></div>
    <div class="row"><span>Escrow token account rent (refundable on close)</span><b>≈ ${fmt(SOL_RESERVE_ATA_LAMPORTS/1e9,6)} SOL</b></div>
    <div class="row"><span>Lock label rent</span><b>≈ ${fmt(JUP_META_RENT/1e9,6)} SOL</b></div>
    <div class="row"><span>MiawSwap lock fee</span><b>${fmt(MIAW_LOCK_FEE_LAMPORTS/1e9,4)} SOL${solUsd(MIAW_LOCK_FEE_LAMPORTS/1e9)}</b></div>
    <div class="row"><span>Network fee</span><b>≈ 0.00001 SOL</b></div>
    <div class="row"><span>Total SOL needed</span><b>≈ ${fmt(timedLockCostLamports()/1e9,4)} SOL${solUsd(timedLockCostLamports()/1e9)}</b></div>
    <div class="row"><span>Unlock cost later</span><b>Network fee only (≈ ${NET_FEE_SOL} SOL)</b></div>`
  :`<div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}${amountRaw?` + ~${fmt(SOL_RESERVE_ATA_LAMPORTS/1e9,6)} SOL if the incinerator LP account is new`:""}</b></div>`;
  el.innerHTML=`
    <div class="row"><span>Lock amount</span><b>${pos&&amountRaw?esc(fmtRawAmount(amountRaw,pos.held.decimals))+" LP":"—"}</b></div>
    <div class="row"><span>Your LP after</span><b>${pos?esc(fmtRawAmount(lpAfter,pos.held.decimals))+" LP":"—"}</b></div>
    <div class="row"><span>LP locked after</span><b>${afterPct!=null?fmt(afterPct,2)+"% of LP supply":"—"}</b></div>
    ${feeRows}
    ${err?`<div class="row"><span style="color:var(--red)">${esc(err)}</span></div>`:""}`;
  btn.disabled=lockState.executing||!pos||!amountRaw||!!err;
  btn.textContent=lockState.executing?"Locking…":(timed?`🔒 Lock until ${unlockTs>0?new Date(unlockTs*1000).toLocaleDateString("en-GB",{timeZone:"Asia/Jakarta",day:"2-digit",month:"short",year:"numeric"}):"…"}${pos&&amountRaw?" — "+fmtRawAmount(amountRaw,pos.held.decimals)+" LP":""}`:`🔒 Lock LP Tokens${pos&&amountRaw?" — "+fmtRawAmount(amountRaw,pos.held.decimals)+" LP":""}`);
  return amountRaw;
}
// Lock transaction: TransferChecked of LP tokens to the incinerator's token
// account (created idempotently in the same tx when missing), split across
// the wallet's LP accounts like the burn builder. Simulation-verified.
async function buildLockTx(lpMintStr,lpDecimals,amountRaw){
  await ensureTokenLibs();
  const owner=new PK2(pubkey.toBase58());
  const lpMint=new PK2(lpMintStr);
  const incinerator=new PK2(INCINERATOR);
  const bal=await fetchUserBalance(lpMintStr);
  const programId=new PK2(bal.accounts[0]?.programId||TOKEN_PROGRAM_ID_STR);
  const destAta=await splToken.getAssociatedTokenAddress(lpMint,incinerator,true,programId);
  const tx=new Tx2();
  tx.add(splToken.createAssociatedTokenAccountIdempotentInstruction(owner,destAta,incinerator,lpMint,programId));
  let remaining=amountRaw;
  for(const acc of bal.accounts){
    if(remaining<=0n) break;
    const take=remaining<acc.amountRaw?remaining:acc.amountRaw;
    tx.add(splToken.createTransferCheckedInstruction(new PK2(acc.address),lpMint,destAta,owner,take,lpDecimals,[],new PK2(acc.programId||TOKEN_PROGRAM_ID_STR)));
    remaining-=take;
  }
  if(remaining>0n) throw new Error("Lock amount exceeds your LP token balances.");
  return tx;
}
// Timed lock transaction (Jupiter Lock escrow program, simulation-verified):
// create escrow token account, create_vesting_escrow_v2 with a single cliff
// at the unlock date (full amount claimable at the cliff, cancel/recipient
// modes = None), lock label metadata, and the disclosed MiawSwap lock fee.
// The ephemeral `base` keypair derives the escrow PDA and co-signs; it is
// discarded after sending. Recipient is the locker’s own wallet.
async function buildTimedLockTx(lpMintStr,lpDecimals,amountRaw,unlockTs){
  await ensureTokenLibs();
  const owner=new PK2(pubkey.toBase58());
  const lpMint=new PK2(lpMintStr);
  const bal=await fetchUserBalance(lpMintStr);
  const programId=new PK2(bal.accounts[0]?.programId||TOKEN_PROGRAM_ID_STR);
  const senderAta=await splToken.getAssociatedTokenAddress(lpMint,owner,false,programId);
  const base=Kp2.generate();
  const lockProgram=new PK2(JUP_LOCK_PROGRAM_ID);
  const [escrow]=PK2.findProgramAddressSync([new TextEncoder().encode("escrow"),base.publicKey.toBuffer()],lockProgram);
  const escrowAta=await splToken.getAssociatedTokenAddress(lpMint,escrow,true,programId);
  const [eventAuth]=PK2.findProgramAddressSync([new TextEncoder().encode("__event_authority")],lockProgram);
  const tx=new Tx2();
  tx.add(splToken.createAssociatedTokenAccountIdempotentInstruction(owner,senderAta,owner,lpMint,programId));
  // Consolidate LP into the sender ATA (the escrow pulls from one account).
  let ataHave=0n;
  bal.accounts.forEach(a=>{ if(a.address===senderAta.toBase58()) ataHave=a.amountRaw; });
  if(ataHave<amountRaw){
    let need=amountRaw-ataHave;
    for(const acc of bal.accounts){
      if(need<=0n) break;
      if(acc.address===senderAta.toBase58()) continue;
      const take=need<acc.amountRaw?need:acc.amountRaw;
      tx.add(splToken.createTransferCheckedInstruction(new PK2(acc.address),lpMint,senderAta,owner,take,lpDecimals,[],new PK2(acc.programId||TOKEN_PROGRAM_ID_STR)));
      need-=take;
    }
    if(need>0n) throw new Error("Lock amount exceeds your LP token balances.");
  }
  tx.add(splToken.createAssociatedTokenAccountIdempotentInstruction(owner,escrowAta,escrow,lpMint,programId));
  const TI=umiWeb3.TransactionInstruction;
  const nowSec=Math.floor(Date.now()/1000);
  const args=concatBytes([u64le(nowSec),u64le(unlockTs),u64le(1n),u64le(amountRaw),u64le(0n),u64le(0n),new Uint8Array([0,0,0])]);
  tx.add(new TI({programId:lockProgram,keys:[
    {pubkey:base.publicKey,isSigner:true,isWritable:true},
    {pubkey:escrow,isSigner:false,isWritable:true},
    {pubkey:lpMint,isSigner:false,isWritable:false},
    {pubkey:escrowAta,isSigner:false,isWritable:true},
    {pubkey:owner,isSigner:true,isWritable:true},
    {pubkey:senderAta,isSigner:false,isWritable:true},
    {pubkey:owner,isSigner:false,isWritable:false},
    {pubkey:programId,isSigner:false,isWritable:false},
    {pubkey:SP2.programId,isSigner:false,isWritable:false},
    {pubkey:eventAuth,isSigner:false,isWritable:false},
    {pubkey:lockProgram,isSigner:false,isWritable:false},
  ],data:concatBytes([JUP_DISC_CREATE,args])}));
  const [meta]=PK2.findProgramAddressSync([new TextEncoder().encode("escrow_metadata"),escrow.toBuffer()],lockProgram);
  tx.add(new TI({programId:lockProgram,keys:[
    {pubkey:escrow,isSigner:false,isWritable:false},
    {pubkey:owner,isSigner:true,isWritable:true},
    {pubkey:meta,isSigner:false,isWritable:true},
    {pubkey:owner,isSigner:true,isWritable:true},
    {pubkey:SP2.programId,isSigner:false,isWritable:false},
  ],data:concatBytes([JUP_DISC_META,borshStr("MiawSwap LP Lock"),borshStr("Timed LP lock via MiawSwap"),u64le(0n)])}));
  tx.add(SP2.transfer({fromPubkey:owner,toPubkey:new PK2(PLATFORM_FEE_WALLET),lamports:MIAW_LOCK_FEE_LAMPORTS}));
  return {tx,base,escrow:escrow.toBase58()};
}
function decodeJupEscrow(bytes){
  const pk=o=>new PK2(bytes.slice(o,o+32)).toBase58();
  return {recipient:pk(8),mint:pk(40),creator:pk(72),base:pk(104),
    updateMode:bytes[137],cancelMode:bytes[138],
    cliffTime:Number(readU64le(bytes,144)),frequency:readU64le(bytes,152),
    cliffUnlock:readU64le(bytes,160),amountPerPeriod:readU64le(bytes,168),
    numberOfPeriod:readU64le(bytes,176),claimed:readU64le(bytes,184),
    vestingStart:Number(readU64le(bytes,192)),cancelledAt:Number(readU64le(bytes,200))};
}
function jupClaimable(e,nowSec){
  if(e.cancelledAt>0||nowSec<e.cliffTime) return 0n;
  let unlocked=e.cliffUnlock;
  if(e.frequency>0n&&e.numberOfPeriod>0n){
    let elapsed=BigInt(Math.floor((nowSec-e.cliffTime)/Number(e.frequency)));
    if(elapsed>e.numberOfPeriod) elapsed=e.numberOfPeriod;
    unlocked+=elapsed*e.amountPerPeriod;
  }
  const c=unlocked-e.claimed;
  return c>0n?c:0n;
}
async function buildUnlockTx(esc){
  await ensureTokenLibs();
  const owner=new PK2(pubkey.toBase58());
  const mint=new PK2(esc.mint);
  const escrow=new PK2(esc.address);
  const programId=new PK2(esc.tokenProgramId||TOKEN_PROGRAM_ID_STR);
  const escrowAta=await splToken.getAssociatedTokenAddress(mint,escrow,true,programId);
  const recipAta=await splToken.getAssociatedTokenAddress(mint,owner,false,programId);
  const lockProgram=new PK2(JUP_LOCK_PROGRAM_ID);
  const [eventAuth]=PK2.findProgramAddressSync([new TextEncoder().encode("__event_authority")],lockProgram);
  const tx=new Tx2();
  tx.add(splToken.createAssociatedTokenAccountIdempotentInstruction(owner,recipAta,owner,mint,programId));
  const TI=umiWeb3.TransactionInstruction;
  tx.add(new TI({programId:lockProgram,keys:[
    {pubkey:escrow,isSigner:false,isWritable:true},
    {pubkey:mint,isSigner:false,isWritable:false},
    {pubkey:escrowAta,isSigner:false,isWritable:true},
    {pubkey:owner,isSigner:true,isWritable:true},
    {pubkey:recipAta,isSigner:false,isWritable:true},
    {pubkey:new PK2("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),isSigner:false,isWritable:false},
    {pubkey:programId,isSigner:false,isWritable:false},
    {pubkey:eventAuth,isSigner:false,isWritable:false},
    {pubkey:lockProgram,isSigner:false,isWritable:false},
  ],data:concatBytes([JUP_DISC_CLAIM,u64le(esc.claimable),new Uint8Array([0])])}));
  return tx;
}
$("lockPositionSelect").addEventListener("change",e=>{ if(e.target.value!=="") selectLockPosition(Number(e.target.value)); });
$("lockRefreshBtn").onclick=()=>loadLockMenu();
$("lockAmount").addEventListener("input",()=>{ document.querySelectorAll(".lock-pct-chip").forEach(c=>c.classList.remove("active")); refreshLockCalc(); });
document.querySelectorAll(".lock-pct-chip").forEach(b=>b.onclick=()=>{
  const pos=lockState.sel; if(!pos) return;
  const p=Number(b.dataset.pct);
  const total=BigInt(pos.held.amountRaw);
  const raw=p===100?total:(total*BigInt(p))/100n;
  $("lockAmount").value=rawToDecimalString(raw,pos.held.decimals);
  document.querySelectorAll(".lock-pct-chip").forEach(c=>c.classList.toggle("active",c===b));
  refreshLockCalc();
});
$("lockBtn").onclick=async()=>{
  if(lockState.executing) return;
  if(!await ensureWalletConnected()){ lockStatus("err","Connect your wallet first — approve the connection in your wallet, then try again."); return; }
  const pos=lockState.sel; if(!pos){ lockStatus("err","Select an LP position first."); return; }
  const amountRaw=refreshLockCalc();
  if(!amountRaw){ lockStatus("err","Enter a valid LP amount greater than 0."); return; }
  const p=pos.pool;
  const pairLabel=`${poolSymForMint(p.mintA.address,p.mintA.symbol)} / ${poolSymForMint(p.mintB.address,p.mintB.symbol)}`;
  const locked=lockState.locked;
  const afterPct=(locked&&locked.supplyRaw&&locked.supplyRaw>0n)? Number((locked.lockedRaw+amountRaw)*10000n/locked.supplyRaw)/100 : null;
  if(lockState.type==="timed"){ await executeTimedLock(pos,amountRaw,pairLabel,afterPct); return; }
  const ok=await askConfirm("Confirm LP lock",`
    <p class="note" style="color:var(--red);margin-top:0"><b>Locking is permanent and cannot be undone.</b> These LP tokens go to the incinerator address and can never be recovered or used to withdraw liquidity again.</p>
    <div class="rows">
      <div class="row"><span>Pool</span><b>${esc(pairLabel)} · ${esc(short(p.id))}</b></div>
      <div class="row"><span>Lock amount</span><b>${esc(fmtRawAmount(amountRaw,pos.held.decimals))} LP</b></div>
      <div class="row"><span>Your LP after</span><b>${esc(fmtRawAmount(BigInt(pos.held.amountRaw)-amountRaw,pos.held.decimals))} LP</b></div>
      <div class="row"><span>LP locked after</span><b>${afterPct!=null?fmt(afterPct,2)+"% of LP supply":"—"}</b></div>
      <div class="row"><span>Destination</span><b class="mono">${INCINERATOR}</b></div>
      <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)} (+ ~0.002 SOL if the incinerator LP account is new)</b></div>
    </div>
    <p class="note" style="margin-top:10px">The underlying liquidity stays in the pool forever and keeps earning fees for the remaining LPs. Only approve if your wallet shows a transfer of exactly this LP amount.</p>`,"Lock & Sign");
  if(!ok){ lockStatus("","Lock cancelled. Nothing was sent."); return; }
  lockState.executing=true; refreshLockCalc();
  $("lockResult").innerHTML="";
  try{
    lockStatus("","Checking your latest LP balance, then sign in your wallet…");
    const freshBal=await fetchUserBalance(p.lpMint.address);
    if(amountRaw>freshBal.totalRaw) throw new Error(`You only hold ${fmtRawAmount(freshBal.totalRaw,pos.held.decimals)} LP now.`);
    const tx=await buildLockTx(p.lpMint.address,pos.held.decimals,amountRaw);
    const sig=await sendAndConfirm(tx);
    const afterLocked=await fetchLpLocked(p.lpMint.address,true).catch(()=>locked);
    lockState.locked=afterLocked;
    const successHtml=`✅ Locked ${esc(fmtRawAmount(amountRaw,pos.held.decimals))} LP · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    toast(`✅ Locked ${fmtRawAmount(amountRaw,pos.held.decimals)} LP`);
    $("lockResult").innerHTML=`
      <div class="tokcard">
        <h4>🔒 LP locked — ${esc(pairLabel)}</h4>
        <div class="rows">
          <div class="row"><span>Locked</span><b>${esc(fmtRawAmount(amountRaw,pos.held.decimals))} LP</b></div>
          <div class="row"><span>LP locked now</span><b>${afterLocked&&afterLocked.pct!=null?fmt(afterLocked.pct,2)+"% of LP supply":"—"}</b></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>
          <button class="btn-ghost btn-inline" type="button" id="lockPoolsBtn">View Pools</button>
          <button class="btn-ghost btn-inline" type="button" id="lockMyBtn">My Liquidity</button>
        </div>
      </div>`;
    $("lockPoolsBtn").onclick=()=>{ poolsBrowseCache.at=0; setLiqSegment("pools"); };
    $("lockMyBtn").onclick=()=>setLiqSegment("myliq");
    $("lockAmount").value="";
    document.querySelectorAll(".lock-pct-chip").forEach(c=>c.classList.remove("active"));
    poolsBrowseCache.at=0;
    await refreshBalance();
    await loadLockMenu();
    lockStatus("ok",successHtml);
  }catch(e){ lockStatus("err","Lock failed: "+esc(e?.message||e)); }
  finally{ lockState.executing=false; refreshLockCalc(); }
};
async function executeTimedLock(pos,amountRaw,pairLabel,afterPct){
  const p=pos.pool;
  const unlockTs=lockUnlockTs();
  if(unlockTs<=Math.floor(Date.now()/1000)+60){ lockStatus("err","Pick an unlock date at least a few minutes in the future."); return; }
  const ok=await askConfirm("Confirm timed LP lock",`
    <p class="note" style="color:var(--red);margin-top:0"><b>These LP tokens cannot be withdrawn or cancelled before the unlock date.</b> They sit in an on-chain escrow (Jupiter Lock program) and only your wallet can claim them after the unlock date. MiawSwap cannot move them.</p>
    <div class="rows">
      <div class="row"><span>Pool</span><b>${esc(pairLabel)} · ${esc(short(p.id))}</b></div>
      <div class="row"><span>Lock amount</span><b>${esc(fmtRawAmount(amountRaw,pos.held.decimals))} LP</b></div>
      <div class="row"><span>Unlock date</span><b>${esc(fmtUnlockDate(unlockTs))}</b></div>
      <div class="row"><span>Your LP after</span><b>${esc(fmtRawAmount(BigInt(pos.held.amountRaw)-amountRaw,pos.held.decimals))} LP</b></div>
      <div class="row"><span>LP locked after</span><b>${afterPct!=null?fmt(afterPct,2)+"% of LP supply":"—"}</b></div>
      <div class="row"><span>Escrow + token account rent (refundable on close)</span><b>≈ ${fmt((JUP_ESCROW_RENT+SOL_RESERVE_ATA_LAMPORTS)/1e9,6)} SOL</b></div>
      <div class="row"><span>Lock label rent</span><b>≈ ${fmt(JUP_META_RENT/1e9,6)} SOL</b></div>
      <div class="row"><span>MiawSwap lock fee</span><b>${fmt(MIAW_LOCK_FEE_LAMPORTS/1e9,4)} SOL${solUsd(MIAW_LOCK_FEE_LAMPORTS/1e9)}</b></div>
      <div class="row"><span>Network fee</span><b>≈ 0.00001 SOL</b></div>
      <div class="row"><span>Total SOL needed</span><b>≈ ${fmt(timedLockCostLamports()/1e9,4)} SOL${solUsd(timedLockCostLamports()/1e9)}</b></div>
      <div class="row"><span>Unlock cost later</span><b>Network fee only (≈ ${NET_FEE_SOL} SOL)</b></div>
    </div>
    <p class="note" style="margin-top:10px">The underlying liquidity stays in the pool and keeps earning fees for the remaining LPs while locked. Only approve if your wallet shows a transfer of exactly this LP amount plus the ${fmt(MIAW_LOCK_FEE_LAMPORTS/1e9,4)} SOL lock fee.</p>`,"Lock & Sign");
  if(!ok){ lockStatus("","Timed lock cancelled. Nothing was sent."); return; }
  lockState.executing=true; refreshLockCalc();
  $("lockResult").innerHTML="";
  try{
    lockStatus("","Checking your latest LP balance, then sign in your wallet…");
    const freshBal=await fetchUserBalance(p.lpMint.address);
    if(amountRaw>freshBal.totalRaw) throw new Error(`You only hold ${fmtRawAmount(freshBal.totalRaw,pos.held.decimals)} LP now.`);
    const solBal=await rpcCall("getBalance",[pubkey.toBase58()]).catch(()=>null);
    if(solBal&&solBal.value<timedLockCostLamports()) throw new Error(`Not enough SOL: need ≈ ${fmt(timedLockCostLamports()/1e9,4)} SOL, wallet has ${fmt(solBal.value/1e9,4)} SOL.`);
    const {tx,base,escrow}=await buildTimedLockTx(p.lpMint.address,pos.held.decimals,amountRaw,unlockTs);
    const sig=await sendAndConfirm(tx,[base]);
    const afterLocked=await fetchLpLocked(p.lpMint.address,true).catch(()=>lockState.locked);
    lockState.locked=afterLocked;
    const successHtml=`✅ Timed lock created — unlocks ${esc(fmtUnlockDate(unlockTs))} · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    toast(`✅ Locked ${fmtRawAmount(amountRaw,pos.held.decimals)} LP until ${new Date(unlockTs*1000).toLocaleDateString("en-GB",{timeZone:"Asia/Jakarta",day:"2-digit",month:"short",year:"numeric"})}`);
    $("lockResult").innerHTML=`
      <div class="tokcard">
        <h4>🔒 Timed LP lock — ${esc(pairLabel)}</h4>
        <div class="rows">
          <div class="row"><span>Locked</span><b>${esc(fmtRawAmount(amountRaw,pos.held.decimals))} LP</b></div>
          <div class="row"><span>Unlock date</span><b>${esc(fmtUnlockDate(unlockTs))}</b></div>
          <div class="row"><span>Escrow</span><b class="mono">${esc(short(escrow))}</b></div>
          <div class="row"><span>LP locked now</span><b>${esc(lockedBreakdownText(afterLocked))}</b></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://lock.jup.ag" target="_blank" rel="noopener">Verify lock ↗</a>
          <button class="btn-ghost btn-inline" type="button" id="lockPoolsBtn">View Pools</button>
          <button class="btn-ghost btn-inline" type="button" id="lockMyBtn">My Liquidity</button>
        </div>
      </div>`;
    $("lockPoolsBtn").onclick=()=>{ poolsBrowseCache.at=0; setLiqSegment("pools"); };
    $("lockMyBtn").onclick=()=>setLiqSegment("myliq");
    $("lockAmount").value="";
    document.querySelectorAll(".lock-pct-chip").forEach(c=>c.classList.remove("active"));
    poolsBrowseCache.at=0;
    await refreshBalance();
    await loadLockMenu();
    lockStatus("ok",successHtml);
  }catch(e){ lockStatus("err","Timed lock failed: "+esc(e?.message||e)); }
  finally{ lockState.executing=false; refreshLockCalc(); }
}
// ---------- My Timed Locks ----------
function myLocksStatus(kind,html){ const el=$("myLocksStatus"); if(el){ el.className="status"+(kind?" "+kind:""); el.innerHTML=html; } }
async function loadMyLocks(){
  if(!pubkey){ lockState.myLocks=[]; lockState.myLocksLoaded=false; renderMyLocks(); return; }
  myLocksStatus("","Reading your timed locks from chain…");
  try{
    await ensureTokenLibs();
    const accts=await rpcCall("getProgramAccounts",[JUP_LOCK_PROGRAM_ID,{filters:[
      {memcmp:{offset:0,bytes:JUP_LOCK_ESCROW_DISC_B58}},
      {memcmp:{offset:8,bytes:pubkey.toBase58()}},
    ],encoding:"base64"}]);
    const locks=[];
    for(const a of (accts||[])){
      const data=a.account?.data?.[0]; if(!data) continue;
      const e=decodeJupEscrow(b64ToBytes(data));
      locks.push({address:a.pubkey,...e});
    }
    // Remaining balances + decimals + token program per escrow
    if(locks.length){
      const atas=locks.map(l=>splToken.getAssociatedTokenAddressSync(new PK2(l.mint),new PK2(l.address),true).toBase58());
      const infos=await rpcCall("getMultipleAccounts",[atas,{encoding:"base64"}]).catch(()=>null);
      locks.forEach((l,i)=>{
        const info=infos?.value?.[i];
        l.remaining=0n; l.tokenProgramId=TOKEN_PROGRAM_ID_STR;
        if(info&&info.data&&info.data[0]){ const b=b64ToBytes(info.data[0]); if(b.length>=72) l.remaining=readU64le(b,64); l.tokenProgramId=info.owner||TOKEN_PROGRAM_ID_STR; }
      });
      const mints=[...new Set(locks.map(l=>l.mint))];
      const minfos=await rpcCall("getMultipleAccounts",[mints,{encoding:"base64"}]).catch(()=>null);
      const decMap={};
      (minfos?.value||[]).forEach((info,i)=>{ if(info&&info.data&&info.data[0]){ const b=b64ToBytes(info.data[0]); decMap[mints[i]]=b[44]??9; } });
      locks.forEach(l=>{ l.decimals=decMap[l.mint]??9; });
    }
    const nowSec=Math.floor(Date.now()/1000);
    locks.forEach(l=>{ l.claimable=jupClaimable(l,nowSec); l.total=l.cliffUnlock+l.amountPerPeriod*l.numberOfPeriod; });
    locks.sort((a,b)=>a.cliffTime-b.cliffTime);
    lockState.myLocks=locks; lockState.myLocksLoaded=true;
    renderMyLocks();
    myLocksStatus(locks.length?"ok":"",locks.length?`${locks.length} timed lock${locks.length===1?"":"s"} found for this wallet.`:"No timed locks for this wallet yet. Create one above with the Timed lock type.");
  }catch(e){ myLocksStatus("err","Could not load timed locks: "+esc(e?.message||e)); }
}
function lockPoolLabel(mint){
  const pos=(lockState.positions||[]).find(p=>p.pool.lpMint.address===mint);
  if(pos) return `${poolSymForMint(pos.pool.mintA.address,pos.pool.mintA.symbol)} / ${poolSymForMint(pos.pool.mintB.address,pos.pool.mintB.symbol)} LP`;
  const pool=(poolsBrowseCache.pools||[]).find(p=>p.lpMint===mint);
  if(pool) return `${pool.symA} / ${pool.symB} LP`;
  const tok=TOKENS.find(t=>t.mint===mint);
  return tok?tok.symbol+" (locked token)":"Token "+short(mint);
}
function renderMyLocks(){
  const el=$("myLocksList"); if(!el) return;
  if(!pubkey){ el.innerHTML=""; myLocksStatus("","Connect your wallet to see your timed locks."); return; }
  if(!lockState.myLocksLoaded){ el.innerHTML=""; return; }
  const locks=lockState.myLocks;
  if(!locks.length){ el.innerHTML=`<div class="empty">No timed locks yet.</div>`; return; }
  const nowSec=Math.floor(Date.now()/1000);
  el.innerHTML=locks.map((l,i)=>{
    const cancelled=l.cancelledAt>0;
    const done=!cancelled&&l.remaining===0n&&l.claimable===0n;
    const unlockable=!cancelled&&l.claimable>0n;
    const status=cancelled?"Cancelled":done?"Fully claimed":unlockable?"Unlockable now":`Locked until ${fmtUnlockDate(l.cliffTime)}`;
    return `<div class="tokcard" style="margin-top:10px">
      <h4 style="margin:0 0 6px">🔒 ${esc(lockPoolLabel(l.mint))}</h4>
      <div class="rows">
        <div class="row"><span>Locked amount</span><b>${esc(fmtRawAmount(l.remaining,l.decimals))} LP</b></div>
        <div class="row"><span>Claimable now</span><b>${esc(fmtRawAmount(l.claimable,l.decimals))} LP</b></div>
        <div class="row"><span>Unlock date</span><b>${esc(fmtUnlockDate(l.cliffTime))}</b></div>
        <div class="row"><span>Status</span><b>${esc(status)}</b></div>
        <div class="row"><span>Escrow</span><b class="mono">${esc(short(l.address))}</b></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <button class="btn-ghost btn-inline" type="button" data-unlock="${i}" ${unlockable&&!lockState.unlocking?"":"disabled"}>🔓 Unlock ${unlockable?esc(fmtRawAmount(l.claimable,l.decimals))+" LP":""}</button>
        <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/account/${l.address}" target="_blank" rel="noopener">View escrow ↗</a>
      </div>
    </div>`;
  }).join("");
  el.querySelectorAll("[data-unlock]").forEach(btn=>btn.onclick=()=>unlockLock(Number(btn.dataset.unlock)));
}
async function unlockLock(idx){
  if(lockState.unlocking) return;
  const l=lockState.myLocks[idx]; if(!l||l.claimable<=0n) return;
  if(!await ensureWalletConnected()){ myLocksStatus("err","Connect your wallet first — approve the connection in your wallet, then try again."); return; }
  const ok=await askConfirm("Confirm unlock",`
    <p class="note" style="margin-top:0">Claim your unlocked LP tokens back to this wallet. Unlocking costs only the Solana network fee (≈ ${NET_FEE_SOL} SOL) — MiawSwap charges no unlock fee.</p>
    <div class="rows">
      <div class="row"><span>Lock</span><b>${esc(lockPoolLabel(l.mint))}</b></div>
      <div class="row"><span>Claim amount</span><b>${esc(fmtRawAmount(l.claimable,l.decimals))} LP</b></div>
      <div class="row"><span>Unlock date</span><b>${esc(fmtUnlockDate(l.cliffTime))}</b></div>
      <div class="row"><span>Escrow</span><b class="mono">${esc(short(l.address))}</b></div>
      <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
    </div>
    <p class="note" style="margin-top:10px">Only approve if your wallet shows a claim of exactly this LP amount to your own wallet.</p>`,"Unlock & Sign");
  if(!ok){ myLocksStatus("","Unlock cancelled. Nothing was sent."); return; }
  lockState.unlocking=true; renderMyLocks();
  try{
    myLocksStatus("","Sign the unlock in your wallet…");
    const tx=await buildUnlockTx(l);
    const sig=await sendAndConfirm(tx);
    toast(`🔓 Unlocked ${fmtRawAmount(l.claimable,l.decimals)} LP`);
    myLocksStatus("ok",`✅ Unlocked ${esc(fmtRawAmount(l.claimable,l.decimals))} LP · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`);
    poolsBrowseCache.at=0;
    await refreshBalance();
    await loadMyLocks();
    if(lockState.sel) lockState.locked=await fetchLpLocked(lockState.sel.pool.lpMint.address,true).catch(()=>lockState.locked);
    renderLockSummary(); refreshLockCalc();
  }catch(e){ myLocksStatus("err","Unlock failed: "+esc(e?.message||e)); }
  finally{ lockState.unlocking=false; renderMyLocks(); }
}
document.querySelectorAll("[data-locktype]").forEach(b=>b.onclick=()=>{ lockState.type=b.dataset.locktype; renderLockTypeUI(); renderLockSummary(); refreshLockCalc(); });
document.querySelectorAll(".lock-days-chip").forEach(b=>b.onclick=()=>{
  lockState.days=b.dataset.days==="custom"?"custom":Number(b.dataset.days);
  if(lockState.days==="custom"&&!lockState.customTs){
    const d=new Date(Date.now()+7*86400000); d.setSeconds(0,0);
    lockState.customTs=Math.floor(d.getTime()/1000);
    const inp=$("lockCustomDate"); if(inp) inp.value=new Date(lockState.customTs*1000-new Date().getTimezoneOffset()*60000).toISOString().slice(0,16);
  }
  renderLockTypeUI(); renderLockSummary(); refreshLockCalc();
});
$("lockCustomDate")?.addEventListener("change",e=>{
  const v=e.target.value; lockState.customTs=v?Math.floor(new Date(v).getTime()/1000):0;
  renderLockTypeUI(); renderLockSummary(); refreshLockCalc();
});
$("myLocksRefreshBtn")?.addEventListener("click",()=>loadMyLocks());
renderLockTypeUI();
renderLockSummary(); refreshLockCalc(); renderMyLocks();

async function withdrawLp(pos, pct){
  if(liqBusy) return;
  if(!await ensureWalletConnected()){ liqStatusMsg("Connect your wallet first — approve the connection in your wallet, then try again.", "status err"); return; }
  liqBusy=true;
  try{
    if(!RL) liqStatusMsg("Loading liquidity tools… (one-time download of about 900 KB)");
    const raydium=await ensureRaydium();
    const ownerPk=new LW3.PublicKey(pubkey.toBase58());
    liqStatusMsg("Loading pool data from chain…");
    const {poolInfo,poolKeys,rpcData}=await raydium.cpmm.getPoolInfoFromRpc(pos.pool.id);
    let lpBalanceRaw=new RL.BN(pos.held.amountRaw);
    try{
      const lpAta=RL.getAssociatedTokenAddressSync(new LW3.PublicKey(poolInfo.lpMint.address), ownerPk, false, RL.TOKEN_PROGRAM_ID);
      const balInfo=await lconn.getTokenAccountBalance(lpAta).catch(()=>null);
      if(balInfo&&balInfo.value&&balInfo.value.amount!=null) lpBalanceRaw=new RL.BN(balInfo.value.amount);
    }catch(_){ /* fall back to the loaded balance; preflight still guards */ }
    if(lpBalanceRaw.isZero()) throw new Error("No LP tokens for this pool in your wallet anymore — refresh My Liquidity.");
    const lpBurn=lpBalanceRaw.mul(new RL.BN(pct)).div(new RL.BN(100));
    if(lpBurn.isZero()) throw new Error("LP amount too small to withdraw.");
    const supply=rpcData.lpAmount;
    const slipMul=new RL.BN(10000-liqSlippageBps);
    const estA=rpcData.baseReserve.mul(lpBurn).div(supply);
    const estB=rpcData.quoteReserve.mul(lpBurn).div(supply);
    const minA=estA.mul(slipMul).div(new RL.BN(10000));
    const minB=estB.mul(slipMul).div(new RL.BN(10000));
    const symOf=m=> m.address===WSOL_MINT? "SOL" : (m.symbol||short(m.address));
    const decA=poolInfo.mintA.decimals, decB=poolInfo.mintB.decimals;
    const ok=await askConfirm("Confirm Withdraw Liquidity", `
      <div class="confirm-rows">
        <div class="row"><span>Withdraw</span><b>${pct}% · ${fmt(Number(lpBurn.toString())/Math.pow(10,pos.held.decimals),6)} LP</b></div>
        <div class="row"><span>You receive (estimated)</span><b>≈ ${fmt(Number(estA.toString())/Math.pow(10,decA),6)} ${esc(symOf(poolInfo.mintA))} + ${fmt(Number(estB.toString())/Math.pow(10,decB),6)} ${esc(symOf(poolInfo.mintB))}</b></div>
        <div class="row"><span>Minimum received</span><b>${fmt(Number(minA.toString())/Math.pow(10,decA),6)} ${esc(symOf(poolInfo.mintA))} + ${fmt(Number(minB.toString())/Math.pow(10,decB),6)} ${esc(symOf(poolInfo.mintB))}</b></div>
        <div class="row"><span>Slippage tolerance</span><b>${fmt(liqSlippageBps/100,2)}%</b></div>
        <div class="row"><span>Pool</span><b style="word-break:break-all">${esc(poolInfo.id)}</b></div>
        <div class="row"><span>Costs</span><b>network ~0.000005 SOL (+ rent if a token account is new)</b></div>
      </div>
      <p class="note" style="margin-top:12px">LP tokens are burned and the underlying tokens return to your wallet. This site never holds your funds.</p>`, "Confirm & Sign");
    if(!ok){ liqStatusMsg("Cancelled — nothing was signed."); return; }
    const mintA=new LW3.PublicKey(poolInfo.mintA.address), mintB=new LW3.PublicKey(poolInfo.mintB.address), lpMint=new LW3.PublicKey(poolInfo.lpMint.address);
    const states=await ataStates(ownerPk,[
      {mint:poolInfo.mintA.address, programId:poolInfo.mintA.programId},
      {mint:poolInfo.mintB.address, programId:poolInfo.mintB.programId},
      {mint:poolInfo.lpMint.address, programId:TOKEN_PROGRAM_ID_STR},
    ]);
    const stA=states.get(poolInfo.mintA.address), stB=states.get(poolInfo.mintB.address), stLp=states.get(poolInfo.lpMint.address);
    const tx=new LW3.Transaction();
    addComputeBudget(tx, 400000);
    if(!stA.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, stA.ata, ownerPk, mintA, new LW3.PublicKey(poolInfo.mintA.programId)));
    if(!stB.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, stB.ata, ownerPk, mintB, new LW3.PublicKey(poolInfo.mintB.programId)));
    if(!stLp.exists) tx.add(RL.createAssociatedTokenAccountIdempotentInstruction(ownerPk, stLp.ata, ownerPk, lpMint, RL.TOKEN_PROGRAM_ID));
    tx.add(RL.makeWithdrawCpmmInInstruction(
      new LW3.PublicKey(poolInfo.programId), ownerPk, new LW3.PublicKey(poolKeys.authority), new LW3.PublicKey(poolInfo.id),
      stLp.ata, stA.ata, stB.ata, new LW3.PublicKey(poolKeys.vault.A), new LW3.PublicKey(poolKeys.vault.B),
      mintA, mintB, lpMint, lpBurn, minA, minB
    ));
    // Unwrap SOL proceeds when the WSOL account held nothing before this transaction
    if(poolInfo.mintA.address===WSOL_MINT && stA.amountRaw.isZero()) tx.add(RL.createCloseAccountInstruction(stA.ata, ownerPk, ownerPk, [], RL.TOKEN_PROGRAM_ID));
    if(poolInfo.mintB.address===WSOL_MINT && stB.amountRaw.isZero()) tx.add(RL.createCloseAccountInstruction(stB.ata, ownerPk, ownerPk, [], RL.TOKEN_PROGRAM_ID));
    liqStatusMsg(`Waiting for signature in ${esc(activeWallet?.name||"your wallet")}… review the transaction details before approving.`);
    const sig=await sendLiqTx(tx);
    liqStatusMsg(`✅ Liquidity withdrawn on mainnet. Tokens are back in your wallet.<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`, "status ok");
    refreshBalance(); fetchLiq(); loadLpPositions().catch(()=>{});
  }catch(e){
    liqStatusMsg("Withdraw failed/cancelled: "+esc(e?.message||e)+". No funds move if the transaction was not sent; check the transaction explorer if you already approved in your wallet.", "status err");
  }finally{ liqBusy=false; }
}

// Local notes recorder (browser-only notes, kept as a fallback display)
const POS_KEY="solana-dex-positions";
function loadPos(){ try{return JSON.parse(localStorage.getItem(POS_KEY)||"[]")}catch(_){return[]} }
function savePos(p){ localStorage.setItem(POS_KEY,JSON.stringify(p)); }
function renderPos(){
  const list=loadPos(); const el=$("posList");
  if(!list.length){ el.innerHTML='<div class="empty">No notes yet. Record a pair here if you want a local reminder.</div>'; return; }
  el.innerHTML=list.map((p,i)=>`<div class="pos"><h4>${esc(p.pair)}</h4><div class="note" style="margin-top:0">${esc(p.aAmt)} ${esc(p.aSym)} + ${esc(p.bAmt)} ${esc(p.bSym)}<br>Estimated total: ${esc(p.total)}<br>Recorded: ${esc(p.date)}</div><button class="del" type="button" data-del="${i}">Delete note</button></div>`).join("");
  el.querySelectorAll("[data-del]").forEach(b=>b.onclick=()=>{ const p=loadPos(); p.splice(Number(b.dataset.del),1); savePos(p); renderPos(); });
}
$("recordPosBtn").onclick=()=>{
  const a=bySymbol[liqASym], b=bySymbol[liqBSym];
  const aAmt=$("liqAmountA").value;
  if(liqBAmountNum==null){ liqStatusMsg("Wait for the live ratio before recording a note.", "status err"); return; }
  const p=loadPos();
  p.unshift({pair:`${a.symbol}/${b.symbol}`,aAmt,aSym:a.symbol,bAmt:fmt(liqBAmountNum,6),bSym:b.symbol,total:$("liqTotal").textContent,date:new Date().toLocaleString("en-US")});
  savePos(p); renderPos();
  liqStatusMsg("Note recorded in this browser. Your on-chain position is under My Liquidity Positions above.", "status ok");
  toast("Note recorded");
};
safeInit("positions", renderPos);

// Market card — altcoin board with live prices
const STABLE_SYMS=new Set(["USDC","USDT","PYUSD","USDG","USD1","USDe","EURC","jlUSDC","jlUSDT","JupUSD","jlUSDGO","USDGO","USX","OUSD","sUSDai","USDS","CASH"]);
const MEME_SYMS=new Set(["Bonk","WIF","POPCAT","MEW","BOME","PENGU","Fartcoin","TRUMP","MELANIA","PUMP","YZY","TROLL","ANSEM","neet","pippin","Ban","SAMO","PONKE","SLERF","MYRO","WEN","MANEKI","GIGA","RETARDIO","MOTHER","DADDY","ai16z","GOAT","MOODENG","Pnut","ACT","ZEREBRO","swarms","arc","VINE","LIBRA","jellyjelly","House","USELESS","CHILLGUY","DOG","CAT","FWOG","SIGMA","GRIFFAIN","NEIRO","MUMU","POPDOG","SPX","JUICED","STONK","ANTFUN","BIRB","HODL","CATE","PEPE","DOGE","SHIB"]);
function fmtMarketPrice(p){
  if(p==null||!isFinite(p)) return "—";
  if(p>=1) return fmtUsd(p);
  let s=Number(p).toPrecision(4);
  if(s.includes("e")){
    const [mant,exp]=s.split("e"); const e=parseInt(exp,10);
    const digits=mant.replace(".","").replace("-","");
    if(e<0) s="0."+"0".repeat(-e-1)+digits;
    else s=digits+"0".repeat(e-(digits.length-1));
    s=s.replace(/0+$/,"").replace(/\.$/,"");
  }
  return "$"+s;
}
function fmtCompactUsd(n){
  if(n==null||!isFinite(n)) return "";
  if(n>=1e9) return "$"+(n/1e9).toFixed(2)+"B";
  if(n>=1e6) return "$"+(n/1e6).toFixed(2)+"M";
  if(n>=1e3) return "$"+(n/1e3).toFixed(1)+"K";
  return fmtUsd(n);
}
function marketChange(t){
  const m=marketData[t.mint];
  return m&&m.priceChange24h!=null&&isFinite(m.priceChange24h)?m.priceChange24h:null;
}

// ---- Price charts (candlesticks via same-origin /api/chart proxy) ----
// The proxy absorbs upstream rate limits + caching server-side, so a slow
// phone makes one small request. Client adds timeouts, retries, dedupe,
// and a localStorage candle cache for instant paint.
const proxyInflight=new Map();
const sleepMs=ms=>new Promise(r=>setTimeout(r,ms));

async function proxyJson(path, opts={}){
  const timeoutMs=opts.timeoutMs||55000, maxAttempts=opts.attempts||3;
  const key=path+"|"+timeoutMs+"|"+maxAttempts;
  if(proxyInflight.has(key)) return proxyInflight.get(key);
  const run=async()=>{
    let lastErr=null;
    for(let attempt=0; attempt<maxAttempts; attempt++){
      const ctrl=("AbortController" in window)?new AbortController():null;
      const timer=ctrl?setTimeout(()=>ctrl.abort(),timeoutMs):null;
      try{
        const t0=performance.now();
        const r=await fetch(path, ctrl?{signal:ctrl.signal}:undefined);
        if(timer) clearTimeout(timer);
        if(r.status===429||r.status>=500){ lastErr=new Error(r.status===429?"rate":"HTTP "+r.status); await sleepMs([1200,3000][attempt]||3000); continue; }
        if(!r.ok) throw new Error("HTTP "+r.status);
        const j=await r.json();
        try{ const rt=performance.getEntriesByName(new URL(path,location.href).href).pop(); if(rt&&rt.transferSize>0) noteLinkSample(rt.transferSize, Math.max(1,rt.duration)); else noteLinkSample(JSON.stringify(j).length, performance.now()-t0); }catch(_){}
        return j;
      }catch(e){
        if(timer) clearTimeout(timer);
        if(e&&/^HTTP 4/.test(e.message)) throw e;
        lastErr=e; await sleepMs([1200,3000][attempt]||3000);
      }
    }
    throw lastErr||new Error("fetch");
  };
  const p=run(); proxyInflight.set(key,p);
  p.then(()=>proxyInflight.delete(key),()=>proxyInflight.delete(key));
  return p;
}
function candlesFromArrays(arr){
  return (arr||[]).map(x=>({t:x[0],o:x[1],h:x[2],l:x[3],c:x[4],v:x[5]||0}))
    .filter(x=>isFinite(x.c)&&x.c>0&&isFinite(x.o)&&isFinite(x.h)&&isFinite(x.l));
}
// localStorage candle cache: instant paint on slow connections.
const LS_CANDLES="catswap-candles-v1";
function lsLoadCandles(key){
  try{
    const raw=localStorage.getItem(LS_CANDLES); if(!raw) return null;
    const obj=JSON.parse(raw); const hit=obj&&obj[key];
    if(hit&&Array.isArray(hit.c)&&hit.c.length>=2) return {at:hit.at||0, candles:candlesFromArrays(hit.c)};
  }catch(_){}
  return null;
}
function lsSaveCandles(key, candles){
  try{
    const raw=localStorage.getItem(LS_CANDLES);
    const obj=raw?JSON.parse(raw):{};
    obj[key]={at:Date.now(), c:candles.map(c=>[c.t,c.o,c.h,c.l,c.c,c.v])};
    const keys=Object.keys(obj);
    if(keys.length>60){ keys.sort((a,b)=>(obj[a].at||0)-(obj[b].at||0)); keys.slice(0,keys.length-60).forEach(k=>delete obj[k]); }
    localStorage.setItem(LS_CANDLES, JSON.stringify(obj));
  }catch(_){}
}
// Persisted pair pools: on repeat opens the chart requests ohlcv
// immediately with the remembered pool while the pools list refreshes
// in the background — first render never waits on pool discovery.
const LS_POOLS="catswap-pools-v1";
function lsLoadPool(pairKey){
  try{
    const raw=localStorage.getItem(LS_POOLS); if(!raw) return null;
    const hit=JSON.parse(raw)?.[pairKey];
    if(hit&&hit.pool&&hit.side) return hit;
  }catch(_){}
  return null;
}
function lsSavePool(pairKey, rec){
  try{
    const raw=localStorage.getItem(LS_POOLS);
    const obj=raw?JSON.parse(raw):{};
    obj[pairKey]={pool:rec.pool, side:rec.side, at:Date.now()};
    const keys=Object.keys(obj);
    if(keys.length>60){ keys.sort((a,b)=>(obj[a].at||0)-(obj[b].at||0)); keys.slice(0,keys.length-60).forEach(k=>delete obj[k]); }
    localStorage.setItem(LS_POOLS, JSON.stringify(obj));
  }catch(_){}
}
// Client mirror of the server pickPool: same-pair pool first (by
// reserve), else the deepest pool containing the base token.
function pickPairPoolClient(pools, baseMint, quoteMint){
  let bestPair=null, bestAny=null;
  for(const p of pools||[]){
    let side=null, other="";
    if((p.base||"").endsWith(baseMint)){ side="base"; other=p.quote||""; }
    else if((p.quote||"").endsWith(baseMint)){ side="quote"; other=p.base||""; }
    if(!side) continue;
    const rec={pool:p.pool, side, attrs:{
      token_price_usd:p.price, price_change_percentage:{h24:p.chg24},
      volume_usd:{h24:p.vol24}, reserve_in_usd:p.reserve}};
    if(!bestAny||p.reserve>bestAny._reserve) bestAny={...rec,_reserve:p.reserve};
    if(other.endsWith(quoteMint)&&(!bestPair||p.reserve>bestPair._reserve)) bestPair={...rec,_reserve:p.reserve};
  }
  const best=bestPair||bestAny;
  if(best) delete best._reserve;
  return best;
}
const CHART_TFS = {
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
let chartTf="1D";
const chartPoolCache=new Map(); // mint -> {pool, side} | null
const chartSupplyCache=new Map(); // mint -> ui supply number | null
const chartVolCache=new Map();  // mint -> {at, vol24}
let chartDrawState=null;        // {canvas, candles, geom} for crosshair redraw
async function tokenBalanceUi(mint){
  if(!pubkey) return null;
  try{
    const res=await rpcCall("getTokenAccountsByOwner",[pubkey.toBase58(),{mint},{encoding:"jsonParsed"}]);
    let sum=0, found=false;
    (res?.value||[]).forEach(acc=>{ const ui=acc?.account?.data?.parsed?.info?.tokenAmount?.uiAmount; if(ui!=null&&isFinite(ui)){ sum+=ui; found=true; } });
    return found?sum:0;
  }catch(_){ return null; }
}
async function fetchOhlcv(pool, side, tfKey, win){
  const j=await proxyJson(`/api/chart?type=ohlcv&pool=${encodeURIComponent(pool)}&side=${side}&tf=${encodeURIComponent(tfKey)}${win?`&win=${win}`:""}`,{timeoutMs:win?12000:25000,attempts:win?1:2});
  const candles=candlesFromArrays(j.candles);
  candles._partial=!!j.partial;
  return candles;
}
async function chartPoolFor(mint){
  if(chartPoolCache.has(mint)) return chartPoolCache.get(mint);
  let found=null, best=-1;
  const j=await proxyJson(`/api/chart?type=pools&mint=${encodeURIComponent(mint)}`,{timeoutMs:20000,attempts:2});
  (j.pools||[]).forEach(p=>{
    let side=null;
    if((p.base||"").endsWith(mint)) side="base"; else if((p.quote||"").endsWith(mint)) side="quote";
    if(!side) return;
    if(p.reserve>best){ best=p.reserve; found={pool:p.pool, side}; }
  });
  chartPoolCache.set(mint, found);
  return found;
}
const jupMcapCache=new Map(); // mint -> {at, mcap}
async function jupiterMcap(mint){
  const hit=jupMcapCache.get(mint);
  if(hit && Date.now()-hit.at<300000) return hit.mcap;
  let mcap=null;
  try{
    const r=await fetch("https://lite-api.jup.ag/tokens/v2/search?query="+encodeURIComponent(mint));
    if(r.ok){
      const arr=await r.json();
      const h=(Array.isArray(arr)?arr:[]).find(t=>t.id===mint);
      if(h&&h.mcap!=null&&isFinite(h.mcap)&&h.mcap>0) mcap=h.mcap;
    }
  }catch(_){}
  jupMcapCache.set(mint,{at:Date.now(),mcap});
  return mcap;
}
const hourly24Cache=new Map(); // pool|side -> {at, hi, lo, vol24}
async function hourly24(pool, side){
  const key=pool+"|"+side;
  const hit=hourly24Cache.get(key);
  if(hit && Date.now()-hit.at<300000) return hit;
  const candles=await fetchOhlcv(pool, side, "1H");
  const last24=candles.slice(-24);
  const out={at:Date.now(),
    hi:last24.length?Math.max(...last24.map(c=>c.h)):null,
    lo:last24.length?Math.min(...last24.map(c=>c.l)):null,
    vol24:last24.length?last24.reduce((s,c)=>s+(c.v||0),0):null};
  hourly24Cache.set(key,out);
  return out;
}
async function chartStats(mint, price){
  // Market cap: Jupiter's mcap first. GT pool attrs derive SOL's mcap from
  // the WSOL wrapped supply (~$0.79B) — wrong; never use them. Fallback is
  // price x supply for non-WSOL tokens only; otherwise show nothing.
  let mcap=await jupiterMcap(mint);
  if(mcap==null && mint!==WSOL_MINT){
    try{
      let supply=chartSupplyCache.get(mint);
      if(supply===undefined){
        const r=await rpcCall("getTokenSupply",[mint]);
        supply=r?.value?.uiAmount!=null?Number(r.value.uiAmount):null;
        chartSupplyCache.set(mint, supply);
      }
      if(supply!=null&&price!=null&&isFinite(price)) mcap=supply*price;
    }catch(_){}
  }
  let vol24=null, hi24=null, lo24=null;
  try{
    const p=await chartPoolFor(mint);
    if(p){ const h=await hourly24(p.pool,p.side); vol24=h.vol24; hi24=h.hi; lo24=h.lo; }
  }catch(_){}
  return {mcap, vol24, hi24, lo24};
}
function fmtChartTime(ts, tfKey){
  const d=new Date(ts*1000);
  if(CHART_TFS[tfKey]&&CHART_TFS[tfKey].tf==="day") return d.toLocaleDateString("en-GB",{day:"2-digit",month:"short"});
  if(tfKey==="1W"||tfKey==="1M") return d.toLocaleDateString("en-GB",{day:"2-digit",month:"short"});
  return d.toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit"});
}
// Y-axis range with a minimum span. Without this, a single forming
// candle auto-scales its own wick to ~full height (a 0.27% seed-to-tick
// drift rendered as a giant vertical line on GRASS 1W): the axis must
// always span at least 0.5% of price (1% while only a few candles
// exist), so small real moves stay visibly small and the live price
// line actually travels instead of the axis chasing it.
// Hysteresis (2026-12-18 glitch fix): the axis expands instantly when
// data exceeds it, but only shrinks when the target span is <72% of
// the current span, easing 25% per frame — recomputing the axis from
// the live price every frame made grid/labels chase the price and
// the whole chart visibly jump on slow phones.
let axisCache={key:null,min:0,max:0};
function chartAxisRange(candles, livePrice, key){
  let min=Infinity, max=-Infinity;
  for(let i=0;i<candles.length;i++){ const c=candles[i]; if(c.l<min)min=c.l; if(c.h>max)max=c.h; }
  if(livePrice!=null&&isFinite(livePrice)){ if(livePrice<min)min=livePrice; if(livePrice>max)max=livePrice; }
  const ref=(livePrice!=null&&isFinite(livePrice)&&livePrice>0)?livePrice:(candles.length?candles[candles.length-1].c:(min+max)/2);
  const minRange=Math.abs(ref)*(candles.length<5?0.01:0.005);
  if(!(max-min>=minRange)){ const mid=(min+max)/2; min=mid-minRange/2; max=mid+minRange/2; }
  const pad=(max-min)*0.05; min-=pad; max+=pad;
  if(key==null) return {min,max};
  const ac=axisCache;
  if(ac.key!==key){ axisCache={key,min,max}; return axisCache; }
  let cMin=ac.min, cMax=ac.max;
  if(min<cMin)cMin=min;
  if(max>cMax)cMax=max;
  const span=cMax-cMin, tSpan=max-min;
  if(tSpan<span*0.72){ cMin+=(min-cMin)*0.25; cMax+=(max-cMax)*0.25; }
  ac.min=cMin; ac.max=cMax;
  return ac;
}
function drawCandles(canvas, candles, hoverIdx, H=220, tfKey=chartTf, live=null){
  const dpr=window.devicePixelRatio||1;
  const w=canvas.clientWidth||300, priceH=H-62, volH=34, gap=6, axisH=H-priceH-volH-gap;
  // Only realloc the backing store when the size actually changes:
  // assigning canvas.width every frame cleared + reallocated the
  // canvas (flicker + GC churn + long tasks on low-end Android).
  const cwPx=Math.round(w*dpr), chPx=Math.round(H*dpr);
  if(canvas.width!==cwPx||canvas.height!==chPx){ canvas.width=cwPx; canvas.height=chPx; }
  const ctx=canvas.getContext("2d"); if(!ctx) return;
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,w,H);
  const padR=52, plotW=w-padR;
  const {min,max}=chartAxisRange(candles, live?live.price:null, liveChart.key?liveChart.key+"|"+tfKey:null);
  const Y=v=>priceH-((v-min)/(max-min))*priceH;
  // Right-align candles like an exchange chart: with few candles the
  // forming candle sits at the right edge (where the live line/chip
  // are), not stranded mid-plot. >=24 candles behave as before.
  const n=candles.length, slot=plotW/Math.max(n,24);
  // Pre-history (n<5): the lone forming candle gets a chunky body —
  // at normal width a flat-price candle is a 3px sliver at the right
  // edge that reads as "nothing drawn" (Mica's 16:54 WIB screenshot).
  const bw=n<5?Math.max(7,Math.min(12,slot*0.8)):Math.max(1,Math.min(10,slot*0.65));
  const x0=plotW-slot*n;
  const X=i=>x0+slot*i+slot/2;
  // grid + price labels
  ctx.font="10px sans-serif"; ctx.textBaseline="middle";
  for(let g=0;g<=4;g++){
    const v=min+(max-min)*g/4, y=Y(v);
    ctx.strokeStyle="rgba(154,163,186,.14)"; ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(plotW,y); ctx.stroke();
    ctx.fillStyle="rgba(154,163,186,.9)"; ctx.fillText(fmtMarketPrice(v).replace("$",""), plotW+4, y);
  }
  let maxV=1e-12;
  for(let i=0;i<candles.length;i++){ if(candles[i].v>maxV)maxV=candles[i].v; }
  const volY0=priceH+gap;
  candles.forEach((c,i)=>{
    const up=c.c>=c.o, col=up?"#14f195":"#ff5c7a", x=X(i);
    ctx.strokeStyle=col; ctx.lineWidth=1;
    let wTop=Y(c.h), wBot=Y(c.l);
    // Pre-history: guarantee a visible wick span even when the price
    // has not moved yet (flat ticks collapse h/l to one pixel row).
    if(n<5&&wBot-wTop<12){ const mid=(wTop+wBot)/2; wTop=mid-6; wBot=mid+6; }
    ctx.beginPath(); ctx.moveTo(x,wTop); ctx.lineTo(x,wBot); ctx.stroke();
    const yO=Y(c.o), yC=Y(c.c);
    ctx.fillStyle=col;
    // Forming candle before history: a 1-3px body reads as "nothing
    // drawn" — give the lone live candle a 7px minimum body.
    const minBody=(n<5)?7:1;
    ctx.fillRect(x-bw/2, Math.min(yO,yC), bw, Math.max(minBody,Math.abs(yC-yO)));
    ctx.globalAlpha=0.45;
    const vh=(c.v/maxV)*volH;
    ctx.fillRect(x-bw/2, volY0+volH-vh, bw, vh);
    ctx.globalAlpha=1;
  });
  // Tick trail (pre-history): the accepted live ticks as a polyline
  // ending at the forming candle, so motion is visible from the
  // first seconds on slow links.
  if(live&&live.trail&&live.trail.length>=1&&n<5){
    // Trail with area fill + per-tick dots: a bare 1.6px polyline at
    // a flat price hides exactly under the dashed live line, so the
    // chart looked empty. Dots + fill make every tick visible.
    const tr=live.trail, xEnd=X(n-1), span=Math.min(plotW*0.6, Math.max(24, tr.length*4));
    const colT=live.up?"#14f195":"#ff5c7a";
    const ptX=i=>tr.length<2?xEnd:xEnd-span+span*(i/(tr.length-1));
    ctx.globalAlpha=0.13; ctx.fillStyle=colT;
    ctx.beginPath();
    tr.forEach((p,i)=>{ const x=ptX(i), y=Y(p); if(i===0)ctx.moveTo(x,y); else ctx.lineTo(x,y); });
    ctx.lineTo(xEnd,priceH); ctx.lineTo(ptX(0),priceH); ctx.closePath(); ctx.fill();
    ctx.globalAlpha=0.95; ctx.strokeStyle=colT; ctx.lineWidth=2.2;
    ctx.beginPath();
    tr.forEach((p,i)=>{ const x=ptX(i), y=Y(p); if(i===0)ctx.moveTo(x,y); else ctx.lineTo(x,y); });
    ctx.stroke();
    ctx.fillStyle=colT;
    tr.forEach((p,i)=>{ ctx.beginPath(); ctx.arc(ptX(i),Y(p),1.9,0,Math.PI*2); ctx.fill(); });
    ctx.globalAlpha=1;
  }
  // time labels: first / middle / last
  ctx.fillStyle="rgba(154,163,186,.9)"; ctx.textBaseline="top";
  [0,Math.floor(n/2),n-1].forEach(i=>{
    const label=fmtChartTime(candles[i].t, tfKey);
    const tw=ctx.measureText(label).width;
    ctx.fillText(label, Math.max(0,Math.min(X(i)-tw/2, plotW-tw)), priceH+gap+volH+3);
  });
  if(hoverIdx!=null&&candles[hoverIdx]){
    const x=X(hoverIdx);
    ctx.strokeStyle="rgba(236,238,246,.35)"; ctx.setLineDash([4,4]);
    ctx.beginPath(); ctx.moveTo(x,0); ctx.lineTo(x,priceH+gap+volH); ctx.stroke(); ctx.setLineDash([]);
  }
  // Live overlay: dashed current-price line, pulsing dot on the last
  // candle, and a price chip on the right axis (exchange style).
  if(live&&isFinite(live.price)&&n>0){
    const col=live.up?"#14f195":"#ff5c7a", y=Y(live.price), x=X(n-1);
    ctx.strokeStyle=col; ctx.globalAlpha=0.8; ctx.setLineDash([5,4]); ctx.lineWidth=1;
    ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(plotW,y); ctx.stroke(); ctx.setLineDash([]);
    ctx.globalAlpha=0.35*(1-(live.pulse||0));
    ctx.beginPath(); ctx.arc(x,y,3+6*(live.pulse||0),0,Math.PI*2); ctx.stroke();
    ctx.globalAlpha=1; ctx.fillStyle=col;
    ctx.beginPath(); ctx.arc(x,y,2.6,0,Math.PI*2); ctx.fill();
    const label=fmtMarketPrice(live.price).replace("$","");
    ctx.font="bold 9px sans-serif";
    const cw=Math.max(36,ctx.measureText(label).width+10), cx=w-cw-1;
    const cy=Math.max(9,Math.min(priceH-9,y));
    ctx.fillStyle=col;
    if(ctx.roundRect){ ctx.beginPath(); ctx.roundRect(cx,cy-8,cw,16,4); ctx.fill(); }
    else ctx.fillRect(cx,cy-8,cw,16);
    ctx.fillStyle="#0a0f0d"; ctx.textAlign="center"; ctx.textBaseline="middle";
    ctx.fillText(label,cx+cw/2,cy+0.5); ctx.textAlign="left";
    // Pre-history: redraw the forming candle on top of the price
    // chip (the chip sits at the same right-edge spot and covered
    // the candle body), with a light outline so it pops.
    if(n<5){
      const fc=candles[n-1], fUp=fc.c>=fc.o, fCol=fUp?"#14f195":"#ff5c7a";
      const fyO=Y(fc.o), fyC=Y(fc.c), fTop=Math.min(fyO,fyC), fH=Math.max(7,Math.abs(fyC-fyO));
      ctx.fillStyle=fCol; ctx.fillRect(x-bw/2,fTop,bw,fH);
      ctx.strokeStyle="rgba(236,238,246,.85)"; ctx.lineWidth=1;
      ctx.strokeRect(x-bw/2,fTop,bw,fH);
      ctx.strokeStyle=fCol; ctx.lineWidth=1.6;
      ctx.beginPath(); ctx.moveTo(x,Math.min(Y(fc.h),fTop-5)); ctx.lineTo(x,Math.max(Y(fc.l),fTop+fH+5)); ctx.stroke();
    }
    ctx.font="bold 9px sans-serif"; ctx.textBaseline="top";
    ctx.fillStyle=(live.stale||live.syncing)?"rgba(154,163,186,.95)":col;
    ctx.fillText(live.stale?"● DELAYED":live.syncing?"● SYNCING":"● LIVE",4,4);
  }
  chartDrawState={canvas, candles, slot, plotW, x0};
  return {slot, plotW, x0};
}
function bindCrosshair(wrap, canvas, getCandles, tfKey=chartTf, H=220){
  // Canvas is reused across pair/timeframe switches: bind listeners
  // once and read tf/H live from liveChart, so switches never stack
  // duplicate tips or stale closures.
  let tip=wrap.querySelector(".chart-tip");
  if(!tip){ tip=document.createElement("div"); tip.className="chart-tip hidden"; wrap.appendChild(tip); }
  const candlesOf=()=> (typeof getCandles==="function"? getCandles() : getCandles) || [];
  if(canvas.dataset.crosshairBound) return;
  canvas.dataset.crosshairBound="1";
  const show=(clientX)=>{
    const candles=candlesOf();
    const rect=canvas.getBoundingClientRect();
    const x=clientX-rect.left;
    const geom=(chartDrawState&&chartDrawState.canvas===canvas)?chartDrawState:null;
    if(!geom||!candles.length) return;
    let idx=Math.floor((x-(geom.x0||0))/geom.slot);
    idx=Math.max(0,Math.min(candles.length-1,idx));
    liveChart.hoverIdx=idx;
    // Coalesce pointermove storms into the rAF scheduler instead of a
    // full synchronous redraw per move event (input jank on low-end).
    requestChartDraw();
    const c=candles[idx];
    const tfNow=liveChart.tf||tfKey;
    const d=new Date(c.t*1000);
    const when=(CHART_TFS[tfNow]&&CHART_TFS[tfNow].tf==="day")?d.toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"}):d.toLocaleString("en-GB",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"});
    tip.innerHTML=`<b>${when}</b><br>O ${fmtMarketPrice(c.o)} · H ${fmtMarketPrice(c.h)}<br>L ${fmtMarketPrice(c.l)} · C ${fmtMarketPrice(c.c)}<br>Vol ${fmtCompactUsd(c.v)}`;
    tip.classList.remove("hidden");
    const tw=tip.offsetWidth||150;
    tip.style.left=Math.max(0,Math.min(x+10, rect.width-tw-4))+"px";
    tip.style.top="6px";
  };
  const hide=()=>{ tip.classList.add("hidden"); liveChart.hoverIdx=null; requestChartDraw(); };
  canvas.addEventListener("pointermove",e=>show(e.clientX));
  canvas.addEventListener("pointerdown",e=>show(e.clientX));
  canvas.addEventListener("pointerleave",hide);
}
// ---- Live chart ticker: real Jupiter prices animate the last candle ----
// Candles from /api/chart are USD-denominated for the charted token
// (verified: WIF/SOL and WIF/USDC closes match), so the live tick is the
// base token's USD price. Polls are tiny (one price/v3 call, base mint
// plus the SOL mint in the same call when the quote is SOL) and pause
// whenever the page or the Trade tab is hidden. History reconciles from
// /api/chart every 30s; ticks never invent movement between polls beyond
// a 400ms ease toward the latest real price (1s ticks).
const LIVE_TICK_MS=1000, LIVE_ANIM_MS=250, LIVE_HISTORY_MS=30000;
let liveChart={key:null,tf:null,candles:null,canvas:null,H:320,hoverIdx:null,
  target:null,display:null,from:null,animStart:0,dir:1,lastTickAt:0,
  timer:0,histTimer:0,raf:0,inflight:false,lastFrameAt:0,flashTimer:0,
  tickDelay:LIVE_TICK_MS,failStreak:0,
  accepted:null,pendingOutlier:null,pendingOutlierAt:0,seedRef:null,historyRef:null,historyLoaded:false,
  source:null,wsStreak:0,wsStreakAt:0,dirty:true,lastDrawnDisplay:null,lastPulseBucket:-1,lastHoverDrawn:undefined,
  ws:null,wsGen:0,wsSubs:new Map(),wsDesc:null,wsState:null,wsLastTickAt:0,
  wsRejected:false,wsRetryTimer:0,wsBackoff:2000,wsRawCounterPerBase:null};
window.__catswapLive={source:"poll",ticks:0,lastTickAt:0,gaps:[],wsState:"off",pool:null};
function livePeriodSec(tfKey){ const c=CHART_TFS[tfKey]; if(!c) return 86400; return c.tf==="minute"?c.agg*60:c.tf==="hour"?c.agg*3600:86400; }
function liveBucketStart(nowSec, periodSec){ return Math.floor(nowSec/periodSec)*periodSec; }
function applyTickToCandles(candles, price, nowSec, periodSec, maxCandles){
  if(!candles||!candles.length||!isFinite(price)||price<=0) return candles;
  const bucket=liveBucketStart(nowSec,periodSec), last=candles[candles.length-1];
  if(bucket>last.t){
    const open=last.c;
    candles.push({t:bucket,o:open,h:Math.max(open,price),l:Math.min(open,price),c:price,v:0});
    while(candles.length>maxCandles) candles.shift();
  }else{
    last.c=price; if(price>last.h) last.h=price; if(price<last.l) last.l=price;
  }
  return candles;
}
function interpPrice(from,to,elapsedMs,durMs){
  if(durMs<=0) return to;
  const t=Math.min(1,Math.max(0,elapsedMs/durMs));
  return from+(to-from)*(1-Math.pow(1-t,3));
}
function livePollAllowed(visible, tradeOpen, hasKey){ return !!(visible&&tradeOpen&&hasKey); }
// Adaptive poll cadence: 1s while healthy; failures (incl. HTTP 429)
// step the delay 1s -> 2s -> 5s, and the first success returns to 1s.
function nextTickDelay(ok, failStreak){
  if(ok) return LIVE_TICK_MS;
  return failStreak>=2?5000:2000;
}
function liveVisibleNow(){ return livePollAllowed(document.visibilityState==="visible", !$("panelTrade").classList.contains("hidden"), !!liveChart.key) && chartOnScreen; }
// Pause all chart work (rAF draws + price polling) while the chart is
// scrolled off-screen; resume cleanly when it returns. Browsers pause
// rAF in hidden tabs but not for off-screen elements on a visible page.
let chartOnScreen=true, chartIO=null;
function observeChart(canvas){
  if(!("IntersectionObserver" in window)||!canvas) return;
  if(chartIO) chartIO.disconnect();
  chartIO=new IntersectionObserver(es=>{
    const on=es.some(e=>e.isIntersecting);
    if(on!==chartOnScreen){
      chartOnScreen=on;
      if(on&&liveChart.key){ kickLiveAnim(); pollLivePrice(); }
    }
  },{rootMargin:"80px"});
  chartIO.observe(canvas);
}
// Single price source with hysteresis (2026-12-18 glitch fix). WS pool
// spot and the Jupiter poll price differ slightly; letting both drive
// the line alternately made it oscillate between two levels whenever
// WS went quiet for a few seconds. Rules: WS drives while its last
// tick is <=3s old; the poll takes over only after 3s of WS silence;
// WS regains control only after 2 ticks within 5s that agree with the
// current target within 2% (or immediately if the poll itself is
// stale >3s). One source at a time, no flapping.
function tickSourceGate(source, price){
  const lc=liveChart, now=Date.now();
  const wsAge=lc.wsLastTickAt?now-lc.wsLastTickAt:Infinity;
  if(source==="ws"){
    if(lc.source==="ws") return true;
    lc.wsStreak=(now-lc.wsStreakAt<=5000)?lc.wsStreak+1:1;
    lc.wsStreakAt=now;
    const pollStale=!lc.lastTickAt||now-lc.lastTickAt>3000;
    const agree=lc.target==null||Math.abs(price/lc.target-1)<=0.02;
    if(pollStale||(lc.wsStreak>=2&&agree)){ lc.source="ws"; lc.wsStreak=0; return true; }
    return false;
  }
  if(lc.source==="ws"&&wsAge<=3000) return false;
  lc.source="poll"; lc.wsStreak=0;
  return true;
}
// Tick validation gate. A single unvalidated tick must never set a
// forming candle's high/low: WS vault subscriptions deliver the two
// vault updates separately, so a mid-swap intermediate state can price
// wildly wrong for one tick, and a stale ranking seed can sit far from
// the first real tick. Ticks within 5% of the last accepted price (or
// the seed/history reference before any tick) pass; a >5% jump is held
// as a pending outlier and only accepted when the next tick confirms
// it within 2% (a real fast move confirms itself one tick later).
function validateTick(price){
  const lc=liveChart;
  const ref=lc.accepted!=null?lc.accepted:(lc.historyRef!=null?lc.historyRef:lc.seedRef);
  if(ref==null||!(ref>0)){ lc.accepted=price; lc.pendingOutlier=null; return true; }
  if(Math.abs(price/ref-1)<=0.05){ lc.accepted=price; lc.pendingOutlier=null; return true; }
  // A pending outlier expires after 5s: a stale held glitch must not
  // "confirm" an unrelated later jump.
  if(lc.pendingOutlier!=null&&Date.now()-lc.pendingOutlierAt<=5000&&Math.abs(price/lc.pendingOutlier-1)<=0.02){ lc.accepted=price; lc.pendingOutlier=null; return true; }
  lc.pendingOutlier=price; lc.pendingOutlierAt=Date.now();
  return false;
}
// Merge the live forming candle into freshly arrived history without a
// seam spike: same bucket -> history open wins, forming extremes count
// only when sane vs the history close; newer bucket -> new candle
// opens at the history close with validated forming extremes.
function mergeFormingCandle(hist, forming, price, tfKey){
  if(!hist||!hist.length||!isFinite(price)||price<=0) return hist;
  const period=livePeriodSec(tfKey), bucket=liveBucketStart(Math.floor(Date.now()/1000),period);
  const last=hist[hist.length-1];
  const fT=forming?forming.t:bucket;
  if(fT>last.t){
    const o=last.c;
    const fh=forming&&isFinite(forming.h)?forming.h:price;
    const fl=forming&&isFinite(forming.l)?forming.l:price;
    hist.push({t:fT,o,h:Math.max(o,fh,price),l:Math.min(o,fl,price),c:price,v:forming?(forming.v||0):0});
  }else{
    const sane=v=>isFinite(v)&&v>0&&Math.abs(v/last.c-1)<=0.05;
    if(forming&&sane(forming.h)) last.h=Math.max(last.h,forming.h);
    if(forming&&sane(forming.l)) last.l=Math.min(last.l,forming.l);
    last.c=price; if(price>last.h) last.h=price; if(price<last.l) last.l=price;
  }
  const maxN=(CHART_TFS[tfKey]?.limit||120)+5;
  while(hist.length>maxN) hist.shift();
  return hist;
}
function liveDisplayCandles(){
  const cs=liveChart.candles;
  if(!cs||!cs.length){
    // Forming state before the first validated tick: draw the live
    // price line/chip from the seed display price so motion (pulse,
    // line travel) is visible even with zero candles yet.
    if(liveChart.display==null) return cs;
    const p=liveChart.display;
    return [{t:liveBucketStart(Math.floor(Date.now()/1000),livePeriodSec(liveChart.tf)),o:p,h:p,l:p,c:p,v:0}];
  }
  if(liveChart.display==null) return cs;
  const out=cs.slice(), last={...out[out.length-1]};
  last.c=liveChart.display;
  if(liveChart.display>last.h) last.h=liveChart.display;
  if(liveChart.display<last.l) last.l=liveChart.display;
  out[out.length-1]=last;
  return out;
}
function drawLiveFrame(canvas, hoverIdx, H, tfKey){
  const cs=liveDisplayCandles();
  if(!cs||!cs.length||!canvas||!canvas.isConnected) return null;
  const stale=liveChart.lastTickAt>0&&Date.now()-liveChart.lastTickAt>10000;
  const syncing=!(liveChart.lastTickAt>0);
  const live=liveChart.display!=null?{price:liveChart.display,up:liveChart.dir>=0,pulse:(Date.now()%1200)/1200,stale,syncing,trail:liveChart.historyLoaded?null:(liveChart.trail||null)}:null;
  return drawCandles(canvas, cs, hoverIdx, H, tfKey, live);
}
/* Redraw the chart at the new width on rotate/resize (canvas is sized from clientWidth each draw).
   Height-only resizes (mobile URL bar show/hide while scrolling) are
   ignored: the chart height is fixed, and reacting to them caused
   redraw storms mid-scroll. */
let chartResizeTimer=0, chartLastW=0;
function onChartResize(){
  clearTimeout(chartResizeTimer);
  chartResizeTimer=setTimeout(()=>{
    const c=liveChart.canvas;
    if(!c||!c.isConnected||!liveChart.candles||!liveChart.candles.length) return;
    const w=c.clientWidth||0;
    if(chartLastW&&Math.abs(w-chartLastW)<2) return;
    chartLastW=w;
    requestChartDraw();
  },120);
}
window.addEventListener("resize",onChartResize);
window.addEventListener("orientationchange",onChartResize);
// Dirty-flag draw scheduler (2026-12-18 glitch fix): ticks and pointer
// events only mark the chart dirty; one rAF loop draws at most every
// 66ms and only when something visibly changed (new tick, display
// price moved, pulse phase advanced, hover moved). Previously every
// accepted tick redrew synchronously AND the loop redrew at 20fps
// unconditionally — WS tick bursts became long tasks that froze taps.
function requestChartDraw(){ liveChart.dirty=true; startLiveAnim(); }
function liveAnimLoop(now){
  liveChart.raf=0;
  if(!liveChart.key||!liveChart.canvas||!liveChart.canvas.isConnected) return;
  // Fully paused while hidden/off-screen (no wake-up timers burning
  // CPU); visibilitychange, IntersectionObserver and setTab re-kick.
  if(!liveVisibleNow()) return;
  if(liveChart.target!=null){
    liveChart.display=interpPrice(liveChart.from!=null?liveChart.from:liveChart.target, liveChart.target, now-liveChart.animStart, LIVE_ANIM_MS);
  }
  const pulseBucket=Math.floor(now/150);
  const dispMoved=liveChart.display!=null&&(liveChart.lastDrawnDisplay==null||Math.abs(liveChart.display/liveChart.lastDrawnDisplay-1)>1e-5);
  const hoverMoved=liveChart.hoverIdx!==liveChart.lastHoverDrawn;
  if(now-liveChart.lastFrameAt>=66&&(liveChart.dirty||dispMoved||hoverMoved||pulseBucket!==liveChart.lastPulseBucket)){
    liveChart.lastFrameAt=now;
    liveChart.dirty=false;
    liveChart.lastPulseBucket=pulseBucket;
    liveChart.lastDrawnDisplay=liveChart.display;
    liveChart.lastHoverDrawn=liveChart.hoverIdx;
    drawLiveFrame(liveChart.canvas, liveChart.hoverIdx, liveChart.H, liveChart.tf);
  }
  liveChart.raf=requestAnimationFrame(liveAnimLoop);
}
function startLiveAnim(){ if(!liveChart.raf&&liveChart.key) liveChart.raf=requestAnimationFrame(liveAnimLoop); }
function kickLiveAnim(){ if(liveChart.key){ if(liveChart.raf){ cancelAnimationFrame(liveChart.raf); clearTimeout(liveChart.raf); liveChart.raf=0; } startLiveAnim(); } }
let lastFlashAt=0;
function flashTradePrice(price, dir){
  const el=$("tsPrice"); if(!el) return;
  const txt=fmtMarketPrice(price);
  if(el.textContent!==txt) el.textContent=txt;
  // Throttled, reflow-free flash: the old version forced a layout
  // (void offsetWidth) on every tick — layout thrash on low-end CPUs.
  const now=Date.now();
  if(now-lastFlashAt<250) return;
  lastFlashAt=now;
  if(el.animate){
    try{ el.animate([{color:dir>=0?"#14f195":"#ff5c7a"},{color:""}],{duration:650}); return; }catch(_){}
  }
  el.classList.remove("flash-up","flash-down");
  el.classList.add(dir>=0?"flash-up":"flash-down");
  clearTimeout(liveChart.flashTimer);
  liveChart.flashTimer=setTimeout(()=>el.classList.remove("flash-up","flash-down"),650);
}
function applyLiveTick(price, source){
  const lc=liveChart;
  if(!lc.key||!isFinite(price)||price<=0) return;
  const nowMs=Date.now();
  const dbg=window.__catswapLive;
  if(dbg){
    if(dbg.lastTickAt) { dbg.gaps.push(nowMs-dbg.lastTickAt); if(dbg.gaps.length>60) dbg.gaps.shift(); }
    dbg.ticks++; dbg.lastTickAt=nowMs;
  }
  // Single-source gate: the non-driving source's ticks move nothing
  // (see tickSourceGate). dbg.source reports the driving source.
  if(source==="ws") lc.wsLastTickAt=nowMs; // staleness tracks arrival, not acceptance
  if(!tickSourceGate(source||"poll", price)) return;
  if(dbg) dbg.source=lc.source;
  // Outlier gate: a rejected tick moves nothing (no candle extreme, no
  // target jump). A genuine >5% move is accepted on its confirming
  // next tick, so real motion is delayed by at most one tick.
  if(!validateTick(price)) return;
  if(!lc.candles) lc.candles=[];
  if(lc.seedCandle&&lc.candles.length===1){
    // First validated tick replaces the seed candle wholesale
    // (O=H=L=C=tick): the seed was paint-only and must never
    // survive as a candle extreme.
    lc.candles[0]={t:liveBucketStart(Math.floor(Date.now()/1000),livePeriodSec(lc.tf)),o:price,h:price,l:price,c:price,v:0};
    lc.seedCandle=false; lc.trail=[price];
  }
  if(!lc.candles.length){
    // Forming chart before history: the first VALIDATED tick creates
    // the forming candle (O=H=L=C=that tick). The ranking seed price
    // never becomes a candle extreme.
    lc.candles.push({t:liveBucketStart(Math.floor(Date.now()/1000),livePeriodSec(lc.tf)),o:price,h:price,l:price,c:price,v:0});
  }
  const prev=lc.target;
  lc.dir=prev==null?1:(price>prev?1:price<prev?-1:lc.dir);
  // Tick trail: the last ~90 accepted tick prices. Before history
  // lands, the trail draws as a visible live line so the forming
  // chart shows real motion within the first ticks instead of a
  // flat dashed line (Mica's 16:26 WIB screenshot).
  if(!lc.trail) lc.trail=[];
  lc.trail.push(price); if(lc.trail.length>90) lc.trail.shift();
  lc.from=lc.display!=null?lc.display:price;
  lc.target=price; lc.animStart=performance.now(); lc.lastTickAt=Date.now();
  const maxN=(CHART_TFS[lc.tf]?.limit||120)+5;
  applyTickToCandles(lc.candles, price, Math.floor(Date.now()/1000), livePeriodSec(lc.tf), maxN);
  tradeLastPrice=price;
  flashTradePrice(price, lc.dir);
  // Mark dirty only — the rAF scheduler paints within a frame and
  // coalesces tick bursts (WS vault pairs fire back-to-back) into one
  // draw. Synchronous per-tick redraws froze input on low-end phones.
  requestChartDraw();
}
async function pollLivePrice(){
  const lc=liveChart;
  if(lc.inflight||!liveVisibleNow()) return;
  const b=tradeBase(), q=tradeQuoteTok();
  if(!b||!q) return;
  const key=lc.key;
  lc.inflight=true;
  let ok=false;
  try{
    const ids=q.mint===WSOL_MINT&&b.mint!==WSOL_MINT? b.mint+","+WSOL_MINT : b.mint;
    const ctrl=new AbortController();
    const timer=setTimeout(()=>ctrl.abort(),6000);
    let data;
    try{
      const r=await fetch("https://lite-api.jup.ag/price/v3?ids="+encodeURIComponent(ids),{signal:ctrl.signal});
      if(!r.ok) throw new Error("price "+r.status);
      data=await r.json();
    }finally{ clearTimeout(timer); }
    ok=true;
    if(liveChart.key!==key) return;
    const solRec=data?.[WSOL_MINT];
    if(solRec&&solRec.usdPrice!=null&&isFinite(solRec.usdPrice)) priceByMint[WSOL_MINT]=solRec.usdPrice;
    const rec=data?.[b.mint];
    if(rec&&rec.usdPrice!=null&&isFinite(rec.usdPrice)){
      priceByMint[b.mint]=rec.usdPrice;
      if(rec.priceChange24h!=null) marketData[b.mint]={...(marketData[b.mint]||{}),usdPrice:rec.usdPrice,priceChange24h:rec.priceChange24h};
      // Refresh the WS-derived USD price with the fresh counter price,
      // then offer the poll tick — tickSourceGate lets exactly one
      // source drive the chart (no WS/poll oscillation).
      wsRecomputeUsd();
      applyLiveTick(rec.usdPrice,"poll");
    }
  }catch(_){ /* keep last real price; chart shows DELAYED after 10s */ }
  finally{
    lc.inflight=false;
    lc.failStreak=ok?0:lc.failStreak+1;
    lc.tickDelay=nextTickDelay(ok, lc.failStreak);
  }
}
function scheduleLivePoll(){
  clearTimeout(liveChart.timer);
  // While WS drives, poll slowly (counter-price refresh + takeover
  // detection); while the poll drives, tick every second. On slow
  // links (<5 KB/s) the poll eases to 3s so quotes and history get
  // the pipe; WS ticks (tiny frames) still drive when connected.
  const delay=liveChart.source==="ws"?5000:(isSlowLink()?3000:(liveChart.tickDelay||LIVE_TICK_MS));
  liveChart.timer=setTimeout(async()=>{
    await pollLivePrice();
    wsWatchdog();
    if(liveChart.key) scheduleLivePoll();
  }, delay);
}
async function reconcileLiveHistory(){
  const lc=liveChart;
  if(!lc.key||!liveVisibleNow()) return;
  // Slow links: reconcile at most every 90s (ticks keep the chart
  // live meanwhile; history bytes yield to user-initiated requests).
  if(isSlowLink()&&lc._lastReconcileAt&&Date.now()-lc._lastReconcileAt<90000) return;
  lc._lastReconcileAt=Date.now();
  const key=lc.key, tf=lc.tf;
  try{
    const p=tradePairPoolCache.get(tradeBase().mint+"|"+tradeQuoteTok().mint);
    let candles=null;
    if(p){ candles=await fetchOhlcv(p.pool,p.side,tf); }
    else{
      const entry=await fetchPairCandles(tf,true);
      if(entry&&!entry.err) candles=entry.candles;
    }
    if(liveChart.key!==key||liveChart.tf!==tf) return;
    if(candles&&candles.length>=2){
      // Never reconcile onto a wrong-scale series: the server's last
      // close must sit near the live Jupiter price.
      const lastClose=candles[candles.length-1].c;
      if(lc.target!=null&&lastClose>0&&Math.abs(lastClose/lc.target-1)>0.5) return;
      const forming=lc.candles&&lc.candles.length?lc.candles[lc.candles.length-1]:null;
      lc.candles=candles.map(c=>({...c}));
      lc.historyLoaded=true; lc.historyRef=lastClose;
      if(lc.target!=null){
        // History is the reference now: a live target >5% away from
        // the history close snaps to it instead of spiking the seam.
        const use=Math.abs(lc.target/lastClose-1)<=0.05?lc.target:lastClose;
        mergeFormingCandle(lc.candles, forming, use, tf);
        lc.accepted=use; lc.pendingOutlier=null;
        lc.target=use; lc.display=use; lc.from=use;
      }
      requestChartDraw();
    }
  }catch(_){ /* keep animating on last good history */ }
}
function startLiveChart(){
  stopLiveChartTimers();
  if(!liveChart.key) return;
  liveChart.tickDelay=LIVE_TICK_MS; liveChart.failStreak=0;
  liveChart.source=null; liveChart.wsStreak=0; liveChart.wsStreakAt=0;
  liveChart.dirty=true; liveChart.lastDrawnDisplay=null; liveChart.lastPulseBucket=-1;
  pollLivePrice().then(()=>{ if(liveChart.key) scheduleLivePoll(); });
  liveChart.histTimer=setInterval(reconcileLiveHistory, LIVE_HISTORY_MS);
  startLiveAnim();
  startWsLive();
}
function stopLiveChartTimers(){
  clearTimeout(liveChart.timer); clearInterval(liveChart.histTimer);
  if(liveChart.raf){ cancelAnimationFrame(liveChart.raf); clearTimeout(liveChart.raf); }
  liveChart.timer=0; liveChart.histTimer=0; liveChart.raf=0;
  stopWsLive();
}
function stopLiveChart(){
  stopLiveChartTimers();
  liveChart.key=null; liveChart.candles=null; liveChart.canvas=null;
  liveChart.target=null; liveChart.display=null; liveChart.from=null; liveChart.hoverIdx=null; liveChart.lastTickAt=0;
  liveChart.accepted=null; liveChart.pendingOutlier=null; liveChart.seedRef=null; liveChart.historyRef=null; liveChart.historyLoaded=false;
  liveChart.source=null; liveChart.wsStreak=0; liveChart.dirty=false; liveChart.lastDrawnDisplay=null;
  axisCache.key=null;
  if(chartIO){ chartIO.disconnect(); chartIO=null; }
  chartOnScreen=true;
}
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState==="visible"&&liveChart.key&&liveVisibleNow()){
    pollLivePrice(); kickLiveAnim(); startWsLive();
  }else if(document.visibilityState!=="visible"){
    stopWsLive();
  }
});
// ---- WebSocket push pricing: pool reserves -> live ticks ----
// Primary price source while a pair is open: subscribe to the top pool's
// vault accounts (constant-product pools) or the pool account itself
// (concentrated pools: sqrtPrice / DLMM active bin) on Solana's public
// RPC websocket, recompute spot price on every account change, and feed
// the existing candle animation. Push ticks remove the poll interval's
// average ~500ms staleness plus a slow-link HTTPS round trip. The 1s
// Jupiter poll remains as fallback (WS connect failure, >10s silence,
// unsupported pool program, or a setup sanity-gate mismatch vs the
// Jupiter price) and as the slow counter-price refresher while WS is
// healthy. Layouts verified live against Jupiter prices (deviations
// 0.005-1.3% on liquid pools): Orca sqrt@65, Raydium CLMM sqrt@253,
// CPMM vaults@72/104 dec@331/332, AMM v4 vaults@336/368 mints@400/432
// dec u64@32/40, Meteora DLMM activeId@76 binStep@80 mints@88/120.
// Meteora DAMM v1/v2 and unknown programs use the poll (their spot
// price is not a plain reserve ratio / verified layout).
const WS_RPC_URL="wss://api.mainnet-beta.solana.com";
const WS_STABLES={"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v":1,"Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB":1};
function wsCounterUsd(mint){
  const p=priceByMint[mint];
  if(p!=null&&isFinite(p)&&p>0) return p;
  if(WS_STABLES[mint]) return 1;
  return null;
}
function wsOrientPrice(desc, yPerX){
  if(!(yPerX>0)||!isFinite(yPerX)) return null;
  if(desc.mintX===desc.baseMint&&desc.mintY===desc.counterMint) return yPerX;
  if(desc.mintY===desc.baseMint&&desc.mintX===desc.counterMint) return 1/yPerX;
  return null;
}
function wsCounterPerBase(desc, st){
  if(!desc||!st) return null;
  if(desc.kind==="vaults"){
    if(st.amtX==null||st.amtY==null||st.amtX<=0n) return null;
    const yPerX=(Number(st.amtY)/Math.pow(10,desc.decY))/(Number(st.amtX)/Math.pow(10,desc.decX));
    return wsOrientPrice(desc,yPerX);
  }
  if(desc.kind==="sqrt"){
    if(st.sqrt==null) return null;
    return wsOrientPrice(desc, whirlpoolPriceBperA(st.sqrt, desc.decX, desc.decY));
  }
  if(desc.kind==="dlmm"){
    if(st.activeId==null||!desc.binStep) return null;
    const yPerX=Math.pow(1+desc.binStep/10000, st.activeId)*Math.pow(10,desc.decX-desc.decY);
    return wsOrientPrice(desc,yPerX);
  }
  return null;
}
function wsUsdFromRaw(desc, rawCounterPerBase){
  if(rawCounterPerBase==null) return null;
  const cu=wsCounterUsd(desc.counterMint);
  if(cu==null) return null;
  const usd=rawCounterPerBase*cu;
  return isFinite(usd)&&usd>0?usd:null;
}
function wsHealthy(){
  const lc=liveChart;
  return !!(lc.ws&&lc.ws.readyState===1&&!lc.wsRejected&&lc.wsLastTickAt>0&&Date.now()-lc.wsLastTickAt<10000);
}
function wsSetDebug(state, pool){
  const dbg=window.__catswapLive; if(!dbg) return;
  dbg.wsState=state; if(pool!==undefined) dbg.pool=pool;
}
function wsApplyPrice(usd){
  const lc=liveChart;
  lc.wsLastTickAt=Date.now(); lc.wsBackoff=2000;
  applyLiveTick(usd,"ws");
}
function wsRecomputeUsd(){
  const lc=liveChart;
  if(!lc.wsDesc||lc.wsRawCounterPerBase==null) return;
  const usd=wsUsdFromRaw(lc.wsDesc, lc.wsRawCounterPerBase);
  if(usd!=null&&lc.target!=null&&Math.abs(usd/lc.target-1)>0.0005) wsApplyPrice(usd);
}
function wsOnAccountData(acct, dataBytes){
  const lc=liveChart, desc=lc.wsDesc;
  if(!desc||!dataBytes) return;
  const st=lc.wsState||(lc.wsState={});
  if(desc.kind==="vaults"){
    if(dataBytes.length<72) return;
    const amt=u64le(dataBytes,64);
    if(acct===desc.vaultX) st.amtX=amt; else if(acct===desc.vaultY) st.amtY=amt; else return;
  }else if(desc.kind==="sqrt"){
    if(dataBytes.length<desc.sqrtOff+16) return;
    st.sqrt=u128le(dataBytes,desc.sqrtOff);
  }else if(desc.kind==="dlmm"){
    if(dataBytes.length<84) return;
    st.activeId=i32le(dataBytes,76);
  }else return;
  const raw=wsCounterPerBase(desc, st);
  if(raw==null) return;
  lc.wsRawCounterPerBase=raw;
  const usd=wsUsdFromRaw(desc, raw);
  if(usd!=null) wsApplyPrice(usd);
}
function wsDecForMint(mint, b, q){
  if(mint===b.mint) return b.decimals;
  if(mint===q.mint) return q.decimals;
  const t=TOKENS.find(x=>x.mint===mint)||(catalogTokens||[]).find(x=>x.mint===mint);
  return t?t.decimals:6;
}
const wsDescCache=new Map(); // base|quote -> desc | null
async function wsResolveDesc(b, q){
  const cacheKey=b.mint+"|"+q.mint;
  if(wsDescCache.has(cacheKey)) return wsDescCache.get(cacheKey);
  const desc=await wsResolveDescFresh(b,q);
  wsDescCache.set(cacheKey, desc);
  return desc;
}
async function wsResolveDescFresh(b, q){
  const pool=await pairPoolFor(b.mint,q.mint);
  if(!pool||!pool.pool) return null;
  const info=await rpcCall("getAccountInfo",[pool.pool,{encoding:"base64"}]);
  const owner=info?.value?.owner||"";
  const data=info?.value?.data?.[0]?b64ToBytes(info.value.data[0]):null;
  if(!data) return null;
  const decOf=m=>wsDecForMint(m,b,q);
  const mk=(mintX,mintY,extra)=>({poolId:pool.pool, baseMint:b.mint,
    counterMint:mintX===b.mint?mintY:mintX, mintX, mintY,
    decX:decOf(mintX), decY:decOf(mintY), accounts:[], initial:null, ...extra});
  if(owner===ORCA_PROGRAM_ID&&data.length>=653){
    const mintX=b58encode(data.slice(101,133)), mintY=b58encode(data.slice(181,213));
    return mk(mintX,mintY,{kind:"sqrt",sqrtOff:65,accounts:[pool.pool],initial:{sqrt:u128le(data,65)}});
  }
  if(owner===RAY_CLMM_PROGRAM_ID&&data.length>=269){
    const mintX=b58encode(data.slice(73,105)), mintY=b58encode(data.slice(105,137));
    return mk(mintX,mintY,{kind:"sqrt",sqrtOff:253,decX:data[233],decY:data[234],accounts:[pool.pool],initial:{sqrt:u128le(data,253)}});
  }
  if(owner===CPMM_PROGRAM_ID&&data.length>=333){
    const vaultX=b58encode(data.slice(72,104)), vaultY=b58encode(data.slice(104,136));
    const mintX=b58encode(data.slice(168,200)), mintY=b58encode(data.slice(200,232));
    return mk(mintX,mintY,{kind:"vaults",vaultX,vaultY,decX:data[331],decY:data[332],accounts:[vaultX,vaultY]});
  }
  if(owner===RAY_AMM_V4_PROGRAM_ID&&data.length>=480){
    const vaultX=b58encode(data.slice(336,368)), vaultY=b58encode(data.slice(368,400));
    const mintX=b58encode(data.slice(400,432)), mintY=b58encode(data.slice(432,464));
    return mk(mintX,mintY,{kind:"vaults",vaultX,vaultY,decX:Number(u64le(data,32)),decY:Number(u64le(data,40)),accounts:[vaultX,vaultY]});
  }
  if(owner===METEORA_DLMM_PROGRAM_ID&&data.length>=216){
    const mintX=b58encode(data.slice(88,120)), mintY=b58encode(data.slice(120,152));
    return mk(mintX,mintY,{kind:"dlmm",binStep:u16le(data,80),accounts:[pool.pool],initial:{activeId:i32le(data,76)}});
  }
  return null;
}
async function wsInitialState(desc){
  if(desc.initial) return {...desc.initial};
  if(desc.kind==="vaults"){
    const infos=await rpcCall("getMultipleAccounts",[desc.accounts,{encoding:"base64"}]);
    const vals=infos?.value||[];
    const amt=i=>vals[i]?.data?.[0]?u64le(b64ToBytes(vals[i].data[0]),64):null;
    return {amtX:amt(0), amtY:amt(1)};
  }
  return {};
}
function wsSubscribeAll(ws, desc){
  desc.accounts.forEach((acct,i)=>{
    ws.send(JSON.stringify({jsonrpc:"2.0",id:100+i,method:"accountSubscribe",params:[acct,{encoding:"base64",commitment:"processed"}]}));
  });
}
function wsConnect(gen){
  const lc=liveChart;
  if(gen!==lc.wsGen||!lc.key||!lc.wsDesc) return;
  let ws;
  try{ ws=new WebSocket(WS_RPC_URL); }catch(_){ wsScheduleReconnect(gen); return; }
  lc.ws=ws; lc.wsSubs=new Map(); lc.wsOpenAt=Date.now(); lc.wsSubConfirmed=false;
  wsSetDebug("connecting", lc.wsDesc.poolId);
  ws.onopen=()=>{ if(gen!==lc.wsGen){ try{ws.close();}catch(_){} return; } wsSetDebug("open", lc.wsDesc.poolId); wsSubscribeAll(ws, lc.wsDesc); };
  ws.onmessage=ev=>{
    if(gen!==lc.wsGen) return;
    let m; try{ m=JSON.parse(ev.data); }catch(_){ return; }
    if(m.id!=null&&m.result!=null&&typeof m.result==="number"){
      const acct=lc.wsDesc.accounts[m.id-100];
      if(acct){ lc.wsSubs.set(m.result, acct); lc.wsSubConfirmed=true; }
      return;
    }
    const sub=m.params?.subscription;
    const acct=sub!=null?lc.wsSubs.get(sub):null;
    const raw=m.params?.result?.value?.data?.[0];
    if(acct&&raw) wsOnAccountData(acct, b64ToBytes(raw));
  };
  ws.onerror=()=>{ try{ws.close();}catch(_){} };
  ws.onclose=()=>{
    if(lc.ws===ws) lc.ws=null;
    wsSetDebug("closed");
    if(gen===lc.wsGen&&lc.key&&liveVisibleNow()) wsScheduleReconnect(gen);
  };
}
function wsScheduleReconnect(gen){
  const lc=liveChart;
  clearTimeout(lc.wsRetryTimer);
  const wait=lc.wsBackoff||2000;
  lc.wsBackoff=Math.min(10000, wait*2);
  lc.wsRetryTimer=setTimeout(()=>{ if(gen===lc.wsGen&&liveVisibleNow()) wsConnect(gen); }, wait);
}
function wsWatchdog(){
  const lc=liveChart;
  if(!lc.key||!lc.wsDesc||lc.wsRejected) return;
  // A subscribed-but-quiet socket is healthy (no trades = no vault
  // changes); the 1s poll drives ticks while WS is silent and WS takes
  // over again on its next tick. Only a socket whose subscriptions
  // never confirm is treated as dead and recycled.
  if(lc.ws&&lc.ws.readyState===1&&!lc.wsSubConfirmed&&lc.wsOpenAt&&Date.now()-lc.wsOpenAt>10000){
    try{ lc.ws.close(); }catch(_){}
  }
}
async function startWsLive(){
  const lc=liveChart;
  if(!lc.key||lc.ws||lc.wsDesc) { if(lc.wsDesc&&!lc.ws&&liveVisibleNow()) wsConnect(lc.wsGen); return; }
  const gen=++lc.wsGen;
  const key=lc.key;
  try{
    const b=tradeBase(), q=tradeQuoteTok();
    if(!b||!q) return;
    const desc=await wsResolveDesc(b,q);
    if(gen!==lc.wsGen||lc.key!==key) return;
    if(!desc){ wsSetDebug("unsupported"); return; }
    lc.wsDesc=desc;
    lc.wsState=await wsInitialState(desc);
    if(gen!==lc.wsGen||lc.key!==key) return;
    const raw=wsCounterPerBase(desc, lc.wsState);
    lc.wsRawCounterPerBase=raw;
    const usd=wsUsdFromRaw(desc, raw);
    // Sanity gate: a pool whose decoded price disagrees with the market
    // price (thin/stale pools, layout drift) never drives the chart.
    const ref=seedPriceFor(b.mint);
    if(usd!=null&&ref!=null&&Math.abs(usd/ref-1)>0.10){
      lc.wsRejected=true; wsSetDebug("rejected-gate", desc.poolId);
      return;
    }
    lc.wsRejected=false;
    if(usd!=null) wsApplyPrice(usd);
    if(liveVisibleNow()) wsConnect(gen);
  }catch(_){ wsSetDebug("resolve-failed"); }
}
function stopWsLive(){
  const lc=liveChart;
  lc.wsGen++;
  clearTimeout(lc.wsRetryTimer);
  if(lc.ws){
    try{
      lc.wsSubs.forEach((_,sub)=>{ try{ lc.ws.send(JSON.stringify({jsonrpc:"2.0",id:900,method:"accountUnsubscribe",params:[sub]})); }catch(_){} });
      lc.ws.close();
    }catch(_){}
    lc.ws=null;
  }
  lc.wsSubs=new Map(); lc.wsDesc=null; lc.wsState=null;
  lc.wsLastTickAt=0; lc.wsRejected=false; lc.wsBackoff=2000; lc.wsRawCounterPerBase=null;
  wsSetDebug("off", null);
}

// Mint addresses card
async function copyText(txt){
  try{ await navigator.clipboard.writeText(txt); return true; }
  catch(e){
    try{
      const ta=document.createElement("textarea");
      ta.value=txt; ta.style.position="fixed"; ta.style.opacity="0";
      document.body.appendChild(ta); ta.select();
      const ok=document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    }catch(_){ return false; }
  }
}


// ================= Deploy Token =================
// Reused from the Solana Token Launch build (same Metaplex Umi + Irys flow), adapted to this DEX's wallet/UI.
async function walletSignTx2(tx){
  return signWithSessionRetry(async()=>{
    if(!activeWallet) throw new Error("No wallet connected.");
    if(activeWallet.kind==="standard"){
      const feat=activeWallet.wallet.features["solana:signTransaction"];
      const outputs=await feat.signTransaction({transaction:tx.serialize({requireAllSignatures:false}),account:activeWallet.account,chain:standardChain(activeWallet.wallet)});
      const signed=outputs?.[0]?.signedTransaction;
      if(!signed) throw new Error("Wallet did not return a signed transaction.");
      return signed;
    }
    const signedTx=await activeWallet.provider.signTransaction(tx);
    return signedTx.serialize();
  });
}
async function copyMint(txt){ const ok=await copyText(txt); toast(ok?"Mint address copied":"Copy failed — long-press the address to copy"); }
function solUsd(sol){ const p=priceByMint["So11111111111111111111111111111111111111112"]; return p? ` (${fmtUsd(sol*p)})` : ""; }
async function walletSignMessage(bytes){
  return signWithSessionRetry(()=>walletSignMessageOnce(bytes));
}
async function walletSignMessageOnce(bytes){
  if(!activeWallet) throw new Error("No wallet connected.");
  if(activeWallet.kind==="standard"){
    const feat=activeWallet.wallet.features["solana:signMessage"];
    if(!feat) throw new Error("This wallet does not support message signing (needed to store token metadata permanently). Try a different wallet.");
    const outputs=await feat.signMessage({message:bytes,account:activeWallet.account});
    const sig=outputs?.[0]?.signature;
    if(!sig) throw new Error("Wallet did not return a message signature.");
    return sig;
  }
  const p=activeWallet.provider;
  if(typeof p.signMessage!=="function") throw new Error("This wallet does not support message signing (needed to store token metadata permanently). Try a different wallet.");
  const res=await p.signMessage(bytes,"utf8");
  return res?.signature||res;
}
async function sendAndConfirm(tx, extraSigners=[]){
  await ensureTokenLibs();
  await ensureWeb3();
  const bh=await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash=bh.blockhash; tx.feePayer=new PK2(pubkey.toBase58());
  if(extraSigners.length) tx.partialSign(...extraSigners);
  const signedBytes=await walletSignTx2(tx);
  const sig=await connection.sendRawTransaction(signedBytes,{skipPreflight:false,maxRetries:3});
  await confirmSig(connection, sig);
  refreshActivityAfterTx(sig);
  return sig;
}

// Umi signer backed by the connected wallet (for Irys upload + metadata builders)
async function makeUmi(){
  await ensureTokenLibs();
  const umi=createUmi(rpcProxyUrl()).use(mplTokenMetadata()).use(irysUploader());
  const signer={
    publicKey: fromWeb3JsPublicKey(new PK2(pubkey.toBase58())),
    signMessage: async (message)=> walletSignMessage(message),
    signTransaction: async (umiTx)=>{
      const web3Tx=toWeb3JsTransaction(umiTx);
      const signedBytes=await walletSignTx2(web3Tx);
      return fromWeb3JsTransaction(umiWeb3.Transaction.from(signedBytes));
    },
    signAllTransactions: async (txs)=>{ const out=[]; for(const t of txs) out.push(await signer.signTransaction(t)); return out; },
  };
  umi.use(signerIdentity(signer));
  return umi;
}


// Deploy confirm modal (separate from the swap confirm sheet)
let dcResolve=null;
function askConfirm(title, bodyHtml, okText="Confirm & Sign"){
  return new Promise(resolve=>{
    dcResolve=resolve;
    $("dcTitle").textContent=title;
    $("dcBody").innerHTML=bodyHtml;
    $("dcOk").textContent=okText;
    $("dcOk").disabled=false;
    $("dcOk").classList.remove("hidden");
    $("dcCancel").textContent="Cancel";
    $("deployConfirmScrim").classList.remove("hidden");
  });
}
function closeDeployConfirm(val){ $("deployConfirmScrim").classList.add("hidden"); if(dcResolve){ const r=dcResolve; dcResolve=null; r(val); } }
$("dcOk").onclick=()=>closeDeployConfirm(true);
$("dcCancel").onclick=()=>closeDeployConfirm(false);
$("dcClose").onclick=()=>closeDeployConfirm(false);
$("deployConfirmScrim").addEventListener("click",e=>{ if(e.target===$("deployConfirmScrim")) closeDeployConfirm(false); });
document.addEventListener("keydown",e=>{ if(e.key==="Escape") closeDeployConfirm(false); });

// Add a custom/created token to the swap list and select it
function dexSwapToken(side, t){
  let key=t.symbol;
  if(bySymbol[key] && bySymbol[key].mint!==t.mint) key=t.symbol+"-"+t.mint.slice(0,4);
  if(!bySymbol[key]){ const rec={symbol:key,name:t.name||t.symbol,mint:t.mint,decimals:t.decimals}; TOKENS.push(rec); bySymbol[key]=rec; }
  if(side==="out"){ if(key===inSym) inSym=outSym; outSym=key; } else { if(key===outSym) outSym=inSym; inSym=key; }
  renderAllTokenBtns(); setTab("swap"); refreshInBal(); fetchQuote();
  toast(`${t.symbol} selected in Swap — it needs a liquidity pool before it can be swapped.`);
}
async function updateCosts(){
  try{
    const [mintRent, ataRent, metaRent] = await Promise.all([
      rpcCall("getMinimumBalanceForRentExemption",[82]),   // SPL MINT_SIZE
      rpcCall("getMinimumBalanceForRentExemption",[165]),  // SPL ACCOUNT_SIZE
      rpcCall("getMinimumBalanceForRentExemption",[679]),
    ]);
    $("costMint").textContent=`${fmt(mintRent/1e9,5)} SOL`;
    $("costMeta").textContent=`${fmt(metaRent/1e9,5)} SOL`;
    $("costAta").textContent=`${fmt(ataRent/1e9,5)} SOL`;
    const uploadSol=$("tMetaUri").value.trim()?0:0.003;
    $("costUpload").textContent=$("tMetaUri").value.trim()?"0 (URI provided)":"~0.001–0.005 SOL";
    $("costService").textContent=`${fmt(CREATE_FEE_LAMPORTS/1e9,4)} SOL`;
    const total=(mintRent+metaRent+ataRent)/1e9+uploadSol+0.00002+CREATE_FEE_LAMPORTS/1e9;
    $("costTotal").textContent=`~${fmt(total,4)} SOL${solUsd(total)}`;
    return {mintRent,metaRent,ataRent,total};
  }catch(_){ return null; }
}
$("tMetaUri").addEventListener("input",updateCosts); // costs load when the Deploy tab opens

// ---------- Image handling ----------
let imageFile=null;
$("tImageFile").addEventListener("change",()=>{
  const f=$("tImageFile").files?.[0]; imageFile=null;
  const prev=$("imgPreview"); prev.style.display="none";
  if(!f) return;
  if(f.size>1024*1024){ toast("Image is larger than 1 MB — pick a smaller file."); $("tImageFile").value=""; return; }
  imageFile=f;
  prev.src=URL.createObjectURL(f); prev.style.display="block";
});
$("tImageUrl").addEventListener("input",()=>{
  const u=$("tImageUrl").value.trim(); const prev=$("imgPreview");
  if(u && !imageFile){ prev.src=u; prev.style.display="block"; } else if(!imageFile){ prev.style.display="none"; }
});

// ---------- Create token ----------
const MY_KEY="solana-dex-my-tokens";
function loadMyTokens(){ try{ return JSON.parse(localStorage.getItem(MY_KEY)||"[]"); }catch(_){ return []; } }
function saveMyToken(t){ const list=loadMyTokens(); list.unshift(t); localStorage.setItem(MY_KEY,JSON.stringify(list)); }
safeInit("created tokens to market", ()=>{
  loadMyTokens().forEach(t=>{
    if(!t||!t.mint) return;
    const existing=TOKENS.find(x=>x.mint===t.mint);
    if(existing){ existing.mine=true; }
    else addCustomToken({symbol:t.symbol,name:t.name,mint:t.mint,decimals:t.decimals,icon:null,verified:false,pinned:true,mine:true});
  });
  enforcePinnedCap();
});
function setStep(id,state,html){
  const el=$(id); if(!el) return;
  el.className="dstep"+(state==="done"?" done":state==="fail"?" fail":"");
  el.innerHTML=`<span class="n">${state==="done"?"✓":state==="fail"?"✕":el.dataset.n}</span><div>${html}</div>`;
}
function parseSupply(str,decimals){
  let clean=String(str).trim().replace(/\s+/g,"");
  if(clean.includes(",")&&!clean.includes(".")) clean=clean.replace(",",".");
  else clean=clean.replace(/,/g,"");
  if(!/^\d+(\.\d+)?$/.test(clean)) return null;
  const [i,f=""]=clean.split(".");
  const frac=(f+"0".repeat(decimals)).slice(0,decimals);
  try{ const v=BigInt(i)*10n**BigInt(decimals)+(frac?BigInt(frac):0n); return v>0n?v:null; }catch(_){ return null; }
}
let creating=false;
$("createBtn").onclick=async()=>{
  const st=$("createStatus");
  if(creating) return;
  const name=$("tName").value.trim(), symbol=$("tSymbol").value.trim().toUpperCase();
  const desc=$("tDesc").value.trim(), decimals=Number($("tDecimals").value);
  const supplyRaw=parseSupply($("tSupply").value,decimals);
  const imageUrl=$("tImageUrl").value.trim(), metaUriInput=$("tMetaUri").value.trim();
  const revokeMint=$("optRevokeMint").checked, revokeFreeze=$("optRevokeFreeze").checked, immutable=$("optImmutable").checked;
  if(!await ensureWalletConnected()){ st.className="status err"; st.textContent="Connect your wallet first — approve the connection in your wallet, then press Create Token again."; return; }
  if(!name||name.length>32){ st.className="status err"; st.textContent="Token name is required (max 32 characters)."; return; }
  if(!symbol||symbol.length>10){ st.className="status err"; st.textContent="Symbol is required (max 10 characters)."; return; }
  if(!supplyRaw){ st.className="status err"; st.textContent="Enter a valid total supply greater than 0."; return; }
  if(!metaUriInput && !imageFile && !imageUrl){ st.className="status err"; st.textContent="Add a token image (upload or URL), or paste a metadata URI."; return; }
  try{ await ensureTokenLibs(); }
  catch(e){ st.className="status err"; st.textContent="Token tools failed to load: "+(e?.message||e)+" — check your connection and press Create Token again."; loadTokenToolsUI(); return; }
  const balance=await rpcCall("getBalance",[pubkey.toBase58(),{commitment:"confirmed"}]).then(r=>r?.value??0).catch(()=>0);
  const costs=await updateCosts();
  const estTotal=costs?costs.total:0.04;
  if(balance/1e9 < estTotal+0.001){ st.className="status err"; st.textContent=`Your wallet holds ${fmt(balance/1e9,5)} SOL — you need about ${fmt(estTotal+0.001,4)} SOL for rent, upload and fees.`; return; }

  const checklist=`
    <div class="checklist">
      <div><span>Mint authority</span><span class="${revokeMint?"ok-t":"warn-t"}">${revokeMint?"Revoked ✓":"Kept by you ⚠"}</span></div>
      <div><span>Freeze authority</span><span class="${revokeFreeze?"ok-t":"warn-t"}">${revokeFreeze?"Revoked ✓":"Kept by you ⚠"}</span></div>
      <div><span>Metadata</span><span class="${immutable?"ok-t":"warn-t"}">${immutable?"Immutable ✓":"Mutable ⚠"}</span></div>
      <div><span>Token program</span><span class="ok-t">Classic SPL ✓</span></div>
    </div>`;
  const costRows=costs?`
    <div class="rows">
      <div class="row"><span>Mint rent</span><b>${fmt(costs.mintRent/1e9,5)} SOL</b></div>
      <div class="row"><span>Metadata rent</span><b>${fmt(costs.metaRent/1e9,5)} SOL</b></div>
      <div class="row"><span>Token account rent</span><b>${fmt(costs.ataRent/1e9,5)} SOL</b></div>
      <div class="row"><span>Permanent metadata storage</span><b>${metaUriInput?"0 (URI provided)":"~0.001–0.005 SOL"}</b></div>
      <div class="row"><span>Network fees</span><b>~0.00002 SOL</b></div>
      <div class="row"><span>Service fee</span><b>0.03 SOL</b></div>
      <div class="row"><span><b style="color:var(--text)">Estimated total</b></span><b>~${fmt(estTotal,4)} SOL${solUsd(estTotal)}</b></div>
    </div>`:"";
  const ok=await askConfirm("Confirm token creation",`
    <div class="rows" style="border-top:0;margin-top:0;padding-top:0">
      <div class="row"><span>Name</span><b>${esc(name)}</b></div>
      <div class="row"><span>Symbol</span><b>${esc(symbol)}</b></div>
      <div class="row"><span>Total supply</span><b>${esc(fmt(Number($("tSupply").value.replace(/,/g,"")),0))} ${esc(symbol)}</b></div>
      <div class="row"><span>Decimals</span><b>${decimals}</b></div>
      <div class="row"><span>Creator wallet</span><b>${esc(short(pubkey.toBase58()))}</b></div>
    </div>
    ${checklist}${costRows}
    <p class="note" style="margin-top:12px">Token creation is irreversible. ${immutable?"Metadata will be immutable — name, symbol and logo can never be changed.":""} Your wallet will ask you to sign the upload payment and the creation transaction.</p>`);
  if(!ok){ st.className="status"; st.textContent="Creation cancelled. Nothing was sent."; return; }

  creating=true; $("createBtn").disabled=true; $("createResult").innerHTML="";
  $("createSteps").innerHTML=`
    <div class="dstep" id="stepUpload" data-n="1"><span class="n">1</span><div>Store image + metadata permanently</div></div>
    <div class="dstep" id="stepMint" data-n="2"><span class="n">2</span><div>Create mint, metadata &amp; mint supply</div></div>
    <div class="dstep" id="stepDone" data-n="3"><span class="n">3</span><div>Done — token live on mainnet</div></div>`;
  try{
    // 1) Metadata
    let uri=metaUriInput;
    if(!uri){
      setStep("stepUpload","","Storing metadata permanently… approve the storage payment in your wallet if asked.");
      const umi=await makeUmi();
      let imgUri=imageUrl;
      if(imageFile){
        const buf=new Uint8Array(await imageFile.arrayBuffer());
        const gfile=createGenericFile(buf,imageFile.name,{contentType:imageFile.type||"image/png"});
        const [u]=await umi.uploader.upload([gfile]);
        imgUri=u;
      }
      const extensions={};
      if($("tWebsite").value.trim()) extensions.website=$("tWebsite").value.trim();
      if($("tTwitter").value.trim()) extensions.twitter=$("tTwitter").value.trim();
      if($("tTelegram").value.trim()) extensions.telegram=$("tTelegram").value.trim();
      const metadata={name,symbol,description:desc||`${name} (${symbol}) — created on MiawSwap.`,image:imgUri,extensions,properties:{files:[{uri:imgUri,type:imageFile?(imageFile.type||"image/png"):"image/png"}],category:"image",creators:[{address:pubkey.toBase58(),share:100}]}};
      uri=await umi.uploader.uploadJson(metadata);
      setStep("stepUpload","done",`Metadata stored permanently: <a href="${esc(uri)}" target="_blank" rel="noopener">${esc(short(uri))} ↗</a>`);
    }else{
      setStep("stepUpload","done",`Using your metadata URI: <a href="${esc(uri)}" target="_blank" rel="noopener">${esc(short(uri))} ↗</a>`);
    }

    // 2) Create mint + metadata + supply (+ revokes) in one transaction
    setStep("stepMint","","Building the creation transaction… sign it in your wallet.");
    const mintKp=Kp2.generate();
    const mint=mintKp.publicKey;
    const mintRent=await rpcCall("getMinimumBalanceForRentExemption",[splToken.MINT_SIZE]);
    const ata=await splToken.getAssociatedTokenAddress(mint,new PK2(pubkey.toBase58()));
    const umi=await makeUmi();
    const metaIxBuilder=createV1(umi,{
      mint: fromWeb3JsPublicKey(mint),
      authority: umi.identity,
      payer: umi.identity,
      updateAuthority: umi.identity.publicKey,
      name, symbol, uri,
      sellerFeeBasisPoints: 0,
      tokenStandard: TokenStandard.Fungible,
      isMutable: !immutable,
    });
    const metaIxs=metaIxBuilder.getInstructions().map(ix=>toWeb3JsInstruction(ix));
    const tx=new Tx2();
    tx.add(
      SP2.transfer({fromPubkey:new PK2(pubkey.toBase58()),toPubkey:new PK2(PLATFORM_FEE_WALLET),lamports:CREATE_FEE_LAMPORTS}),
      SP2.createAccount({fromPubkey:new PK2(pubkey.toBase58()),newAccountPubkey:mint,space:splToken.MINT_SIZE,lamports:mintRent,programId:splToken.TOKEN_PROGRAM_ID}),
      splToken.createInitializeMint2Instruction(mint,decimals,new PK2(pubkey.toBase58()),new PK2(pubkey.toBase58())),
      splToken.createAssociatedTokenAccountInstruction(new PK2(pubkey.toBase58()),ata,new PK2(pubkey.toBase58()),mint),
      splToken.createMintToInstruction(mint,ata,new PK2(pubkey.toBase58()),supplyRaw),
      ...metaIxs,
    );
    if(revokeMint) tx.add(splToken.createSetAuthorityInstruction(mint,new PK2(pubkey.toBase58()),splToken.AuthorityType.MintTokens,null));
    if(revokeFreeze) tx.add(splToken.createSetAuthorityInstruction(mint,new PK2(pubkey.toBase58()),splToken.AuthorityType.FreezeAccount,null));
    const sig=await sendAndConfirm(tx,[mintKp]);
    setStep("stepMint","done",`Token created · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`);
    setStep("stepDone","done",`Mint: <span class="mono">${esc(mint.toBase58())}</span>`);

    const tokenRec={mint:mint.toBase58(),name,symbol,decimals,supply:$("tSupply").value.replace(/,/g,""),uri,createdAt:new Date().toISOString(),revokeMint,revokeFreeze,immutable,creator:pubkey.toBase58()};
    saveMyToken(tokenRec);
    // Surface the new token in the picker's Your coins right away
    addCustomToken({symbol,name,mint:mint.toBase58(),decimals,icon:imageUrl||null,verified:false,pinned:true,mine:true});
    enforcePinnedCap();
    st.className="status ok"; st.textContent=`🎉 ${symbol} is live on Solana mainnet.`;
    $("createResult").innerHTML=`
      <div class="tokcard">
        <h4>${esc(name)} (${esc(symbol)})</h4>
        <div class="mono">${esc(mint.toBase58())}</div>
        <div style="margin-top:8px">
          <span class="badge ${revokeMint?"good":"warn"}">Mint authority: ${revokeMint?"Revoked ✓":"Active"}</span>
          <span class="badge ${revokeFreeze?"good":"warn"}">Freeze authority: ${revokeFreeze?"Revoked ✓":"Active"}</span>
          <span class="badge ${immutable?"good":"warn"}">Metadata: ${immutable?"Immutable ✓":"Mutable"}</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <button class="btn-ghost btn-inline" type="button" id="resCopy">Copy mint</button>
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/token/${mint.toBase58()}" target="_blank" rel="noopener">Explorer ↗</a>
          <button class="btn-ghost btn-inline" type="button" id="resSwap">Swap this token</button>
        </div>
        <p class="note" style="margin-top:12px"><b>Next step — make it tradeable:</b> create a liquidity pool with SOL + ${esc(symbol)} right here in the Liquidity tab. Pool creation on the cheapest venue costs ≈0.015 SOL (vs 0.19 SOL on the standard venue), plus your liquidity.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn-cta btn-inline" style="flex:1;min-width:180px" type="button" id="resPool">Create Pool + Add Liquidity</button>
        </div>
      </div>`;
    $("resCopy").onclick=()=>copyMint(mint.toBase58());
    $("resSwap").onclick=()=>{ dexSwapToken("out",{symbol,name,mint:mint.toBase58(),decimals}); };
    $("resPool").onclick=()=>{
      const key=registerToken({symbol,name,mint:mint.toBase58(),decimals,custom:true});
      liqASym="SOL"; liqBSym=key; liqBManualDirty=false;
      renderAllTokenBtns(); setTab("liq"); setLiqSegment("create"); fetchLiq();
      toast(`${symbol} selected in Liquidity — set your amounts and create the pool.`);
    };
    refreshBalance();
  }catch(e){
    const msg=e?.message||String(e);
    const cur=$("stepMint")?.classList.contains("done")?"stepDone":($("stepUpload")?.classList.contains("done")?"stepMint":"stepUpload");
    setStep(cur,"fail",`Failed: ${esc(msg)}`);
    st.className="status err";
    st.textContent="Token creation failed: "+msg+" — if the upload succeeded but the mint failed, you can retry; the metadata URI step will reuse a fresh upload. Check your wallet activity before retrying to avoid duplicates.";
  }finally{ creating=false; $("createBtn").disabled=false; }
};

// ---------- On-chain token info & management (burn / mint / revoke) ----------
const META_PROGRAM_ID_STR="metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";

function fmtRawAmount(raw, decimals){
  try{
    const v=BigInt(raw); const neg=v<0n; const a=neg?-v:v;
    const base=10n**BigInt(decimals);
    const whole=a/base; let frac=decimals?String(a%base).padStart(decimals,"0").replace(/0+$/,""):"";
    if(frac.length>6) frac=frac.slice(0,6).replace(/0+$/,"");
    const w=whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g,",");
    return (neg?"-":"")+w+(frac?"."+frac:"");
  }catch(_){ return "—"; }
}
function rawToUi(raw, decimals){ try{ return Number(BigInt(raw))/10**decimals; }catch(_){ return NaN; } }

async function fetchMintInfo(mintStr){
  await ensureWeb3();
  const info=await connection.getParsedAccountInfo(new PublicKey(mintStr));
  if(!info.value) throw new Error("Mint account not found on mainnet.");
  const parsed=info.value.data?.parsed;
  if(parsed?.type!=="mint") throw new Error("That address is not an SPL mint account.");
  const d=parsed.info;
  const programId=info.value.owner.toBase58();
  let meta=null;
  try{
    const META_PROG=new PublicKey(META_PROGRAM_ID_STR);
    const [pda]=PublicKey.findProgramAddressSync([new TextEncoder().encode("metadata"),META_PROG.toBuffer(),new PublicKey(mintStr).toBuffer()],META_PROG);
    const acc=await connection.getAccountInfo(pda);
    if(acc) meta=parseMetadata(acc.data);
  }catch(_){}
  return {mint:mintStr,decimals:d.decimals,supply:d.supply,mintAuthority:d.mintAuthority||null,freezeAuthority:d.freezeAuthority||null,isInitialized:d.isInitialized,programId,isToken2022:programId===TOKEN_2022_PROGRAM_ID_STR,meta};
}
function parseMetadata(data){
  try{
    let o=1;
    const updateAuthority=new PublicKey(data.slice(o,o+32)).toBase58(); o+=32;
    o+=32; // mint
    const readStr=()=>{ const len=data[o]|(data[o+1]<<8)|(data[o+2]<<16)|(data[o+3]<<24); o+=4; const s=new TextDecoder().decode(data.slice(o,o+len)).replace(/\0/g,"").trim(); o+=len; return s; };
    const name=readStr(), symbol=readStr(), uri=readStr();
    o+=2; // sellerFeeBasisPoints
    let isMutable=null;
    try{
      const hasCreators=data[o]; o+=1;
      if(hasCreators===1){ const n=data[o]|(data[o+1]<<8)|(data[o+2]<<16)|(data[o+3]<<24); o+=4; o+=n*(32+1+1); }
      o+=1; // primarySaleHappened
      isMutable=data[o]===1;
    }catch(_){}
    return {name,symbol,uri,updateAuthority,isMutable};
  }catch(_){ return null; }
}
function authorityState(auth){
  if(!auth) return {label:"Revoked ✓", cls:"good", yours:false, revoked:true};
  if(pubkey && pubkey.toBase58()===auth) return {label:"Yours", cls:"warn", yours:true, revoked:false};
  return {label:"Other · "+short(auth), cls:"warn", yours:false, revoked:false};
}
function authorityBadges(info){
  const m=authorityState(info.mintAuthority), f=authorityState(info.freezeAuthority);
  return `<span class="badge ${m.cls}">Mint authority: ${esc(m.label)}</span>
          <span class="badge ${f.cls}">Freeze authority: ${esc(f.label)}</span>
          ${info.meta?`<span class="badge ${info.meta.isMutable?"warn":"good"}">Metadata: ${info.meta.isMutable?"Mutable":"Immutable ✓"}</span>`:`<span class="badge warn">Metadata: None</span>`}
          <span class="badge">${info.isToken2022?"Token-2022":"Classic SPL"}</span>`;
}
// All token accounts of the connected wallet for one mint (both token programs via mint filter)
async function fetchUserTokenAccounts(mintStr){
  if(!pubkey) return [];
  const res=await rpcCall("getTokenAccountsByOwner",[pubkey.toBase58(),{mint:mintStr},{encoding:"jsonParsed"}]);
  return (res?.value||[]).map(a=>({
    address:a.pubkey,
    amountRaw:BigInt(a.account.data.parsed.info.tokenAmount.amount||"0"),
    decimals:a.account.data.parsed.info.tokenAmount.decimals,
    programId:a.account.owner,
  })).filter(a=>a.amountRaw>0n).sort((x,y)=> x.amountRaw<y.amountRaw?1:-1);
}
async function fetchUserBalance(mintStr){
  const accs=await fetchUserTokenAccounts(mintStr).catch(()=>[]);
  return {accounts:accs,totalRaw:accs.reduce((s,a)=>s+a.amountRaw,0n)};
}
function openPoolForToken(symbol,name,mintStr,decimals){
  const key=registerToken({symbol,name,mint:mintStr,decimals,custom:true});
  liqASym="SOL"; liqBSym=key; liqBManualDirty=false;
  renderAllTokenBtns(); setTab("liq"); setLiqSegment("create"); fetchLiq();
  toast(`${symbol} selected in Liquidity — set your amounts and create the pool.`);
}
async function renderTokenCard(el, mintStr, local){
  el.innerHTML=`<p class="note">Reading on-chain data…</p>`;
  try{
    const info=await fetchMintInfo(mintStr);
    const known=TOKENS.find(t=>t.mint===mintStr);
    const name=info.meta?.name||local?.name||known?.name||"Unknown token";
    const symbol=info.meta?.symbol||local?.symbol||known?.symbol||"?";
    const bal=pubkey?await fetchUserBalance(mintStr):{accounts:[],totalRaw:0n};
    let usdTxt="";
    if(pubkey && bal.totalRaw>0n){
      try{ const p=await fetchPriceBatch([{mint:mintStr}]); const price=p[mintStr]?.usdPrice??priceByMint[mintStr];
        if(price!=null) usdTxt=` · ≈ ${fmtUsd(rawToUi(bal.totalRaw,info.decimals)*price)}`;
      }catch(_){}
    }
    const tag=local?.tag?`<span class="badge good">${esc(local.tag)}</span>`:"";
    el.innerHTML=`
      <h4>${esc(name)} (${esc(symbol)}) ${tag}</h4>
      <div class="mono">${esc(mintStr)}</div>
      <div style="margin-top:8px">${authorityBadges(info)}</div>
      <div class="rows">
        <div class="row"><span>Supply</span><b>${esc(fmtRawAmount(info.supply,info.decimals))} ${esc(symbol)}</b></div>
        <div class="row"><span>Decimals</span><b>${info.decimals}</b></div>
        ${pubkey?`<div class="row"><span>Your balance</span><b>${esc(fmtRawAmount(bal.totalRaw,info.decimals))} ${esc(symbol)}${usdTxt}</b></div>`:`<div class="row"><span>Your balance</span><b>Connect wallet to view</b></div>`}
        ${info.meta?.uri?`<div class="row"><span>Metadata</span><b><a href="${esc(info.meta.uri)}" target="_blank" rel="noopener">View JSON ↗</a></b></div>`:""}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <button class="btn-cta btn-inline" type="button" data-act="manage">Manage</button>
        <button class="btn-ghost btn-inline" type="button" data-act="swap">Swap this token</button>
        <button class="btn-ghost btn-inline" type="button" data-act="pool">Create pool</button>
        <button class="btn-ghost btn-inline" type="button" data-act="copy">Copy mint</button>
        <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/token/${esc(mintStr)}" target="_blank" rel="noopener">Explorer ↗</a>
        <a class="linkbtn btn-inline" style="text-decoration:none" href="https://dexscreener.com/solana/${esc(mintStr)}" target="_blank" rel="noopener">Charts ↗</a>
      </div>
      <div class="status hidden" data-role="st"></div>`;
    el.querySelector('[data-act="copy"]').onclick=()=>copyMint(mintStr);
    el.querySelector('[data-act="swap"]').onclick=()=>{ dexSwapToken("out",{symbol,name,mint:mintStr,decimals:info.decimals}); };
    el.querySelector('[data-act="pool"]').onclick=()=>openPoolForToken(symbol,name,mintStr,info.decimals);
    el.querySelector('[data-act="manage"]').onclick=()=>openManageMenu(info,symbol,el);
  }catch(e){ el.innerHTML=`<p class="note" style="color:var(--red)">${esc(e?.message||e)}</p>`; }
}

// Manage sheet: menu -> amount/confirm -> sign. Reuses the deploy confirm modal as a bottom sheet.
function openSheet(title, bodyHtml, okText){
  $("dcTitle").textContent=title;
  $("dcBody").innerHTML=bodyHtml;
  const ok=$("dcOk");
  if(okText==null){ ok.classList.add("hidden"); }
  else{ ok.classList.remove("hidden"); ok.textContent=okText; ok.disabled=false; }
  $("dcCancel").textContent="Close";
  $("deployConfirmScrim").classList.remove("hidden");
}
async function openManageMenu(info,symbol,el){
  const st=el.querySelector('[data-role="st"]');
  const show=(cls,msg)=>{ if(st){ st.className="status "+cls; st.classList.remove("hidden"); st.innerHTML=msg; } };
  if(!await ensureWalletConnected()){ show("err","Connect your wallet first to manage tokens — approve the connection in your wallet, then try again."); return; }
  const mState=authorityState(info.mintAuthority), fState=authorityState(info.freezeAuthority);
  const bal=await fetchUserBalance(info.mint).catch(()=>({accounts:[],totalRaw:0n}));
  const balUi=fmtRawAmount(bal.totalRaw,info.decimals);
  const dis=(cond)=>cond?"":"disabled style=\"opacity:.45\"";
  openSheet(`Manage ${symbol}`,`
    <div class="rows" style="border-top:0;margin-top:0;padding-top:0">
      <div class="row"><span>Your balance</span><b>${esc(balUi)} ${esc(symbol)}</b></div>
      <div class="row"><span>Total supply</span><b>${esc(fmtRawAmount(info.supply,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Mint authority</span><b>${esc(mState.label)}</b></div>
      <div class="row"><span>Freeze authority</span><b>${esc(fState.label)}</b></div>
    </div>
    <div style="display:grid;gap:8px;margin-top:14px">
      <button class="btn-ghost" type="button" id="mgBurn" ${dis(bal.totalRaw>0n)}>🔥 Burn tokens${bal.totalRaw>0n?"":" (no balance)"}</button>
      <button class="btn-ghost" type="button" id="mgMint" ${dis(mState.yours)}>➕ Mint more${mState.revoked?" — supply locked (authority revoked)":mState.yours?"":" (authority is not yours)"}</button>
      <button class="btn-ghost" type="button" id="mgRevMint" ${dis(mState.yours)}>🔒 Revoke mint authority${mState.revoked?" — already revoked":mState.yours?"":" (authority is not yours)"}</button>
      <button class="btn-ghost" type="button" id="mgRevFreeze" ${dis(fState.yours)}>🔒 Revoke freeze authority${fState.revoked?" — already revoked":fState.yours?"":" (authority is not yours)"}</button>
    </div>
    <p class="note" style="margin-top:12px">Every action opens a confirmation with exact amounts and fees before signing. Network fee ≈ ${NET_FEE_SOL} SOL per transaction.</p>`, null);
  const wire=(id,kind)=>{ const b=$(id); if(b) b.onclick=()=>manageAction(kind,info,symbol,el,bal); };
  wire("mgBurn","burn"); wire("mgMint","mint"); wire("mgRevMint","revokemint"); wire("mgRevFreeze","revokefreeze");
}
// Shared burn transaction builder — used by BOTH the Manage-sheet burn and the
// visible 🔥 Burn menu, so the BurnChecked flow exists in exactly one place.
// Splits the amount across the wallet's token accounts for the mint (largest
// first) and uses each account's own token program (Classic SPL / Token-2022).
async function buildBurnTx(info,bal,amountRaw){
  await ensureTokenLibs();
  const mint=new PK2(info.mint), owner=new PK2(pubkey.toBase58());
  const tx=new Tx2();
  let remaining=amountRaw;
  for(const acc of bal.accounts){
    if(remaining<=0n) break;
    const take=remaining<acc.amountRaw?remaining:acc.amountRaw;
    tx.add(splToken.createBurnCheckedInstruction(new PK2(acc.address),mint,owner,take,info.decimals,[],new PK2(acc.programId||info.programId||TOKEN_PROGRAM_ID_STR)));
    remaining-=take;
  }
  if(remaining>0n) throw new Error("Burn amount exceeds your token account balances.");
  return tx;
}
async function executeBurn(info,bal,amountRaw){
  const tx=await buildBurnTx(info,bal,amountRaw);
  return sendAndConfirm(tx);
}
// Shared mint / revoke builders — used by the Manage sheet and the visible
// Mint More / Revoke Authority menus alike.
async function buildMintTx(info,amountRaw){
  await ensureTokenLibs();
  const mint=new PK2(info.mint), owner=new PK2(pubkey.toBase58());
  const programId=new PK2(info.programId||TOKEN_PROGRAM_ID_STR);
  const ata=await splToken.getAssociatedTokenAddress(mint,owner,false,programId);
  const tx=new Tx2();
  tx.add(splToken.createAssociatedTokenAccountIdempotentInstruction(owner,ata,owner,mint,programId));
  tx.add(splToken.createMintToCheckedInstruction(mint,ata,owner,amountRaw,info.decimals,[],programId));
  return tx;
}
async function buildRevokeTx(info,which){ // which: "mint" | "freeze"
  await ensureTokenLibs();
  const mint=new PK2(info.mint), owner=new PK2(pubkey.toBase58());
  const programId=new PK2(info.programId||TOKEN_PROGRAM_ID_STR);
  const tx=new Tx2();
  tx.add(splToken.createSetAuthorityInstruction(mint,owner,which==="mint"?splToken.AuthorityType.MintTokens:splToken.AuthorityType.FreezeAccount,null,[],programId));
  return tx;
}
async function executeMint(info,amountRaw){ return sendAndConfirm(await buildMintTx(info,amountRaw)); }
async function executeRevoke(info,which){ return sendAndConfirm(await buildRevokeTx(info,which)); }
async function manageAction(kind,info,symbol,el,bal){
  const st=el.querySelector('[data-role="st"]');
  const show=(cls,msg)=>{ if(st){ st.className="status "+cls; st.classList.remove("hidden"); st.innerHTML=msg; } };
  if(!await ensureWalletConnected()){ show("err","Connect your wallet first — approve the connection in your wallet, then try again."); return; }
  bal=bal||await fetchUserBalance(info.mint).catch(()=>({accounts:[],totalRaw:0n}));
  const supplyRaw=BigInt(info.supply);
  let amountRaw=null;

  if(kind==="burn"||kind==="mint"){
    const isBurn=kind==="burn";
    openSheet(isBurn?`Burn ${symbol}`:`Mint more ${symbol}`,`
      <label class="dlabel" for="mgAmt">Amount (${esc(symbol)})</label>
      <input id="mgAmt" class="dinput" type="text" inputmode="decimal" placeholder="0.0">
      ${isBurn?`<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
        ${[25,50,75,100].map(p=>`<button class="btn-ghost btn-inline" type="button" data-pct="${p}">${p===100?"Max":p+"%"}</button>`).join("")}
      </div>`:""}
      <div class="rows" id="mgSummary"></div>
      <p class="note" id="mgWarn" style="margin-top:10px">${isBurn?"Burning permanently destroys tokens and reduces total supply. This cannot be undone.":"Minting increases total supply and sends the new tokens to your wallet."}</p>
    `, isBurn?"Burn & Sign":"Mint & Sign");
    const amtEl=$("mgAmt"), sumEl=$("mgSummary"), okBtn=$("dcOk");
    const refreshSummary=()=>{
      amountRaw=parseSupply(amtEl.value,info.decimals);
      let err="";
      if(!amountRaw) err="Enter an amount greater than 0.";
      else if(isBurn && amountRaw>bal.totalRaw) err=`You only hold ${fmtRawAmount(bal.totalRaw,info.decimals)} ${symbol}.`;
      okBtn.disabled=!!err;
      const newSupply=amountRaw?(isBurn?supplyRaw-amountRaw:supplyRaw+amountRaw):supplyRaw;
      const newBal=amountRaw?(isBurn?bal.totalRaw-amountRaw:bal.totalRaw+amountRaw):bal.totalRaw;
      sumEl.innerHTML=`
        <div class="row"><span>${isBurn?"Burn amount":"Mint amount"}</span><b>${amountRaw?esc(fmtRawAmount(amountRaw,info.decimals))+" "+esc(symbol):"—"}</b></div>
        <div class="row"><span>Your balance after</span><b>${esc(fmtRawAmount(newBal,info.decimals))} ${esc(symbol)}</b></div>
        <div class="row"><span>Total supply after</span><b>${esc(fmtRawAmount(newSupply,info.decimals))} ${esc(symbol)}</b></div>
        <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
        ${err?`<div class="row"><span style="color:var(--red)">${esc(err)}</span></div>`:""}`;
    };
    amtEl.addEventListener("input",refreshSummary);
    document.querySelectorAll("[data-pct]").forEach(b=>b.onclick=()=>{
      const p=Number(b.dataset.pct);
      const raw=p===100?bal.totalRaw:(bal.totalRaw*BigInt(p))/100n;
      amtEl.value=String(rawToUi(raw,info.decimals));
      refreshSummary();
    });
    refreshSummary();
    const ok=await new Promise(resolve=>{ dcResolve=resolve; });
    if(!ok) return;
    if(!amountRaw){ show("err","Enter a valid amount greater than 0."); return; }
    if(isBurn && amountRaw>bal.totalRaw){ show("err",`You only hold ${fmtRawAmount(bal.totalRaw,info.decimals)} ${symbol}.`); return; }
  }else{
    const isMintAuth=kind==="revokemint";
    const ok=await askConfirm(isMintAuth?"Revoke mint authority":"Revoke freeze authority",`
      <p class="note" style="color:var(--red)"><b>This is permanent and cannot be undone.</b></p>
      <div class="rows">
        <div class="row"><span>Token</span><b>${esc(symbol)}</b></div>
        <div class="row"><span>Effect</span><b>${isMintAuth?"Supply locked forever — nobody can mint more":"Nobody can freeze holder accounts again"}</b></div>
        <div class="row"><span>Current supply</span><b>${esc(fmtRawAmount(info.supply,info.decimals))} ${esc(symbol)}</b></div>
        <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
      </div>
      <p class="note" style="margin-top:10px">Wallets and explorers will show this authority as revoked, which removes the related warning on your token.</p>`,
      isMintAuth?"Revoke mint authority":"Revoke freeze authority");
    if(!ok) return;
  }

  try{
    await ensureTokenLibs();
    show("","Sign in your wallet…");
    let tx;
    if(kind==="burn") tx=await buildBurnTx(info,bal,amountRaw);
    else if(kind==="mint") tx=await buildMintTx(info,amountRaw);
    else if(kind==="revokemint") tx=await buildRevokeTx(info,"mint");
    else tx=await buildRevokeTx(info,"freeze");
    const sig=await sendAndConfirm(tx);
    const doneMsg={mint:`✅ Minted ${fmtRawAmount(amountRaw,info.decimals)} ${symbol}`,burn:`✅ Burned ${fmtRawAmount(amountRaw,info.decimals)} ${symbol}`,revokemint:"✅ Mint authority revoked — supply locked",revokefreeze:"✅ Freeze authority revoked"}[kind];
    show("ok",`${doneMsg} · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`);
    toast(doneMsg);
    setTimeout(()=>{ renderTokenCard(el,info.mint,null); },900);
    refreshBalance();
  }catch(e){ show("err","Failed: "+esc(e?.message||e)); }
}
async function scanHeldTokens(){
  if(!pubkey) return [];
  const owner=pubkey.toBase58();
  const all=[];
  for(const prog of [TOKEN_PROGRAM_ID_STR,TOKEN_2022_PROGRAM_ID_STR]){
    try{
      const res=await rpcCall("getTokenAccountsByOwner",[owner,{programId:prog},{encoding:"jsonParsed"}]);
      (res?.value||[]).forEach(a=>{
        const inf=a.account.data.parsed.info;
        const amt=BigInt(inf.tokenAmount.amount||"0");
        if(amt>0n) all.push({mint:inf.mint,amountRaw:amt,decimals:inf.tokenAmount.decimals,programId:prog});
      });
    }catch(_){}
  }
  const byMint=new Map();
  all.forEach(t=>{ const prev=byMint.get(t.mint); if(prev) prev.amountRaw+=t.amountRaw; else byMint.set(t.mint,{...t}); });
  const list=[...byMint.values()];
  try{ await fetchPriceBatch(list.map(t=>({mint:t.mint}))); }catch(_){}
  list.forEach(t=>{ const p=priceByMint[t.mint]; t.usd=p!=null?rawToUi(t.amountRaw,t.decimals)*p:null; });
  list.sort((a,b)=> (b.usd??-1)-(a.usd??-1) || (b.amountRaw>a.amountRaw?1:-1));
  return list.slice(0,15);
}
let myTokensRenderSeq=0;
async function renderMyTokens(){
  const seq=++myTokensRenderSeq;
  const created=loadMyTokens(); const el=$("myList");
  if(!el) return;
  const createdMints=new Set(created.map(t=>t.mint));
  let html="";
  if(created.length){
    html+=`<p class="note" style="margin:10px 0 6px"><b style="color:var(--text)">Created by you</b></p>`+
      created.map((t,i)=>`<div class="tokcard" id="my-${i}"><p class="note">Loading ${esc(t.symbol)}…</p></div>`).join("");
  }
  html+=`<div id="heldList"></div>`;
  if(!created.length && !pubkey) html=`<p class="note">No tokens created in this browser yet. Create your first token above, or connect your wallet to see tokens you hold.</p><div id="heldList"></div>`;
  el.innerHTML=html;
  created.forEach((t,i)=>renderTokenCard($("my-"+i),t.mint,{...t,tag:"Created by you"}));
  const heldEl=$("heldList");
  if(!pubkey){ if(heldEl && created.length) heldEl.innerHTML=`<p class="note">Connect your wallet to also see tokens you hold (burn works on any token in your wallet).</p>`; return; }
  if(heldEl) heldEl.innerHTML=`<p class="note" style="margin:10px 0 6px">Scanning your wallet for held tokens…</p>`;
  const held=(await scanHeldTokens()).filter(t=>!createdMints.has(t.mint));
  if(seq!==myTokensRenderSeq) return;
  if(!heldEl) return;
  if(!held.length){ heldEl.innerHTML=created.length?`<p class="note" style="margin:10px 0 6px"><b style="color:var(--text)">In your wallet</b></p><p class="note">No other tokens with a balance found in this wallet.</p>`:""; return; }
  heldEl.innerHTML=`<p class="note" style="margin:10px 0 6px"><b style="color:var(--text)">In your wallet</b> · top ${held.length} by value</p>`+
    held.map((t,i)=>`<div class="tokcard" id="held-${i}"><p class="note">Loading ${esc(short(t.mint))}…</p></div>`).join("");
  held.forEach((t,i)=>{
    const known=TOKENS.find(k=>k.mint===t.mint);
    renderTokenCard($("held-"+i),t.mint,{name:known?.name,symbol:known?.symbol,decimals:t.decimals,tag:"Held"});
  });
}
$("checkBtn").onclick=()=>{
  const m=$("checkMint").value.trim();
  const el=$("checkResult");
  if(!m){ el.innerHTML=`<p class="note">Paste a mint address first.</p>`; return; }
  if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)){ el.innerHTML=`<p class="note" style="color:var(--red)">That is not a valid Solana address.</p>`; return; }
  el.innerHTML=`<div class="tokcard" id="checkCard"></div>`;
  renderTokenCard($("checkCard"),m,null);
};

// ---------- 🔥 Burn menu (visible segment in the Deploy Token tab) ----------
// Mica asked for a dedicated Burn menu (2026-12-18) instead of burn living
// only inside each token's Manage sheet. The picker reuses the same wallet
// scan as My Tokens "In your wallet" (scanHeldTokens), the confirm step is
// the existing deploy confirm sheet (askConfirm), and signing reuses the
// shared BurnChecked builder above (buildBurnTx / executeBurn). Token
// libraries still load lazily — nothing here runs at page startup.
let burnState={info:null,symbol:"",bal:{accounts:[],totalRaw:0n},holdings:[],executing:false};
let burnSeq=0;
function burnStatus(cls,msg){ const st=$("burnStatus"); if(st){ st.className="status "+cls; st.innerHTML=msg; } }
function rawToDecimalString(raw,decimals){
  const v=BigInt(raw); const base=10n**BigInt(decimals);
  const whole=v/base; const frac=decimals?String(v%base).padStart(decimals,"0").replace(/0+$/,""):"";
  return whole.toString()+(frac?"."+frac:"");
}
function setDeploySegment(seg){
  document.querySelectorAll("[data-dseg]").forEach(b=>{ const on=b.dataset.dseg===seg; b.classList.toggle("active",on); b.setAttribute("aria-selected",on?"true":"false"); if(on) b.scrollIntoView&&b.scrollIntoView({block:"nearest",inline:"center",behavior:"smooth"}); });
  $("deployCreateSection").classList.toggle("hidden",seg!=="create");
  $("deployBurnSection").classList.toggle("hidden",seg!=="burn");
  $("deployMintSection").classList.toggle("hidden",seg!=="mint");
  $("deployRevokeSection").classList.toggle("hidden",seg!=="revoke");
  $("deployCheckSection").classList.toggle("hidden",seg!=="check");
  $("deployMyTokensSection").classList.toggle("hidden",seg!=="mytokens");
  if(seg==="burn") loadBurnMenu();
  if(seg==="mint") loadToolMenu("mint");
  if(seg==="revoke") loadToolMenu("revoke");
  if(seg==="mytokens") renderMyTokens();
  if(seg==="create") updateCosts();
}
function resetBurnMenu(){
  if(!$("burnTokenSelect")) return;
  burnState={info:null,symbol:"",bal:{accounts:[],totalRaw:0n},holdings:[],executing:false};
  $("burnTokenSelect").innerHTML=`<option value="">${pubkey?"Loading your tokens…":"Connect wallet to load your tokens"}</option>`;
  $("burnMintInput").value=""; $("burnAmount").value="";
  $("burnAmtSymbol").textContent="—";
  document.querySelectorAll(".burn-pct-chip").forEach(c=>c.classList.remove("active"));
  renderBurnTokenSummary(); refreshBurnSummary();
  if(pubkey && !$("panelDeploy").classList.contains("hidden") && !$("deployBurnSection").classList.contains("hidden")) loadBurnMenu();
  else burnStatus("",pubkey?"Pick a token from your wallet, or paste a mint address.":"Connect your wallet to burn tokens you hold. Burning only works on tokens in your own wallet.");
}
// Shared wallet-holdings scan for the Burn / Mint More / Revoke Authority
// pickers (30-second cache per wallet, so switching menus stays fast).
let toolHoldingsCache={wallet:"",at:0,held:[],createdBal:new Map()};
async function fetchToolBase(){
  const w=pubkey?.toBase58()||"";
  if(toolHoldingsCache.wallet===w && Date.now()-toolHoldingsCache.at<30000) return toolHoldingsCache;
  const held=await scanHeldTokens();
  const createdBal=new Map();
  for(const t of loadMyTokens()){
    if(t?.mint) createdBal.set(t.mint, await fetchUserBalance(t.mint).catch(()=>({accounts:[],totalRaw:0n})));
  }
  toolHoldingsCache={wallet:w,at:Date.now(),held,createdBal};
  return toolHoldingsCache;
}
async function fetchToolHoldings(includeZeroCreated){
  const base=await fetchToolBase();
  const byMint=new Map(base.held.map(t=>[t.mint,t]));
  // Tokens created here stay listed even outside the top-by-value scan.
  for(const t of loadMyTokens()){
    if(!t?.mint||byMint.has(t.mint)) continue;
    const b=base.createdBal.get(t.mint);
    if(b&&(b.totalRaw>0n||includeZeroCreated)) byMint.set(t.mint,{mint:t.mint,amountRaw:b.totalRaw,decimals:t.decimals??b.accounts[0]?.decimals??0});
  }
  const createdMints=new Set(loadMyTokens().map(t=>t.mint));
  return [...byMint.values()].sort((x,y)=>(createdMints.has(y.mint)?1:0)-(createdMints.has(x.mint)?1:0));
}
async function loadBurnMenu(opts={}){
  const sel=$("burnTokenSelect"); if(!sel) return;
  const seq=++burnSeq;
  if(!pubkey){
    burnState={info:null,symbol:"",bal:{accounts:[],totalRaw:0n},holdings:[],executing:false};
    sel.innerHTML=`<option value="">Connect wallet to load your tokens</option>`;
    renderBurnTokenSummary(); refreshBurnSummary();
    burnStatus("","Connect your wallet to burn tokens you hold. Burning only works on tokens in your own wallet.");
    return;
  }
  burnStatus("","Scanning your wallet for tokens you can burn…");
  try{
    const holdings=await fetchToolHoldings(false);
    if(seq!==burnSeq) return;
    burnState.holdings=holdings;
    const prev=burnState.info?.mint||"";
    if(!holdings.length){
      sel.innerHTML=`<option value="">No tokens with a balance found in this wallet</option>`;
      burnState.info=null; burnState.bal={accounts:[],totalRaw:0n};
      renderBurnTokenSummary(); refreshBurnSummary();
      burnStatus(opts.successHtml?"ok":"",opts.successHtml||"No burnable token balance found in this wallet. You can still paste a mint address below.");
      return;
    }
    const createdList=loadMyTokens();
    sel.innerHTML=`<option value="">Select a token to burn…</option>`+holdings.map(t=>{
      const known=TOKENS.find(k=>k.mint===t.mint); const created=createdList.find(k=>k.mint===t.mint);
      const sym=created?.symbol||known?.symbol||short(t.mint);
      return `<option value="${esc(t.mint)}">${esc(sym)} — balance ${esc(fmtRawAmount(t.amountRaw,t.decimals))} · ${esc(short(t.mint))}</option>`;
    }).join("");
    const keep=holdings.some(t=>t.mint===prev)?prev:holdings[0].mint;
    sel.value=keep;
    await selectBurnToken(keep,seq);
    if(seq===burnSeq && opts.successHtml) burnStatus("ok",opts.successHtml);
  }catch(e){ if(seq===burnSeq) burnStatus("err","Could not load your tokens: "+esc(e?.message||e)); }
}
async function selectBurnToken(mintStr,seq){
  seq=seq??++burnSeq;
  burnStatus("","Reading token data from chain…");
  try{
    const info=await fetchMintInfo(mintStr);
    const bal=await fetchUserBalance(mintStr);
    if(seq!==burnSeq) return;
    const known=TOKENS.find(t=>t.mint===mintStr); const created=loadMyTokens().find(t=>t.mint===mintStr);
    burnState.info=info; burnState.bal=bal;
    burnState.symbol=info.meta?.symbol||created?.symbol||known?.symbol||"TOKEN";
    const sel=$("burnTokenSelect");
    if(sel && ![...sel.options].some(o=>o.value===mintStr)){
      const opt=document.createElement("option");
      opt.value=mintStr;
      opt.textContent=`${burnState.symbol} — balance ${fmtRawAmount(bal.totalRaw,info.decimals)} · ${short(mintStr)}`;
      sel.appendChild(opt);
    }
    if(sel) sel.value=mintStr;
    $("burnAmtSymbol").textContent=burnState.symbol;
    renderBurnTokenSummary(); refreshBurnSummary();
    if(bal.totalRaw>0n) burnStatus("",`Ready — you hold ${fmtRawAmount(bal.totalRaw,info.decimals)} ${esc(burnState.symbol)}. Enter an amount, then press Burn Token.`);
    else burnStatus("err",`You hold no ${esc(burnState.symbol)} in this wallet, so there is nothing to burn.`);
  }catch(e){
    if(seq===burnSeq){ burnState.info=null; burnState.bal={accounts:[],totalRaw:0n}; renderBurnTokenSummary(); refreshBurnSummary(); burnStatus("err","Could not load that token: "+esc(e?.message||e)); }
  }
}
function renderBurnTokenSummary(){
  const el=$("burnTokenSummary"); if(!el) return;
  const info=burnState.info;
  if(!info){
    el.innerHTML=`<div class="rows"><div class="row"><span>Token</span><b>—</b></div><div class="row"><span>Your balance</span><b>${pubkey?"—":"Connect wallet"}</b></div><div class="row"><span>Total supply</span><b>—</b></div></div>`;
    return;
  }
  const name=info.meta?.name||burnState.symbol;
  el.innerHTML=`<div class="rows">
    <div class="row"><span>Token</span><b>${esc(name)} (${esc(burnState.symbol)})</b></div>
    <div class="row"><span>Mint</span><b class="mono">${esc(info.mint)}</b></div>
    <div class="row"><span>Your balance</span><b>${esc(fmtRawAmount(burnState.bal.totalRaw,info.decimals))} ${esc(burnState.symbol)}</b></div>
    <div class="row"><span>Total supply</span><b>${esc(fmtRawAmount(info.supply,info.decimals))} ${esc(burnState.symbol)}</b></div>
    <div class="row"><span>Decimals</span><b>${info.decimals}</b></div>
  </div>`;
}
function refreshBurnSummary(){
  const el=$("burnSummary"), btn=$("burnBtn"); if(!el||!btn) return null;
  const info=burnState.info, bal=burnState.bal;
  const amtEl=$("burnAmount");
  let amountRaw=null, err="";
  if(!pubkey) err="Connect your wallet first.";
  else if(!info) err="Select a token first.";
  else{
    amountRaw=parseSupply(amtEl.value,info.decimals);
    if(amtEl.value.trim() && !amountRaw) err="Enter an amount greater than 0.";
    else if(amountRaw && amountRaw>bal.totalRaw) err=`You only hold ${fmtRawAmount(bal.totalRaw,info.decimals)} ${burnState.symbol}.`;
    else if(bal.totalRaw===0n) err="No balance to burn for this token.";
  }
  const supplyRaw=info?BigInt(info.supply):0n;
  const newBal=info&&amountRaw?bal.totalRaw-amountRaw:bal.totalRaw;
  const newSupply=info&&amountRaw?supplyRaw-amountRaw:supplyRaw;
  el.innerHTML=`
    <div class="row"><span>Burn amount</span><b>${info&&amountRaw?esc(fmtRawAmount(amountRaw,info.decimals))+" "+esc(burnState.symbol):"—"}</b></div>
    <div class="row"><span>Your balance after</span><b>${info?esc(fmtRawAmount(newBal,info.decimals))+" "+esc(burnState.symbol):"—"}</b></div>
    <div class="row"><span>Total supply after</span><b>${info?esc(fmtRawAmount(newSupply,info.decimals))+" "+esc(burnState.symbol):"—"}</b></div>
    <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
    ${err?`<div class="row"><span style="color:var(--red)">${esc(err)}</span></div>`:""}`;
  btn.disabled=burnState.executing||!info||!amountRaw||!!err;
  btn.textContent=burnState.executing?"Burning…":`🔥 Burn Token${info&&amountRaw?" — "+fmtRawAmount(amountRaw,info.decimals)+" "+burnState.symbol:""}`;
  return amountRaw;
}
document.querySelectorAll("[data-dseg]").forEach(b=>b.onclick=()=>setDeploySegment(b.dataset.dseg));
$("burnTokenSelect").addEventListener("change",e=>{ if(e.target.value) selectBurnToken(e.target.value); });
$("burnRefreshBtn").onclick=()=>loadBurnMenu();
$("burnLoadMintBtn").onclick=async()=>{
  const m=$("burnMintInput").value.trim();
  if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)){ burnStatus("err","That is not a valid Solana mint address."); return; }
  if(!await ensureWalletConnected()){ burnStatus("err","Connect your wallet first — approve the connection in your wallet, then try again. Burning works on tokens in your own wallet."); return; }
  selectBurnToken(m);
};
$("burnAmount").addEventListener("input",()=>{ document.querySelectorAll(".burn-pct-chip").forEach(c=>c.classList.remove("active")); refreshBurnSummary(); });
document.querySelectorAll(".burn-pct-chip").forEach(b=>b.onclick=()=>{
  const info=burnState.info; if(!info) return;
  const p=Number(b.dataset.pct);
  const raw=p===100?burnState.bal.totalRaw:(burnState.bal.totalRaw*BigInt(p))/100n;
  $("burnAmount").value=rawToDecimalString(raw,info.decimals);
  document.querySelectorAll(".burn-pct-chip").forEach(c=>c.classList.toggle("active",c===b));
  refreshBurnSummary();
});
$("burnBtn").onclick=async()=>{
  if(burnState.executing) return;
  if(!await ensureWalletConnected()){ burnStatus("err","Connect your wallet first — approve the connection in your wallet, then press Burn again."); return; }
  const info=burnState.info; if(!info){ burnStatus("err","Select a token first."); return; }
  const amountRaw=refreshBurnSummary();
  if(!amountRaw){ burnStatus("err","Enter a valid burn amount greater than 0."); return; }
  const symbol=burnState.symbol;
  const supplyRaw=BigInt(info.supply);
  const ok=await askConfirm(`Confirm burn — ${symbol}`,`
    <p class="note" style="color:var(--red);margin-top:0"><b>Burning permanently destroys these tokens. This cannot be undone.</b> The tokens leave your wallet forever and the total supply goes down.</p>
    <div class="rows">
      <div class="row"><span>Token</span><b>${esc(info.meta?.name||symbol)} (${esc(symbol)})</b></div>
      <div class="row"><span>Mint</span><b class="mono">${esc(info.mint)}</b></div>
      <div class="row"><span>Burn amount</span><b>${esc(fmtRawAmount(amountRaw,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Your balance after</span><b>${esc(fmtRawAmount(burnState.bal.totalRaw-amountRaw,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Total supply after</span><b>${esc(fmtRawAmount(supplyRaw-amountRaw,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
    </div>
    <p class="note" style="margin-top:10px">Only approve if your wallet shows a burn of exactly this amount. This site never holds your keys or funds.</p>`,"Burn & Sign");
  if(!ok){ burnStatus("","Burn cancelled. Nothing was sent."); return; }
  burnState.executing=true; refreshBurnSummary();
  $("burnResult").innerHTML="";
  try{
    burnStatus("","Checking your latest balance, then sign in your wallet…");
    const freshInfo=await fetchMintInfo(info.mint);
    const freshBal=await fetchUserBalance(info.mint);
    if(amountRaw>freshBal.totalRaw) throw new Error(`You only hold ${fmtRawAmount(freshBal.totalRaw,freshInfo.decimals)} ${symbol} now.`);
    const sig=await executeBurn(freshInfo,freshBal,amountRaw);
    const afterInfo=await fetchMintInfo(info.mint).catch(()=>freshInfo);
    const afterBal=await fetchUserBalance(info.mint).catch(()=>({accounts:[],totalRaw:freshBal.totalRaw-amountRaw}));
    burnState.info=afterInfo; burnState.bal=afterBal;
    const successHtml=`✅ Burned ${esc(fmtRawAmount(amountRaw,info.decimals))} ${esc(symbol)} · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    toast(`✅ Burned ${fmtRawAmount(amountRaw,info.decimals)} ${symbol}`);
    $("burnResult").innerHTML=`
      <div class="tokcard">
        <h4>🔥 Burn complete — ${esc(symbol)}</h4>
        <div class="rows">
          <div class="row"><span>Burned</span><b>${esc(fmtRawAmount(amountRaw,info.decimals))} ${esc(symbol)}</b></div>
          <div class="row"><span>Your balance now</span><b>${esc(fmtRawAmount(afterBal.totalRaw,afterInfo.decimals))} ${esc(symbol)}</b></div>
          <div class="row"><span>Total supply now</span><b>${esc(fmtRawAmount(afterInfo.supply,afterInfo.decimals))} ${esc(symbol)}</b></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>
          <button class="btn-ghost btn-inline" type="button" id="burnAgainBtn">Burn more</button>
          <button class="btn-ghost btn-inline" type="button" id="burnMyTokensBtn">View My Tokens</button>
        </div>
      </div>`;
    $("burnAgainBtn").onclick=()=>{ $("burnAmount").value=""; document.querySelectorAll(".burn-pct-chip").forEach(c=>c.classList.remove("active")); renderBurnTokenSummary(); refreshBurnSummary(); $("burnAmount").focus(); };
    $("burnMyTokensBtn").onclick=()=>setDeploySegment("mytokens");
    $("burnAmount").value="";
    document.querySelectorAll(".burn-pct-chip").forEach(c=>c.classList.remove("active"));
    renderBurnTokenSummary(); refreshBurnSummary();
    renderMyTokens();
    await refreshBalance();
    await loadBurnMenu({successHtml});
  }catch(e){ burnStatus("err","Burn failed: "+esc(e?.message||e)); }
  finally{ burnState.executing=false; refreshBurnSummary(); }
};
renderBurnTokenSummary(); refreshBurnSummary();


// ---------- Mint More / Revoke Authority menus (visible Deploy segments) ----------
// Same picker pattern as Burn: wallet holdings (created tokens first) plus a
// paste-mint option, live on-chain info, the existing confirm sheet, and the
// shared buildMintTx / buildRevokeTx builders — no duplicated tx logic.
const toolStates={
  mint:{info:null,symbol:"",bal:{accounts:[],totalRaw:0n},executing:false},
  revoke:{info:null,symbol:"",bal:{accounts:[],totalRaw:0n},executing:false},
};
const toolSeq={mint:0,revoke:0};
function toolStatus(kind,cls,msg){ const st=$(kind+"Status"); if(st){ st.className="status "+cls; st.innerHTML=msg; } }
function resetToolMenus(){
  for(const kind of ["mint","revoke"]){
    if(!$(kind+"TokenSelect")) continue;
    toolStates[kind]={info:null,symbol:"",bal:{accounts:[],totalRaw:0n},executing:false};
    $(kind+"TokenSelect").innerHTML=`<option value="">${pubkey?"Loading your tokens…":"Connect wallet to load your tokens"}</option>`;
    $(kind+"MintInput").value="";
    if(kind==="mint"){ $("mintAmount").value=""; $("mintAmtSymbol").textContent="—"; }
    renderToolSummary(kind); refreshTool(kind);
    const section=$(kind==="mint"?"deployMintSection":"deployRevokeSection");
    if(pubkey && !$("panelDeploy").classList.contains("hidden") && !section.classList.contains("hidden")) loadToolMenu(kind);
    else toolStatus(kind,"",pubkey?"Pick a token from your wallet, or paste a mint address.":(kind==="mint"?"Connect your wallet to mint tokens you have authority over.":"Connect your wallet to revoke authorities you hold."));
  }
}
async function loadToolMenu(kind,opts={}){
  const sel=$(kind+"TokenSelect"); if(!sel) return;
  const seq=++toolSeq[kind];
  if(!pubkey){
    toolStates[kind]={info:null,symbol:"",bal:{accounts:[],totalRaw:0n},executing:false};
    sel.innerHTML=`<option value="">Connect wallet to load your tokens</option>`;
    renderToolSummary(kind); refreshTool(kind);
    toolStatus(kind,"",kind==="mint"?"Connect your wallet to mint tokens you have authority over.":"Connect your wallet to revoke authorities you hold.");
    return;
  }
  toolStatus(kind,"","Scanning your wallet…");
  try{
    const holdings=await fetchToolHoldings(true);
    if(seq!==toolSeq[kind]) return;
    if(!holdings.length){
      sel.innerHTML=`<option value="">No tokens found in this wallet</option>`;
      toolStates[kind].info=null; toolStates[kind].bal={accounts:[],totalRaw:0n};
      renderToolSummary(kind); refreshTool(kind);
      toolStatus(kind,opts.successHtml?"ok":"",opts.successHtml||"No tokens found in this wallet. You can still paste a mint address below.");
      return;
    }
    const createdList=loadMyTokens();
    sel.innerHTML=`<option value="">Select a token…</option>`+holdings.map(t=>{
      const known=TOKENS.find(k=>k.mint===t.mint); const created=createdList.find(k=>k.mint===t.mint);
      const sym=created?.symbol||known?.symbol||short(t.mint);
      return `<option value="${esc(t.mint)}">${esc(sym)} — balance ${esc(fmtRawAmount(t.amountRaw,t.decimals))} · ${esc(short(t.mint))}</option>`;
    }).join("");
    // Prefer a token this wallet can actually act on (authority = yours).
    const prev=toolStates[kind].info?.mint||"";
    let chosen=holdings.find(t=>t.mint===prev)||null;
    const probed=new Map();
    if(!chosen){
      for(const t of holdings.slice(0,6)){
        const info=await fetchMintInfo(t.mint).catch(()=>null);
        if(seq!==toolSeq[kind]) return;
        if(info) probed.set(t.mint,info);
        const yours=kind==="mint"
          ? authorityState(info?.mintAuthority).yours
          : (authorityState(info?.mintAuthority).yours||authorityState(info?.freezeAuthority).yours);
        if(yours){ chosen=t; break; }
      }
      chosen=chosen||holdings[0];
    }
    sel.value=chosen.mint;
    await selectToolToken(kind,chosen.mint,seq,probed.get(chosen.mint));
    if(seq===toolSeq[kind] && opts.successHtml) toolStatus(kind,"ok",opts.successHtml);
  }catch(e){ if(seq===toolSeq[kind]) toolStatus(kind,"err","Could not load your tokens: "+esc(e?.message||e)); }
}
async function selectToolToken(kind,mintStr,seq,preInfo){
  seq=seq??++toolSeq[kind];
  toolStatus(kind,"","Reading token data from chain…");
  try{
    const info=preInfo||await fetchMintInfo(mintStr);
    const bal=await fetchUserBalance(mintStr);
    if(seq!==toolSeq[kind]) return;
    const known=TOKENS.find(t=>t.mint===mintStr); const created=loadMyTokens().find(t=>t.mint===mintStr);
    const st=toolStates[kind];
    st.info=info; st.bal=bal;
    st.symbol=info.meta?.symbol||created?.symbol||known?.symbol||"TOKEN";
    const sel=$(kind+"TokenSelect");
    if(sel && ![...sel.options].some(o=>o.value===mintStr)){
      const opt=document.createElement("option");
      opt.value=mintStr;
      opt.textContent=`${st.symbol} — balance ${fmtRawAmount(bal.totalRaw,info.decimals)} · ${short(mintStr)}`;
      sel.appendChild(opt);
    }
    if(sel) sel.value=mintStr;
    if(kind==="mint") $("mintAmtSymbol").textContent=st.symbol;
    renderToolSummary(kind); refreshTool(kind);
    const mState=authorityState(info.mintAuthority), fState=authorityState(info.freezeAuthority);
    if(kind==="mint"){
      if(mState.yours) toolStatus(kind,"","Ready — mint authority is yours. Enter an amount, then press Mint More.");
      else if(mState.revoked) toolStatus(kind,"err",`Supply locked — the mint authority for ${esc(st.symbol)} is revoked, so no more can ever be minted.`);
      else toolStatus(kind,"err",`Mint authority for ${esc(st.symbol)} belongs to another wallet (${esc(short(info.mintAuthority||""))}), so this wallet cannot mint it.`);
    }else{
      if(mState.yours||fState.yours) toolStatus(kind,"","You hold authority on this token. Revoking is permanent — review the status below, then press a revoke button.");
      else if(mState.revoked&&fState.revoked) toolStatus(kind,"ok","Both authorities are already revoked ✓ — nothing left to revoke on this token.");
      else toolStatus(kind,"err","The authorities on this token belong to another wallet, so this wallet cannot revoke them.");
    }
  }catch(e){
    if(seq===toolSeq[kind]){ toolStates[kind].info=null; toolStates[kind].bal={accounts:[],totalRaw:0n}; renderToolSummary(kind); refreshTool(kind); toolStatus(kind,"err","Could not load that token: "+esc(e?.message||e)); }
  }
}
function renderToolSummary(kind){
  const el=$(kind+"TokenSummary"); if(!el) return;
  const st=toolStates[kind], info=st.info;
  if(!info){
    el.innerHTML=`<div class="rows"><div class="row"><span>Token</span><b>—</b></div><div class="row"><span>Your balance</span><b>${pubkey?"—":"Connect wallet"}</b></div><div class="row"><span>Total supply</span><b>—</b></div></div>`;
    return;
  }
  const name=info.meta?.name||st.symbol;
  const mState=authorityState(info.mintAuthority), fState=authorityState(info.freezeAuthority);
  el.innerHTML=`<div class="rows">
    <div class="row"><span>Token</span><b>${esc(name)} (${esc(st.symbol)})</b></div>
    <div class="row"><span>Mint</span><b class="mono">${esc(info.mint)}</b></div>
    <div class="row"><span>Your balance</span><b>${esc(fmtRawAmount(st.bal.totalRaw,info.decimals))} ${esc(st.symbol)}</b></div>
    <div class="row"><span>Total supply</span><b>${esc(fmtRawAmount(info.supply,info.decimals))} ${esc(st.symbol)}</b></div>
    <div class="row"><span>Mint authority</span><b>${esc(mState.label)}</b></div>
    <div class="row"><span>Freeze authority</span><b>${esc(fState.label)}</b></div>
  </div>
  <div style="margin-top:8px">${authorityBadges(info)}</div>`;
}
function refreshTool(kind){ if(kind==="mint") refreshMintSummary(); else refreshRevokeButtons(); }
function refreshMintSummary(){
  const el=$("mintSummary"), btn=$("mintBtn"); if(!el||!btn) return null;
  const st=toolStates.mint, info=st.info;
  let amountRaw=null, err="";
  if(!pubkey) err="Connect your wallet first.";
  else if(!info) err="Select a token first.";
  else{
    const mState=authorityState(info.mintAuthority);
    amountRaw=parseSupply($("mintAmount").value,info.decimals);
    if(mState.revoked) err="Supply locked — mint authority revoked. This token can never be minted again.";
    else if(!mState.yours) err="Mint authority belongs to another wallet.";
    else if($("mintAmount").value.trim() && !amountRaw) err="Enter an amount greater than 0.";
  }
  const supplyRaw=info?BigInt(info.supply):0n;
  el.innerHTML=`
    <div class="row"><span>Mint amount</span><b>${info&&amountRaw?esc(fmtRawAmount(amountRaw,info.decimals))+" "+esc(st.symbol):"—"}</b></div>
    <div class="row"><span>Total supply after</span><b>${info?esc(fmtRawAmount(amountRaw?supplyRaw+amountRaw:supplyRaw,info.decimals))+" "+esc(st.symbol):"—"}</b></div>
    <div class="row"><span>Your balance after</span><b>${info?esc(fmtRawAmount(amountRaw?st.bal.totalRaw+amountRaw:st.bal.totalRaw,info.decimals))+" "+esc(st.symbol):"—"}</b></div>
    <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
    ${err?`<div class="row"><span style="color:var(--red)">${esc(err)}</span></div>`:""}`;
  btn.disabled=st.executing||!info||!amountRaw||!!err;
  btn.textContent=st.executing?"Minting…":`Mint More${info&&amountRaw?" — "+fmtRawAmount(amountRaw,info.decimals)+" "+st.symbol:""}`;
  return amountRaw;
}
function refreshRevokeButtons(){
  const st=toolStates.revoke, info=st.info;
  const mBtn=$("revokeMintBtn"), fBtn=$("revokeFreezeBtn"); if(!mBtn||!fBtn) return;
  if(!info||!pubkey){
    mBtn.disabled=true; fBtn.disabled=true;
    mBtn.textContent="🔒 Revoke Mint Authority"; fBtn.textContent="🔒 Revoke Freeze Authority";
    return;
  }
  const mState=authorityState(info.mintAuthority), fState=authorityState(info.freezeAuthority);
  mBtn.disabled=st.executing||!mState.yours;
  fBtn.disabled=st.executing||!fState.yours;
  mBtn.textContent=mState.revoked?"Mint authority already revoked ✓":mState.yours?"🔒 Revoke Mint Authority":"Mint authority is not yours";
  fBtn.textContent=fState.revoked?"Freeze authority already revoked ✓":fState.yours?"🔒 Revoke Freeze Authority":"Freeze authority is not yours";
}
for(const kind of ["mint","revoke"]){
  $(kind+"TokenSelect").addEventListener("change",e=>{ if(e.target.value) selectToolToken(kind,e.target.value); });
  $(kind+"RefreshBtn").onclick=()=>{ toolHoldingsCache.at=0; loadToolMenu(kind); };
  $(kind+"LoadMintBtn").onclick=async()=>{
    const m=$(kind+"MintInput").value.trim();
    if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)){ toolStatus(kind,"err","That is not a valid Solana mint address."); return; }
    if(!await ensureWalletConnected()){ toolStatus(kind,"err","Connect your wallet first — approve the connection in your wallet, then try again."); return; }
    selectToolToken(kind,m);
  };
}
$("mintAmount").addEventListener("input",refreshMintSummary);
$("mintBtn").onclick=async()=>{
  const st=toolStates.mint;
  if(st.executing) return;
  if(!await ensureWalletConnected()){ toolStatus("mint","err","Connect your wallet first — approve the connection in your wallet, then press Mint again."); return; }
  const info=st.info; if(!info){ toolStatus("mint","err","Select a token first."); return; }
  const amountRaw=refreshMintSummary();
  if(!amountRaw){ toolStatus("mint","err","Enter a valid mint amount greater than 0."); return; }
  const symbol=st.symbol, supplyRaw=BigInt(info.supply);
  const ok=await askConfirm(`Confirm mint — ${symbol}`,`
    <div class="rows">
      <div class="row"><span>Token</span><b>${esc(info.meta?.name||symbol)} (${esc(symbol)})</b></div>
      <div class="row"><span>Mint</span><b class="mono">${esc(info.mint)}</b></div>
      <div class="row"><span>Mint amount</span><b>${esc(fmtRawAmount(amountRaw,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Total supply after</span><b>${esc(fmtRawAmount(supplyRaw+amountRaw,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Your balance after</span><b>${esc(fmtRawAmount(st.bal.totalRaw+amountRaw,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
    </div>
    <p class="note" style="margin-top:10px">Minting increases the total supply and sends the new tokens to your wallet. Only approve if your wallet shows a mint of exactly this amount.</p>`,"Mint & Sign");
  if(!ok){ toolStatus("mint","","Mint cancelled. Nothing was sent."); return; }
  st.executing=true; refreshMintSummary();
  $("mintResult").innerHTML="";
  try{
    toolStatus("mint","","Checking authority, then sign in your wallet…");
    const freshInfo=await fetchMintInfo(info.mint);
    if(!authorityState(freshInfo.mintAuthority).yours) throw new Error("Mint authority is no longer yours (revoked or changed).");
    const sig=await executeMint(freshInfo,amountRaw);
    const afterInfo=await fetchMintInfo(info.mint).catch(()=>freshInfo);
    const afterBal=await fetchUserBalance(info.mint).catch(()=>st.bal);
    st.info=afterInfo; st.bal=afterBal;
    const successHtml=`✅ Minted ${esc(fmtRawAmount(amountRaw,info.decimals))} ${esc(symbol)} · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    toast(`✅ Minted ${fmtRawAmount(amountRaw,info.decimals)} ${symbol}`);
    $("mintResult").innerHTML=`
      <div class="tokcard">
        <h4>➕ Mint complete — ${esc(symbol)}</h4>
        <div class="rows">
          <div class="row"><span>Minted</span><b>${esc(fmtRawAmount(amountRaw,info.decimals))} ${esc(symbol)}</b></div>
          <div class="row"><span>Your balance now</span><b>${esc(fmtRawAmount(afterBal.totalRaw,afterInfo.decimals))} ${esc(symbol)}</b></div>
          <div class="row"><span>Total supply now</span><b>${esc(fmtRawAmount(afterInfo.supply,afterInfo.decimals))} ${esc(symbol)}</b></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>
          <button class="btn-ghost btn-inline" type="button" id="mintAgainBtn">Mint more</button>
          <button class="btn-ghost btn-inline" type="button" id="mintMyTokensBtn">View My Tokens</button>
        </div>
      </div>`;
    $("mintAgainBtn").onclick=()=>{ $("mintAmount").value=""; renderToolSummary("mint"); refreshMintSummary(); $("mintAmount").focus(); };
    $("mintMyTokensBtn").onclick=()=>setDeploySegment("mytokens");
    $("mintAmount").value="";
    renderToolSummary("mint"); refreshMintSummary();
    renderMyTokens();
    toolHoldingsCache.at=0;
    await refreshBalance();
    await loadToolMenu("mint",{successHtml});
    loadToolMenu("revoke"); loadBurnMenu();
  }catch(e){ toolStatus("mint","err","Mint failed: "+esc(e?.message||e)); }
  finally{ st.executing=false; refreshMintSummary(); }
};
async function revokeFromMenu(which){
  const st=toolStates.revoke;
  if(st.executing) return;
  if(!await ensureWalletConnected()){ toolStatus("revoke","err","Connect your wallet first — approve the connection in your wallet, then try again."); return; }
  const info=st.info; if(!info){ toolStatus("revoke","err","Select a token first."); return; }
  const symbol=st.symbol, isMintAuth=which==="mint";
  const ok=await askConfirm(isMintAuth?"Revoke mint authority":"Revoke freeze authority",`
    <p class="note" style="color:var(--red);margin-top:0"><b>This is permanent and cannot be undone.</b></p>
    <div class="rows">
      <div class="row"><span>Token</span><b>${esc(info.meta?.name||symbol)} (${esc(symbol)})</b></div>
      <div class="row"><span>Mint</span><b class="mono">${esc(info.mint)}</b></div>
      <div class="row"><span>Effect</span><b>${isMintAuth?"Supply locked forever — nobody can mint more":"Nobody can freeze holder accounts again"}</b></div>
      <div class="row"><span>Current supply</span><b>${esc(fmtRawAmount(info.supply,info.decimals))} ${esc(symbol)}</b></div>
      <div class="row"><span>Network fee</span><b>≈ ${NET_FEE_SOL} SOL${solUsd(NET_FEE_SOL)}</b></div>
    </div>
    <p class="note" style="margin-top:10px">Wallets and explorers will show this authority as revoked, which removes the related warning on your token.</p>`,
    isMintAuth?"Revoke mint authority":"Revoke freeze authority");
  if(!ok){ toolStatus("revoke","","Revoke cancelled. Nothing was sent."); return; }
  st.executing=true; refreshRevokeButtons();
  $("revokeResult").innerHTML="";
  try{
    toolStatus("revoke","","Checking authority, then sign in your wallet…");
    const freshInfo=await fetchMintInfo(info.mint);
    const freshState=authorityState(isMintAuth?freshInfo.mintAuthority:freshInfo.freezeAuthority);
    if(!freshState.yours) throw new Error("That authority is no longer yours (already revoked or changed).");
    const sig=await executeRevoke(freshInfo,which);
    const afterInfo=await fetchMintInfo(info.mint).catch(()=>freshInfo);
    st.info=afterInfo;
    const doneLabel=isMintAuth?"Mint authority revoked — supply locked":"Freeze authority revoked";
    const successHtml=`✅ ${doneLabel} · <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`;
    toast(`✅ ${doneLabel}`);
    $("revokeResult").innerHTML=`
      <div class="tokcard">
        <h4>🔒 ${esc(doneLabel)} — ${esc(symbol)}</h4>
        <div style="margin-top:8px">${authorityBadges(afterInfo)}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <a class="linkbtn btn-inline" style="text-decoration:none" href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>
          <button class="btn-ghost btn-inline" type="button" id="revokeMyTokensBtn">View My Tokens</button>
        </div>
      </div>`;
    $("revokeMyTokensBtn").onclick=()=>setDeploySegment("mytokens");
    renderToolSummary("revoke"); refreshRevokeButtons();
    renderMyTokens();
    await refreshBalance();
    await loadToolMenu("revoke",{successHtml});
    loadToolMenu("mint");
  }catch(e){ toolStatus("revoke","err","Revoke failed: "+esc(e?.message||e)); }
  finally{ st.executing=false; refreshRevokeButtons(); }
}
$("revokeMintBtn").onclick=()=>revokeFromMenu("mint");
$("revokeFreezeBtn").onclick=()=>revokeFromMenu("freeze");
renderToolSummary("mint"); refreshMintSummary();
renderToolSummary("revoke"); refreshRevokeButtons();

// On load: register previously created tokens into the swap list
safeInit("my tokens register", ()=>{ loadMyTokens().forEach(t=>{ let key=t.symbol; if(bySymbol[key] && bySymbol[key].mint!==t.mint) key=t.symbol+"-"+t.mint.slice(0,4); if(!bySymbol[key]){ const rec={symbol:key,name:t.name||t.symbol,mint:t.mint,decimals:t.decimals}; TOKENS.push(rec); bySymbol[key]=rec; } }); });

// ================= Trade (exchange view) =================
// Tap a coin -> chart on top, order panel right below/beside it, Buy/Sell
// executes in place (confirm sheet + wallet sign, no Swap-tab detour).
// Market orders reuse the Jupiter swap flow (0.2% platform fee + 10%
// pool-fee share). Limit
// orders use Jupiter's on-chain limit-order program via the keyless
// Trigger V1 lite API: funds sit in an on-chain order account, never here.

const tradePairPoolCache=new Map(); // base|quote -> {pool, side, attrs} | null
const tradeCandleCache=new Map();   // pair|tf -> {at, candles, err}
const TRIGGER_API="https://lite-api.jup.ag/trigger/v1";

// Live Top tokens ranking board. The ranked list is fetched lazily from the
// same-origin /api/tokens proxy after Trade first opens, then refreshed every
// 60s while Trade is visible. Each refresh re-sorts the rows and compares
// ranks with the previous refresh for the same sort, so climbers visibly move
// up with ▲n markers (fallers get ▼n).
const RANK_REFRESH_MS=60000;
const RANK_ICON_BASE="https://static.datapi.jup.ag/token-icons/";
let rankSort="mcap", rankTokens=[], rankVisible=100, rankQuery="", rankUpdatedAt=null, rankError=false, rankStarted=false, rankLastFetchAt=0;
const rankLastBySort={mcap:[],volume:[]};
const rankPrevBySort={mcap:new Map(),volume:new Map()};
const rankLoadingSorts=new Set();
const rankUsdCompact=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",notation:"compact",maximumFractionDigits:2});
function rankFmtCompactUsd(n){ return isFinite(n) ? rankUsdCompact.format(Number(n)) : "—"; }
function rankFmtChange(c){
  if(!isFinite(c)) return "—";
  const n=Number(c), sign=n>0?"+":n<0?"−":"";
  const digits=Math.abs(n)>=100?0:Math.abs(n)>=10?1:Math.abs(n)>=0.1?2:3;
  return `${sign}${Math.abs(n).toFixed(digits)}%`;
}
function rankIconUrl(t){
  const i=t&&typeof t.i==="string"?t.i:"";
  return i.startsWith("~") ? RANK_ICON_BASE+i.slice(1) : i;
}
function rankTokenRecord(t){
  return {symbol:t.s||"TOKEN",name:t.n||t.s||"Token",mint:t.m,decimals:(t.d!=null?t.d:6),icon:rankIconUrl(t)||null,verified:true,catalog:true};
}
function rankMovement(t){
  const prev=rankPrevBySort[rankSort].get(t.m);
  if(prev==null) return {delta:0,html:'<span class="rank-move flat" title="No previous rank yet">—</span>'};
  const delta=prev-t.r;
  if(delta>0) return {delta,html:`<span class="rank-move up" title="Up ${delta} since last refresh">▲${delta}</span>`};
  if(delta<0) return {delta,html:`<span class="rank-move down" title="Down ${Math.abs(delta)} since last refresh">▼${Math.abs(delta)}</span>`};
  return {delta:0,html:'<span class="rank-move flat" title="Rank unchanged">—</span>'};
}
function rankFiltered(){
  const q=rankQuery.trim().toLowerCase();
  if(!q) return rankTokens;
  return rankTokens.filter(t=>String(t.s||"").toLowerCase().includes(q)||String(t.n||"").toLowerCase().includes(q)||String(t.m||"").toLowerCase().includes(q));
}
function rankUpdatedLabel(){
  if(!rankUpdatedAt) return "Updated —";
  const d=new Date(rankUpdatedAt);
  if(isNaN(d)) return "Updated —";
  const pad=n=>String(n).padStart(2,"0");
  return `Updated ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
let rankRenderToken=0, rankLastSig="";
function rankRowHTML(t, activeMint){
  const move=rankMovement(t);
  const changeCls=t.c>0?"up":t.c<0?"down":"flat";
  const metric=rankSort==="volume"?t.v:t.mc;
  return `<button class="rank-row${move.delta>0?" moved-up":""}${t.m===activeMint?" active-pair":""}" type="button" data-rank-mint="${esc(t.m)}" aria-label="Open ${esc(t.s)} pair, rank ${t.r}">
        <span class="rank-num">${t.r}${move.html}</span>
        <span class="rank-token">${tokenIconHTML(rankTokenRecord(t))}<span><b>${esc(t.s)}</b><small>${esc(t.n)}</small></span></span>
        <span class="rank-price">${fmtPrice(t.p)}</span>
        <span class="rank-change ${changeCls}">${rankFmtChange(t.c)}</span>
        <span class="rank-metric">${rankFmtCompactUsd(metric)}</span>
      </button>`;
}
function renderRankBoard(){
  const listEl=$("rankList"); if(!listEl) return;
  $("rankSortMcap").classList.toggle("active",rankSort==="mcap");
  $("rankSortVolume").classList.toggle("active",rankSort==="volume");
  $("rankMetricHead").textContent=rankSort==="volume"?"Vol 24h":"Mkt cap";
  $("rankUpdated").textContent=rankUpdatedLabel();
  const loading=rankLoadingSorts.has(rankSort);
  $("rankStatus").textContent=loading?(rankTokens.length?"Refreshing…":"Loading rankings…")
    : rankError?(rankTokens.length?"Refresh failed — showing last rankings":"Rankings unavailable — retrying automatically")
    : rankTokens.length?`${rankTokens.length.toLocaleString()} ranked tokens`:"Waiting to load…";
  $("rankBoard").classList.toggle("rank-refreshing",loading&&rankTokens.length>0);
  const filtered=rankFiltered();
  const shown=filtered.slice(0,rankVisible);
  // Skip the row re-render when nothing visible changed (status-only
  // refreshes during the 60s cycle no longer rebuild 100 rows).
  const sig=rankSort+"|"+rankTokens.length+"|"+rankVisible+"|"+rankQuery+"|"+rankUpdatedAt+"|"+(tradeBase()?tradeBase().mint:"");
  if(sig!==rankLastSig){
    rankLastSig=sig;
    const token=++rankRenderToken;
    if(!rankTokens.length){
      listEl.innerHTML=brandMsg(rankError?"Rankings could not load yet. The board retries every minute.":"Loading live rankings…");
    }else if(!shown.length){
      listEl.innerHTML=brandMsg("No ranked tokens match your search.");
    }else{
      // Chunked rendering: 40 rows per frame so the 60s refresh and
      // search typing never block input on low-end CPUs. Clicks are
      // delegated (bound once in startRankBoard).
      const activeMint=tradeBase()?tradeBase().mint:"";
      listEl.innerHTML="";
      let i=0;
      const step=()=>{
        if(token!==rankRenderToken) return;
        const slice=shown.slice(i,i+40);
        listEl.insertAdjacentHTML("beforeend", slice.map(t=>rankRowHTML(t,activeMint)).join(""));
        i+=40;
        if(i<shown.length) requestAnimationFrame(step);
        else bindTokenIconFallbacks(listEl);
      };
      requestAnimationFrame(step);
    }
  }
  $("rankCount").textContent=rankQuery.trim()
    ? `Showing ${shown.length.toLocaleString()} of ${filtered.length.toLocaleString()} matches`
    : `Showing ${shown.length.toLocaleString()} of ${filtered.length.toLocaleString()} ranked tokens`;
  const more=$("rankMore");
  more.disabled=shown.length>=filtered.length;
  more.textContent=shown.length>=filtered.length?"All shown":`Show more (${shown.length.toLocaleString()} / ${filtered.length.toLocaleString()})`;
  prefetchRankTop(shown);
}
// Idle prefetch: pools + default-timeframe candles for the top 5 visible
// board rows, so opening one paints from cache. Bounded and skipped on
// save-data / 2g connections.
const rankPrefetchedAt=new Map(); // mint -> at
let rankPrefetchBusy=false;
function prefetchRankTop(shown){
  if(rankPrefetchBusy||!shown||!shown.length) return;
  if(isSlowLink()) return; // slow links: prefetch off, user-initiated requests own the pipe
  const now=Date.now();
  const targets=shown.slice(0,5).filter(t=>now-(rankPrefetchedAt.get(t.m)||0)>300000);
  if(!targets.length) return;
  rankPrefetchBusy=true;
  const run=async()=>{
    for(const t of targets){
      rankPrefetchedAt.set(t.m,Date.now());
      try{
        const quoteMint=t.m===WSOL_MINT?"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v":(tradeQuoteTok()?.mint||"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
        const p=await pairPoolFor(t.m, quoteMint);
        if(p){
          const key=t.m+"|"+quoteMint+"|"+tradeTf;
          if(!tradeCandleCache.has(key)&&!lsLoadCandles(key)){
            // Window-only prefetch: half the bytes, paints instantly
            // from localStorage on open; the full series loads then.
            const candles=await fetchOhlcv(p.pool,p.side,tradeTf,60);
            if(candles.length>=2) lsSaveCandles(key,candles);
          }
        }
      }catch(_){}
      await sleepMs(300);
      if($("panelTrade").classList.contains("hidden")||document.visibilityState!=="visible") break;
    }
    rankPrefetchBusy=false;
  };
  if(window.requestIdleCallback) requestIdleCallback(()=>run(),{timeout:4000});
  else setTimeout(run,1200);
}
async function fetchRankBoard(){
  const sort=rankSort;
  if(rankLoadingSorts.has(sort)) return;
  rankLoadingSorts.add(sort);
  rankLastFetchAt=Date.now();
  renderRankBoard();
  const loadOnce=async(limit)=>{
    const ctrl=new AbortController();
    const timer=setTimeout(()=>ctrl.abort(),60000);
    try{
      const r=await fetch(`/api/tokens?sort=${sort}${limit?`&limit=${limit}`:""}`,{signal:ctrl.signal});
      if(!r.ok) throw new Error("rankings "+r.status);
      return await r.json();
    }finally{ clearTimeout(timer); }
  };
  const apply=(data, isFull)=>{
    const toks=(Array.isArray(data.tokens)?data.tokens:[])
      .filter(t=>t&&t.m&&t.s&&isFinite(t.r))
      .sort((a,b)=>a.r-b.r);
    if(!toks.length) throw new Error("empty rankings");
    if(isFull){
      const prev=rankLastBySort[sort];
      if(prev.length) rankPrevBySort[sort]=new Map(prev.map(t=>[t.m,t.r]));
      rankLastBySort[sort]=toks;
    }
    if(sort===rankSort){
      // A partial (fast-first) board never replaces a fuller one.
      if(isFull||toks.length>=rankTokens.length) rankTokens=toks;
      rankUpdatedAt=data.updatedAt||new Date().toISOString();
      rankError=false;
      renderRankBoard();
    }
    return toks;
  };
  try{
    if(!rankLastBySort[sort].length){
      // Fast first paint on slow links: top 250 first (~30KB), full board behind it.
      try{ apply(await loadOnce(250), false); }catch(_){ /* full fetch below still runs */ }
    }
    apply(await loadOnce(0), true);
  }catch(_){
    if(sort===rankSort) rankError=true;
  }finally{
    rankLoadingSorts.delete(sort);
    if(sort===rankSort) renderRankBoard();
  }
}
function setRankSort(sort){
  if(sort!=="mcap"&&sort!=="volume") return;
  rankSort=sort;
  rankTokens=rankLastBySort[sort];
  rankVisible=100;
  rankError=false;
  renderRankBoard();
  fetchRankBoard();
}
function startRankBoard(){
  if(rankStarted) return;
  rankStarted=true;
  $("rankSortMcap").onclick=()=>setRankSort("mcap");
  $("rankSortVolume").onclick=()=>setRankSort("volume");
  // Delegated row clicks (bound once; chunked renders add no bindings).
  $("rankList").addEventListener("click",e=>{
    const btn=e.target.closest?e.target.closest("[data-rank-mint]"):null;
    if(!btn) return;
    const t=rankTokens.find(x=>x.m===btn.dataset.rankMint);
    if(!t) return;
    const rec=rankTokenRecord(t);
    const key=registerCatalogToken(rec);
    if(isFinite(t.p)) priceByMint[t.m]=t.p;
    marketData[t.m]={...(marketData[t.m]||{}),usdPrice:t.p,priceChange24h:t.c,mcap:t.mc,volume24h:t.v,liquidity:t.l};
    openTrade(key);
  });
  let rankSearchTimer=0;
  $("rankSearch").addEventListener("input",()=>{ clearTimeout(rankSearchTimer); rankSearchTimer=setTimeout(()=>{ rankQuery=$("rankSearch").value; rankVisible=100; renderRankBoard(); },120); });
  $("rankMore").onclick=()=>{ rankVisible+=100; renderRankBoard(); };
  renderRankBoard();
  const kick=()=>{
    if(!$("panelTrade").classList.contains("hidden")&&document.visibilityState==="visible") fetchRankBoard();
  };
  if(window.requestIdleCallback) requestIdleCallback(kick,{timeout:1500});
  else setTimeout(kick,800);
  setInterval(()=>{
    if($("panelTrade").classList.contains("hidden")||document.visibilityState!=="visible") return;
    if(isSlowLink()) return; // slow links: ranking auto-refresh paused (manual sort taps still fetch)
    fetchRankBoard();
  },RANK_REFRESH_MS);
  document.addEventListener("visibilitychange",()=>{
    if(document.visibilityState==="visible"&&!$("panelTrade").classList.contains("hidden")&&Date.now()-rankLastFetchAt>=RANK_REFRESH_MS&&!isSlowLink()) fetchRankBoard();
  });
}

function tradeBase(){ return bySymbol[tradeBaseSym]; }
function tradeQuoteTok(){ return bySymbol[tradeQuoteSym]; }
function tradeInOut(){
  const b=tradeBase(), q=tradeQuoteTok();
  return tradeSide==="buy" ? {inTok:q, outTok:b} : {inTok:b, outTok:q};
}
function tradeStatusMsg(html, cls="status"){ const st=$("tradeStatus"); if(st){ st.className=cls; st.innerHTML=html; } }

function openTrade(sym, opts={}){
  if(!bySymbol[sym]) return;
  if(sym===tradeQuoteSym && sym!=="USDC"){ tradeQuoteSym="USDC"; }
  if(sym==="SOL") tradeQuoteSym="USDC";
  tradeBaseSym=sym;
  if(tradeBaseSym===tradeQuoteSym) tradeQuoteSym = tradeBaseSym==="SOL" ? "USDC" : "SOL";
  if(opts.side) tradeSide=opts.side;
  tradePrefill = (opts.solAmt!=null||opts.pct!=null) ? {side:tradeSide, solAmt:opts.solAmt, pct:opts.pct} : null;
  setTab("trade");
  loadTradePair();
  ($("tradeCard").scrollIntoView||(()=>{})).call($("tradeCard"),{behavior:"smooth",block:"start"});
}

function initTrade(){
  if(tradeInited){ return; }
  tradeInited=true;
  renderTradeTfs();
  renderTradeOrderUI();
  loadTradePair();
  startRankBoard();
  loadActivity();
  setInterval(()=>{
    if($("panelTrade").classList.contains("hidden")||document.visibilityState!=="visible") return;
    refreshTradeTrades(); refreshTradeStats(); if(tradeType==="market") fetchTradeQuote(true);
  },15000);
  setInterval(()=>{
    if($("panelTrade").classList.contains("hidden")||document.visibilityState!=="visible") return;
    if(pubkey){ refreshTradeBalances(); renderTradePortfolio(); if($("activitySec").open) loadActivity(); }
  },60000);
}

function renderTradeHeader(){
  const b=tradeBase(), q=tradeQuoteTok();
  renderTokenBtn("tradeTokenBtn", tradeBaseSym);
  $("tradePairName").textContent=`${b.symbol} / ${q.symbol}`;
  document.querySelectorAll(".tq-chip").forEach(c=>{
    c.classList.toggle("active", c.dataset.q===tradeQuoteSym);
    c.disabled = c.dataset.q===tradeBaseSym;
    c.style.opacity = c.disabled? ".4" : "";
  });
  $("ordAmtLabel").textContent = tradeSide==="buy" ? `You pay (${q.symbol})` : `You sell (${b.symbol})`;
  $("ordExecBtn").textContent = `${tradeSide==="buy"?"Buy":"Sell"} ${b.symbol}`;
  $("ordExecBtn").className = "big-trade " + tradeSide;
  $("loPriceLabel").textContent = `Limit price (${q.symbol} per ${b.symbol})`;
  $("loAmtLabel").textContent = `Amount (${b.symbol})`;
  $("loPlaceBtn").textContent = `Place Limit ${tradeSide==="buy"?"Buy":"Sell"}`;
  $("loPlaceBtn").className = "big-trade " + tradeSide;
}

function renderTradeTfs(){
  $("tradeTfs").innerHTML=Object.keys(CHART_TFS).map(k=>`<button class="tf-chip${k===tradeTf?" active":""}" type="button" data-ttf="${k}">${k}</button>`).join("");
  $("tradeTfs").querySelectorAll("[data-ttf]").forEach(b=>b.onclick=()=>{ tradeTf=b.dataset.ttf; stopLiveChart(); renderTradeTfs(); renderTradeChart(); });
}

function renderTradeOrderUI(){
  $("ordBuyBtn").className = tradeSide==="buy" ? "buy-on" : "";
  $("ordSellBtn").className = tradeSide==="sell" ? "sell-on" : "";
  $("otypeMarket").classList.toggle("active", tradeType==="market");
  $("otypeLimit").classList.toggle("active", tradeType==="limit");
  $("marketOrderBox").classList.toggle("hidden", tradeType!=="market");
  $("limitOrderBox").classList.toggle("hidden", tradeType!=="limit");
  renderTradeHeader();
  renderOrdChips();
  renderLoChips();
  updateOrdAvail();
  if(tradeType==="limit"){ updateLimitSummary(); loadLimitOrders(); }
  else fetchTradeQuote();
}

function inputBalanceUi(){
  const {inTok}=tradeInOut();
  if(inTok.mint===WSOL_MINT) return tradeSolBal;
  const v=tradeBalances[inTok.mint];
  return v!=null? v : null;
}
function updateOrdAvail(){
  const {inTok}=tradeInOut();
  const bal=inputBalanceUi();
  $("ordAvail").textContent = !pubkey ? "Connect wallet to see your balance"
    : bal!=null ? `Available: ${fmt(bal,6)} ${inTok.symbol}` : "Loading balance…";
}
function solPriceUsd(){ return priceByMint[WSOL_MINT]||null; }
function quoteAmtForSol(solAmt){
  const q=tradeQuoteTok();
  if(q.mint===WSOL_MINT) return solAmt;
  const sp=solPriceUsd(), qp=priceByMint[q.mint];
  if(sp==null||qp==null||qp<=0) return null;
  return solAmt*sp/qp;
}
function renderOrdChips(){
  const host=$("ordChips"); if(!host) return;
  let html="";
  if(tradeSide==="buy"){
    // Chips match the pay denomination: SOL pairs get SOL chips, USDC
    // pairs get USDC chips (never SOL labels over a USDC amount).
    const q=tradeQuoteTok();
    if(q&&q.mint===WSOL_MINT){
      html += [0.1,0.5,1].map(s=>`<button class="tf-chip" type="button" data-solamt="${s}">${s} SOL</button>`).join(" ");
    }else{
      html += [10,50,100].map(v=>`<button class="tf-chip" type="button" data-amt="${v}">${v} ${q?q.symbol:""}</button>`).join(" ");
    }
  }
  html += [25,50,75,100].map(p=>`<button class="tf-chip" type="button" data-pctamt="${p}">${p}%</button>`).join(" ");
  host.innerHTML=html;
  host.querySelectorAll("[data-amt]").forEach(b=>b.onclick=()=>{
    $("ordAmount").value=b.dataset.amt; fetchTradeQuote();
  });
  host.querySelectorAll("[data-solamt]").forEach(b=>b.onclick=()=>{
    const amt=quoteAmtForSol(parseFloat(b.dataset.solamt));
    if(amt==null){ tradeStatusMsg("Price still loading — try again in a moment.","status err"); return; }
    $("ordAmount").value=String(Number(amt.toFixed(6))); fetchTradeQuote();
  });
  host.querySelectorAll("[data-pctamt]").forEach(b=>b.onclick=()=>{
    const bal=inputBalanceUi();
    if(bal==null||bal<=0){ tradeStatusMsg(pubkey?"No balance of this token in your wallet yet.":"Connect your wallet to use % of balance.","status err"); return; }
    const {inTok}=tradeInOut();
    // SOL pays network fees + possible output-account rent: 100% must
    // leave that reserve or the swap fails at signing time.
    const reserve=inTok.mint===WSOL_MINT?(SOL_RESERVE_ATA_LAMPORTS+SOL_RESERVE_NETWORK_LAMPORTS+SOL_RESERVE_PRIORITY_LAMPORTS)/1e9:0;
    const usable=Math.max(0,bal-reserve);
    if(usable<=0){ tradeStatusMsg(`Balance too small: ~${fmt(reserve,6)} SOL must stay for account rent + network fees.`,"status err"); return; }
    const amt=usable*parseFloat(b.dataset.pctamt)/100;
    $("ordAmount").value=rawToUiStr(String(Math.floor(amt*Math.pow(10,inTok.decimals))), inTok.decimals);
    fetchTradeQuote(false);
  });
}
function renderLoChips(){
  const host=$("loChips"); if(!host) return;
  host.innerHTML=[25,50,75,100].map(p=>`<button class="tf-chip" type="button" data-lopct="${p}">${p}%</button>`).join(" ");
  host.querySelectorAll("[data-lopct]").forEach(b=>b.onclick=()=>{
    const p=parseFloat(b.dataset.lopct);
    const bTok=tradeBase(), qTok=tradeQuoteTok();
    const price=parseFloat(String($("loPrice").value).replace(",","."));
    if(tradeSide==="sell"){
      const bal=tradeBalances[bTok.mint];
      if(bal==null||bal<=0){ tradeStatusMsg(pubkey?`No ${bTok.symbol} balance in your wallet.`:"Connect your wallet first.","status err"); return; }
      $("loAmount").value=rawToUiStr(String(Math.floor(bal*p/100*Math.pow(10,bTok.decimals))), bTok.decimals);
    }else{
      const bal=qTok.mint===WSOL_MINT?tradeSolBal:tradeBalances[qTok.mint];
      if(bal==null||bal<=0){ tradeStatusMsg(pubkey?`No ${qTok.symbol} balance in your wallet.`:"Connect your wallet first.","status err"); return; }
      if(!isFinite(price)||price<=0){ tradeStatusMsg("Enter a limit price first, then the % chips size the amount.","status err"); return; }
      $("loAmount").value=rawToUiStr(String(Math.floor(bal*p/100/price*Math.pow(10,bTok.decimals))), bTok.decimals);
    }
    updateLimitSummary();
  });
}

async function refreshTradeBalances(){
  if(!pubkey){ tradeBalances={}; tradeSolBal=null; updateOrdAvail(); return; }
  try{
    const balRes=await rpcCall("getBalance",[pubkey.toBase58(),{commitment:"confirmed"}]);
    tradeSolBal=(balRes?.value??0)/1e9;
  }catch(_){}
  const b=tradeBase(), q=tradeQuoteTok();
  for(const t of [b,q]){
    if(t.mint===WSOL_MINT) continue;
    const v=await tokenBalanceUi(t.mint);
    if(v!=null) tradeBalances[t.mint]=v;
  }
  updateOrdAvail();
  applyTradePrefill();
}
function applyTradePrefill(){
  if(!tradePrefill) return;
  const pf=tradePrefill; tradePrefill=null;
  if(pf.side==="buy"&&pf.solAmt!=null){
    const amt=quoteAmtForSol(pf.solAmt);
    if(amt!=null) $("ordAmount").value=String(Number(amt.toFixed(6)));
  }else if(pf.side==="sell"&&pf.pct!=null){
    const bal=inputBalanceUi();
    if(bal!=null&&bal>0) $("ordAmount").value=String(Number((bal*pf.pct/100).toFixed(6)));
    else if(!pubkey) $("ordAmount").value="1";
  }
  fetchTradeQuote();
}

// One proxy bundle per pair-open: pool + candles + 24h stats + trades.
const tradeBundleCache=new Map(); // base|quote|tf -> {at, bundle}
let tradeTradesData=null, tradeTradesAt=0; // last trades array + when fetched
async function loadPairBundle(tfKey, force){
  const b=tradeBase(), q=tradeQuoteTok();
  const key=b.mint+"|"+q.mint+"|"+tfKey;
  const hit=tradeBundleCache.get(key);
  if(!force && hit && Date.now()-hit.at<45000) return hit.bundle;
  const j=await proxyJson(`/api/chart?type=pair&base=${encodeURIComponent(b.mint)}&quote=${encodeURIComponent(q.mint)}&tf=${encodeURIComponent(tfKey)}`,{timeoutMs:30000,attempts:2});
  tradeBundleCache.set(key,{at:Date.now(), bundle:j});
  const pairKey=b.mint+"|"+q.mint;
  if(j.pool){
    tradePairPoolCache.set(pairKey,{pool:j.pool, side:j.side, attrs:{
      token_price_usd:j.price, price_change_percentage:{h24:j.chg24},
      volume_usd:{h24:j.vol24}, reserve_in_usd:j.reserve}});
    hourly24Cache.set(j.pool+"|"+j.side,{at:Date.now(), hi:j.hi24, lo:j.lo24, vol24:j.vol24h});
    const candles=candlesFromArrays(j.candles);
    tradeCandleCache.set(pairKey+"|"+tfKey,{at:Date.now(), candles, err:(j.degraded||candles.length<2)?"fetch":null});
    if(candles.length>=2) lsSaveCandles(pairKey+"|"+tfKey, candles);
    // Trades are loaded separately via type=trades; only seed when
    // the bundle actually carried some (older cached bundles did).
    if(j.trades&&j.trades.length){ tradeTradesData=j.trades; tradeTradesAt=Date.now(); }
  }else{
    tradePairPoolCache.set(pairKey,null);
    tradeCandleCache.set(pairKey+"|"+tfKey,{at:Date.now(), candles:[], err:null});
    tradeTradesData=[];
  }
  return j;
}
async function pairPoolFor(baseMint, quoteMint){
  const key=baseMint+"|"+quoteMint;
  if(tradePairPoolCache.has(key)) return tradePairPoolCache.get(key);
  // Fast path: the pools list alone (small, edge-cached) picks the pair
  // pool — the chart never waits on the full pair bundle.
  const j=await proxyJson(`/api/chart?type=pools&mint=${encodeURIComponent(baseMint)}`,{timeoutMs:20000,attempts:2});
  const picked=pickPairPoolClient(j.pools, baseMint, quoteMint);
  tradePairPoolCache.set(key, picked);
  if(picked) lsSavePool(key, picked);
  return picked;
}
async function fetchPairCandles(tfKey, force, onPartial){
  const b=tradeBase(), q=tradeQuoteTok();
  const key=b.mint+"|"+q.mint+"|"+tfKey;
  const hit=tradeCandleCache.get(key);
  if(!force && hit && Date.now()-hit.at<(hit.err?8000:300000)) return hit;
  let entry;
  try{
    // ONE-STEP OPEN (Mica: "langkahnya kebanyakan, biar satu
    // langkah aja"): a single type=open request returns pool +
    // win60 candles + header stats. History paints after exactly
    // one round trip; the full 120-candle series follows in the
    // background without blocking paint. The old pools→ohlcv-win
    // →ohlcv-full chain remains only as a fallback if open fails.
    let opened=null;
    try{
      opened=await proxyJson(`/api/chart?type=open&base=${encodeURIComponent(b.mint)}&quote=${encodeURIComponent(q.mint)}&tf=${encodeURIComponent(tfKey)}`,{timeoutMs:20000,attempts:2});
    }catch(_){ opened=null; }
    if(opened&&opened.pool){
      const pairKey=b.mint+"|"+q.mint;
      tradePairPoolCache.set(pairKey,{pool:opened.pool, side:opened.side, attrs:{
        token_price_usd:opened.price, price_change_percentage:{h24:opened.chg24},
        volume_usd:{h24:opened.vol24}, reserve_in_usd:opened.reserve}});
      lsSavePool(pairKey,{pool:opened.pool, side:opened.side});
      if(opened.hi24!=null||opened.lo24!=null) hourly24Cache.set(opened.pool+"|"+opened.side,{at:Date.now(), hi:opened.hi24, lo:opened.lo24, vol24:opened.vol24h});
      if(opened.price!=null&&isFinite(opened.price)&&opened.price>0){
        priceByMint[b.mint]=opened.price;
        marketData[b.mint]={...(marketData[b.mint]||{}),usdPrice:opened.price,priceChange24h:opened.chg24,liquidity:opened.reserve,volume24h:opened.vol24};
      }
      const win=candlesFromArrays(opened.candles);
      if(win.length>=2){
        // First history paint: exactly one request from tap.
        if(onPartial) onPartial(win);
        lsSaveCandles(key, win);
        if(!opened.partial){ entry={at:Date.now(), candles:win, err:null}; tradeCandleCache.set(key, entry); return entry; }
      }
      // Full history in the background (does not block the paint
      // above; renderTradeChart merges it when it lands).
      const candles=await fetchOhlcv(opened.pool, opened.side, tfKey).catch(()=>win);
      entry={at:Date.now(), candles:candles&&candles.length>=2?candles:win, err:null};
      if(entry.candles.length>=2) lsSaveCandles(key, entry.candles);
    }else{
      // Fallback chain (open endpoint unreachable): pools → ohlcv.
      let p=tradePairPoolCache.get(b.mint+"|"+q.mint)||lsLoadPool(b.mint+"|"+q.mint);
      if(p){ pairPoolFor(b.mint,q.mint).catch(()=>{}); }
      else{ p=await pairPoolFor(b.mint,q.mint); }
      if(!p){
        entry={at:Date.now(), candles:[], err:null};
      }else{
        if(onPartial){
          try{
            const win=await fetchOhlcv(p.pool, p.side, tfKey, 60);
            if(win.length>=2){ onPartial(win); lsSaveCandles(key, win); if(!win._partial){ entry={at:Date.now(), candles:win, err:null}; tradeCandleCache.set(key, entry); return entry; } }
          }catch(_){ /* full fetch below still runs */ }
        }
        const candles=await fetchOhlcv(p.pool, p.side, tfKey);
        entry={at:Date.now(), candles, err:null};
        if(candles.length>=2) lsSaveCandles(key, candles);
      }
    }
  }catch(e){
    entry={at:Date.now(), candles:null, err:(e&&e.message==="rate")?"rate":"fetch"};
    if(entry.err==="rate"){ tradePairPoolCache.delete(b.mint+"|"+q.mint); tradeBundleCache.delete(key); }
  }
  tradeCandleCache.set(key, entry);
  return entry;
}
// Keep-last-frame helpers (2026-12-18 glitch fix): pair/timeframe
// switches reuse the existing canvas and keep the previous frame on
// screen, dimmed with an "Updating…" badge, until the new frame is
// drawn — replacing wrap.innerHTML blanked the chart on slow phones.
function chartCanvasFor(wrap, symbol){
  let canvas=wrap.querySelector("[data-trade-canvas]");
  if(!canvas){
    wrap.innerHTML=`<canvas data-trade-canvas aria-label="${esc(symbol)} candlestick chart"></canvas>`;
    canvas=wrap.querySelector("[data-trade-canvas]");
  }
  return canvas;
}
function setChartUpdating(wrap, on){
  wrap.classList.toggle("chart-updating", !!on);
  let b=wrap.querySelector("[data-chart-updating]");
  if(on&&!b){
    b=document.createElement("span");
    b.className="chart-updating-badge";
    b.setAttribute("data-chart-updating","");
    b.textContent="Updating…";
    wrap.appendChild(b);
  }
  if(!on&&b) b.remove();
}
function paintTradeCandles(wrap, candles, keepLive){
  const b=tradeBase(), q=tradeQuoteTok();
  const key=b.mint+"|"+q.mint+"|"+tradeTf;
  const prevTarget=(keepLive&&liveChart.key===key)?liveChart.target:null;
  const forming=(keepLive&&liveChart.key===key&&liveChart.candles&&liveChart.candles.length)?liveChart.candles[liveChart.candles.length-1]:null;
  tradeLastPrice=candles[candles.length-1].c;
  const canvas=chartCanvasFor(wrap, b.symbol);
  const noteEl=wrap.querySelector("[data-chart-note]"); if(noteEl) noteEl.remove();
  const H=window.innerWidth<=640?260:320;
  liveChart.key=key;
  liveChart.tf=tradeTf;
  liveChart.candles=candles.map(c=>({...c}));
  liveChart.canvas=canvas; liveChart.H=H; liveChart.hoverIdx=null;
  liveChart.target=tradeLastPrice; liveChart.display=tradeLastPrice; liveChart.from=tradeLastPrice;
  liveChart.animStart=performance.now(); liveChart.lastTickAt=0;
  liveChart.historyLoaded=true; liveChart.historyRef=tradeLastPrice;
  liveChart.accepted=tradeLastPrice; liveChart.pendingOutlier=null;
  liveChart.dirty=true; liveChart.lastDrawnDisplay=null;
  if(prevTarget!=null&&isFinite(prevTarget)&&prevTarget>0){
    // History landed under a live forming chart: merge the forming
    // candle into the real last candle with no seam spike. History's
    // close is the reference; a live target >5% away snaps to it.
    const use=Math.abs(prevTarget/tradeLastPrice-1)<=0.05?prevTarget:tradeLastPrice;
    mergeFormingCandle(liveChart.candles, forming, use, tradeTf);
    liveChart.accepted=use;
    liveChart.target=use; liveChart.display=use; liveChart.from=use;
    liveChart.lastTickAt=Date.now();
  }
  observeChart(canvas);
  // First frame paints synchronously (cache paint must never wait on
  // rAF scheduling on a busy low-end main thread).
  drawLiveFrame(canvas, null, H, tradeTf);
  liveChart.dirty=false; liveChart.lastDrawnDisplay=liveChart.display; liveChart.lastFrameAt=performance.now();
  setChartUpdating(wrap,false);
  requestAnimationFrame(()=>{ if(canvas.isConnected&&liveChart.canvas===canvas) bindCrosshair(wrap, canvas, ()=>liveChart.candles, tradeTf, H); });
  startLiveChart();
}
// Cold-open forming chart: the live tick stream starts immediately and
// draws a live price line + forming candle from ticks, so the chart area
// is alive within ~1-2s even while history candles are still loading.
function startFormingChart(wrap){
  const b=tradeBase(), q=tradeQuoteTok();
  const key=b.mint+"|"+q.mint+"|"+tradeTf;
  const seed=seedPriceFor(b.mint);
  const canvas=chartCanvasFor(wrap, b.symbol);
  if(!wrap.querySelector("[data-chart-note]")){
    const note=document.createElement("p");
    note.className="chart-msg"; note.setAttribute("data-chart-note",""); note.style.padding="6px";
    note.textContent="Loading history… live price running";
    wrap.appendChild(note);
    // Honest progress on slow links: elapsed seconds + slow-link
    // wording, so a 30s wait reads as measured progress, not a hang.
    const t0=Date.now();
    clearInterval(startFormingChart._noteTimer);
    startFormingChart._noteTimer=setInterval(()=>{
      const n=wrap.querySelector("[data-chart-note]");
      if(!n||liveChart.historyLoaded||liveChart.key!==key){ clearInterval(startFormingChart._noteTimer); return; }
      const s=Math.floor((Date.now()-t0)/1000);
      n.textContent=`Loading history… ${s}s${isSlowLink()?" (slow connection)":""} — live price running`;
    },1000);
  }
  setChartUpdating(wrap,true);
  const H=window.innerWidth<=640?260:320;
  liveChart.key=key; liveChart.tf=tradeTf;
  // Seed candle for instant visibility: painted immediately so the
  // chart area shows a living candle + trail dot within the first
  // frame, but flagged seedCandle — the first validated tick
  // replaces its OHLC wholesale, so a stale seed can never become
  // a candle high/low. Tick stream starts at pair open
  // (startLiveChart below), before history arrives.
  liveChart.candles=seed!=null?[{t:liveBucketStart(Math.floor(Date.now()/1000),livePeriodSec(tradeTf)),o:seed,h:seed,l:seed,c:seed,v:0}]:[];
  liveChart.seedCandle=seed!=null;
  liveChart.trail=seed!=null?[seed]:[];
  liveChart.accepted=null; liveChart.pendingOutlier=null;
  liveChart.seedRef=seed; liveChart.historyRef=null; liveChart.historyLoaded=false;
  liveChart.canvas=canvas; liveChart.H=H; liveChart.hoverIdx=null;
  liveChart.target=seed; liveChart.display=seed; liveChart.from=seed;
  liveChart.animStart=performance.now(); liveChart.lastTickAt=0; // seed is not a tick: badge stays SYNCING until the first accepted tick
  liveChart.dirty=true; liveChart.lastDrawnDisplay=null;
  if(seed!=null) tradeLastPrice=seed;
  observeChart(canvas);
  // Paint the seed price line immediately over the kept last frame.
  drawLiveFrame(canvas, null, H, tradeTf);
  requestAnimationFrame(()=>{ if(canvas.isConnected&&liveChart.canvas===canvas) bindCrosshair(wrap, canvas, ()=>liveChart.candles, tradeTf, H); });
  startLiveChart();
}
function seedPriceFor(mint){
  const p=priceByMint[mint];
  if(p!=null&&isFinite(p)&&p>0) return p;
  const md=marketData[mint];
  if(md&&md.usdPrice!=null&&isFinite(md.usdPrice)&&md.usdPrice>0) return md.usdPrice;
  const r=rankLastBySort.mcap.find(t=>t.m===mint)||rankLastBySort.volume.find(t=>t.m===mint);
  if(r&&isFinite(r.p)&&r.p>0) return r.p;
  return null;
}
async function renderTradeChart(force){
  const seq=tradeSeq;
  const wrap=$("tradeChartWrap");
  const b=tradeBase(), q=tradeQuoteTok();
  const tf=tradeTf;
  const key=b.mint+"|"+q.mint+"|"+tf;
  const stillCurrent=()=>seq===tradeSeq&&tradeTf===tf&&tradeBase().mint===b.mint&&tradeQuoteTok().mint===q.mint&&wrap.isConnected;
  const cached=tradeCandleCache.get(key);
  // Keep the previous frame visible (dimmed + "Updating…") while the
  // new pair/timeframe loads — never blank the chart on a switch.
  if(wrap.querySelector("[data-trade-canvas]")) setChartUpdating(wrap,true);
  // Cache-first for THIS pair+timeframe. Without exact-key candles the
  // previous frame stays only as a dimmed "Updating…" backdrop while
  // the forming chart starts — it is never presented as current data.
  if(cached && cached.candles && cached.candles.length>=2){
    paintTradeCandles(wrap, cached.candles);
    if(!force && Date.now()-cached.at<30000){ renderTradeChart._retries=0; return; }
    // Stale exact-key cache: live history reconcile refreshes behind it.
    reconcileLiveHistory();
    renderTradeChart._retries=0;
    return;
  }
  const ls=lsLoadCandles(key);
  if(ls){ paintTradeCandles(wrap, ls.candles); }
  else{
    // No cached history: start the live forming chart immediately so the
    // area is alive within ~1-2s; history merges in when it lands.
    startFormingChart(wrap);
  }
  const entry=await fetchPairCandles(tf, force, win=>{
    if(!stillCurrent()) return;
    paintTradeCandles(wrap, win, true);
    let note=wrap.querySelector("[data-chart-note]");
    if(!note){ note=document.createElement("p"); note.className="chart-msg"; note.setAttribute("data-chart-note",""); note.style.padding="6px"; wrap.appendChild(note); }
    note.textContent=isSlowLink()?"Showing recent history — full history loading (slow connection)…":"Showing recent history — full history loading…";
    setChartUpdating(wrap,true);
  });
  if(!stillCurrent()) return;
  if(entry.err){
    if(liveChart.key===key&&((liveChart.candles&&liveChart.candles.length>=1)||liveChart.display!=null)){
      // Cached or forming chart is painted; keep it alive and note the
      // failed history refresh instead of blanking to a skeleton.
      setChartUpdating(wrap,false);
      let note=wrap.querySelector("[data-chart-note]");
      if(!note){ note=document.createElement("p"); note.className="chart-msg"; note.setAttribute("data-chart-note",""); note.style.padding="6px"; wrap.appendChild(note); }
      note.innerHTML='History refresh failed — live price still running. <button class="tf-chip" type="button" data-chart-retry>Retry</button>';
      const rb=note.querySelector("[data-chart-retry]"); if(rb) rb.onclick=()=>renderTradeChart(true);
    }else{
      stopLiveChart();
      wrap.innerHTML=brandMsg("Chart unavailable — data provider busy. ", '<button class="tf-chip" type="button" data-chart-retry>Retry</button>');
      const rb=wrap.querySelector("[data-chart-retry]"); if(rb) rb.onclick=()=>renderTradeChart(true);
    }
    // Auto-retry with short backoff (2s/5s/10s), no user action needed;
    // the forming/cached rendering stays visible throughout.
    renderTradeChart._retries=(renderTradeChart._retries||0)+1;
    if(renderTradeChart._retries<=3){
      const delay=[2000,5000,10000][renderTradeChart._retries-1];
      setTimeout(()=>{ if(stillCurrent()) renderTradeChart(true); },delay);
    }
    return;
  }
  renderTradeChart._retries=0;
  if(!entry.candles||entry.candles.length<2){
    if(liveChart.key===key&&((liveChart.candles&&liveChart.candles.length>=1)||liveChart.display!=null)){
      setChartUpdating(wrap,false);
      const note=wrap.querySelector("[data-chart-note]");
      if(note) note.textContent="No trading history yet — showing live price.";
      return;
    }
    stopLiveChart(); wrap.innerHTML=brandMsg("No chart data yet — this pair has no trading history."); return;
  }
  paintTradeCandles(wrap, entry.candles, true);
}
const jupTokenStatsCache=new Map(); // mint -> {at, stats}
async function fetchJupTokenStats(mint){
  const hit=jupTokenStatsCache.get(mint);
  if(hit&&Date.now()-hit.at<60000) return hit.stats;
  let stats=null;
  try{
    const r=await fetch("https://lite-api.jup.ag/tokens/v2/search?query="+encodeURIComponent(mint));
    if(r.ok){
      const arr=await r.json();
      const t=(Array.isArray(arr)?arr:[]).find(x=>x.id===mint);
      if(t){
        const s24=t.stats24h||{};
        const vol=(s24.buyVolume!=null||s24.sellVolume!=null)?(Number(s24.buyVolume)||0)+(Number(s24.sellVolume)||0):null;
        stats={
          price:t.usdPrice!=null&&isFinite(t.usdPrice)?t.usdPrice:null,
          chg:s24.priceChange!=null&&isFinite(s24.priceChange)?s24.priceChange:null,
          vol,
          mcap:t.mcap!=null&&isFinite(t.mcap)&&t.mcap>0?t.mcap:null,
          liq:t.liquidity!=null&&isFinite(t.liquidity)?t.liquidity:null,
        };
        if(stats.price!=null) priceByMint[mint]=stats.price;
        marketData[mint]={...(marketData[mint]||{}),usdPrice:stats.price,priceChange24h:stats.chg,liquidity:stats.liq,mcap:stats.mcap,volume24h:stats.vol};
      }
    }
  }catch(_){}
  jupTokenStatsCache.set(mint,{at:Date.now(),stats});
  return stats;
}
// Instant stats seed from data the client already holds (ranking board,
// catalog, market cache): every field paints immediately on pair open;
// the async refresh then refines. No "..." when the numbers are known.
function seedStatsFor(mint){
  const out={price:null,chg:null,vol:null,mcap:null,liq:null};
  const r=rankLastBySort.mcap.find(t=>t.m===mint)||rankLastBySort.volume.find(t=>t.m===mint);
  if(r){
    if(isFinite(r.p)&&r.p>0) out.price=r.p;
    if(isFinite(r.c)) out.chg=r.c;
    if(isFinite(r.v)) out.vol=r.v;
    if(isFinite(r.mc)&&r.mc>0) out.mcap=r.mc;
    if(isFinite(r.l)&&r.l>0) out.liq=r.l;
  }
  const md=marketData[mint];
  if(md){
    if(out.price==null&&md.usdPrice!=null&&isFinite(md.usdPrice)) out.price=md.usdPrice;
    if(out.chg==null&&md.priceChange24h!=null&&isFinite(md.priceChange24h)) out.chg=md.priceChange24h;
    if(out.vol==null&&md.volume24h!=null&&isFinite(md.volume24h)) out.vol=md.volume24h;
    if(out.mcap==null&&md.mcap!=null&&isFinite(md.mcap)) out.mcap=md.mcap;
    if(out.liq==null&&md.liquidity!=null&&isFinite(md.liquidity)) out.liq=md.liquidity;
  }
  if(out.price==null&&priceByMint[mint]!=null&&isFinite(priceByMint[mint])) out.price=priceByMint[mint];
  if(out.liq==null){
    const cat=(catalogTokens||[]).find(t=>t.mint===mint);
    if(cat&&cat.liquidity>0) out.liq=cat.liquidity;
    const rec=TOKENS.find(t=>t.mint===mint);
    if(out.liq==null&&rec&&rec.liquidity>0) out.liq=rec.liquidity;
  }
  return out;
}
function paintTradeStatsSeed(b){
  const s=seedStatsFor(b.mint);
  if(s.price!=null){ tradeLastPrice=s.price; $("tsPrice").textContent=fmtMarketPrice(s.price); } else $("tsPrice").textContent="…";
  if(s.chg!=null&&isFinite(s.chg)) $("tsChange").innerHTML=`<span class="chg ${s.chg>=0?"up":"down"}">${s.chg>=0?"▲":"▼"} ${Math.abs(s.chg).toFixed(2)}%</span>`; else $("tsChange").textContent="…";
  $("tsVol").textContent=s.vol!=null?fmtCompactUsd(s.vol):"…";
  $("tsMcap").textContent=s.mcap!=null?fmtCompactUsd(s.mcap):"…";
  $("tsLiq").textContent=s.liq!=null?fmtCompactUsd(s.liq):"…";
  return s;
}
async function refreshTradeStats(){
  const seq=tradeSeq;
  const b=tradeBase(), q=tradeQuoteTok();
  // Paint from Jupiter token data first (works for catalog/ranked/custom
  // tokens alike); the slower pair-pool bundle only refines pool fields
  // afterwards, so the stats row never sits on dashes while it loads.
  const [jsRes]=await Promise.allSettled([fetchJupTokenStats(b.mint), fetchPriceBatch([b,q,bySymbol["SOL"]].filter(Boolean))]);
  if(seq!==tradeSeq) return;
  const js=jsRes.status==="fulfilled"?jsRes.value:null;
  let price=js?.price!=null?js.price:(priceByMint[b.mint]!=null?priceByMint[b.mint]:tradeLastPrice);
  if(price!=null){ tradeLastPrice=price; $("tsPrice").textContent=fmtMarketPrice(price); }
  const chg0=js?.chg!=null?js.chg:marketChange(b);
  if(chg0!=null&&isFinite(chg0)) $("tsChange").innerHTML=`<span class="chg ${chg0>=0?"up":"down"}">${chg0>=0?"▲":"▼"} ${Math.abs(chg0).toFixed(2)}%</span>`;
  if(js?.vol!=null) $("tsVol").textContent=fmtCompactUsd(js.vol);
  if(js?.mcap!=null) $("tsMcap").textContent=fmtCompactUsd(js.mcap);
  if(js?.liq!=null) $("tsLiq").textContent=fmtCompactUsd(js.liq);
  $("tsUpdated").textContent=new Date().toLocaleTimeString("en-GB");
  let pool=null;
  try{ pool=await pairPoolFor(b.mint,q.mint); }catch(_){}
  if(seq!==tradeSeq) return;
  tradePoolInfo=pool;
  const attrs=pool?.attrs||{};
  if(price==null&&attrs.token_price_usd!=null){ price=parseFloat(attrs.token_price_usd); tradeLastPrice=price; $("tsPrice").textContent=fmtMarketPrice(price); }
  // Source of truth: Jupiter token stats own price/24h%/volume/mcap.
  // Pool-bundle fields only fill gaps — a thin pool reporting 0 volume
  // or 0.00% must never overwrite Jupiter's real numbers.
  const attrsChg=attrs.price_change_percentage?.h24!=null?parseFloat(attrs.price_change_percentage.h24):null;
  const chg=chg0!=null?chg0:attrsChg;
  if(chg!=null&&isFinite(chg)) $("tsChange").innerHTML=`<span class="chg ${chg>=0?"up":"down"}">${chg>=0?"▲":"▼"} ${Math.abs(chg).toFixed(2)}%</span>`;
  const attrsVol=attrs.volume_usd?.h24!=null?parseFloat(attrs.volume_usd.h24):null;
  const vol=(js?.vol!=null&&js.vol>0)?js.vol:(attrsVol!=null&&attrsVol>0?attrsVol:js?.vol);
  if(vol!=null) $("tsVol").textContent=fmtCompactUsd(vol);
  const liq=attrs.reserve_in_usd!=null?parseFloat(attrs.reserve_in_usd):(js?.liq??marketData[b.mint]?.liquidity??null);
  if(liq!=null) $("tsLiq").textContent=fmtCompactUsd(liq);
  $("tsPool").textContent=pool?short(pool.pool):"—";
  $("tsPool").title=pool?pool.pool:"";
  $("tsUpdated").textContent=new Date().toLocaleTimeString("en-GB");
  if(pool) refreshTradePoolDetail(b,q,pool,seq);
  else{ $("tsPoolFee").textContent="—"; $("tsLpLocked").textContent="—"; $("tsPoolType").textContent="—"; }
  // Market cap fallback when Jupiter token data has none: price x supply
  // (non-WSOL only; GT pool market caps are WSOL-supply based and wrong).
  if(js?.mcap==null){
    const mc=await jupiterMcap(b.mint);
    if(seq!==tradeSeq) return;
    if(mc!=null) $("tsMcap").textContent=fmtCompactUsd(mc);
    else{ const {mcap}=await chartStats(b.mint, price); if(seq!==tradeSeq) return; if(mcap!=null) $("tsMcap").textContent=fmtCompactUsd(mcap); }
  }
  // 24h high/low + volume from ONE hourly-candle fetch on the pair pool.
  if(pool){
    try{
      const h=await hourly24(pool.pool, pool.side);
      if(seq!==tradeSeq) return;
      if(h.hi!=null&&h.lo!=null) $("tsHiLo").textContent=`${fmtMarketPrice(h.hi)} / ${fmtMarketPrice(h.lo)}`;
      if(vol==null&&h.vol24!=null) $("tsVol").textContent=fmtCompactUsd(h.vol24);
    }catch(_){}
  }
  if(tradeType==="limit") updateLimitSummary();
}
// Top-pool fee tier + LP lock status for the Trade Details area. The top
// pool is the pair bundle's pool; its owner program decides the honest
// label: standard pools with LP tokens get a real incinerator-locked %,
// concentrated/dynamic pools are position-based and say so.
const RAY_AMM_V4_PROGRAM_ID="675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const RAY_CLMM_PROGRAM_ID="CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const METEORA_DLMM_PROGRAM_ID="LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const METEORA_DAMM_V1_PROGRAM_ID="Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB";
const METEORA_DAMM_V2_PROGRAM_ID="cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const tradePoolDetailCache=new Map(); // pool -> {at, feePct, lockedText, typeText}
async function tradePoolDetail(poolId, b, q){
  const hit=tradePoolDetailCache.get(poolId);
  if(hit&&Date.now()-hit.at<300000) return hit;
  let feePct=null, lockedText="—", typeText="—";
  try{
    const info=await rpcCall("getAccountInfo",[poolId,{encoding:"base64"}]);
    const owner=info?.value?.owner||"";
    const data=info?.value?.data?.[0]?b64ToBytes(info.value.data[0]):null;
    if(owner===RAY_AMM_V4_PROGRAM_ID||owner===CPMM_PROGRAM_ID||owner===RAY_CLMM_PROGRAM_ID){
      typeText=owner===RAY_CLMM_PROGRAM_ID?"Concentrated pool":"Standard pool";
      try{
        const r=await fetch(`${RAY_API}/pools/info/ids?ids=${encodeURIComponent(poolId)}`);
        if(r.ok){
          const j=await r.json();
          const p=(j?.data||[])[0];
          if(p){
            if(p.feeRate!=null&&isFinite(p.feeRate)) feePct=p.feeRate*100;
            if(p.type==="Concentrated") lockedText="— concentrated liquidity (NFT positions; no LP-token lock)";
            else if(p.lpMint?.address){
              const locked=await fetchLpLocked(p.lpMint.address).catch(()=>null);
              lockedText=locked&&locked.pct!=null?(locked.pct>0?`${fmt(locked.pct,2)}% of LP supply`:"0% — not locked"):"—";
            }
          }
        }
      }catch(_){}
      if(lockedText==="—"&&typeText==="Concentrated pool") lockedText="— concentrated liquidity (NFT positions; no LP-token lock)";
    }else if(owner===ORCA_PROGRAM_ID){
      typeText="Concentrated pool";
      lockedText="— concentrated liquidity (NFT positions; no LP-token lock)";
      if(data&&data.length>=47) feePct=u16le(data,45)/10000;
    }else if(owner===METEORA_DAMM_V1_PROGRAM_ID){
      typeText="Standard pool";
      // DAMM v1 layout (verified on-chain): LP mint at 8, mints at 40/72,
      // trade fee numerator/denominator u64 at 330/338.
      if(data&&data.length>=346){
        const m0=b58encode(data.slice(40,72)), m1=b58encode(data.slice(72,104));
        const pairOk=(m0===b.mint&&m1===q.mint)||(m0===q.mint&&m1===b.mint);
        const num=Number(u64le(data,330)), den=Number(u64le(data,338));
        if(pairOk&&den>0&&num>=0&&num/den<0.2){
          feePct=num/den*100;
          const locked=await fetchLpLocked(b58encode(data.slice(8,40))).catch(()=>null);
          lockedText=locked&&locked.pct!=null?(locked.pct>0?`${fmt(locked.pct,2)}% of LP supply`:"0% — not locked"):"—";
        }
      }
    }else if(owner===METEORA_DLMM_PROGRAM_ID){
      typeText="Concentrated pool";
      lockedText="— concentrated liquidity (bin positions; no LP-token lock)";
    }else if(owner===METEORA_DAMM_V2_PROGRAM_ID){
      typeText="Dynamic pool";
      lockedText="— position-based pool (no LP-token lock)";
    }
  }catch(_){}
  const rec={at:Date.now(),feePct,lockedText,typeText};
  tradePoolDetailCache.set(poolId,rec);
  return rec;
}
async function refreshTradePoolDetail(b,q,pool,seq){
  try{
    const d=await tradePoolDetail(pool.pool,b,q);
    if(seq!==tradeSeq) return;
    $("tsPoolFee").textContent=d.feePct!=null?fmt(d.feePct,4)+"%":"—";
    $("tsLpLocked").textContent=d.lockedText;
    $("tsPoolType").textContent=d.typeText;
  }catch(_){
    if(seq!==tradeSeq) return;
    $("tsPoolFee").textContent="—"; $("tsLpLocked").textContent="—"; $("tsPoolType").textContent="—";
  }
}
function paintTradeTrades(host, trades, b){
  const rows=(trades||[]).slice(0,30).map(t=>{
    const isBuy=t.to===b.mint;
    const price=isBuy?t.pt:t.pf;
    const amt=isBuy?t.at:t.af;
    const time=t.ts?new Date(t.ts).toLocaleTimeString("en-GB"):"—";
    return `<div class="trow"><span class="tt">${esc(time)}</span><span class="tside ${isBuy?"buy":"sell"}">${isBuy?"Buy":"Sell"}</span><span>${price!=null&&isFinite(price)?fmtMarketPrice(price):"—"}</span><span class="tamt">${amt!=null&&isFinite(amt)?fmt(amt,4):"—"} ${esc(b.symbol)}${t.usd!=null&&isFinite(t.usd)?` · ${fmtCompactUsd(t.usd)}`:""}</span></div>`;
  }).join("");
  host.innerHTML=rows||brandMsg("No recent trades on this pool yet.");
}
async function refreshTradeTrades(){
  const seq=tradeSeq;
  const host=$("tradeTrades");
  const b=tradeBase(), q=tradeQuoteTok();
  let pool=tradePoolInfo;
  try{ if(!pool) pool=await pairPoolFor(b.mint,q.mint); }catch(_){}
  if(seq!==tradeSeq) return;
  if(!pool){ host.innerHTML=brandMsg("No pool found for this pair yet — trades appear once a pool exists."); return; }
  if(tradeTradesData){ paintTradeTrades(host, tradeTradesData, b); if(Date.now()-tradeTradesAt<20000) return; }
  try{
    const j=await proxyJson(`/api/chart?type=trades&pool=${encodeURIComponent(pool.pool)}`,{timeoutMs:20000,attempts:2});
    if(seq!==tradeSeq) return;
    tradeTradesData=j.trades||[]; tradeTradesAt=Date.now();
    paintTradeTrades(host, tradeTradesData, b);
  }catch(e){
    if(seq===tradeSeq&&!tradeTradesData) host.innerHTML=brandMsg("Trades unavailable — refreshing shortly.");
  }
}
async function renderTradePortfolio(){
  const wrap=$("pfWrap"), strip=$("pfStrip");
  if(!pubkey){ wrap.classList.add("hidden"); return; }
  wrap.classList.remove("hidden");
  strip.innerHTML='<span class="note">Loading portfolio…</span>';
  try{
    const balRes=await rpcCall("getBalance",[pubkey.toBase58(),{commitment:"confirmed"}]);
    const solUi=(balRes?.value??0)/1e9;
    tradeSolBal=solUi;
    const held=await scanHeldTokens();
    let total=solUi*(solPriceUsd()||0);
    const chips=[{sym:"SOL", amt:solUi, usd:solUi*(solPriceUsd()||0), mint:WSOL_MINT}];
    held.forEach(t=>{
      if(t.mint===WSOL_MINT) return;
      const known=TOKENS.find(k=>k.mint===t.mint);
      chips.push({sym:known?known.symbol:short(t.mint), amt:rawToUi(t.amountRaw,t.decimals), usd:t.usd, mint:t.mint, known:!!known});
      if(t.usd!=null) total+=t.usd;
    });
    $("pfTotal").textContent=fmtUsd(total);
    strip.innerHTML=chips.map(c=>{
      const tok=TOKENS.find(k=>k.mint===c.mint)||{symbol:c.sym};
      return `<button class="pf-chip" type="button" data-pfmint="${esc(c.mint)}">${tokenIconHTML(tok)}<span>${esc(c.sym)}<span class="pfv">${fmt(c.amt,4)}${c.usd!=null?" · "+fmtUsd(c.usd):""}</span></span></button>`;
    }).join("");
    bindTokenIconFallbacks(strip);
    strip.querySelectorAll("[data-pfmint]").forEach(b=>b.onclick=async()=>{
      const mint=b.dataset.pfmint;
      let key=coinKeyFor(mint);
      if(!key){
        try{ const rec=await fetchMintRecord(mint); key=addCustomToken(rec); }catch(_){ tradeStatusMsg("Could not load that token.","status err"); return; }
      }
      openTrade(key);
    });
  }catch(e){
    strip.innerHTML='<span class="note">Portfolio failed to load (RPC busy).</span>';
  }
}
// Activity: the connected wallet's recent transactions (read-only RPC).
// Rows render immediately from signatures, then each row is enriched with a
// parsed-transaction summary (swap in/out amounts where derivable).
let activitySeq=0;
let activityState={address:null, sigs:[], details:new Map(), hasMore:false, loadingMore:false};
const ACTIVITY_PAGE=20;
function activityFmtAmt(n){
  const a=Math.abs(Number(n)||0);
  if(a===0) return "0";
  if(a<0.000001) return a.toPrecision(2);
  return fmt(a,6);
}
function activityOwnerDeltas(tx, owner){
  const meta=tx?.meta||{};
  const keys=(tx?.transaction?.message?.accountKeys||[]).map(k=>typeof k==="string"?k:(k?.pubkey||""));
  const idx=keys.indexOf(owner);
  const feeSol=(Number(meta.fee)||0)/1e9;
  let solDelta=0;
  if(idx>=0 && Array.isArray(meta.preBalances) && Array.isArray(meta.postBalances)){
    solDelta=((Number(meta.postBalances[idx])||0)-(Number(meta.preBalances[idx])||0))/1e9;
  }
  const tokenDeltas=new Map(); // mint -> ui delta for the owner
  const addBal=(list,sign)=>{
    for(const b of list||[]){
      if(b?.owner!==owner || !b?.mint) continue;
      const ui=Number(b.uiTokenAmount?.uiAmount ?? (Number(b.uiTokenAmount?.amount||0)/Math.pow(10,Number(b.uiTokenAmount?.decimals||0))));
      if(!isFinite(ui)) continue;
      tokenDeltas.set(b.mint,(tokenDeltas.get(b.mint)||0)+sign*ui);
    }
  };
  addBal(meta.postTokenBalances,1);
  addBal(meta.preTokenBalances,-1);
  return {solDelta, feeSol, tokenDeltas};
}
function activityTxSummary(tx, owner, sigInfo){
  const failed = !!(sigInfo?.err || tx?.meta?.err);
  if(failed) return {type:"Failed", text:"Failed transaction", ok:false};
  if(!tx) return {type:"Transaction", text:"Transaction details unavailable", ok:true};
  const {solDelta, feeSol, tokenDeltas}=activityOwnerDeltas(tx, owner);
  const ins=[], outs=[];
  for(const [mint,d] of tokenDeltas){
    if(Math.abs(d)<1e-9) continue;
    const sym=tokenByMint(mint).symbol;
    (d>0?ins:outs).push({mint,sym,amt:Math.abs(d)});
  }
  // SOL leg: net delta includes the network fee; add the fee back so a
  // fee-only transaction does not read as a tiny "send", and a swap's SOL
  // leg approximates the traded amount.
  const solNet=solDelta+feeSol;
  if(solNet>0.0000005) ins.push({mint:WSOL_MINT,sym:"SOL",amt:solNet});
  else if(solNet<-0.0000005) outs.push({mint:WSOL_MINT,sym:"SOL",amt:-solNet});
  ins.sort((a,b)=>b.amt-a.amt); outs.sort((a,b)=>b.amt-a.amt);
  if(ins.length&&outs.length){
    return {type:"Swap", text:`Swap ${activityFmtAmt(outs[0].amt)} ${outs[0].sym} → ${activityFmtAmt(ins[0].amt)} ${ins[0].sym}`, ok:true};
  }
  if(ins.length) return {type:"Received", text:`Received ${activityFmtAmt(ins[0].amt)} ${ins[0].sym}`, ok:true};
  if(outs.length) return {type:"Sent", text:`Sent ${activityFmtAmt(outs[0].amt)} ${outs[0].sym}`, ok:true};
  return {type:"Transaction", text:"On-chain transaction", ok:true};
}
function activityRowHTML(s, detail){
  const when=s.blockTime?new Date(s.blockTime*1000).toLocaleString("en-US",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"}):"—";
  const ok=!s.err;
  const summary = detail ? detail.text : (ok ? "Loading details…" : "Failed transaction");
  const type = detail ? detail.type : (ok ? "Transaction" : "Failed");
  return `<div class="act-row" data-sig="${esc(s.signature)}"><span class="at">${esc(when)}</span><span class="${ok?"act-ok":"act-fail"}">${ok?"Success":"Failed"}</span><span class="act-sum"><b>${esc(type)}</b> · ${esc(summary)}</span><span class="asig">${esc(short(s.signature))}</span><a href="https://solscan.io/tx/${esc(s.signature)}" target="_blank" rel="noopener">View ↗</a></div>`;
}
function renderActivity(){
  const el=$("activityList"); if(!el) return;
  if(!activityState.sigs.length){
    el.innerHTML=brandMsg("No transactions found for this wallet yet.");
  }else{
    el.innerHTML=activityState.sigs.map(s=>activityRowHTML(s, activityState.details.get(s.signature))).join("");
  }
  const more=$("activityMoreBtn");
  if(more){
    more.classList.toggle("hidden", !activityState.hasMore);
    more.disabled = activityState.loadingMore;
    more.textContent = activityState.loadingMore ? "Loading…" : "Load more";
  }
}
async function enrichActivityDetails(seq, addr){
  const pending=activityState.sigs.filter(s=>!activityState.details.has(s.signature));
  for(let i=0;i<pending.length;i+=5){
    if(seq!==activitySeq || !pubkey || pubkey.toBase58()!==addr) return;
    const batch=pending.slice(i,i+5);
    await Promise.all(batch.map(async s=>{
      try{
        const tx=await rpcCall("getTransaction",[s.signature,{encoding:"jsonParsed",maxSupportedTransactionVersion:0,commitment:"confirmed"}]);
        activityState.details.set(s.signature, activityTxSummary(tx, addr, s));
      }catch(_){
        activityState.details.set(s.signature, activityTxSummary(null, addr, s));
      }
    }));
    if(seq!==activitySeq || !pubkey || pubkey.toBase58()!==addr) return;
    renderActivity();
  }
}
async function loadActivity(attempt=0, opts={}){
  const tryNo = typeof attempt === "number" ? attempt : 0;
  const el=$("activityList"); if(!el) return;
  const seq=++activitySeq;
  if(!pubkey){
    activityState={address:null, sigs:[], details:new Map(), hasMore:false, loadingMore:false};
    el.innerHTML=brandMsg("Connect wallet to see your activity.");
    const more=$("activityMoreBtn"); if(more) more.classList.add("hidden");
    return;
  }
  const addr=pubkey.toBase58();
  const append=!!opts.append;
  if(activityState.address!==addr){ activityState={address:addr, sigs:[], details:new Map(), hasMore:false, loadingMore:false}; }
  if(append) activityState.loadingMore=true;
  if(!append && !activityState.sigs.length) el.innerHTML=brandMsg(tryNo ? "Retrying activity…" : "Loading activity…");
  if(append) renderActivity();
  try{
    const params={limit:ACTIVITY_PAGE};
    if(append && activityState.sigs.length) params.before=activityState.sigs[activityState.sigs.length-1].signature;
    const sigs=await rpcCall("getSignaturesForAddress",[addr,params]);
    if(seq!==activitySeq || !pubkey || pubkey.toBase58()!==addr) return;
    const list=Array.isArray(sigs)?sigs:[];
    activityState.hasMore = list.length>=ACTIVITY_PAGE;
    if(append){
      const seen=new Set(activityState.sigs.map(s=>s.signature));
      activityState.sigs=activityState.sigs.concat(list.filter(s=>!seen.has(s.signature)));
    }else{
      activityState.sigs=list;
    }
    activityState.loadingMore=false;
    renderActivity();
    // A just-confirmed transaction can lag the signatures index by a few
    // seconds; keep refreshing until it shows up (bounded).
    if(opts.expectSig && !activityState.sigs.some(s=>s.signature===opts.expectSig) && (opts.expectTries||0)<5){
      await rpcSleep(2500);
      if(seq!==activitySeq || !pubkey || pubkey.toBase58()!==addr) return;
      return loadActivity(0, {expectSig:opts.expectSig, expectTries:(opts.expectTries||0)+1});
    }
    await enrichActivityDetails(seq, addr);
  }catch(e){
    if(seq!==activitySeq || !pubkey || pubkey.toBase58()!==addr) return;
    activityState.loadingMore=false;
    if(tryNo < 1 && !append){
      el.innerHTML=brandMsg("Connection hiccup — retrying activity in a few seconds…");
      await rpcSleep(4000);
      if(seq!==activitySeq || !pubkey || pubkey.toBase58()!==addr) return;
      return loadActivity(tryNo + 1, opts);
    }
    if(activityState.sigs.length){ renderActivity(); return; }
    el.innerHTML=brandMsg("Activity failed to load (RPC busy). Press Refresh activity to retry.");
    const more=$("activityMoreBtn"); if(more) more.classList.add("hidden");
  }
}
function refreshActivityAfterTx(sig){
  try{ loadActivity(0, sig?{expectSig:sig, expectTries:0}:{}); }catch(_){}
}
$("activityRefreshBtn").onclick=()=>loadActivity();
$("activityMoreBtn").onclick=()=>loadActivity(0,{append:true});
$("activitySec").addEventListener("toggle",e=>{ if(e.target.open) loadActivity(); });
let tradeQuoteTimer=null, tradeQuoteQuiet=false, tradeQuoteAbort=null;
function fetchTradeQuote(quiet=false){
  tradeQuoteQuiet=quiet;
  if(tradeQuoteAbort) tradeQuoteAbort.abort();
  clearTimeout(tradeQuoteTimer);
  tradeQuoteTimer=setTimeout(doFetchTradeQuote,250);
}
async function doFetchTradeQuote(){
  const quiet=tradeQuoteQuiet; tradeQuoteQuiet=false;
  if(tradeType!=="market") return;
  const seq=++tradeQuoteSeq;
  if(tradeQuoteAbort) tradeQuoteAbort.abort();
  tradeQuoteAbort=("AbortController" in window)?new AbortController():null;
  const signal=tradeQuoteAbort?tradeQuoteAbort.signal:undefined;
  const {inTok,outTok}=tradeInOut();
  const base=toBaseUnits($("ordAmount").value, inTok.decimals);
  if(!base){ tradeQuoteData=null; $("ordReceive").textContent="—"; $("ordImpact").textContent="—"; $("ordMin").textContent="—"; $("ordExecBtn").disabled=true; return; }
  try{
    const q=await jupQuote(inTok,outTok,base,slippageBps,signal);
    if(seq!==tradeQuoteSeq) return;
    tradeQuoteData=q;
    const outAmt=Number(q.outAmount)/Math.pow(10,outTok.decimals);
    const minAmt=Number(q.otherAmountThreshold)/Math.pow(10,outTok.decimals);
    const impact=impactPctOf(q);
    $("ordReceive").textContent=`≈ ${fmt(outAmt,6)} ${outTok.symbol}`;
    $("ordImpact").textContent=impact!=null?fmt(impact,4)+"%":"—";
    $("ordImpact").className=impactClass(impact);
    $("ordMin").textContent=`${fmt(minAmt,6)} ${outTok.symbol}`;
    const ordFt=feeTextParts(q,outTok);
    $("ordFee").textContent=ordFt.base;
    $("ordPoolShare").textContent=ordFt.share;
    $("ordFeeTotal").textContent=ordFt.total;
    const exceeded=impactExceeded(q);
    $("ordExecBtn").disabled=exceeded;
    if(exceeded) tradeStatusMsg(`Price impact ${fmt(impact,4)}% exceeds your max ${fmt(swapSettings.maxImpactPct,4)}%. Reduce the amount or raise the max in Swap settings.`,"status err");
    else if(!quiet) tradeStatusMsg(pubkey?"Live quote ready — review, then confirm in your wallet.":"Live quote ready. Connect your wallet to execute.");
  }catch(e){
    if(seq!==tradeQuoteSeq) return;
    tradeQuoteData=null;
    $("ordReceive").textContent="—"; $("ordImpact").textContent="—"; $("ordMin").textContent="—";
    $("ordExecBtn").disabled=true;
    if(!quiet) tradeStatusMsg("No route for this pair right now — the token may need a liquidity pool first.","status err");
  }
}
async function execTradeMarket(){
  if(!await ensureWalletConnected()){
    tradeStatusMsg("Connect your wallet first to execute — approve the connection in your wallet, then try again. The quote stays live without a wallet.","status err");
    return;
  }
  if(!tradeQuoteData){ tradeStatusMsg("Quote not ready yet — wait a moment and try again.","status err"); return; }
  const {inTok,outTok}=tradeInOut();
  // Never pair the current input with a stale quote for a different amount.
  const curBase=toBaseUnits($("ordAmount").value, inTok.decimals);
  if(!curBase||String(tradeQuoteData.inAmount||"")!==curBase){
    $("ordExecBtn").disabled=true;
    tradeStatusMsg("Amount changed — refreshing the quote for the new amount…");
    fetchTradeQuote(false);
    return;
  }
  inSym=inTok.symbol; outSym=outTok.symbol;
  $("inAmount").value=$("ordAmount").value;
  lastQuote=tradeQuoteData; lastQuoteBase=String(tradeQuoteData.inAmount||"");
  refreshInBal();
  lastOutAmt=Number(tradeQuoteData.outAmount)/Math.pow(10,outTok.decimals);
  tradeExec=true;
  openConfirm();
}
function refreshTradeAfterExec(){
  refreshTradeBalances();
  renderTradePortfolio();
  refreshTradeTrades();
  refreshTradeStats();
  fetchTradeQuote(true); // quiet: keep the success message visible
}
// ---- Limit orders (Jupiter on-chain limit-order program, Trigger V1) ----
function limitMarketPrice(){
  const b=tradeBase(), q=tradeQuoteTok();
  const bp=priceByMint[b.mint], qp=priceByMint[q.mint];
  if(bp!=null&&qp!=null&&qp>0) return bp/qp;
  if(tradeLastPrice!=null&&qp!=null&&qp>0) return tradeLastPrice/qp;
  return null;
}
function updateLimitSummary(){
  const b=tradeBase(), q=tradeQuoteTok();
  const price=parseFloat(String($("loPrice").value).replace(",","."));
  const amt=parseFloat(String($("loAmount").value).replace(",","."));
  const mkt=limitMarketPrice();
  $("loMarket").textContent=mkt!=null?`${fmt(mkt,6)} ${q.symbol}`:"—";
  if(isFinite(price)&&price>0&&isFinite(amt)&&amt>0){
    $("loTotal").textContent=`${fmt(amt*price,6)} ${q.symbol}`;
    if(mkt!=null&&mkt>0){
      const dist=(price/mkt-1)*100;
      $("loDistance").textContent=`${dist>=0?"+":""}${fmt(dist,2)}% vs market`;
    }else $("loDistance").textContent="—";
    // Fees are deducted from the amount received when the order fills:
    // MiawSwap platform fee 0.2% + Jupiter's own fill fee (0.1%).
    const outTok=tradeSide==="buy"?b:q;
    const takingUi=tradeSide==="buy"?amt:amt*price;
    const platFee=takingUi*PLATFORM_FEE_BPS/10000;
    const jupFee=takingUi*JUPITER_FILL_FEE_BPS/10000;
    $("loFee").textContent=`≈ ${fmt(platFee,6)} ${outTok.symbol}`;
    $("loJupFee").textContent=`≈ ${fmt(jupFee,6)} ${outTok.symbol}`;
    $("loNet").textContent=`≈ ${fmt(Math.max(takingUi-platFee-jupFee,0),6)} ${outTok.symbol}`;
  }else{ $("loTotal").textContent="—"; $("loDistance").textContent="—"; $("loFee").textContent="—"; $("loJupFee").textContent="—"; $("loNet").textContent="—"; }
}
function toBaseBig(uiAmt, decimals){
  return BigInt(Math.round(uiAmt*Math.pow(10,decimals)));
}
// Exact product of two decimal strings -> base units at `decimals`
// (float amt*price drifts on large orders).
function decProductToBase(aStr, bStr, decimals){
  const parse=s2=>{
    let c=String(s2).trim().replace(/\s+/g,"");
    if(c.includes(",")&&!c.includes(".")) c=c.replace(",",".");
    else c=c.replace(/,/g,"");
    if(!/^\d*(\.\d*)?$/.test(c)||c===""||c===".") return null;
    const [i,f=""]=c.split(".");
    return {v:BigInt((i||"0")+f||"0"), scale:f.length};
  };
  const A=parse(aStr), B=parse(bStr);
  if(!A||!B) return null;
  const prod=A.v*B.v, scale=A.scale+B.scale;
  if(scale<=decimals) return prod*10n**BigInt(decimals-scale);
  return prod/10n**BigInt(scale-decimals);
}
async function signSendVersioned(b64Tx){
  await ensureWeb3();
  const txBuf=Uint8Array.from(atob(b64Tx),c=>c.charCodeAt(0));
  return signSendTx(VersionedTransaction.deserialize(txBuf));
}
async function signSendTx(tx){
  await ensureWeb3();
  const signedBytes=await signSwapTransaction(tx);
  const sig=await connection.sendRawTransaction(signedBytes,{skipPreflight:false,maxRetries:3});
  await confirmSig(connection, sig);
  refreshActivityAfterTx(sig);
  return sig;
}
async function placeLimitOrder(){
  if(!await ensureWalletConnected()){ tradeStatusMsg("Connect your wallet first to place a limit order — approve the connection in your wallet, then try again.","status err"); return; }
  const b=tradeBase(), q=tradeQuoteTok();
  const price=parseFloat(String($("loPrice").value).replace(",","."));
  const amt=parseFloat(String($("loAmount").value).replace(",","."));
  if(!isFinite(price)||price<=0){ tradeStatusMsg("Enter a valid limit price above zero.","status err"); return; }
  if(!isFinite(amt)||amt<=0){ tradeStatusMsg("Enter a valid amount above zero.","status err"); return; }
  const inTok=tradeSide==="buy"?q:b;
  const inBal=inTok.mint===WSOL_MINT?tradeSolBal:tradeBalances[inTok.mint];
  const needUi=tradeSide==="buy"?amt*price:amt;
  if(inBal==null){ tradeStatusMsg("Balance still loading — wait a moment, then place the order.","status err"); refreshTradeBalances(); return; }
  // Limit orders lock rent (~0.002-0.01 SOL) + network fees on top of the
  // order amount; require headroom so the order tx does not fail at signing.
  const solReserve=0.012;
  if(inTok.mint===WSOL_MINT){
    if(needUi+solReserve>inBal){ tradeStatusMsg(`Insufficient SOL: this order needs ${fmt(needUi,6)} SOL plus ~${solReserve} SOL for order rent + fees, but your balance is ${fmt(inBal,6)} SOL.`,"status err"); return; }
  }else{
    if(needUi>inBal){ tradeStatusMsg(`Insufficient ${inTok.symbol}: this order needs ${fmt(needUi,6)} but your balance is ${fmt(inBal,6)}.`,"status err"); return; }
    if(tradeSolBal!=null&&tradeSolBal<solReserve){ tradeStatusMsg(`Insufficient SOL for order rent + fees: need ~${solReserve} SOL available, wallet has ${fmt(tradeSolBal,6)} SOL.`,"status err"); return; }
  }
  const amtStr=String($("loAmount").value), priceStr=String($("loPrice").value);
  const making=tradeSide==="buy"?decProductToBase(amtStr,priceStr,q.decimals):(()=>{ const v=toBaseUnits(amtStr,b.decimals); return v?BigInt(v):null; })();
  const taking=tradeSide==="buy"?(()=>{ const v=toBaseUnits(amtStr,b.decimals); return v?BigInt(v):null; })():decProductToBase(amtStr,priceStr,q.decimals);
  if(making==null||taking==null){ tradeStatusMsg("Enter a valid price and amount.","status err"); return; }
  if(making<=0n||taking<=0n){ tradeStatusMsg("Amount too small for this pair's decimals.","status err"); return; }
  const expSecs=Number($("loExpiry").value);
  const outTok=tradeSide==="buy"?b:q;
  const params={makingAmount:making.toString(), takingAmount:taking.toString()};
  if(expSecs>0) params.expiredAt=String(Math.floor(Date.now()/1000)+expSecs);
  const btn=$("loPlaceBtn"); btn.disabled=true;
  try{
    tradeStatusMsg("Building your limit order…");
    // Platform fee 0.2% on fill via Jupiter's Referral Program. If the
    // one-time fee accounts do not exist yet, they are initialized in this
    // same transaction (rent paid by the maker, disclosed below). If the
    // referral name were ever held by a different partner, or the setup
    // check fails, the order is placed without the fee rather than failing.
    let feeApplied=false, feeSetupIxs=[], feeSetupRentSol=0, feeAccountStr=null;
    try{
      const fee=await limitOrderFeeAccount(outTok.mint);
      if(!fee.refAcctExists || fee.partnerOk){
        const payerPk=new PublicKey(pubkey.toBase58());
        if(!fee.refAcctExists){ feeSetupIxs.push(initReferralAccountIx(fee,payerPk)); feeSetupRentSol+=0.0028; }
        if(!fee.refTokExists){ feeSetupIxs.push(initReferralTokenAccountIx(fee,payerPk)); feeSetupRentSol+=0.0021; }
        params.feeBps=String(PLATFORM_FEE_BPS);
        feeApplied=true;
        feeAccountStr=fee.refTokStr;
      }
    }catch(_){ feeApplied=false; feeSetupIxs=[]; delete params.feeBps; }
    const body={maker:pubkey.toBase58(), payer:pubkey.toBase58(), inputMint:inTok.mint, outputMint:outTok.mint, params};
    if(feeApplied) body.feeAccount=feeAccountStr;
    const r=await fetch(`${TRIGGER_API}/createOrder`,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify(body)});
    const d=await r.json();
    if(!r.ok||!d.transaction) throw new Error(d?.error?.message||d?.error||("HTTP "+r.status));
    const takingUi=Number(taking)/Math.pow(10,outTok.decimals);
    const feeNote=feeApplied?` Platform fee 0.2% (≈ ${fmt(takingUi*PLATFORM_FEE_BPS/10000,6)} ${outTok.symbol}) applies when the order fills, plus Jupiter's own 0.1% fill fee.`:"";
    const setupNote=feeSetupIxs.length?` Includes a one-time fee-setup rent of ≈ ${fmt(feeSetupRentSol,4)} SOL for this token.`:"";
    tradeStatusMsg(`Waiting for signature in ${activeWallet?.name||"your wallet"}… check the amounts before approving.${feeNote}${setupNote}`);
    const sig=feeSetupIxs.length
      ? await signSendTx(await prependIxsToVersionedTx(d.transaction, feeSetupIxs, 400000))
      : await signSendVersioned(d.transaction);
    tradeStatusMsg(`✅ Limit order placed on-chain (order ${short(d.order)}). It fills automatically at your price.${feeNote}<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`,"status ok");
    refreshTradeBalances(); renderTradePortfolio(); loadLimitOrders();
  }catch(e){
    tradeStatusMsg("Limit order failed/cancelled: "+esc(e?.message||e)+". If you already approved in your wallet, check your open orders below before retrying.","status err");
    loadLimitOrders();
  }finally{ btn.disabled=false; }
}
function symForMint(mint){
  const t=TOKENS.find(x=>x.mint===mint);
  return t?t.symbol:short(mint);
}
async function loadLimitOrders(){
  const host=$("loList"); if(!host) return;
  if(!pubkey){ host.innerHTML='<p class="note">Connect your wallet to see your open limit orders.</p>'; return; }
  host.innerHTML='<p class="note">Loading open orders…</p>';
  try{
    const orders=[]; const seenKeys=new Set();
    for(let page=1; page<=5; page++){
      const r=await fetch(`${TRIGGER_API}/getTriggerOrders?user=${pubkey.toBase58()}&orderStatus=active&page=${page}`);
      if(!r.ok) throw new Error("HTTP "+r.status);
      const d=await r.json();
      const batch=d.orders||[];
      let fresh=0;
      for(const o of batch){ const k=o.orderKey||o.order||JSON.stringify(o); if(!seenKeys.has(k)){ seenKeys.add(k); orders.push(o); fresh++; } }
      if(!batch.length||!fresh) break;
    }
    if(!orders.length){ host.innerHTML='<p class="note">No open limit orders for this wallet.</p>'; return; }
    host.innerHTML='<p class="flabel" style="margin-top:14px">Open limit orders</p>'+orders.map(o=>{
      const inSymL=symForMint(o.inputMint), outSymL=symForMint(o.outputMint);
      const inTok=TOKENS.find(x=>x.mint===o.inputMint), outTok=TOKENS.find(x=>x.mint===o.outputMint);
      const making=o.makingAmount!=null&&inTok?Number(o.makingAmount)/Math.pow(10,inTok.decimals):null;
      const taking=o.takingAmount!=null&&outTok?Number(o.takingAmount)/Math.pow(10,outTok.decimals):null;
      const price=(making!=null&&taking!=null&&taking>0)?making/taking:null;
      const exp=o.expiredAt?new Date(Number(o.expiredAt)*1000).toLocaleString("en-GB"):"No expiry";
      return `<div class="lo-row"><div class="lo-head"><b>${esc(inSymL)} → ${esc(outSymL)}</b><button class="lo-cancel" type="button" data-cancel="${esc(o.orderKey||o.order||"")}">Cancel</button></div>
        <div class="rows" style="margin-top:8px">
          <div class="row"><span>You give</span><b>${making!=null?fmt(making,6)+" "+esc(inSymL):"—"}</b></div>
          <div class="row"><span>You get at limit</span><b>${taking!=null?fmt(taking,6)+" "+esc(outSymL):"—"}</b></div>
          <div class="row"><span>Limit price</span><b>${price!=null?fmt(price,6)+" "+esc(inSymL)+" / "+esc(outSymL):"—"}</b></div>
          <div class="row"><span>Expires</span><b>${esc(exp)}</b></div>
        </div></div>`;
    }).join("");
    host.querySelectorAll("[data-cancel]").forEach(b=>b.onclick=()=>cancelLimitOrder(b.dataset.cancel));
  }catch(e){
    host.innerHTML='<p class="note">Open orders failed to load — try again shortly.</p>';
  }
}
async function cancelLimitOrder(orderKey){
  if(!orderKey) return;
  if(!await ensureWalletConnected()){ tradeStatusMsg("Connect your wallet first to cancel — approve the connection in your wallet, then try again.","status err"); return; }
  const btn=document.querySelector(`[data-cancel="${(window.CSS&&CSS.escape)?CSS.escape(orderKey):String(orderKey).replace(/"/g,"")}"]`);
  if(btn){ if(btn.disabled) return; btn.disabled=true; btn.textContent="Cancelling…"; }
  try{
    tradeStatusMsg("Building cancel transaction…");
    const r=await fetch(`${TRIGGER_API}/cancelOrder`,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({maker:pubkey.toBase58(), order:orderKey})});
    const d=await r.json();
    if(!r.ok||!d.transaction) throw new Error(d?.error?.message||d?.error||("HTTP "+r.status));
    const sig=await signSendVersioned(d.transaction);
    tradeStatusMsg(`✅ Order cancelled — unfilled funds returned to your wallet.<br><a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">View transaction ↗</a>`,"status ok");
    refreshTradeBalances(); renderTradePortfolio(); loadLimitOrders();
  }catch(e){
    tradeStatusMsg("Cancel failed: "+esc(e?.message||e),"status err");
    loadLimitOrders();
  }
}
async function loadTradePair(){
  const seq=++tradeSeq;
  stopLiveChart();
  tradePoolInfo=null; tradeQuoteData=null; tradeTradesData=null; tradeTradesAt=0;
  renderTradeHeader();
  paintTradeStatsSeed(tradeBase());
  $("tsHiLo").textContent="…"; $("tsPool").textContent="…";
  $("tsPoolFee").textContent="…"; $("tsLpLocked").textContent="…"; $("tsPoolType").textContent="…";
  $("tsUpdated").textContent="Loading…";
  renderTradeOrderUI();
  renderTradeChart();
  refreshTradeStats();
  refreshTradeTrades();
  if(pubkey){ refreshTradeBalances(); renderTradePortfolio(); }
  else applyTradePrefill();
  if(tradeType==="limit") loadLimitOrders();
  void seq;
}
// Trade wiring
safeInit("trade wiring", ()=>{
  $("tradeTokenBtn").onclick=()=>openPicker("trade");
  document.querySelectorAll(".tq-chip").forEach(c=>c.onclick=()=>{
    if(c.disabled) return;
    tradeQuoteSym=c.dataset.q; loadTradePair();
  });
  $("ordBuyBtn").onclick=()=>{ tradeSide="buy"; renderTradeOrderUI(); };
  $("ordSellBtn").onclick=()=>{ tradeSide="sell"; renderTradeOrderUI(); };
  $("otypeMarket").onclick=()=>{ tradeType="market"; renderTradeOrderUI(); };
  $("otypeLimit").onclick=()=>{ tradeType="limit"; renderTradeOrderUI(); };
  $("ordAmount").addEventListener("input",()=>{ $("ordExecBtn").disabled=true; fetchTradeQuote(false); });
  $("ordExecBtn").onclick=execTradeMarket;
  $("loPrice").addEventListener("input",updateLimitSummary);
  $("loAmount").addEventListener("input",updateLimitSummary);
  $("loPlaceBtn").onclick=placeLimitOrder;
  initTrade();
});

// Service worker: instant repeat visits on slow connections (see sw.js).
safeInit("service worker", ()=>{
  if(!("serviceWorker" in navigator)) return;
  let reloaded=false;
  navigator.serviceWorker.addEventListener("controllerchange", ()=>{
    // A new service worker took control (fresh deploy): reload once so
    // the page runs the new code instead of the stale cached copy.
    if(reloaded) return; reloaded=true;
    window.location.reload();
  });
  const reg=()=>{
    navigator.serviceWorker.register("./sw.js",{updateViaCache:"none"}).then(r=>{
      const check=()=>{ try{ r.update(); }catch(_){} };
      document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="visible") check(); });
      window.addEventListener("focus", check);
    }).catch(()=>{});
  };
  if(document.readyState==="complete") reg();
  else window.addEventListener("load", reg, {once:true});
});

// PWA install prompt: show the header "Install app" button only when the browser
// offers installation; never inside the installed app; remember dismissal.
safeInit("pwa install", ()=>{
  const wrap=$("installWrap"), btn=$("installBtn"), dismiss=$("installDismiss");
  if(!wrap || !btn || !dismiss) return;
  const KEY="catswap-install-dismissed";
  const standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone===true;
  if(standalone) return;
  let deferred=null;
  const hide=()=>{ wrap.hidden=true; };
  const remember=()=>{ try{ localStorage.setItem(KEY,"1"); }catch(e){} };
  window.addEventListener("beforeinstallprompt", (e)=>{
    e.preventDefault();
    deferred=e;
    let dismissed=false;
    try{ dismissed=localStorage.getItem(KEY)==="1"; }catch(err){}
    if(!dismissed) wrap.hidden=false;
  });
  btn.addEventListener("click", async ()=>{
    if(!deferred) return;
    const ev=deferred; deferred=null;
    hide();
    try{
      ev.prompt();
      const choice=await ev.userChoice;
      if(choice && choice.outcome!=="accepted") remember();
    }catch(e){ remember(); }
  });
  dismiss.addEventListener("click", ()=>{ remember(); hide(); });
  window.addEventListener("appinstalled", ()=>{ remember(); hide(); deferred=null; });
});
