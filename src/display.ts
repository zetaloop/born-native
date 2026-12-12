import { isAbsolute, relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { commandOutput } from "./codex-output.ts";
import { record } from "./settings.ts";

export function text(value: unknown): string {
  return typeof value === "string" ? stripVTControlCharacters(value) : "";
}

export function pathLabel(value: unknown, cwd: string) {
  const path = text(value);
  if (!isAbsolute(path)) return path;
  const local = relative(cwd, path);
  return local && local !== ".." && !local.startsWith(`..${sep}`) ? local : path;
}

export function nativeDetails(result: { details?: unknown }) {
  const details = record(result.details) ? result.details : {};
  const display = record(details._meta) ? details._meta["born-native/display"] : undefined;
  return record(display) ? display : details;
}

function count(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function lineRange(start: unknown, length: unknown, total: unknown) {
  if (typeof length !== "number") return;
  if (typeof total === "number" && typeof start === "number" && length > 0 && length < total)
    return length === 1
      ? `Line ${start} of ${total}`
      : `Lines ${start}–${start + length - 1} of ${total}`;
  return count(length, "line");
}

export function compactSummary(
  name: string,
  data: Record<string, unknown>,
  args: Record<string, unknown>,
  formatSize = (n: number) => `${n} B`,
) {
  if (name === "read" && record(data.displayContent))
    return lineRange(
      data.displayContent.startLine,
      Array.isArray(data.displayContent.lineNumbers)
        ? data.displayContent.lineNumbers.length
        : data.totalLines,
      data.totalLines,
    );
  if (name === "grep" && typeof data.matchCount === "number")
    return count(data.matchCount, "match", "matches");
  if (name === "glob" && typeof data.fileCount === "number") return count(data.fileCount, "file");
  if (name === "web_search") {
    const n =
      data.sourceCount ??
      (record(data.response) && Array.isArray(data.response.sources)
        ? data.response.sources.length
        : undefined);
    if (typeof n === "number") return count(n, "source");
  }
  if (data.card === "read")
    return lineRange(
      data.offset,
      data.numLines ?? (Array.isArray(data.lines) ? data.lines.length : undefined),
      data.totalLines,
    );
  if (name === "write" && data.operation === "create" && typeof args.content === "string") {
    const body = args.content;
    return `Wrote ${count(body ? body.replace(/\r?\n$/, "").split("\n").length : 0, "line")}`;
  }
  if (data.card === "search" && typeof data.total === "number")
    return (
      (data.shape === "paths" ? count(data.total, "file") : count(data.total, "match", "matches")) +
      (data.truncated ? " (truncated)" : "")
    );
  if (data.card === "web") {
    if (typeof data.statusCode === "number")
      return `HTTP ${data.statusCode}${data.truncated ? " (truncated)" : ""}`;
    const sources =
      data.sourceCount ?? (Array.isArray(data.sources) ? data.sources.length : undefined);
    if (typeof sources === "number")
      return count(sources, "source") + (data.truncated ? " (truncated)" : "");
  }
  switch (name) {
    case "wait":
      if (Array.isArray(data.jobs) && data.jobs.length) return count(data.jobs.length, "job");
      break;
    case "Read":
      return lineRange(data.startLine, data.numLines, data.totalLines);
    case "Write":
      return typeof data.lines === "number" ? `Wrote ${count(data.lines, "line")}` : undefined;
    case "Glob": {
      const n = data.totalMatches ?? data.numFiles;
      if (typeof n === "number")
        return `${data.countIsComplete === false ? "At least " : ""}${count(n, "file")}${data.truncated ? " (truncated)" : ""}`;
      break;
    }
    case "Grep":
      if (data.mode === "count" && typeof data.numMatches === "number")
        return count(data.numMatches, "match", "matches");
      if (data.mode === "content" && typeof data.numLines === "number")
        return count(data.numLines, "line");
      if (data.mode === "files_with_matches" && typeof data.numFiles === "number")
        return count(data.numFiles, "file");
      break;
    case "WebFetch":
      if (typeof data.code === "number" && typeof data.bytes === "number")
        return `Received ${formatSize(data.bytes)} (${[data.code, text(data.codeText)].filter(Boolean).join(" ")})`;
      break;
    case "WebSearch":
      if (typeof data.searchCount === "number")
        return (
          count(data.searchCount, "search", "searches") +
          (typeof data.durationSeconds === "number"
            ? ` in ${Math.floor(data.durationSeconds)}s`
            : "")
        );
  }
}

export function commandAction(action: unknown, cwd: string): string {
  if (!record(action)) return "";
  if (action.type === "read") return `Read ${pathLabel(action.path, cwd)}`;
  if (action.type === "listFiles") return `List ${pathLabel(action.path, cwd) || "."}`;
  if (action.type === "search")
    return ["Search", text(action.query), pathLabel(action.path, cwd)].filter(Boolean).join(" ");
  return "";
}

export function webOperation(op: string, item: Record<string, unknown>) {
  const target = text(item.ref_id);
  switch (op) {
    case "find":
      return `find ${JSON.stringify(text(item.pattern))} in ${target}`;
    case "click":
      return `click ${target} #${item.id ?? ""}`;
    case "open":
      return `open ${target}${item.lineno == null ? "" : `:${item.lineno}`}`;
    case "screenshot":
      return `screenshot ${target}${typeof item.pageno === "number" ? ` p.${item.pageno + 1}` : ""}`;
    default:
      return `${op.replaceAll("_", " ")} ${text(item.q ?? item.location ?? item.ticker ?? item.utc_offset ?? item.team ?? item.league)}`.trim();
  }
}

export function callSubject(name: string, args: Record<string, unknown>, cwd: string) {
  if (name === "TaskStop" || name === "Await") return text(args.task_id);
  if (name === "wait" && args.cell_id != null) return `#${args.cell_id}`;
  if (name === "lsp")
    return [text(args.action), pathLabel(args.file, cwd)].filter(Boolean).join(" ");
  if (name === "write_stdin")
    return [
      `#${args.session_id ?? "…"}`,
      args.chars ? `← ${JSON.stringify(text(args.chars))}` : "wait",
    ].join(" ");
  if (name === "web_run")
    return Object.entries(args)
      .flatMap(([op, items]) =>
        Array.isArray(items) ? items.filter(record).map((item) => webOperation(op, item)) : [],
      )
      .join(", ");
  if (name === "apply_patch")
    return text(args.input)
      .split(/\r?\n/)
      .flatMap((l) => {
        const file = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(l);
        return file ? [pathLabel(file[1], cwd)] : [];
      })
      .join(", ");
  return (
    text(
      args.cmd ??
        args.command ??
        args.url ??
        args.query ??
        args.search_term ??
        args.pattern ??
        args.glob_pattern ??
        args.job_id,
    ) ||
    (Array.isArray(args.queries) ? args.queries.map(text).join(", ") : "") ||
    pathLabel(args.file_path ?? args.path ?? args.notebook_path ?? args.target_notebook, cwd)
  );
}

export function callNotes(args: Record<string, unknown>, cwd: string, source?: string) {
  const timeout = args.timeout_ms ?? args.timeoutMs ?? args.timeout;
  return [
    pathLabel(args.workdir ?? args.working_directory, cwd),
    args.tty === true || args.pty === true ? "PTY" : "",
    args.async === true || args.run_in_background === true ? "background" : "",
    typeof args.yield_time_ms === "number" ? `yield ${args.yield_time_ms} ms` : "",
    typeof args.block_until_ms === "number" ? `wait ${args.block_until_ms} ms` : "",
    typeof timeout === "number"
      ? `timeout ${timeout}${source === "omp" || source === "pi" ? "s" : " ms"}`
      : "",
  ].filter(Boolean);
}

export function backgroundJob(data: Record<string, unknown>) {
  return (
    text(data.backgroundTaskId) ||
    (record(data.async) && data.async.state === "running" ? text(data.async.jobId) : "") ||
    (data.kind === "background" || data.kind === "promoted" ? text(data.jobId) : "")
  );
}

export function shellDisplay(name: string, output: string, data: Record<string, unknown>) {
  const status =
    name === "exec_command" || name === "write_stdin" ? commandOutput(output) : undefined;
  const id = status?.sessionId ?? backgroundJob(data);
  const exitCode =
    status?.exitCode ?? (typeof data.exitCode === "number" ? data.exitCode : undefined);
  const job = record(data.job) ? data.job : undefined;
  const note = id
    ? `${status?.sessionId ? "Terminal" : "Job"} #${id} running`
    : typeof job?.status === "string"
      ? [job.status, job.detail].filter(Boolean).join(", ")
      : data.signal
        ? `Signal ${data.signal}`
        : exitCode !== undefined
          ? `Exit ${exitCode}`
          : "";
  return {
    output:
      status?.output ??
      (typeof data.outputSuffix === "string" &&
      data.outputSuffix &&
      output.endsWith(data.outputSuffix)
        ? output.slice(0, -data.outputSuffix.length)
        : output),
    exitCode,
    note,
  };
}

export interface FileChange {
  path: string;
  move?: string;
  unified?: string;
  hunks?: { oldStart: number; newStart: number; lines: string[] }[];
  oldText?: string | null;
  newText?: string;
}

/** Applied fragments come from the executor. A patch argument alone is only an edit request. */
export function fileChanges(
  data: Record<string, unknown>,
  args: Record<string, unknown>,
): FileChange[] {
  const path = text(args.file_path ?? args.notebook_path ?? args.target_notebook ?? args.path);
  if (typeof data.patch === "string") return [{ path, unified: data.patch }];
  if (Array.isArray(data.changes))
    return data.changes.flatMap((c): FileChange[] => {
      if (!record(c) || !record(c.kind) || typeof c.diff !== "string") return [];
      const target = {
        path: text(c.path),
        ...(typeof c.kind.move_path === "string" && {
          move: text(c.kind.move_path),
        }),
      };
      if (c.kind.type === "add") return [{ ...target, oldText: null, newText: c.diff }];
      if (c.kind.type === "delete") return [{ ...target, oldText: c.diff, newText: "" }];
      return [{ ...target, unified: c.diff }];
    });
  if (Array.isArray(data.structuredPatch) && data.structuredPatch.length)
    return [{ path, hunks: data.structuredPatch }];
  if (
    typeof data.newText === "string" &&
    (typeof data.oldText === "string" || data.oldText === null)
  )
    return [
      {
        path: text(data.path) || path,
        oldText: data.oldText,
        newText: data.newText,
      },
    ];
  const contents = args.content ?? args.contents;
  if (data.operation === "create" && typeof contents === "string")
    return [{ path: text(data.path) || path, oldText: null, newText: contents }];
  if (Array.isArray(data.diffs))
    return data.diffs.filter(
      (d) =>
        record(d) &&
        typeof d.path === "string" &&
        typeof d.newText === "string" &&
        (d.oldText === null || typeof d.oldText === "string"),
    );
  if (
    (typeof data.oldText === "string" || data.oldText === null) &&
    typeof args.new_source === "string"
  )
    return [
      {
        path,
        oldText: data.oldText,
        newText: args.edit_mode === "delete" ? "" : args.new_source,
      },
    ];
  if (data.type === "create" && typeof args.content === "string")
    return [{ path, oldText: null, newText: args.content }];
  return [];
}
