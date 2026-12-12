// Preloaded in every ACP fixture child, including the unmodified production launcher.
// Never fall through to the network (Pi's built-in MCP extension now loads in ACP sessions).
globalThis.fetch = async (input) => {
  throw new Error(`Unexpected outbound fetch in ACP fixture: ${String(input)}`);
};
