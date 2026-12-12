import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/**
 * Pi's built-in extension factories. The SDK does not export them, so resolve them next to the
 * package entry point (the same module `pi`'s own CLI uses). `builtin:<name>` extension paths only
 * load when the matching factory is passed to `DefaultResourceLoader`.
 */
export async function loadPiBuiltInExtensions(): Promise<InlineExtension[]> {
  const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const url = pathToFileURL(join(dirname(entry), "extensions", "index.js")).href;
  const module = await import(url) as { builtInExtensions?: InlineExtension[] };
  if (!Array.isArray(module.builtInExtensions)) throw new Error("Installed Pi SDK does not provide built-in extensions.");
  return module.builtInExtensions;
}
