import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export function safeLiteralTempPath(value: string): boolean {
  return path.isAbsolute(value) && path.normalize(value) === value && !/[\0\r\n*?\[\]{}]/.test(value);
}

export async function canonicalCommandTempBase(): Promise<string> {
  const base = await realpath(tmpdir());
  if (!safeLiteralTempPath(base)) throw new Error("Command temp path must be a safe literal path.");
  return base;
}
