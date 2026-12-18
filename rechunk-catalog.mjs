// Re-chunk tokens-catalog.json into 200-row chunks with compacted
// icon URLs (Jupiter CDN prefix -> "~"), so the first chunk paints
// the picker fast even at ~2 KB/s. Run after build-catalog.mjs.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const dir = path.dirname(fileURLToPath(import.meta.url));
const ICON_BASE = "https://static.datapi.jup.ag/token-icons/";
const rows = JSON.parse(fs.readFileSync(path.join(dir, "tokens-catalog.json"), "utf8"))
  .map(r => ({ ...r, i: typeof r.i === "string" && r.i.startsWith(ICON_BASE) ? "~" + r.i.slice(ICON_BASE.length) : (r.i || "") }));
fs.rmSync(path.join(dir, "catalog"), { recursive: true, force: true });
fs.mkdirSync(path.join(dir, "catalog"), { recursive: true });
const CHUNK = 200;
const chunks = [];
for (let i = 0; i < rows.length; i += CHUNK) {
  const name = `chunk-${chunks.length}.json`;
  fs.writeFileSync(path.join(dir, "catalog", name), JSON.stringify(rows.slice(i, i + CHUNK)));
  chunks.push(name);
}
fs.writeFileSync(path.join(dir, "catalog", "index.json"), JSON.stringify({ count: rows.length, chunkSize: CHUNK, chunks, updatedAt: new Date().toISOString() }));
console.log(`rechunked ${rows.length} tokens into ${chunks.length} chunks of ${CHUNK}`);
