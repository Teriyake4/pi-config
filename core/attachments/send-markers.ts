const markerPattern = /\[context-attachments send:([a-zA-Z0-9-]+)\]/g;
export function sendMarker(sendId: string): string {
  if (!/^[a-zA-Z0-9-]+$/.test(sendId)) throw new Error("Invalid composer send ID");
  return `[context-attachments send:${sendId}]`;
}
export function sendIds(text: string): string[] { return [...text.matchAll(markerPattern)].map((match) => match[1]!); }
export function withoutSendMarkers(text: string): string { return text.replace(markerPattern, "").trimEnd(); }
