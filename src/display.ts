import { posix, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { commandOutput } from "./codex-output.ts";
import { record } from "./json.ts";

export { commandOutput };
export { type ToolOrigin, toolOrigin } from "./origin.ts";

export function text(value: unknown): string {
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? stripVTControlCharacters(value) : "";
}

export function pathLabel(value: unknown, cwd: string) {
  const path = text(value);
  const { isAbsolute, relative, sep } = cwd.startsWith("/") ? posix : win32;
  if (!cwd || !isAbsolute(path)) return path;
  const local = relative(cwd, path);
  return local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)
    ? local
    : path;
}

export function nativeDetails(result: { details?: unknown }) {
  const details = record(result.details) ? result.details : {};
  // DeepSeek stores the terminal and edit preview alongside the host's own diff rows.
  const view = details.bornNative;
  if (record(view))
    return {
      ...details,
      ...view,
      ...(record(view.terminal) && view.terminal),
      ...(view.title === "Write" && view.oldText === null && { operation: "create" }),
    };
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
  if (typeof data.summarySuffix === "string") return text(data.summarySuffix);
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
  const body = args.content ?? args.contents;
  if (
    (name === "write" || name === "Write") &&
    data.operation === "create" &&
    typeof body === "string"
  ) {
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
    case "web.run":
    case "web_run":
      if (
        typeof data.resultCount === "number" &&
        data.resultCount > 1 &&
        (args.search_query || args.image_query || args.literature_search_query)
      )
        return count(data.resultCount, "result");
      break;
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

function commandAction(action: unknown, cwd: string): string {
  if (!record(action)) return "";
  if (action.type === "read") return `Read ${pathLabel(action.path, cwd)}`;
  if (action.type === "listFiles") return `List ${pathLabel(action.path, cwd) || "."}`;
  if (action.type === "search")
    return ["Search", text(action.query), pathLabel(action.path, cwd)].filter(Boolean).join(" ");
  return "";
}

function webOperation(op: string, item: Record<string, unknown>) {
  const target = text(item.ref_id);
  switch (op) {
    case "find":
      return `find ${JSON.stringify(text(item.pattern))} in ${target}`;
    case "click":
      return `click ${target} #${text(item.id)}`;
    case "open":
      return `open ${target}${item.lineno == null ? "" : `:${text(item.lineno)}`}`;
    case "screenshot":
      return `screenshot ${target}${typeof item.pageno === "number" ? ` p.${item.pageno + 1}` : ""}`;
    default:
      return `${op.replaceAll("_", " ")} ${text(item.q ?? item.location ?? item.ticker ?? item.utc_offset ?? item.team ?? item.league)}`.trim();
  }
}

export function filePath(args: Record<string, unknown>) {
  return text(args.file_path ?? args.path ?? args.notebook_path ?? args.target_notebook);
}

export function callSubject(name: string, args: Record<string, unknown>, cwd: string) {
  if (name === "TaskStop" || name === "Await") return text(args.task_id);
  if (name === "wait" && args.cell_id != null) return `#${text(args.cell_id)}`;
  if (name === "lsp")
    return [text(args.action), pathLabel(args.file, cwd)].filter(Boolean).join(" ");
  if (name === "write_stdin")
    return [
      `#${text(args.session_id) || "…"}`,
      args.chars ? `← ${JSON.stringify(text(args.chars))}` : "wait",
    ].join(" ");
  if (name === "web.run" || name === "web_run")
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
    pathLabel(filePath(args), cwd)
  );
}

function shellTimeout(args: Record<string, unknown>, source?: string) {
  const ms = args.timeout_ms ?? args.timeoutMs;
  if (typeof ms === "number") return ms;
  if (typeof args.timeout === "number")
    return args.timeout * (source === "omp" || source === "pi" ? 1000 : 1);
}

export function shellCall(args: Record<string, unknown>, cwd: string, source?: string) {
  const notes = [
    pathLabel(args.workdir ?? args.working_directory, cwd),
    args.tty === true || args.pty === true ? "PTY" : "",
    args.async === true || args.run_in_background === true ? "background" : "",
    typeof args.yield_time_ms === "number" ? `yield ${args.yield_time_ms} ms` : "",
    typeof args.block_until_ms === "number" ? `wait ${args.block_until_ms} ms` : "",
  ].filter(Boolean);
  return { command: text(args.cmd ?? args.command), timeoutMs: shellTimeout(args, source), notes };
}

export function callNotes(args: Record<string, unknown>, cwd: string, source?: string) {
  const { timeoutMs, notes } = shellCall(args, cwd, source);
  if (timeoutMs !== undefined)
    notes.push(
      `timeout ${source === "omp" || source === "pi" ? `${timeoutMs / 1000}s` : `${timeoutMs} ms`}`,
    );
  return notes;
}

function backgroundJob(data: Record<string, unknown>) {
  return (
    text(data.backgroundTaskId) ||
    (record(data.async) && data.async.state === "running" ? text(data.async.jobId) : "") ||
    (data.kind === "background" || data.kind === "promoted" || data.running === true
      ? text(data.jobId)
      : "")
  );
}

export function shellDisplay(
  name: string,
  output: string,
  data: Record<string, unknown>,
  cwd: string,
) {
  const raw =
    typeof data.outputPrefix === "string" && output.startsWith(`Error: ${data.outputPrefix}`)
      ? output.slice(7)
      : output;
  const status = name === "exec_command" || name === "write_stdin" ? commandOutput(raw) : undefined;
  const sessionId = status?.sessionId;
  const jobId = backgroundJob(data) || undefined;
  const exitCode =
    status?.exitCode ?? (typeof data.exitCode === "number" ? data.exitCode : undefined);
  const job = record(data.job) ? data.job : undefined;
  const note =
    sessionId || jobId
      ? `${sessionId ? "Terminal" : "Job"} #${sessionId ?? jobId} running`
      : typeof job?.status === "string"
        ? [job.status, job.detail].filter(Boolean).join(", ")
        : data.signal
          ? `Signal ${text(data.signal)}`
          : exitCode !== undefined
            ? `Exit ${exitCode}`
            : "";
  const suffix = data.outputSuffix;
  const actions =
    exitCode === 0 && Array.isArray(data.actions)
      ? data.actions.map((a) => commandAction(a, cwd)).filter(Boolean)
      : [];
  return {
    outputPrefix: status && output.slice(0, output.length - status.output.length),
    output:
      status?.output ??
      (typeof suffix === "string" && suffix && output.endsWith(suffix)
        ? output.slice(0, -suffix.length)
        : output),
    sessionId,
    jobId,
    exitCode,
    note,
    actions,
  };
}

export interface FileChange {
  path: string;
  kind?: "add" | "delete" | "update";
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
  const path = filePath(args);
  if (typeof data.patch === "string") return [{ path, unified: data.patch }];
  if (Array.isArray(data.changes))
    return data.changes.flatMap((c): FileChange[] => {
      if (!record(c) || !record(c.kind) || typeof c.diff !== "string") return [];
      const target = {
        path: text(c.path),
        ...(typeof c.kind.move_path === "string" && { move: text(c.kind.move_path) }),
      };
      if (c.kind.type === "add")
        return [{ ...target, kind: "add", oldText: null, newText: c.diff }];
      if (c.kind.type === "delete")
        return [{ ...target, kind: "delete", oldText: c.diff, newText: "" }];
      return [{ ...target, kind: "update", unified: c.diff }];
    });
  if (Array.isArray(data.structuredPatch) && data.structuredPatch.length) {
    const hunks = data.structuredPatch.filter(
      (h) =>
        typeof h?.oldStart === "number" && typeof h.newStart === "number" && Array.isArray(h.lines),
    );
    return hunks.length ? [{ path, hunks }] : [];
  }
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
