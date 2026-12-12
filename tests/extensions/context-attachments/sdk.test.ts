import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { createAttachmentComposer } from "../../../extensions/context-attachments/composer.ts";
import { fixture, budget } from "./fixtures.ts";

test("installed Pi 1.4 CustomEditor Tab applies the scoped provider synchronously and preserves removable token/range", async () => {
  const f = await fixture();
  const composer = createAttachmentComposer({ receivingId: "root", workspace: f.workspace, transcripts: f.transcripts, attachments: f.service, budget });
  type Constructor = ConstructorParameters<typeof CustomEditor>;
  const color = (text: string) => text;
  const editor = new CustomEditor(
    { requestRender() {} } as Constructor[0],
    { borderColor: color, selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color } },
    { matches: () => false } as unknown as Constructor[2],
  );
  editor.setAutocompleteProvider(composer.provider);
  editor.setText('@"src/file with spaces.ts":2-3');
  editor.handleInput("\t");
  await setImmediate();
  await setImmediate();
  const completed = editor.getText();
  assert.match(completed, /\[\[attach:[a-f0-9-]+\]\]/);
  const draft = composer.drafts(completed)[0]!;
  assert.match(draft.label, /spaces\.ts.*:2-3/);
  const send = await composer.prepareInput(completed);
  assert.equal(send!.prepared.blocks[0]!.text, "second\nthird");
  editor.setText(composer.remove(completed, draft.token));
  assert.equal(await composer.prepareInput(editor.getText()), undefined);
});
