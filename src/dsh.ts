import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isShell, record, type Settings } from "./settings.ts";
import type {
	Confirm,
	Json,
	ModelLookup,
	NativeTool,
	Result,
	Source,
	Update,
} from "./source.ts";
import { Stdio } from "./stdio.ts";

const patch = (name: string) =>
	fileURLToPath(new URL(`../src/${name}`, import.meta.url));
function start(
	cwd: string,
	shells: ("bash" | "pwsh")[],
	permissionMode: string | undefined,
	parent: NodeJS.ProcessEnv,
) {
	const args = ["acp", "--patch", patch("dsh.patch.yml")];
	for (const shell of shells)
		args.push("--patch", patch(`dsh-${shell}.patch.yml`));
	const prompts = new Map<string, Confirm>();
	const updates = new Map<string, Update>();
	const env = {
		...parent,
		...(permissionMode && { DSH_PERMISSION_MODE: permissionMode }),
	};
	const rpc = new Stdio("dsh", args, { cwd, env }, (message) => {
		if (!record(message.params)) return;
		if (
			message.method === "output" &&
			typeof message.params.text === "string"
		) {
			updates.get(String(message.params.token))?.({
				content: [{ type: "text", text: message.params.text }],
			});
			return;
		}
		if (message.method !== "approval") return;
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
	async function list(lookup?: ModelLookup): Promise<NativeTool[]> {
		const schemas = await rpc.request("tools/list", {});
		if (!Array.isArray(schemas)) throw new Error("Invalid DSH tool catalog");
		const model =
			lookup && schemas.some((t) => t.name === "read_image")
				? await lookup()
				: undefined;
		return schemas
			.filter(
				(t) =>
					t.name !== "read_image" || !lookup || model?.input.includes("image"),
			)
			.map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				outputSchema: tool.outputSchema,
				category: tool.category,
				async project(
					args: Record<string, unknown>,
					value: Json,
					signal: AbortSignal,
				) {
					const projection = await rpc.request(
						"tools/project",
						{ name: tool.name, arguments: args, value },
						signal,
					);
					if (!record(projection) || !Array.isArray(projection.content))
						throw new Error(`DSH returned no projection for ${tool.name}`);
					return { ...projection, structuredContent: value } as Result;
				},
				async call(args, signal, context) {
					const token = randomUUID();
					if (context?.confirm) prompts.set(token, context.confirm);
					if (context?.update) updates.set(token, context.update);
					try {
						const result = await rpc.request(
							"tools/call",
							{
								name: tool.name,
								arguments: args,
								token,
								display: context?.display,
								structured: context?.structured,
								...(tool.name === "read_image" && { model }),
								...(context?.update && { observe: true }),
								...(tool.name === "web_search" && {
									question: context?.userText?.(),
								}),
							},
							signal,
						);
						if (!record(result) || !Array.isArray(result.content))
							throw new Error(`DSH returned no result for ${tool.name}`);
						const { written, shared, ...value } = result;
						if (record(value.structuredContent)) {
							if (written) value.structuredContent.after = args.content;
							if (record(shared) && record(value.details))
								for (const [key, from] of Object.entries(shared))
									if (typeof from === "string")
										value.details[key] = value.structuredContent[from];
						}
						return value as unknown as Result;
					} finally {
						prompts.delete(token);
						updates.delete(token);
					}
				},
			}));
	}
	return { list, close: () => rpc.close() };
}
export function dsh(
	settings: Settings,
	permissionMode?: string,
	environment = () => process.env,
): Source {
	const sessions = new Map<string, ReturnType<typeof start>>();
	return {
		async tools(cwd, choices, model) {
			const shellChoices = choices.filter((c) => c.category === "shell");
			const shells = new Set(shellChoices.map((c) => c.name).filter(isShell));
			const preferred =
				!shells.size && shellChoices.some((c) => !c.name)
					? settings.shell
					: undefined;
			if (preferred) shells.add(preferred);
			const profiles = (["bash", "pwsh"] as const).filter((s) => shells.has(s));
			const key = profiles.join(" ");
			let session = sessions.get(key);
			if (!session) {
				session = start(cwd, profiles, permissionMode, environment());
				sessions.set(key, session);
			}
			const tools = await session
				.list(
					choices.some(
						(c) =>
							c.category === "edit" && (!c.name || c.name === "read_image"),
					)
						? model
						: undefined,
				)
				.catch(async (error) => {
					if (sessions.get(key) === session) {
						sessions.delete(key);
						await session.close();
					}
					throw error;
				});
			if (preferred && !tools.some((t) => t.name === preferred))
				throw new Error(`DSH offers no ${preferred} shell in this profile`);
			return tools.filter((tool) =>
				choices.some(({ category, name }) => {
					if (category !== tool.category) return false;
					if (name) return tool.name === name;
					return !isShell(tool.name) || !shells.size || shells.has(tool.name);
				}),
			);
		},
		async close() {
			await Promise.all([...sessions.values()].map((s) => s.close()));
			sessions.clear();
		},
	};
}
