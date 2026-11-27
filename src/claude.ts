import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import {
	McpClient,
	normalizeMcpInputSchema,
	StdioTransport,
	toMcpModelContent,
} from "@earendil-works/pi-mcp";
import spawn from "cross-spawn";
import type { Category, Settings, Shell } from "./settings.ts";
import type { Json, NativeTool, Source } from "./source.ts";

const categories = new Map<string, Category>([
	["Read", "edit"],
	["Write", "edit"],
	["Edit", "edit"],
	["NotebookEdit", "edit"],
	["Glob", "grep"],
	["Grep", "grep"],
	["WebSearch", "search"],
	["WebFetch", "search"],
	["Bash", "shell"],
	["PowerShell", "shell"],
]);
const shells: Record<Shell, string> = {
	bash: "Bash",
	zsh: "Bash",
	pwsh: "PowerShell",
};
const namedShells: Record<string, Shell> = { Bash: "bash", PowerShell: "pwsh" };

function executable(name: string) {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const path = join(dir, process.platform === "win32" ? `${name}.exe` : name);
		try {
			accessSync(path, constants.X_OK);
			return path;
		} catch (error) {
			if (
				(error as NodeJS.ErrnoException).code !== "ENOENT" &&
				(error as NodeJS.ErrnoException).code !== "ENOTDIR"
			)
				throw error;
		}
	}
	throw new Error(`${name} is not on PATH`);
}
function shellEnvironment(shell: Shell | undefined): Record<string, string> {
	if (!shell) return {};
	if (shell === "pwsh") return { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" };
	const env: Record<string, string> = { CLAUDE_CODE_USE_POWERSHELL_TOOL: "0" };
	if (process.platform === "win32") {
		let bash = process.env.CLAUDE_CODE_GIT_BASH_PATH;
		if (!bash) {
			const git = spawn.sync("git", ["var", "GIT_SHELL_PATH"], {
				encoding: "utf8",
				windowsHide: true,
			});
			if (git.error || git.status !== 0)
				throw git.error ?? new Error(git.stderr);
			bash = resolve(dirname(git.stdout.trim()), "../../bin/bash.exe");
		}
		accessSync(bash, constants.X_OK);
		env.CLAUDE_CODE_GIT_BASH_PATH = bash;
	}
	env.CLAUDE_CODE_SHELL =
		shell === "bash" && env.CLAUDE_CODE_GIT_BASH_PATH
			? env.CLAUDE_CODE_GIT_BASH_PATH
			: executable(shell);
	return env;
}
async function connect(cwd: string, shell: Shell | undefined) {
	const preload = new URL("./claude-render.mjs", import.meta.url).href;
	const option = `--preload=data:text/javascript,${encodeURIComponent(`await import(${JSON.stringify(preload)})`)}`;
	const transport = new StdioTransport({
		command: "claude",
		args: ["mcp", "serve"],
		cwd,
		env: {
			...shellEnvironment(shell),
			BUN_OPTIONS: [process.env.BUN_OPTIONS, option].filter(Boolean).join(" "),
		},
	});
	const client = new McpClient({
		name: "born-native",
		version: "0.1.0",
		requestTimeoutMs: 0,
	});
	try {
		await client.connect(transport);
		const listed = await client.listTools();
		if (!transport.stderr.includes("born-native: Claude renderer ready"))
			throw new Error("Claude Code did not load its model-facing MCP renderer");
		const tools: NativeTool[] = listed.flatMap((tool) => {
			const category = categories.get(tool.name);
			if (!category) return [];
			return [
				{
					name: tool.name,
					category,
					description: tool.description ?? tool.name,
					parameters: normalizeMcpInputSchema(tool.inputSchema),
					async call(args, signal) {
						const result = await client.callTool(
							tool.name,
							args,
							signal ? { signal } : {},
						);
						const content = await toMcpModelContent("claude", result, {
							async saveOutput(data, extension) {
								const path = join(
									tmpdir(),
									`claude-${randomUUID()}${extension}`,
								);
								await writeFile(path, data, { flag: "wx", mode: 0o600 });
								return path;
							},
						});
						return {
							content,
							details: result,
							...(result.isError && { isError: true }),
							...(result.structuredContent !== undefined && {
								structuredContent: result.structuredContent as Json,
							}),
						};
					},
				},
			];
		});
		return { tools, close: () => client.close() };
	} catch (error) {
		await client.close();
		throw new Error(transport.stderr.trim() || String(error), { cause: error });
	}
}

export function claude(settings: Settings): Source {
	const connections = new Map<Shell | undefined, ReturnType<typeof connect>>();
	function connection(cwd: string, shell?: Shell) {
		let promise = connections.get(shell);
		if (!promise) {
			promise = connect(cwd, shell).catch((error) => {
				connections.delete(shell);
				throw error;
			});
			connections.set(shell, promise);
		}
		return promise;
	}
	return {
		async tools(cwd, choices) {
			const result = new Map<string, NativeTool>();
			// A named selection takes precedence over the source's default shell selection.
			for (const choice of [...choices].sort(
				(a, b) => Number(!!a.name) - Number(!!b.name),
			)) {
				const shell =
					choice.category === "shell"
						? choice.name
							? namedShells[choice.name]
							: settings.shell
						: undefined;
				const name = choice.name ?? (shell ? shells[shell] : undefined);
				for (const tool of (await connection(cwd, shell)).tools)
					if (
						tool.category === choice.category &&
						(!name || tool.name === name)
					)
						result.set(tool.name, tool);
			}
			return [...result.values()];
		},
		async close() {
			await Promise.all(
				[...connections.values()].map(async (p) => (await p).close()),
			);
			connections.clear();
		},
	};
}
