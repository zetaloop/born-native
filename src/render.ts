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

import { commandOutput } from "./codex-output.ts";
import {
  backgroundJob,
  callSubject,
  commandAction,
  compactSummary,
  fileChanges,
  nativeDetails,
  pathLabel,
  shellDisplay,
  text,
  webOperation,
} from "./display.ts";
import { record } from "./settings.ts";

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

function patchHunks(hunks: unknown[], theme: Theme, expanded: boolean) {
  const lines: string[] = [];
  let added = 0,
    removed = 0;
  for (const hunk of hunks) {
    if (
      !record(hunk) ||
      !Array.isArray(hunk.lines) ||
      typeof hunk.oldStart !== "number" ||
      typeof hunk.newStart !== "number"
    )
      continue;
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

function patchFiles(details: unknown, theme: Theme, cwd: string, expanded: boolean): string[] {
  if (!record(details)) return [];
  if (Array.isArray(details.structuredPatch))
    return patchHunks(details.structuredPatch, theme, expanded);
  if (
    (typeof details.oldText === "string" || details.oldText === null) &&
    typeof details.newText === "string"
  )
    return [
      preview(
        replacement(text(details.oldText), text(details.newText)),
        expanded,
        theme,
        renderDiff,
      ),
    ];
  if (Array.isArray(details.changes)) {
    return details.changes.flatMap((change: unknown) => {
      if (!record(change) || !record(change.kind) || typeof change.diff !== "string") return [];
      const { type } = change.kind;
      let path = pathLabel(change.path, cwd);
      if (typeof change.kind.move_path === "string")
        path += ` → ${pathLabel(change.kind.move_path, cwd)}`;
      const mark = type === "add" ? "A" : type === "delete" ? "D" : "M";
      const body = text(change.diff);
      const lines =
        type === "update"
          ? diffLines(body)
          : body
              .replace(/\r?\n$/, "")
              .split(/\r?\n/)
              .map((line, index) => `${type === "delete" ? "-" : "+"}${index + 1} ${line}`);
      return [
        `${theme.fg("accent", `${mark} ${path}`)} ${diffStat(
          body ? lines.filter((line) => line.startsWith("+")).length : 0,
          body ? lines.filter((line) => line.startsWith("-")).length : 0,
          theme,
        )}`,
        ...(body ? [preview(lines.join("\n"), expanded, theme, renderDiff)] : []),
      ];
    });
  }
  if (!Array.isArray(details.diffs)) return [];
  return details.diffs.flatMap((hunk: unknown) => {
    if (!record(hunk) || typeof hunk.newText !== "string") return [];
    if (hunk.oldText === null) return [];
    const diff = replacement(text(hunk.oldText), text(hunk.newText));
    const lines = diff.split("\n");
    return [
      diffStat(
        lines.filter((l) => l.startsWith("+")).length,
        lines.filter((l) => l.startsWith("-")).length,
        theme,
      ),
      preview(diff, expanded, theme, renderDiff),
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
            : patchFiles(result.details, theme, ctx.cwd, options.expanded);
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
              data.operation === "create" ? fileChanges(data, argumentsOf(ctx.args))[0] : data,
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
          const yieldTime =
            typeof args.yield_time_ms === "number"
              ? `yield ${args.yield_time_ms} ms`
              : typeof args.block_until_ms === "number"
                ? `wait ${args.block_until_ms} ms`
                : "";
          if (name === "write_stdin")
            return new Text(
              title("terminal", args.session_id === undefined ? "" : `#${args.session_id}`, theme) +
                theme.fg(
                  "muted",
                  typeof args.chars === "string" && args.chars
                    ? ` ← ${JSON.stringify(args.chars)}`
                    : "  wait",
                ) +
                (yieldTime ? theme.fg("muted", ` (${yieldTime})`) : ""),
              0,
              0,
            );
          const timeout = args.timeout_ms ?? args.timeoutMs ?? args.timeout;
          const shellArgs = {
            command: args.cmd ?? args.command,
            timeout:
              typeof timeout === "number"
                ? source === "omp"
                  ? timeout
                  : timeout / 1000
                : undefined,
          };
          const notes = [pathLabel(args.workdir ?? args.working_directory, ctx.cwd)];
          if (args.async === true || args.run_in_background === true) notes.push("background");
          if (args.pty === true) notes.push("PTY");
          if (ctx.expanded && typeof args.description === "string")
            notes.push(text(args.description));
          if (name === "exec_command" && args.tty === true) notes.push("PTY");
          if (yieldTime) notes.push(yieldTime);
          const call = renderCall(shellArgs, theme, {
            ...ctx,
            lastComponent: ctx.lastComponent instanceof Container ? undefined : ctx.lastComponent,
          });
          const note = notes.filter(Boolean).join(", ");
          if (!note) return call;
          const group = new Container();
          group.addChild(call);
          group.addChild(new Text(theme.fg("dim", note), 0, 0));
          return group;
        },
        renderResult(result, options, theme, ctx) {
          if (name !== "exec_command" && name !== "write_stdin") {
            const data = nativeDetails(result);
            if (!options.expanded && !options.isPartial) {
              const job = backgroundJob(data);
              if (job) result = displayOutput(result, () => `Running in background (${job})`);
              else if (data.card === "terminal") {
                const status = data.signal
                  ? `Signal ${text(data.signal)}`
                  : typeof data.exitCode === "number" && data.exitCode !== 0
                    ? `Exited (${data.exitCode})`
                    : "";
                result = displayOutput(result, (raw) =>
                  [shellDisplay(name, raw, data).output, status].filter(Boolean).join("\n"),
                );
              }
            }
            return renderResult(result, options, theme, ctx);
          }
          const details = argumentsOf(result.details);
          const lines = [];
          if (name === "write_stdin" && typeof details.command === "string")
            lines.push(theme.fg("toolTitle", `$ ${text(details.command)}`));
          const first = result.content[0];
          const status =
            !options.isPartial && first?.type === "text" ? commandOutput(first.text) : undefined;
          if (status && !options.expanded) {
            let body = status.output;
            if (status.exitCode === 0 && Array.isArray(details.actions)) {
              const actions = details.actions.map((a) => commandAction(a, ctx.cwd)).filter(Boolean);
              if (actions.length) body = actions.join("\n");
            }
            result = displayOutput(result, () => body);
            if (status.sessionId)
              lines.push(theme.fg("accent", `Terminal #${status.sessionId} running`));
            else if (status.exitCode || name === "write_stdin")
              lines.push(theme.fg(ctx.isError ? "error" : "muted", `Exited (${status.exitCode})`));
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
          const path = pathLabel(
            args.file_path ?? args.notebook_path ?? args.target_notebook ?? args.path,
            ctx.cwd,
          );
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
            ? patchFiles(
                name === "NotebookEdit" ? fileChanges(data, args)[0] : data,
                theme,
                ctx.cwd,
                options.expanded,
              )
            : [];
          if (
            name === "Edit" &&
            !lines.length &&
            !ctx.isError &&
            !options.isPartial &&
            typeof args.old_string === "string"
          )
            lines.push(
              preview(
                replacement(text(args.old_string), text(args.new_string)),
                options.expanded,
                theme,
                renderDiff,
              ),
              outputText(result),
            );
          else if (!lines.length || options.expanded)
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
          if (name === "web_run") {
            const operations = Object.entries(args).flatMap(([op, items]) =>
              Array.isArray(items)
                ? items.filter(record).map((item) => webOperation(op, item))
                : [],
            );
            return new Text(title("web.run", operations.join(", "), theme), 0, 0);
          }
          const subject =
            args.url ?? args.query ?? (Array.isArray(args.queries) ? args.queries.join(", ") : "");
          const prompt =
            ctx.expanded && typeof args.prompt === "string" ? `\n${text(args.prompt)}` : "";
          return new Text(title(name, subject, theme) + prompt, 0, 0);
        },
        renderResult(result, options, theme, ctx) {
          if (
            name === "web_run" &&
            !options.expanded &&
            !ctx.isError &&
            record(result.details) &&
            typeof result.details.resultCount === "number" &&
            record(ctx.args) &&
            (ctx.args.search_query || ctx.args.image_query || ctx.args.literature_search_query)
          ) {
            const count = result.details.resultCount;
            if (count > 1) return new Text(theme.fg("muted", `${count} results`), 0, 0);
          }
          const output = preview(outputText(result), options.expanded, theme);
          return ctx.isError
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
          const wait =
            typeof args.block_until_ms === "number" ? ` (wait ${args.block_until_ms} ms)` : "";
          return new Text(
            title(name, callSubject(name, args, cwd), theme) + theme.fg("muted", wait),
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
