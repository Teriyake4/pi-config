import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Absolute file of pi-config's profiled MCP extension (loaded instead of `builtin:mcp`). */
export const PROFILED_MCP_EXTENSION_FILE = fileURLToPath(new URL("./mcp-extension.ts", import.meta.url));
/** Controlled `npm start` entry: installs and privately attests its own native coordinator. */
export const CONTROLLED_PROFILED_MCP_EXTENSION_FILE = fileURLToPath(new URL("./controlled-mcp-extension.ts", import.meta.url));

/**
 * Paths Pi may report as `sourceInfo.path` for that extension (as given, or its realpath). Pi sets
 * `sourceInfo` from the loading extension's own path, so only this exact file can carry it.
 */
const pathsFor = (file: string) => {
  try { return [file, realpathSync(file)]; } catch { return [file]; }
};
export const PROFILED_MCP_EXTENSION_PATHS: readonly string[] = Object.freeze([...new Set(pathsFor(PROFILED_MCP_EXTENSION_FILE))]);
export const CONTROLLED_PROFILED_MCP_EXTENSION_PATHS: readonly string[] = Object.freeze([...new Set(pathsFor(CONTROLLED_PROFILED_MCP_EXTENSION_FILE))]);
