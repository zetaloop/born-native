import { execFile } from "node:child_process";
import { mkdtempDisposable, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Content } from "./source.ts";

const run = promisify(execFile);

export async function pdfPages(
  blob: string,
  images: boolean,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Content[]> {
  await using dir = await mkdtempDisposable(join(tmpdir(), "born-native-pdf-"));
  const options = { cwd: dir.path, env, signal, windowsHide: true };
  await writeFile(join(dir.path, "input.pdf"), Buffer.from(blob, "base64"));
  await run("pdftotext", ["-enc", "UTF-8", "-cropbox", "input.pdf", "pages.txt"], options);
  const text = (await readFile(join(dir.path, "pages.txt"), "utf8")).split("\f");
  if (!images) return [{ type: "text", text: text.join("\n").trimEnd() }];

  // Use the same raster settings as Claude Code's ranged PDF reads.
  await run("pdftoppm", ["-jpeg", "-r", "100", "-cropbox", "input.pdf", "page"], options);
  const pages = (await readdir(dir.path)).filter((name) => name.endsWith(".jpg")).sort();
  const content: Content[] = [];
  for (const [index, name] of pages.entries()) {
    const page = text[index]?.trimEnd();
    if (page) content.push({ type: "text", text: page });
    content.push({
      type: "image",
      mimeType: "image/jpeg",
      data: await readFile(join(dir.path, name), "base64"),
    });
  }
  return content;
}
