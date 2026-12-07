// Copies files matching globs into a destination folder, dropping the first <up> path segments
// (same as `copyfiles -u <up>`). Usage: node tools/copy-files.mjs <up> <dest> <glob...>
import { copyFileSync, globSync, mkdirSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";

const [up, dest, ...patterns] = process.argv.slice(2);
for (const pattern of patterns) {
  for (const file of globSync(pattern)) {
    const target = join(dest, normalize(file).split(sep).slice(Number(up)).join(sep));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
}
