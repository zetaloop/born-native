import { randomUUID } from "node:crypto";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { record, type Settings } from "./settings.ts";
import { shellPath } from "./shell.ts";
import type { Confirm, NativeTool, Result, Source } from "./source.ts";
import { Stdio } from "./stdio.ts";

const categories = new Map<string, "search" | "shell">([
	["web_search", "search"],
	["web_fetch", "search"],
	["bash", "shell"],
	["pwsh", "shell"],
	["job_output", "shell"],
	["job_kill", "shell"],
]);
const patch = (name: string) => fileURLToPath(new URL(name, import.meta.url));
function isShell(name: string | undefined): name is "bash" | "pwsh" {
	return name === "bash" || name === "pwsh";
}
function start(cwd: string, shells: ("bash" | "pwsh")[]) {
	const args = ["acp", "--patch", patch("dsh.patch.yml")];
	for (const shell of shells)
		args.push("--patch", patch(`dsh-${shell}.patch.yml`));
	const env = shells.length
		? {
				...process.env,
				PATH: [
					...shells.map((shell) => dirname(shellPath(shell))),
					process.env.PATH,
				].join(delimiter),
			}
		: process.env;
	const prompts = new Map<string, Confirm>();
	const rpc = new Stdio("dsh", args, { cwd, env }, (message) => {
		if (message.method !== "approval" || !record(message.params)) return;
		const { token, reason, command } = message.params;
		const confirm = prompts.get(String(token));
		const answer = confirm
			? confirm(
					"DeepSeek Harness approval",
					[reason, command].filter(Boolean).join("\n"),
				).then(
					(ok) => (ok ? "allowed-once" : "rejected"),
					() => "cancelled",
				)
			: Promise.resolve("unavailable");
		void answer
			.then((outcome) => {
				if (prompts.has(String(token)) || !confirm)
					rpc.send({ method: "decision", params: { id: message.id, outcome } });
			})
			.catch(() => {});
	});
	async function list(): Promise<NativeTool[]> {
		const schemas = await rpc.request("tools/list", {});
		if (!Array.isArray(schemas)) throw new Error("Invalid DSH tool catalog");
		return schemas.flatMap((tool) => {
			const category = categories.get(tool.name);
			if (!category) return [];
			return [
				{
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
					category,
					async call(args, signal, context) {
						const token = randomUUID();
						if (context?.confirm) prompts.set(token, context.confirm);
						try {
							const result = await rpc.request(
								"tools/call",
								{
									name: tool.name,
									arguments: args,
									token,
									...(tool.name === "web_search" && {
										question: context?.userText?.(),
									}),
								},
								signal,
							);
							if (!record(result) || !Array.isArray(result.content))
								throw new Error(`DSH returned no result for ${tool.name}`);
							return result as unknown as Result;
						} finally {
							prompts.delete(token);
						}
					},
				},
			];
		});
	}
	return { list, close: () => rpc.close() };
}
export function dsh(settings: Settings): Source {
	const sessions = new Map<string, ReturnType<typeof start>>();
	return {
		async tools(cwd, choices) {
			const requested = choices
				.filter((c) => c.category === "shell")
				.map((c) => c.name ?? settings.shell);
			if (requested.includes("zsh"))
				throw new Error(
					"DSH offers bash and pwsh; select dsh/bash or dsh/pwsh for this provider",
				);
			const shells = [...new Set(requested.filter(isShell))].sort();
			const key = shells.join(" ");
			let session = sessions.get(key);
			if (!session) {
				session = start(cwd, shells);
				sessions.set(key, session);
			}
			try {
				const tools = await session.list();
				return tools.filter((tool) =>
					choices.some(({ category, name }) => {
						if (category !== tool.category) return false;
						if (name) return tool.name === name;
						return (
							!isShell(tool.name) ||
							!settings.shell ||
							tool.name === settings.shell
						);
					}),
				);
			} catch (error) {
				sessions.delete(key);
				await session.close();
				throw error;
			}
		},
		async close() {
			await Promise.all([...sessions.values()].map((s) => s.close()));
			sessions.clear();
		},
	};
}
