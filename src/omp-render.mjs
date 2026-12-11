import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { jsx } from "@oh-my-pi/pi-tui";
import { parseUnifiedDiff } from "@oh-my-pi/pi-tui/text/diff";

import { categories as claude } from "./claude.ts";
import { toolCategories as codex } from "./codex.ts";
import {
  callNotes,
  callSubject,
  commandAction,
  compactSummary,
  fileChanges,
  nativeDetails,
  pathLabel,
  shellDisplay,
  text,
} from "./display.ts";
import { categories as dsh } from "./dsh-tools.mjs";
import { categories as grok } from "./grok.ts";

const caption = (value, style = "muted") => jsx("text", { spans: [{ t: value, s: style }] });

const sessions = new Set();
let restore;

// OMP's transcript presenter API customizes compact rows; full cards take their hooks from spec.tool.
export async function renderHistory(session, builtins) {
  const { InteractiveMode } = await import("@oh-my-pi/pi-coding-agent/modes/interactive-mode");
  if (!sessions.size) {
    const tools = new Map();
    for (const [source, names] of [
      ["omp", builtins],
      [
        "pi",
        [
          ["ls", "grep"],
          ["powershell", "shell"],
          ["codemode", "codemode"],
        ],
      ],
      ["dsh", [...dsh, ["run_code", "codemode"]]],
      ["claude", claude],
      ["codex", Object.entries(codex)],
    ]) {
      for (const [nativeName, category] of names) {
        const name = nativeName.replaceAll(".", "_");
        tools.set(name, tools.has(name) ? undefined : { name, category, source });
      }
    }
    for (const [name, category] of grok)
      if (!tools.has(name)) tools.set(name, { name, category, source: "grok" });
    const ui = InteractiveMode.prototype;
    const original = ui.presentToolCall;
    function present(spec, options) {
      const tool = tools.get(spec.name);
      if (!spec.tool && tool && sessions.has(this.viewSession))
        spec = { ...spec, tool: toolRenderers(tool, spec.cwd) };
      return original.call(this, spec, options);
    }
    ui.presentToolCall = present;
    restore = () => {
      if (ui.presentToolCall === present) ui.presentToolCall = original;
    };
  }
  sessions.add(session);
  return () => {
    sessions.delete(session);
    if (!sessions.size) restore();
  };
}

export function toolRenderers({ name, category, source }, cwd) {
  return {
    renderCall(args = {}, options) {
      const subject = callSubject(name, args, cwd);
      const notes = category === "shell" ? callNotes(args, cwd, source) : [];
      if (options.expanded && args.description) notes.push(text(args.description));
      return jsx("text", {
        spans: [
          {
            t: name === "write_stdin" ? "Terminal" : name,
            s: "toolTitle strong",
          },
          ...(subject ? [{ t: ` ${subject}`, s: "accent" }] : []),
          ...(notes.length ? [{ t: ` (${notes.join(", ")})`, s: "muted" }] : []),
        ],
      });
    },
    renderResult(result, { expanded, isPartial }, _theme, args = {}) {
      const data = nativeDetails(result);
      const output = result.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trimEnd();
      const nodes = [];
      const summary = compactSummary(name, data, args);
      if (!result.isError && !isPartial && summary) nodes.push(caption(summary));
      if (category === "shell") {
        const shell = shellDisplay(name, output, data);
        if (name === "write_stdin" && data.command)
          nodes.push(jsx("code", { lang: "shell", text: text(data.command) }));
        if (shell.note && (!isPartial || data.job))
          nodes.push(caption(shell.note, result.isError ? "error" : "muted"));
        const actions =
          !expanded && shell.exitCode === 0 && Array.isArray(data.actions)
            ? data.actions.map((a) => commandAction(a, cwd)).filter(Boolean)
            : [];
        const body = expanded ? output : actions.length ? actions.join("\n") : shell.output;
        if (body)
          nodes.push(
            jsx("ansi", {
              text: body,
              follow: isPartial,
              preview: expanded ? undefined : { lines: 10 },
            }),
          );
        return nodes;
      }
      if (category === "edit" && !result.isError && !isPartial) {
        for (const file of fileChanges(data, args)) {
          const hunks =
            file.hunks ??
            (file.unified !== undefined
              ? parseUnifiedDiff(file.unified.replace(/\r?\n$/, ""))
              : structuredPatchHunks(file.oldText ?? "", file.newText));
          const added = hunks.reduce(
            (n, h) => n + h.lines.filter((l) => l.startsWith("+")).length,
            0,
          );
          const removed = hunks.reduce(
            (n, h) => n + h.lines.filter((l) => l.startsWith("-")).length,
            0,
          );
          nodes.push(
            caption(
              `${pathLabel(file.path, cwd)}${file.move ? ` → ${pathLabel(file.move, cwd)}` : ""}  +${added} −${removed}`,
            ),
          );
          if (expanded) nodes.push(jsx("diff", { path: file.path, hunks }));
        }
      }
      if (nodes.length && !expanded) return nodes;
      if (!output) return nodes;
      if (result.isError)
        return [...nodes, caption(text(expanded ? output : preview(output)), "error")];
      if (category === "search") {
        if (name === "web_run" && !expanded && data.resultCount > 1 && args.search_query)
          return caption(`${data.resultCount} results`);
        return [...nodes, jsx("md", { text: expanded ? output : preview(output) })];
      }
      const body =
        data.card === "read" && Array.isArray(data.lines)
          ? data.lines.map((l) => text(l.text)).join("\n")
          : text(output);
      return [
        ...nodes,
        jsx("code", {
          path: text(args.file_path ?? args.path),
          text: body,
          preview: expanded ? undefined : { lines: 10 },
          ...(data.card === "read" && { numbers: true, start: data.offset }),
        }),
      ];
    },
  };
}

function preview(value) {
  const lines = value.split("\n");
  return lines.length > 10 ? `${lines.slice(0, 10).join("\n")}\n…` : value;
}
