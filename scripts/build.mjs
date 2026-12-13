// Build: the nodes are plain JavaScript (no compile step), so the build copies
// them to dist/, where n8n's package rules expect the runnable files.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
for (const entry of ["index.js", "credentials", "nodes"]) cpSync(join(root, entry), join(dist, entry), { recursive: true });
console.log("built dist/");
