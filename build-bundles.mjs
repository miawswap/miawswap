// MiawSwap bundle build: split app.js at the EXTRA BUNDLE SPLIT marker
// into a swap-core bundle (first paint / interactive) and a lazy extra
// bundle (liquidity, chart, deploy, trade), then minify both with the
// same esbuild settings as the previous single-bundle build.
// Top-level names are preserved (classic scripts share globals), so
// cross-bundle references keep working.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";

const MARKER = "// === EXTRA BUNDLE SPLIT ===";
const src = readFileSync("app.js", "utf8");
const idx = src.indexOf(MARKER);
if (idx < 0) throw new Error("split marker not found in app.js");
const core = src.slice(0, idx);
const extra = src.slice(src.indexOf("\n", idx) + 1);

mkdirSync(".build-tmp", { recursive: true });
writeFileSync(".build-tmp/app-core.js", core);
writeFileSync(".build-tmp/app-extra.js", extra);
for (const [input, output] of [
  [".build-tmp/app-core.js", "app-core.min.js"],
  [".build-tmp/app-extra.js", "app-extra.min.js"],
]) {
  execFileSync("npx", ["-y", "esbuild@0.24.2", input, "--minify", `--outfile=${output}`], { stdio: "inherit" });
}
rmSync(".build-tmp", { recursive: true, force: true });
console.log("built app-core.min.js + app-extra.min.js");
