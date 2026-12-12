import assert from "node:assert/strict";
import test from "node:test";
import { FeaturePendingError, UnmanagedLaunchError } from "../../core/errors.ts";
import type { ExtensionAPI, ExtensionId, ManagedExtension } from "../../core/pi/index.ts";
import { testRuntime, unavailableService } from "./runtime.ts";

export function entrypointContract(id: ExtensionId, extension: ManagedExtension): void {
  test(`${id}: scaffold identifies itself and blocks unmanaged registration`, () => {
    assert.equal(extension.id, id);
    assert.equal(extension.implementation, "pending");
    assert.throws(() => extension(unavailableService<ExtensionAPI>("pi")), UnmanagedLaunchError);
  });
  test(`${id}: managed registration is explicitly pending, not a silent no-op`, () => {
    const { runtime } = testRuntime();
    assert.throws(() => extension.forManagedStartup(runtime)(unavailableService<ExtensionAPI>("pi")), FeaturePendingError);
  });
}
