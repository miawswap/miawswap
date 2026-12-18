# Third-party libraries in `vendor/`

The files below are unmodified bundles of public npm packages, included so the
site can run without a build-time package install. Each remains under its own
license; MiawSwap's MIT license does not apply to them.

| File | Upstream package(s) | License |
| --- | --- | --- |
| `solana-web3-1.95.3.mjs` | `@solana/web3.js` 1.95.3 | MIT (license text embedded in bundle) |
| `token-libs-1.4.1.mjs`, `token-libs-1.4.2.mjs` | `@solana/spl-token` + `@solana/spl-token-metadata` | MIT (license text embedded in bundle) |
| `orca-libs-0.22.0.mjs` | Orca Whirlpools SDK (`@orca-so/whirlpools-sdk` 0.22.0) | MIT (license text embedded in bundle) |
| `raydium-libs-0.2.88.mjs` | Raydium SDK (`@raydium-io/raydium-sdk-v2` 0.2.88) | MIT (`@license` notices embedded in bundle) |
| `wallet-standard-app-1.1.1.mjs` | `@wallet-standard/app` 1.1.1 | Apache-2.0 (upstream package license; the bundler stripped the header comment, attribution retained here) |
| `fonts/pjs-var.woff2` | Plus Jakarta Sans (variable) | SIL Open Font License 1.1 |

License verification (2026-12-18): embedded `MIT License` / `@license` texts
were confirmed inside the solana-web3, token-libs, orca-libs, and raydium-libs
bundles. The wallet-standard bundle carries no embedded header; its upstream
package `@wallet-standard/app` is published under Apache-2.0, which permits
redistribution with attribution, provided here. The font is Plus Jakarta
Sans under OFL-1.1, which permits redistribution.
