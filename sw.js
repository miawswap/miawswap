// MiawSwap service worker — repeat visits load instantly on slow connections.
// Rules: shell + swap core precached; extra bundle + vendor libs +
// token catalog cache-first; HTML + core script stale-while-revalidate;
// /api/tokens + /api/chart stale-while-revalidate (last data paints
// instantly, fresh copy lands behind it); /api/rpc and all cross-origin
// requests always go to the network (never stale balances/RPC).
const CACHE = "miawswap-v22";
const API_CACHE = "miawswap-api-v1";
const PRECACHE = ["/", "/app-core.min.js", "/favicon.ico", "/favicon.svg", "/og.png", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== API_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Jupiter/RPC/etc: network only
  if (url.pathname.startsWith("/_vercel/")) return; // analytics: network only, never cached
  if (url.pathname.startsWith("/api/rpc")) return; // RPC proxy: network only

  if (url.pathname.startsWith("/api/tokens") || url.pathname.startsWith("/api/chart")) {
    // Stale-while-revalidate: rankings/chart data paint instantly from
    // the last response on slow links; the UI timestamps keep staleness
    // honest and the fresh copy replaces the cache behind the paint.
    e.respondWith(
      caches.open(API_CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          const network = fetch(req).then((res) => {
            if (res.ok) cache.put(req, res.clone());
            return res;
          }).catch(() => hit || new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } }));
          return hit || network;
        })
      )
    );
    return;
  }

  if (url.pathname === "/app-extra.min.js" || url.pathname.startsWith("/vendor/") || url.pathname === "/tokens-catalog.json" || url.pathname === "/favicon.ico" || url.pathname === "/favicon.svg" || url.pathname === "/og.png" || url.pathname.startsWith("/icon-") || url.pathname === "/apple-touch-icon.png") {
    // Cache-first: lazy extra bundle, immutable vendor bundles, the
    // token catalog, and static images (cache version bumps on deploy).
    e.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }))
    );
    return;
  }

  // Stale-while-revalidate for the page and the core script: instant
  // repeat loads, fresh copy fetched in the background for next visit.
  e.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(req, { ignoreSearch: true }).then((hit) => {
        const network = fetch(req).then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => hit || cache.match("/"));
        return hit || network;
      })
    )
  );
});
