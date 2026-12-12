import { randomUUID } from "node:crypto";
import { NativeSafetyUnavailableError, nativeSafety } from "./index.ts";
import type { DirectoryPin, NativeSafety } from "./index.ts";

const supported = new Set<string>();
/** Probe the actual filesystem/kernel, not just the availability of native symbols. */
export function requireNativeFilesystem(directory: string, expected?: { readonly dev: string; readonly ino: string }): NativeSafety {
  const native = nativeSafety();
  const parent = native.pin(directory);
  let probe: DirectoryPin | undefined;
  try {
    if (expected && (parent.dev !== expected.dev || parent.ino !== expected.ino)) throw new Error("Native capability probe root identity changed.");
    if (supported.has(parent.dev)) return native;
    probe = native.pinAt(parent.fd, ".harness-native-probe", true);
    if ((probe.mode & 0o077) !== 0 || probe.uid !== process.getuid?.()) throw new Error("Native probe directory is not broker-private.");
    const prefix = randomUUID();
    const a = `${prefix}-a`, b = `${prefix}-b`, c = `${prefix}-c`;
    native.create(probe.fd, a, Buffer.alloc(0), 0o600);
    native.create(probe.fd, b, Buffer.alloc(0), 0o600);
    native.mutate(probe.fd, a, probe.fd, b, true);
    native.mutate(probe.fd, b, probe.fd, c, false);
    let collision = false;
    try { native.mutate(probe.fd, a, probe.fd, c, false); }
    catch (error) { if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") collision = true; else throw error; }
    if (!collision) throw new Error("Atomic no-replace rename is not enforced by this filesystem.");
    supported.add(parent.dev);
    return native;
  } catch (error) { throw new NativeSafetyUnavailableError(error); }
  finally { if (probe) native.close(probe.fd); native.close(parent.fd); }
}
