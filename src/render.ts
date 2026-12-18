import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  formatSize,
  generateDiffString,
  getMarkdownTheme,
  keyText,
  renderDiff,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";

import {
  callNotes,
  callSubject,
  compactSummary,
  type FileChange,
  fileChanges,
  filePath,
  nativeDetails,
  pathLabel,
  shellCall,
  shellDisplay,
  text,
} from "./display.ts";
import { record } from "./json.ts";

type Builtin =
  | typeof createReadToolDefinition
  | typeof createEditToolDefinition
  | typeof createLsToolDefinition
  | typeof createWriteToolDefinition
  | typeof createFindToolDefinition
  | typeof createGrepToolDefinition
  | typeof createBashToolDefinition
  | typeof createPowerShellToolDefinition;

type RenderResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];

function builtIn(create: Builtin, cwd: string) {
  const { renderCall, renderResult } = create(cwd);
  // Pi's built-in renderers accept partial calls; the factory types describe complete tool inputs.
  return { renderCall, renderResult } as Required<
    Pick<ToolRenderers, "renderCall" | "renderResult">
  >;
}

function argumentsOf(args: unknown) {
  return record(args) ? args : {};
}

function outputText(result: RenderResult) {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => text(block.text))
    .join("\n")
    .trimEnd();
}

function displayOutput(result: RenderResult, transform: (output: string) => string): RenderResult {
  const [first, ...rest] = result.content;
  if (first?.type !== "text") return result;
  return {
    ...result,
    content: [{ type: "text", text: transform(first.text) }, ...rest],
  };
}

function preview(body: string, expanded: boolean, theme: Theme, format = (s: string) => s) {
  const lines = body.split("\n");
  if (expanded || lines.length <= 10) return format(body);
  const hint = `… (${lines.length - 10} more lines, ${keyText("app.tools.expand")} to expand)`;
  return `${format(lines.slice(0, 10).join("\n"))}\n${theme.fg("muted", hint)}`;
}

function diffLines(diff: string) {
  return diff
    .replace(/^--- [^\n]*\n\+\+\+ [^\n]*\n/, "")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map((line) => (/^[ +-]/.test(line) ? `${line[0]} ${line.slice(1)}` : line));
}

/** These fragments have no absolute line numbers. */
function replacement(before: string, after: string) {
  return generateDiffString(before, after).diff.replace(/^([ +-]) *\d+ /gm, "$1 ");
}

function diffStat(added: number, removed: number, theme: Theme) {
  return `${theme.fg("toolDiffAdded", `+${added}`)} ${theme.fg("toolDiffRemoved", `-${removed}`)}`;
}

function patchHunks(hunks: NonNullable<FileChange["hunks"]>, theme: Theme, expanded: boolean) {
  const lines: string[] = [];
  let added = 0,
    removed = 0;
  for (const hunk of hunks) {
    let before = hunk.oldStart,
      after = hunk.newStart;
    if (lines.length) lines.push("…");
    for (const raw of hunk.lines) {
      const line = text(raw);
      if (line.startsWith("-")) {
        lines.push(`-${before++} ${line.slice(1)}`);
        removed++;
      } else if (line.startsWith("+")) {
        lines.push(`+${after++} ${line.slice(1)}`);
        added++;
      } else if (line.startsWith(" ")) {
        lines.push(` ${after++} ${line.slice(1)}`);
        before++;
      } else lines.push(line);
    }
  }
  return lines.length
    ? [diffStat(added, removed, theme), preview(lines.join("\n"), expanded, theme, renderDiff)]
    : [];
}

