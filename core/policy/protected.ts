import { denyListMatch, type SandboxSettings } from "./deny-list.ts";

// Resource identities, not an allowlist for absolute backing-store locations. The policy
// broker separately verifies its narrowly scoped private staging prefix before exempting it.
const components = new Set([
  ".git", ".harness", ".harness-native", ".harness-native-probe", "node_modules", ".ds_store",
  ".ssh", ".aws", ".gnupg", ".kube", ".password-store",
  ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".boto", ".s3cfg", ".pgpass", ".my.cnf", ".vault-token",
  "auth.json", "credentials", "credentials.json", "application_default_credentials.json",
]);

/** Specific credential locations: do not ban every config.json, hosts.yml or .config directory. */
const locations = [
  [".docker", "config.json"],
  [".azure", "msal_token_cache.json"],
  [".azure", "msal_token_cache.bin"],
  [".azure", "msal_http_cache.bin"],
  [".azure", "accesstokens.json"],
  [".azure", "service_principal_entries.json"],
  [".config", "gcloud", "credentials.db"],
  [".config", "gcloud", "access_tokens.db"],
  [".config", "gcloud", "legacy_credentials"],
  [".config", "gh", "hosts.yml"],
  [".config", "gh", "hosts.yaml"],
  [".config", "hub"],
  [".config", "rclone", "rclone.conf"],
  [".config", "sops", "age", "keys.txt"],
  [".config", "age", "keys.txt"],
  [".config", "pip", "pip.conf"],
  [".pip", "pip.conf"],
  [".terraform.d", "credentials.tfrc.json"],
  [".local", "share", "keyrings"],
  ["library", "keychains"],
  ["appdata", "roaming", "gcloud", "credentials.db"],
  ["appdata", "roaming", "gcloud", "access_tokens.db"],
  ["appdata", "roaming", "gcloud", "legacy_credentials"],
];

/**
 * Pure, case-insensitive component/path checks at any depth, for POSIX or Windows separators.
 * Check both resource-relative identities and their canonical source/destination paths: a
 * root may itself be a credential directory. Do not apply raw private staging ancestors as
 * resource identities: strip only a broker-verified copy root. This neither resolves paths nor grants access.
 */
/** `settings` adds runtime deny-list patterns; omitted means built-in defaults only (never fewer). */
export function isProtectedPath(path: string, settings?: SandboxSettings): boolean {
  if (denyListMatch(path, settings) !== undefined) return true;
  const parts = path.replaceAll("\\", "/").toLowerCase().split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => components.has(part) || part === ".env" || part.startsWith(".env.") || part.startsWith(".harness-write-") ||
    /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/u.test(part) || /\.(pem|key|p12|pfx)(\.(bak|backup|old))?$/u.test(part) ||
    /^credentials\.(json|ya?ml|toml|ini|conf|config|xml|csv|txt|db|tfrc\.json)(\.(bak|backup|old))?$/u.test(part) ||
    /^(auth\.json|\.netrc|\.npmrc|\.pypirc|\.git-credentials)\.(bak|backup|old)$/u.test(part))) return true;
  return locations.some((location) => parts.some((_part, start) => location.every((part, offset) => {
    const actual = parts[start + offset];
    return actual === part || (offset === location.length - 1 && ["bak", "backup", "old"].some((suffix) => actual === `${part}.${suffix}`));
  })));
}
