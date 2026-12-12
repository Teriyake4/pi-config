import type { Options } from "./adapter.ts";
import { MAX_FRAME } from "./rpc.ts";

/** Process-owned stdout: no Pi/extension diagnostics on the JSON-RPC channel. */
export async function serveAcpStdio(options: Options): Promise<void> {
  process.umask(0o077); // SDK history inherits the process file mode.
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  const { startAcp } = await import("./adapter.ts");
  const adapter = startAcp(process.stdin, line => {
    if (process.stdout.writableLength + Buffer.byteLength(line) > MAX_FRAME) return false;
    write(line);
    return true;
  }, options);
  process.stdout.on("error", adapter.close);
  process.once("SIGTERM", adapter.close);
  process.once("SIGINT", adapter.close);
  let watchdog: NodeJS.Timeout | undefined;
  const limitCleanup = () => { watchdog ??= setTimeout(() => process.exit(1), 5000); };
  adapter.signal.addEventListener("abort", limitCleanup, { once: true });
  try { await adapter.closed; }
  finally { watchdog?.unref(); process.stdin.destroy(); }
}
