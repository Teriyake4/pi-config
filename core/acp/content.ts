import { object, RpcError } from "./rpc.ts";

type Image = { type: "image"; data: string; mimeType: string };
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export function decodePrompt(value: unknown): { text: string; images: Image[]; command: boolean } {
  const invalid = () => new RpcError(-32602, "Expected text, inline supported images, resource links, or embedded text resources");
  if (!Array.isArray(value) || !value.length || value.length > 128) throw invalid();
  const text: string[] = [], images: Image[] = [];
  for (const block of value) {
    const content = object(block);
    if (content?.type === "text" && typeof content.text === "string") text.push(content.text);
    else if (content?.type === "image" && typeof content.data === "string" && typeof content.mimeType === "string" &&
      imageTypes.has(content.mimeType) && images.length < 8 && content.data.length <= 7 * 1024 * 1024 &&
      content.data.length > 0 && content.data.length % 4 === 0 && /^[a-z0-9+/]+={0,2}$/i.test(content.data)) {
      images.push({ type: "image", data: content.data, mimeType: content.mimeType });
    } else if (content?.type === "resource_link" && typeof content.uri === "string" && typeof content.name === "string") {
      text.push(`Resource link ${JSON.stringify(content.name)}: ${JSON.stringify(content.uri)} (not fetched)`);
    } else if (content?.type === "resource") {
      const resource = object(content.resource);
      if (typeof resource?.uri !== "string" || typeof resource.text !== "string") throw invalid();
      text.push(`Embedded resource ${JSON.stringify(resource.uri)}:\n${resource.text}`);
    } else throw invalid();
  }
  const combined = text.join("\n");
  if (!combined.trim() && !images.length) throw invalid();
  if (value.length > 1 && value.some(block => {
    const part = object(block);
    return part?.type === "text" && typeof part.text === "string" && part.text.trimStart().startsWith("/");
  })) {
    throw new RpcError(-32602, "Slash commands do not accept attachments or multiple content blocks");
  }
  const command = value.length === 1 && object(value[0])?.type === "text" && combined.startsWith("/");
  if (command && /[\r\n\0]/.test(combined)) throw new RpcError(-32602, "Slash commands must occupy one line");
  return { text: combined, images, command };
}
