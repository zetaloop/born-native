import { commandOutput } from "./codex-output.ts";
import {
  backgroundJob,
  callNotes,
  callSubject,
  compactSummary,
  fileChanges,
  nativeDetails,
  text,
} from "./display.ts";

function fileDiffs(change) {
  if (change.newText !== undefined)
    return [{ path: change.path, oldText: change.oldText, newText: change.newText }];
  const hunks =
    change.hunks?.map((h) => h.lines) ??
    change.unified
      ?.split(/^@@[^\n]*@@[^\n]*\n/gm)
      .slice(1)
      .map((h) => h.split(/\r?\n/)) ??
    [];
  return hunks.map((lines) => ({
    path: change.move ?? change.path,
    oldText: lines
      .filter((line) => line.startsWith(" ") || line.startsWith("-"))
      .map((l) => l.slice(1))
      .join("\n"),
    newText: lines
      .filter((line) => line.startsWith(" ") || line.startsWith("+"))
      .map((l) => l.slice(1))
      .join("\n"),
  }));
}

export function presentation(tool, args, result, cwd) {
  if (tool.source === "dsh") return result.details;
  const data = nativeDetails(result);
  const { category } = tool;
  const name = tool.nativeName.replaceAll(".", "_");
  const title = name === "write_stdin" ? "Terminal" : name;
  const subject = callSubject(name, args, cwd);
  const row = { title, summary: subject };
  const summary = compactSummary(name, data, args);
  if (summary) row.summarySuffix = summary;
  const file = args.file_path ?? args.notebook_path ?? args.target_notebook ?? args.path;
  if (category === "shell") {
    const raw = result.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const status = tool.source === "codex" ? commandOutput(raw) : undefined;
    const terminalId = status?.sessionId ?? backgroundJob(data);
    const exitCode = status?.exitCode ?? data.exitCode;
    const notes = callNotes(args, cwd, tool.source);
    row.summary = [subject, ...notes, terminalId ? `#${terminalId} running` : ""]
      .filter(Boolean)
      .join("  ");
    if (!result.isError || exitCode !== undefined)
      row.terminal = {
        command: text(args.cmd ?? args.command ?? data.command) || subject,
        cwd: data.cwd ?? args.workdir ?? args.working_directory ?? cwd,
        ...(exitCode !== undefined && { exitCode }),
        ...(terminalId && { running: true }),
      };
    if (status) row.outputPrefix = raw.slice(0, raw.length - status.output.length);
  }
  if (category === "edit") {
    if (file) row.filePath = file;
    if (!result.isError) {
      const changes = fileChanges(data, args);
      if (
        changes.length &&
        (name === "NotebookEdit" ||
          (name === "Write" && (data.type === "create" || data.operation === "create")))
      )
        return { bornNative: { ...row, oldText: changes[0].oldText } };
      const diffs = changes.flatMap(fileDiffs);
      if (diffs.length) return { diffs, bornNative: row };
      if (
        name === "Read" &&
        typeof data.startLine === "number" &&
        typeof data.totalLines === "number"
      )
        row.read = { offset: data.startLine, totalLines: data.totalLines };
    }
  }
  if (category === "grep" || category === "search") {
    if (name === "web_run" && args.search_query && typeof data.resultCount === "number")
      row.summarySuffix = `${data.resultCount} results`;
  }
  return { bornNative: row };
}
