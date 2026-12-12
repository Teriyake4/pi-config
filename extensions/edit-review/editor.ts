import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export interface ExternalDiffHost {
  stop(): void | Promise<void>;
  start(): void | Promise<void>;
  requestRender(force?: boolean): void;
}

async function findEditor(): Promise<{ name: "vim" | "nvim"; path: string } | undefined> {
  const directories = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  for (const name of ["vim", "nvim"] as const) for (const directory of directories) {
    const path = join(directory, name);
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return { name, path };
    } catch { /* Try the next executable. */ }
  }
  return undefined;
}

export function externalDiffEditorArgs(editor: "vim" | "nvim"): string[] {
  return [
    ...(editor === "vim" ? ["-N", "-U", "NONE", "-X"] : []),
    "-u", "NONE", "-i", "NONE", "--noplugin", "-n", "-Z", "-R", "-M",
    "--cmd", "set nomodeline noswapfile noexrc fileformats=unix",
    "-c", "set syntax=diff",
    // Do not search runtimepath. Override the bundled syntax's links, which can target cleared groups.
    "-c", "execute 'source ' . fnameescape($VIMRUNTIME . '/syntax/diff.vim')",
    "-c", "highlight! diffAdded ctermfg=2 guifg=#4caf50",
    "-c", "highlight! diffRemoved ctermfg=1 guifg=#ef5350",
  ];
}


export function externalSnippetEditorArgs(editor: "vim" | "nvim", marker: string): string[] {
  return [
    ...(editor === "vim" ? ["-N", "-U", "NONE", "-X"] : []),
    "-u", "NONE", "-i", "NONE", "--noplugin", "-n", "-Z",
    "--cmd", "set nomodeline noswapfile noexrc fileformats=unix",
    "-c", `autocmd BufWritePost * call writefile(['saved'], ${JSON.stringify(marker)})`,
  ];
}

export async function openExternalSnippet(tui: ExternalDiffHost, content: string, signal?: AbortSignal, onRestored?: () => void): Promise<string | undefined> {
  const editor = await findEditor();
  if (!editor || signal?.aborted) return undefined;
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-review-snippet-"));
  const file = join(directory, "replacement.txt");
  const marker = join(directory, "saved");
  let stopped = false;
  try {
    await writeFile(file, content, { mode: 0o600, flag: "wx" });

    if (signal?.aborted) return undefined;
    try {
      await tui.stop();
      stopped = true;
      await new Promise<void>((resolve, reject) => {
        const args = [...externalSnippetEditorArgs(editor.name, marker), "--", file];
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|TERM|COLORTERM|LANG|LC_[A-Z_]+)$/.test(name)));
        const child = spawn(editor.path, args, { cwd: directory, stdio: "inherit", env, shell: false });
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          error ? reject(error) : resolve();
        };
        const onAbort = (): void => { child.kill("SIGTERM"); };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        child.once("error", (error) => finish(error));
        child.once("close", (code) => signal?.aborted ? finish(new Error("Snippet edit canceled")) :
          code === 0 ? finish() : finish(new Error(`${editor.name} exited with status ${code ?? "signal"}`)));
      });
    } finally {
      if (stopped) {
        try { await tui.start(); }
        finally { tui.requestRender(true); onRestored?.(); }
      }
    }
    try { await access(marker); } catch { return undefined; }
    return await readFile(file, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function openExternalDiff(tui: ExternalDiffHost, content: string, signal?: AbortSignal, onRestored?: () => void): Promise<boolean> {
  const editor = await findEditor();
  if (!editor || signal?.aborted) return false;
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-review-"));
  const file = join(directory, "proposal.diff");
  let stopped = false;
  try {
    await writeFile(file, content, { mode: 0o600, flag: "wx" });
    if (signal?.aborted) return false;
    try {
      await tui.stop();
      stopped = true;
      await new Promise<void>((resolve, reject) => {
        const args = [...externalDiffEditorArgs(editor.name), "--", file];
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(PATH|TERM|COLORTERM|LANG|LC_[A-Z_]+)$/.test(name)));
        const child = spawn(editor.path, args, { cwd: directory, stdio: "inherit", env, shell: false });
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          error ? reject(error) : resolve();
        };
        const onAbort = (): void => { child.kill("SIGTERM"); };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        child.once("error", (error) => finish(error));
        child.once("close", (code) => signal?.aborted ? finish(new Error("External diff canceled")) :
          code === 0 ? finish() : finish(new Error(`${editor.name} exited with status ${code ?? "signal"}`)));
      });
    } finally {
      if (stopped) {
        try { await tui.start(); }
        finally { tui.requestRender(true); onRestored?.(); }
      }
    }
    return true;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