function patchFiles(files: FileChange[], theme: Theme, cwd: string, expanded: boolean): string[] {
  return files.flatMap((file) => {
    if (file.hunks) return patchHunks(file.hunks, theme, expanded);
    const { kind } = file;
    const body = text(kind === "delete" ? file.oldText : file.newText);
    let lines: string[];
    if (file.unified !== undefined) lines = diffLines(text(file.unified));
    else if (kind === "add" || kind === "delete") {
      const prefix = kind === "delete" ? "-" : "+";
      lines = body
        ? body
            .replace(/\r?\n$/, "")
            .split(/\r?\n/)
            .map((line, i) => `${prefix}${i + 1} ${line}`)
        : [];
    } else lines = replacement(text(file.oldText), body).split("\n");
    const stat = diffStat(
      lines.filter((line) => line.startsWith("+")).length,
      lines.filter((line) => line.startsWith("-")).length,
      theme,
    );
    const path = pathLabel(file.path, cwd) + (file.move ? ` → ${pathLabel(file.move, cwd)}` : "");
    const mark = kind === "add" ? "A" : kind === "delete" ? "D" : "M";
    return [
      kind ? `${theme.fg("accent", `${mark} ${path}`)} ${stat}` : stat,
      ...(lines.length ? [preview(lines.join("\n"), expanded, theme, renderDiff)] : []),
    ];
  });
}

function title(name: string, subject: unknown, theme: Theme) {
  return [theme.fg("toolTitle", theme.bold(name)), theme.fg("accent", text(subject))]
    .filter(Boolean)
    .join(" ");
}

