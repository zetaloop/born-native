import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	McpClient,
	normalizeMcpInputSchema,
	StdioTransport,
	toMcpModelContent,
} from "@earendil-works/pi-mcp";
import { spawnSync } from "cross-spawn";
import {
	type Category,
	record,
	type Settings,
	type Shell,
	shellSelection,
} from "./settings.ts";
import type { Deliver, Json, NativeTool, Source } from "./source.ts";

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
	["TaskStop", "shell"],
	["Monitor", "shell"],
]);
const shells: Record<Shell, string> = {
	bash: "Bash",
	zsh: "Bash",
	pwsh: "PowerShell",
};

function shellEnvironment(
	shell: Shell | undefined,
	parent: NodeJS.ProcessEnv,
): Record<string, string> {
	if (!shell) return {};
	if (shell === "pwsh") return { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" };
	const env: Record<string, string> = {
		CLAUDE_CODE_USE_POWERSHELL_TOOL: "0",
		CLAUDE_CODE_SHELL: shell,
	};
	if (process.platform === "win32" && !parent.CLAUDE_CODE_GIT_BASH_PATH) {
		// Claude uses Git for Windows to enable the Bash tool even when it executes zsh.
		const git = spawnSync("git", ["var", "GIT_SHELL_PATH"], {
			encoding: "utf8",
			env: parent,
			windowsHide: true,
		});
		if (git.status === 0) env.CLAUDE_CODE_GIT_BASH_PATH = git.stdout.trim();
	}
	return env;
}
async function connect(
	cwd: string,
	shell: Shell | undefined,
	env: NodeJS.ProcessEnv,
	deliver: Deliver | undefined,
	owners: Map<string, NativeTool>,
) {
	const preload = new URL("../src/claude-render.mjs", import.meta.url).href;
	const option = `--preload=data:text/javascript,${encodeURIComponent(`await import(${JSON.stringify(preload)})`)}`;
	const transport = new StdioTransport({
		command: "claude",
		args: ["mcp", "serve"],
		cwd,
		inheritEnv: false,
		env: {
			...env,
			...shellEnvironment(shell, env),
			BUN_OPTIONS: [env.BUN_OPTIONS, option].filter(Boolean).join(" "),
		},
	});
	const client = new McpClient({
		name: "born-native",
		version: "0.1.0",
		requestTimeoutMs: 0,
	});
	let closed = false;
	let stop: NativeTool | undefined;
	client.onClose(() => {
		closed = true;
		for (const [id, t] of owners) if (t === stop) owners.delete(id);
	});
	client.onNotification("notifications/born-native/task", (params) => {
		if (!record(params) || typeof params.content !== "string") return;
		void Promise.resolve(
			deliver?.({
				kind: "task-notification",
				content: params.content,
				details: { taskId: params.taskId },
			}),
		).catch((error) => console.error("Claude notification:", error));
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
					disconnected: () => closed,
					name: tool.name,
					category,
					description: tool.description ?? tool.name,
					parameters: normalizeMcpInputSchema(tool.inputSchema),
					async call(args, signal, context) {
						const id = args.task_id ?? args.shell_id;
						const owner =
							tool.name === "TaskStop" && typeof id === "string"
								? owners.get(id)
								: undefined;
						if (owner && owner !== stop)
							return owner.call(args, signal, context);
						const result = await client.callTool(tool.name, args, {
							...(signal && { signal }),
							...(context?.update && {
								onProgress: ({ message }) => {
									if (message)
										context.update?.({
											content: [{ type: "text", text: message }],
										});
								},
							}),
						});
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
						const { content: raw, structuredContent, ...metadata } = result;
						const fields = result._meta?.["born-native/display"];
						if (
							stop &&
							record(fields) &&
							typeof fields.backgroundTaskId === "string"
						)
							owners.set(fields.backgroundTaskId, stop);
						if (
							tool.name === "TaskStop" &&
							!result.isError &&
							typeof id === "string"
						)
							owners.delete(id);
						return {
							content,
							details: isDeepStrictEqual(raw, content)
								? metadata
								: { ...metadata, content: raw },
							...(result.isError && { isError: true }),
							...(structuredContent !== undefined && {
								structuredContent: structuredContent as Json,
							}),
						};
					},
				},
			];
		});
		stop = tools.find((t) => t.name === "TaskStop");
		return { tools, disconnected: () => closed, close: () => client.close() };
	} catch (error) {
		await client.close();
		const diagnostic = transport.stderr
			.replace("born-native: Claude renderer ready", "")
			.trim();
		throw new Error(
			[error instanceof Error ? error.message : String(error), diagnostic]
				.filter(Boolean)
				.join("\n"),
			{ cause: error },
		);
	}
}

export function claude(
	settings: Settings,
	environment = () => process.env,
	deliver?: Deliver,
): Source {
	const connections = new Map<string, ReturnType<typeof connect>>();
	const owners = new Map<string, Map<string, NativeTool>>();
	async function connection(cwd: string, shell?: Shell) {
		const key = JSON.stringify([cwd, shell]);
		let promise = connections.get(key);
		if (
			promise &&
			(await promise).disconnected() &&
			connections.get(key) === promise
		)
			connections.delete(key);
		promise = connections.get(key);
		if (!promise) {
			const tasks = owners.get(cwd) ?? new Map<string, NativeTool>();
			owners.set(cwd, tasks);
			promise = connect(cwd, shell, environment(), deliver, tasks).catch(
				(error) => {
					if (connections.get(key) === promise) connections.delete(key);
					throw error;
				},
			);
			connections.set(key, promise);
		}
		return promise;
	}
	return {
		async tools(cwd, choices) {
			const result = new Map<string, NativeTool>();
			const selected = shellSelection(choices, settings.shell, shells);
			if (
				choices.some((c) => c.category !== "shell") ||
				!selected.requested.size
			)
				for (const t of (await connection(cwd)).tools) result.set(t.name, t);
			for (const [name, shell] of selected.requested) {
				for (const tool of (await connection(cwd, shell)).tools)
					if (
						tool.name === name ||
						(shell && (tool.name === "TaskStop" || tool.name === "Monitor"))
					)
						result.set(tool.name, tool);
			}
			return selected.select([...result.values()]);
		},
		async close() {
			await Promise.all(
				[...connections.values()].map(async (p) => (await p).close()),
			);
			connections.clear();
			owners.clear();
		},
	};
}
