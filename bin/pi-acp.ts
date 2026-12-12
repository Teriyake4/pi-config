import { serveAcpStdio } from "../core/acp/stdio.ts";

const args = process.argv.slice(2);
if (new Set(args).size !== args.length || args.some(arg => arg !== "--allow-review-writes" && arg !== "--ignore-forwarded-mcp")) {
  throw new Error("Usage: pi-acp.ts [--allow-review-writes] [--ignore-forwarded-mcp]");
}
await serveAcpStdio({ cwd: process.cwd(), allowReviewWrites: args.includes("--allow-review-writes"),
  ignoreForwardedMcp: args.includes("--ignore-forwarded-mcp") });