function renderers(name: string, cwd: string, source?: string): ToolRenderers | undefined {
  switch (name) {
    case "read": {
      const read = builtIn(createReadToolDefinition, cwd);
      return {
        ...read,
        renderResult(result, options, theme, ctx) {
          const data = nativeDetails(result);
          if (!ctx.isError && data.card === "read") {
            // The DSH read card displays the numbered window and its original continuation footer.
            result = displayOutput(result, (raw) =>
              raw.replace(
                /^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/,
                "$1",
              ),
            );
          }
          return read.renderResult(result, options, theme, ctx);
        },
      };
    }
    case "view_image":
    case "read_image":
    case "Read":
      return builtIn(createReadToolDefinition, cwd);
    case "write": {
      const write = builtIn(createWriteToolDefinition, cwd);
      return {
        ...write,
        renderResult(result, options, theme, ctx) {
          const delta = ctx.isError
            ? []
            : patchFiles(
                fileChanges(nativeDetails(result), argumentsOf(ctx.args)),
                theme,
                ctx.cwd,
                options.expanded,
              );
          return delta.length
            ? new Text(`\n${delta.join("\n")}`, 0, 0)
            : write.renderResult(result, options, theme, ctx);
        },
      };
    }
    case "Write": {
      const write = builtIn(createWriteToolDefinition, cwd);
      return {
        ...write,
        renderCall(raw, theme, ctx) {
          const args = argumentsOf(raw);
          return write.renderCall({ ...args, content: args.content ?? args.contents }, theme, ctx);
        },
        renderResult(result, options, theme, ctx) {
          if (options.expanded && !options.isPartial && !ctx.isError) {
            const data = nativeDetails(result);
            const lines = patchFiles(
              fileChanges(data, argumentsOf(ctx.args)),
              theme,
              ctx.cwd,
              true,
            );
            return new Text(`\n${[outputText(result), ...lines].filter(Boolean).join("\n")}`, 0, 0);
          }
          return write.renderResult(result, options, theme, ctx);
        },
      };
    }
    case "glob":
    case "Glob": {
      const find = builtIn(createFindToolDefinition, cwd);
      return {
        ...find,
        renderCall(raw, theme, ctx) {
          const args = argumentsOf(raw);
          return find.renderCall(
            {
              ...args,
              path: args.path ?? args.target_directory ?? ".",
              pattern: args.pattern ?? args.glob_pattern,
            },
            theme,
            ctx,
          );
        },
      };
    }
    case "grep":
    case "Grep": {
      const { renderCall, renderResult } = builtIn(createGrepToolDefinition, cwd);
      return {
        renderCall(raw, theme, ctx) {
          const args = argumentsOf(raw);
          return renderCall({ path: ".", ...args, glob: args.glob ?? args.include }, theme, ctx);
        },
        renderResult,
      };
    }
    case "exec_command":
    case "Shell":
    case "write_stdin":
    case "bash":
    case "Bash":
    case "zsh":
    case "pwsh":
    case "PowerShell": {
      const { renderCall, renderResult } = builtIn(
        name === "pwsh" || name === "PowerShell"
          ? createPowerShellToolDefinition
          : createBashToolDefinition,
        cwd,
      );
      return {
        renderCall(raw, theme, ctx) {
          const args = argumentsOf(raw);
          const { command, timeoutMs, notes } = shellCall(args, ctx.cwd, source);
          if (name === "write_stdin")
            return new Text(
              title(
                "terminal",
                args.session_id === undefined ? "" : `#${text(args.session_id)}`,
                theme,
              ) +
                theme.fg(
                  "muted",
                  typeof args.chars === "string" && args.chars
                    ? ` ← ${JSON.stringify(args.chars)}`
                    : "  wait",
                ) +
                (notes.length ? theme.fg("muted", ` (${notes.join(", ")})`) : ""),
              0,
              0,
            );
          const shellArgs = {
            command,
            timeout: timeoutMs === undefined ? undefined : timeoutMs / 1000,
          };
          if (ctx.expanded && typeof args.description === "string")
            notes.push(text(args.description));
          const call = renderCall(shellArgs, theme, {
            ...ctx,
            lastComponent: ctx.lastComponent instanceof Container ? undefined : ctx.lastComponent,
          });
          const note = notes.join(", ");
          if (!note) return call;
          const group = new Container();
          group.addChild(call);
          group.addChild(new Text(theme.fg("dim", note), 0, 0));
          return group;
        },
        renderResult(result, options, theme, ctx) {
          const details = nativeDetails(result);
          const lines = [];
          if (name === "write_stdin" && typeof details.command === "string")
            lines.push(theme.fg("toolTitle", `$ ${text(details.command)}`));
          const first = result.content[0];
          if (!options.isPartial && !options.expanded) {
            const shell = shellDisplay(
              name,
              first?.type === "text" ? first.text : "",
              details,
              ctx.cwd,
            );
            result = displayOutput(result, () => {
              if (shell.jobId) return `Running in background (${shell.jobId})`;
              if (details.card === "terminal") {
                const status = details.signal
                  ? `Signal ${text(details.signal)}`
                  : shell.exitCode
                    ? `Exited (${shell.exitCode})`
                    : "";
                return [shell.output, status].filter(Boolean).join("\n");
              }
              return shell.actions.length ? shell.actions.join("\n") : shell.output;
            });
            if (shell.sessionId) lines.push(theme.fg("accent", shell.note));
            else if (
              details.card !== "terminal" &&
              shell.exitCode !== undefined &&
              (shell.exitCode || name === "write_stdin")
            )
              lines.push(theme.fg(ctx.isError ? "error" : "muted", `Exited (${shell.exitCode})`));
          }
          if (!lines.length) return renderResult(result, options, theme, ctx);
          const group = new Container();
          group.addChild(new Text(lines.join("\n"), 0, 0));
          group.addChild(
            renderResult(result, options, theme, {
              ...ctx,
              lastComponent: undefined,
            }),
          );
          return group;
        },
      };
    }
    case "Edit":
    case "edit":
    case "apply_patch":
    case "StrReplace":
    case "EditNotebook":
    case "NotebookEdit":
      return {
        renderCall(raw, theme, ctx) {
          const args = argumentsOf(raw);
          const path = pathLabel(filePath(args), ctx.cwd);
          const label = [path, args.cell_id ?? args.cell_idx?.toString(), args.edit_mode]
            .filter(Boolean)
            .join(" ");
          let value = title(name, label, theme);
          if (name === "apply_patch" && (ctx.isPartial || ctx.isError)) {
            const input = text(args.input)
              .split(/\r?\n/)
              .filter((l) => l !== "*** Begin Patch" && l !== "*** End Patch");
            value += `\n${preview(diffLines(input.join("\n")).join("\n"), ctx.expanded, theme, renderDiff)}`;
          } else if (ctx.isPartial || ctx.isError) {
            const before = args.old_string;
            const after = args.new_string;
            if (typeof before === "string") {
              value += `\n${preview(replacement(text(before), text(after)), ctx.expanded, theme, renderDiff)}`;
            } else {
              const content = args.new_source;
              if (typeof content === "string")
                value += `\n${preview(text(content), ctx.expanded, theme)}`;
            }
          }
          return new Text(value, 0, 0);
        },
        renderResult(result, options, theme, ctx) {
          const args = argumentsOf(ctx.args);
          const data = nativeDetails(result);
          const lines = !ctx.isError
            ? patchFiles(fileChanges(data, args), theme, ctx.cwd, options.expanded)
            : [];
          if (!lines.length || options.expanded)
            lines.unshift(
              preview(outputText(result), options.expanded, theme, (s) =>
                theme.fg(ctx.isError ? "error" : "toolOutput", s),
              ),
            );
          return new Text(`\n${lines.join("\n")}`, 0, 0);
        },
      };
    case "web_search":
    case "web_run":
    case "WebSearch":
    case "web_fetch":
    case "WebFetch":
      return {
        renderCall(raw, theme, ctx) {
          const args = argumentsOf(raw);
          const subject = callSubject(name, args, ctx.cwd);
          const prompt =
            ctx.expanded && typeof args.prompt === "string" ? `\n${text(args.prompt)}` : "";
          return new Text(
            title(name === "web_run" ? "web.run" : name, subject, theme) + prompt,
            0,
            0,
          );
        },
        renderResult(result, options, theme, { isError }) {
          const output = preview(outputText(result), options.expanded, theme);
          return isError
            ? new Text(theme.fg("error", output), 0, 0)
            : new Markdown(output, 0, 0, getMarkdownTheme());
        },
      };
    case "TaskStop":
    case "Await":
    case "Delete":
    case "wait":
    case "lsp": {
      return {
        renderCall(raw, theme) {
          const args = argumentsOf(raw);
          const notes = callNotes(args, cwd, source);
          return new Text(
            title(name, callSubject(name, args, cwd), theme) +
              (notes.length ? theme.fg("muted", ` (${notes.join(", ")})`) : ""),
            0,
            0,
          );
        },
        renderResult: builtIn(createGrepToolDefinition, cwd).renderResult,
      };
    }
    case "job_list":
    case "job_output":
    case "job_kill": {
      const grep = builtIn(createGrepToolDefinition, cwd);
      return {
        renderCall(raw, theme) {
          const args = argumentsOf(raw);
          return new Text(
            title(name, args.job_id, theme) +
              (args.wait === true ? theme.fg("muted", "  wait") : ""),
            0,
            0,
          );
        },
        renderResult(result, options, theme, ctx) {
          const { job } = nativeDetails(result);
          if (!record(job)) return grep.renderResult(result, options, theme, ctx);
          const group = new Container();
          const label = text(job.label);
          if (label) group.addChild(new Text(theme.fg("muted", label), 0, 0));
          if (name === "job_output" && !options.expanded && typeof job.status === "string") {
            const state = [text(job.status), text(job.detail)].filter(Boolean).join(", ");
            const suffix = `\n[status: ${state}]`;
            result = displayOutput(result, (raw) =>
              raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw,
            );
            group.addChild(
              new Text(theme.fg(job.status === "failed" ? "error" : "accent", state), 0, 0),
            );
          }
          group.addChild(
            grep.renderResult(result, options, theme, {
              ...ctx,
              lastComponent: undefined,
            }),
          );
          return group;
        },
      };
    }
  }
}

