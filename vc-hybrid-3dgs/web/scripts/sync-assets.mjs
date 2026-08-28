// Copies the exported MLP weights (and any downloaded demo scenes) into the
// Vite public dir so dev server and build can fetch them. Missing sources are
// fine — the demo falls back to the synthetic scene / physics-only mode.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pub = join(root, "web", "public");
mkdirSync(pub, { recursive: true });

const copies = [
  [join(root, "weights"), join(pub, "weights")],
  [join(root, "assets", "scenes"), join(pub, "scenes")],
];
for (const [src, dst] of copies) {
  if (existsSync(src)) {
    cpSync(src, dst, { recursive: true });
    console.log(`synced ${src} -> ${dst}`);
  } else {
    console.log(`skip (missing): ${src}`);
  }
}
