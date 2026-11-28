import { isAbsolute, relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	createBashToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	generateDiffString,
	getMarkdownTheme,
	keyText,
	renderDiff,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { record } from "./settings.ts";

function text(value: unknown): string {
	return typeof value === "string" ? stripVTControlCharacters(value) : "";
}

function pathLabel(value: unknown, cwd: string) {
	const path = text(value);
	if (!isAbsolute(path)) return path;
	const local = relative(cwd, path);
	return local && local !== ".." && !local.startsWith(`..${sep}`)
		? local
		: path;
}

type Builtin =
	| typeof createReadToolDefinition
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

function displayOutput(
	result: RenderResult,
	transform: (output: string) => string,
): RenderResult {
	const [first, ...rest] = result.content;
	if (first?.type !== "text") return result;
	return {
		...result,
		content: [{ type: "text", text: transform(first.text) }, ...rest],
	};
}

function preview(
	body: string,
	expanded: boolean,
	theme: Theme,
	format = (s: string) => s,
) {
	const lines = body.split("\n");
	if (expanded || lines.length <= 10) return format(body);
	const hint = `… (${lines.length - 10} more lines, ${keyText("app.tools.expand")} to expand)`;
	return `${format(lines.slice(0, 10).join("\n"))}\n${theme.fg("muted", hint)}`;
}

function diffLines(diff: string) {
	return diff
		.replace(/\r?\n$/, "")
		.split(/\r?\n/)
		.map((line) =>
			/^[ +-]/.test(line) ? `${line[0]} ${line.slice(1)}` : line,
		);
}

/** These fragments have no absolute line numbers. */
function replacement(before: string, after: string) {
	return generateDiffString(before, after).diff.replace(
		/^([ +-]) *\d+ /gm,
		"$1 ",
	);
}

function patchFiles(
	details: unknown,
	theme: Theme,
	cwd: string,
	expanded: boolean,
	showPath: boolean,
): string[] {
	if (!record(details)) return [];
	if (Array.isArray(details.changes)) {
		return details.changes.flatMap((change: unknown) => {
			if (
				!record(change) ||
				!record(change.kind) ||
				typeof change.diff !== "string"
			)
				return [];
			const { type } = change.kind;
			const path = pathLabel(change.path, cwd);
			const mark = type === "add" ? "A" : type === "delete" ? "D" : "M";
			const body = text(change.diff);
			const lines =
				type === "update"
					? diffLines(body)
					: body
							.replace(/\r?\n$/, "")
							.split(/\r?\n/)
							.map(
								(line, index) =>
									`${type === "delete" ? "-" : "+"}${index + 1} ${line}`,
							);
			return [
				theme.fg("accent", `${mark} ${path}`),
				...(body
					? [preview(lines.join("\n"), expanded, theme, renderDiff)]
					: []),
			];
		});
	}
	if (!Array.isArray(details.diffs)) return [];
	return details.diffs.flatMap((hunk: unknown) => {
		if (!record(hunk) || typeof hunk.newText !== "string") return [];
		const diff = replacement(text(hunk.oldText), text(hunk.newText));
		return [
			...(showPath ? [theme.fg("accent", pathLabel(hunk.path, cwd))] : []),
			preview(diff, expanded, theme, renderDiff),
		];
	});
}

function codexOutput(raw: string) {
	if (!raw.startsWith("Chunk ID: ")) return raw;
	const marker = /\r?\n(?:Final output|Output):\r?\n/.exec(raw);
	if (!marker) return raw;
	const status = raw
		.slice(0, marker.index)
		.split(/\r?\n/)
		.find((line) => line.startsWith("Process "));
	return [raw.slice(marker.index + marker[0].length).trimEnd(), status]
		.filter(Boolean)
		.join("\n");
}

function title(name: string, subject: unknown, theme: Theme) {
	return [
		theme.fg("toolTitle", theme.bold(name)),
		theme.fg("accent", text(subject)),
	]
		.filter(Boolean)
		.join(" ");
}

export function toolRenderers(name: string, cwd: string): ToolRenderers {
	switch (name) {
		case "read": {
			const read = builtIn(createReadToolDefinition, cwd);
			return {
				...read,
				renderResult(result, options, theme, ctx) {
					if (
						!ctx.isError &&
						record(result.details) &&
						Array.isArray(result.details.lines)
					) {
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
								result.details,
								theme,
								ctx.cwd,
								options.expanded,
								false,
							);
					return delta.length
						? new Text(`\n${delta.join("\n")}`, 0, 0)
						: write.renderResult(result, options, theme, ctx);
				},
			};
		}
		case "Write":
			return builtIn(createWriteToolDefinition, cwd);
		case "glob":
		case "Glob":
			return builtIn(createFindToolDefinition, cwd);
		case "grep":
		case "Grep": {
			const { renderCall, renderResult } = builtIn(
				createGrepToolDefinition,
				cwd,
			);
			return {
				renderCall(raw, theme, ctx) {
					const args = argumentsOf(raw);
					return renderCall(
						{ ...args, glob: args.glob ?? args.include },
						theme,
						ctx,
					);
				},
				renderResult,
			};
		}
		case "exec_command":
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
					if (name === "write_stdin")
						return new Text(
							title(
								name,
								[args.session_id, args.chars && JSON.stringify(args.chars)]
									.filter((v) => v !== undefined && v !== "")
									.join(" "),
								theme,
							),
							0,
							0,
						);
					const timeoutMs = args.timeoutMs ?? args.timeout;
					const shellArgs = {
						command: args.cmd ?? args.command,
						timeout:
							typeof timeoutMs === "number" ? timeoutMs / 1000 : undefined,
					};
					if (!args.workdir) return renderCall(shellArgs, theme, ctx);
					const group = new Container();
					group.addChild(
						renderCall(shellArgs, theme, { ...ctx, lastComponent: undefined }),
					);
					group.addChild(
						new Text(theme.fg("dim", pathLabel(args.workdir, ctx.cwd)), 0, 0),
					);
					return group;
				},
				renderResult(result, options, theme, ctx) {
					if (
						(name === "exec_command" || name === "write_stdin") &&
						!options.expanded
					) {
						result = displayOutput(result, codexOutput);
					}
					return renderResult(result, options, theme, ctx);
				},
			};
		}
		case "Edit":
		case "edit":
		case "apply_patch":
		case "NotebookEdit":
		case "str_replace_editor":
			return {
				renderCall(raw, theme, ctx) {
					const args = argumentsOf(raw);
					const path = pathLabel(
						args.file_path ?? args.notebook_path ?? args.path,
						ctx.cwd,
					);
					const label = [args.command, path, args.cell_id, args.edit_mode]
						.filter(Boolean)
						.join(" ");
					let value = title(name, label, theme);
					if (name === "apply_patch" && (ctx.isPartial || ctx.isError)) {
						const input = text(args.input)
							.split(/\r?\n/)
							.filter((l) => l !== "*** Begin Patch" && l !== "*** End Patch");
						value += `\n${preview(diffLines(input.join("\n")).join("\n"), ctx.expanded, theme, renderDiff)}`;
					} else if (name !== "edit" || ctx.isPartial) {
						const before = args.old_string ?? args.old_str;
						const after = args.new_string ?? args.new_str;
						if (typeof before === "string") {
							value += `\n${preview(replacement(text(before), text(after)), ctx.expanded, theme, renderDiff)}`;
						} else {
							const content = args.new_source ?? args.file_text ?? args.new_str;
							if (typeof content === "string")
								value += `\n${preview(text(content), ctx.expanded, theme)}`;
						}
					}
					return new Text(value, 0, 0);
				},
				renderResult(result, options, theme, ctx) {
					const lines = !ctx.isError
						? patchFiles(
								result.details,
								theme,
								ctx.cwd,
								options.expanded,
								name === "apply_patch",
							)
						: [];
					if (
						!lines.length ||
						ctx.isError ||
						(name === "apply_patch" &&
							record(result.details) &&
							Array.isArray(result.details.diffs)) ||
						options.expanded
					)
						lines.unshift(
							preview(outputText(result), options.expanded, theme, (s) =>
								theme.fg(ctx.isError ? "error" : "toolOutput", s),
							),
						);
					return new Text(`\n${lines.join("\n")}`, 0, 0);
				},
			};
		case "web_search":
		case "WebSearch":
		case "web_fetch":
		case "WebFetch":
			return {
				renderCall(raw, theme, ctx) {
					const args = argumentsOf(raw);
					const subject =
						args.url ??
						args.query ??
						(Array.isArray(args.queries) ? args.queries.join(", ") : "");
					const prompt =
						ctx.expanded && typeof args.prompt === "string"
							? `\n${text(args.prompt)}`
							: "";
					return new Text(title(name, subject, theme) + prompt, 0, 0);
				},
				renderResult(result, options, theme, ctx) {
					const output = preview(outputText(result), options.expanded, theme);
					return ctx.isError
						? new Text(theme.fg("error", output), 0, 0)
						: new Markdown(output, 0, 0, getMarkdownTheme());
				},
			};
		case "job_list":
		case "job_output":
		case "job_kill":
			return {
				renderCall: (args, theme) =>
					new Text(title(name, argumentsOf(args).job_id, theme), 0, 0),
				renderResult: builtIn(createGrepToolDefinition, cwd).renderResult,
			};
		default:
			return {};
	}
}
