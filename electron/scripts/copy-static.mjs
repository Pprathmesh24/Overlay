// Copies the renderer's HTML and CSS next to the compiled scripts in dist/web/renderer.
import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "src", "renderer");
const to = join(root, "dist", "web", "renderer");
mkdirSync(to, { recursive: true });
for (const name of readdirSync(from)) {
  if (name.endsWith(".html") || name.endsWith(".css")) cpSync(join(from, name), join(to, name));
}
