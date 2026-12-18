# MiawSwap 🐈‍⬛

**MiawSwap is a non-custodial decentralized exchange (DEX) for Solana mainnet.**

🌐 Live site: **https://miawswap.my.id**
🐦 X: **https://x.com/MiawSwap**

Trade thousands of tokens with a live per-second chart, swap instantly with live
quotes, provide liquidity, create pools, lock LP permanently or for a timed
period, place limit orders, and launch your own SPL token with full management
tools — all from a lightweight interface that stays fast even on very slow
mobile connections.

## Features

- **Instant swaps** with live quotes across Solana liquidity (3,000+ token catalog with mint search)
- **Live per-second charts** — price direction, 24h change, volume, liquidity, market cap, pool fee, and LP-lock status on every pair
- **Liquidity** — add/remove liquidity, create pools, view your positions
- **LP locks** — permanent locks and timed locks (7 / 30 / 365 days or custom date), with a My Locks view
- **Limit orders** with an on-chain order book flow
- **Token creation & management** — create SPL tokens, mint more, burn, revoke authorities, token checker, My Tokens
- **Wallet activity** history with transaction enrichment
- **Installable PWA**, optimized for low-end phones and sub-10 KB/s connections

## Fees

All fees are shown before you sign. Nothing is charged silently.

| Action | Platform fee |
| --- | --- |
| Swap | 0.2% + 10% of the routed pool fee (total capped at 0.5%) |
| Token creation | 0.03 SOL |
| Limit order | 0.2% |
| Add/remove liquidity, pool creation, LP lock, burn/mint/revoke | No platform fee |

Solana network fees and account rents are set by the network, not by MiawSwap.

## Non-custodial safety model

MiawSwap **never holds your funds or keys**. It is a bridge to on-chain
liquidity:

- Every swap, pool action, and token launch is built for your review and
  **signed exclusively inside your own wallet**.
- The site never asks for your seed phrase or private key, and never requests
  token delegations.
- Connecting a wallet only shares your public address.
- A full security audit (2026-12-18) verified that no code path in this
  repository moves funds without an explicit wallet signature.

## Repository layout

| Path | What it is |
| --- | --- |
| `index.html`, `app.js` | Frontend source (unminified `app.js` is the readable source; `app-core.min.js` / `app-extra.min.js` are the split production bundles built by `build-bundles.mjs`) |
| `api/` | Serverless API handlers: chart data, quotes, RPC proxy, token catalog |
| `vendor/` | Bundled third-party libraries (see `VENDOR.md` for versions and licenses) |
| `catalog/`, `tokens-catalog.json` | Token catalog data (rebuild with `build-catalog.mjs` + `rechunk-catalog.mjs`) |
| `sw.js`, `manifest.webmanifest` | PWA service worker and manifest |
| `privacy.html`, `terms.html`, `.well-known/` | Privacy policy, terms, security.txt, Android asset links |
| `vercel.json` | Deployment, headers, redirects, and cache-warming cron config |

## Running it

The site is a static frontend plus serverless functions. To deploy your own
instance you need a Vercel (or compatible) project serving this directory;
`vercel.json` contains the routing and header configuration. Rebuild the
production bundles with `node build-bundles.mjs` and the token catalog with
`node build-catalog.mjs && node rechunk-catalog.mjs`.

## Security

Found a vulnerability? Please report it responsibly — see
[`.well-known/security.txt`](.well-known/security.txt) or contact the operator
via the official site / X. **Never send a seed phrase or private key to
anyone, including us.**

## License

MIT — see [LICENSE](LICENSE). Third-party libraries in `vendor/` remain under
their own licenses (see [VENDOR.md](VENDOR.md)).

---

*MiawSwap will never ask for your seed phrase. Always verify you are on the
official site: miawswap.my.id.*
