// Build: compile the TypeScript sources to dist/ (where n8n loads them from)
// and copy the icons next to the compiled nodes and credential.
import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", join(root, "tsconfig.json")], { stdio: "inherit" });
const icons = ["credentials", ...readdirSync(join(root, "nodes"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => join("nodes", d.name))];
for (const dir of icons) {
  for (const file of readdirSync(join(root, dir))) {
    if (file.endsWith(".svg")) cpSync(join(root, dir, file), join(dist, dir, file));
  }
}
console.log("built dist/");
