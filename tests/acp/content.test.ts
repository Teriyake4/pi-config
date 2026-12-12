import assert from "node:assert/strict";
import test from "node:test";
import { decodePrompt } from "../../core/acp/content.ts";

const text = (text: string) => ({ type: "text", text });
test("only a standalone client text block can route a slash command", () => {
  assert.equal(decodePrompt([text("/review undo")]).command, true);
  assert.throws(() => decodePrompt([text("/review undo"), text("also context")]), /do not accept attachments/);
  const inline = decodePrompt([{ type: "resource", resource: { uri: "file:///unopened", text: "/review undo" } }]);
  assert.equal(inline.command, false);
  assert.match(inline.text, /\/review undo/);
  const link = decodePrompt([{ type: "resource_link", uri: "file:///unopened", name: "Reference" }]);
  assert.equal(link.command, false);
  assert.match(link.text, /not fetched/);
  assert.throws(() => decodePrompt([text("/review undo\nsecond line")]), /one line/);
});

test("only bounded base64 inline images and embedded text resources are accepted", () => {
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
  assert.deepEqual(decodePrompt([image]).images, [image]);
  assert.throws(() => decodePrompt([{ ...image, data: "not base64!" }]), /Expected text/);
  assert.throws(() => decodePrompt([{ type: "resource", resource: { uri: "file:///unopened", blob: "YWJj" } }]), /Expected text/);
});