export function toolRenderers(
  name: string,
  cwd: string,
  source?: string,
): ToolRenderers | undefined {
  if (source === "pi") {
    const factories = {
      read: createReadToolDefinition,
      write: createWriteToolDefinition,
      edit: createEditToolDefinition,
      ls: createLsToolDefinition,
      find: createFindToolDefinition,
      grep: createGrepToolDefinition,
      bash: createBashToolDefinition,
      powershell: createPowerShellToolDefinition,
    };
    if (Object.hasOwn(factories, name))
      return builtIn(factories[name as keyof typeof factories], cwd);
  }
  const base = renderers(name, cwd, source);
  const render = base?.renderResult;
  if (!render) return base;
  return {
    ...base,
    renderResult(result, options, theme, ctx) {
      const data = nativeDetails(result);
      const summary = compactSummary(name, data, argumentsOf(ctx.args), formatSize);
      if (!summary) return render(result, options, theme, ctx);
      if (ctx.isError || options.isPartial || options.expanded)
        return render(result, options, theme, {
          ...ctx,
          lastComponent: undefined,
        });
      const color =
        typeof data.statusCode === "number" && data.statusCode >= 400 ? "warning" : "muted";
      return new Text(`\n${theme.fg(color, summary)}`, 0, 0);
    },
  };
}
