import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { sendIds, sendMarker } from "../../../extensions/context-attachments/composer.ts";
import { hideTrailingSendMarker, registerSendMarkerDisplay } from "../../../extensions/context-attachments/display.ts";
import { nativeFixture } from "./native-fixtures.ts";

initTheme();
type Fixture = Awaited<ReturnType<typeof nativeFixture>>;
const userTexts = (f: Fixture) => f.manager.getEntries().flatMap((entry) => entry.type === "message" && entry.message.role === "user"
  ? [typeof entry.message.content === "string" ? entry.message.content : entry.message.content.map((part) => part.type === "text" ? part.text : "").join("")] : []);
const stripAnsi = (text: string) => text.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;]*m/gu, "");
/** Renders through the installed SDK's UserMessageComponent with the runner's public transformer chain. */
function render(f: Fixture, text: string): string {
  const transformers = f.session.extensionRunner.getMarkdownTransformers();
  return new UserMessageComponent(text, undefined, 1, transformers).render(100).map(stripAnsi).join("\n");
}

test("display helper: removes only a trailing standalone send marker and its delimiter", () => {
  const marker = sendMarker("123e4567-e89b-12d3-a456-426614174000");
  assert.equal(hideTrailingSendMarker(`look  \n\n${marker}`), "look  ", "whitespace before the delimiter is kept");
  assert.equal(hideTrailingSendMarker(`look\n\n${marker}\n`), "look");
  assert.equal(hideTrailingSendMarker(marker), "");
  for (const literal of [`inline ${marker}`, `\`${marker}\``, `${marker}\n\nafter`, `look\n${marker}`, "[context-attachments send:bad id]"])
    assert.equal(hideTrailingSendMarker(literal), literal);
  assert.equal(registerSendMarkerDisplay({}), false, "inert when the host lacks the hook (Pi 1.4)");
});

test("native transcript hides the send marker on render; canonical history, model context and reload are unchanged", { timeout: 30000 }, async (t) => {
  const f = await nativeFixture(t, true, true);
  assert.equal(f.session.extensionRunner.getMarkdownTransformers().length, 1, "registered through the public SDK loader");
  await f.queueMap();
  await f.session.prompt("explain this project");
  const canonical = userTexts(f)[0]!;
  assert.equal(sendIds(canonical).length, 1, "canonical text keeps the marker");
  assert.ok(canonical.endsWith(`\n\n${sendMarker(sendIds(canonical)[0]!)}`));
  assert.match(f.contexts[0]!, /NATIVE-MAP-BODY/, "model receives the attachment");
  assert.doesNotMatch(f.contexts[0]!, /context-attachments send:/, "model never sees the marker");
  const live = render(f, canonical);
  assert.match(live, /explain this project/);
  assert.doesNotMatch(live, /context-attachments send/);
  // Literal marker-shaped text in prose or code stays; non-user surfaces are untouched.
  const literal = "see `[context-attachments send:abc]` here";
  assert.match(render(f, literal), /context-attachments send:abc/);
  const [transform] = f.session.extensionRunner.getMarkdownTransformers();
  const assistant = `a\n\n${sendMarker("abc")}`;
  assert.equal(transform!(assistant, { messageType: "assistant", isStreaming: false, availableWidth: 80 }), assistant);
  await f.restart();
  const restored = userTexts(f)[0]!;
  assert.equal(restored, canonical, "persisted text is byte-identical after reload");
  assert.doesNotMatch(render(f, restored), /context-attachments send/, "old persisted message hides after reload");
  assert.deepEqual(f.errors, []);
});
