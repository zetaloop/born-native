import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { record, type Settings } from "./settings.ts";
import type { Result, Source, Update } from "./source.ts";
import { Stdio } from "./stdio.ts";

export function pi(
	settings: Settings,
	environment = () => process.env,
): Source {
	const workers = new Map<string, Stdio>();
	const updates = new Map<string, Update>();
	return {
		async tools(cwd, choices, model) {
			let worker = workers.get(cwd);
			if (!worker) {
				worker = new Stdio(
					"node",
					[fileURLToPath(new URL("../src/pi-worker.mjs", import.meta.url))],
					{ cwd, env: environment() },
					(m) => {
						if (m.method === "update" && record(m.params))
							updates.get(String(m.params.token))?.(m.params.result as Result);
					},
				);
				workers.set(cwd, worker);
			}
			const rpc = worker;
			const specs = await rpc.request("tools/list", {});
			if (!Array.isArray(specs)) throw new Error("Invalid Pi tool catalog");
			const named = choices
				.filter((c) => c.category === "shell" && c.name)
				.map((c) => c.name);
			const shell = named.includes("bash") ? "bash" : settings.shell;
			return specs
				.filter(
					(t) =>
						t.category !== "shell" ||
						(named.length
							? named.includes(t.name)
							: t.name === (shell === "pwsh" ? "powershell" : "bash")),
				)
				.map((t) => ({
					...t,
					async call(args, signal, context) {
						const token = randomUUID();
						if (context?.update) updates.set(token, context.update);
						try {
							const result = await rpc.request(
								"tools/call",
								{
									name: t.name,
									args,
									shell,
									token,
									observe: !!context?.update,
									structured: context?.structured,
									...(t.name === "read" && model && { model: await model() }),
								},
								signal,
							);
							if (!record(result) || !Array.isArray(result.content))
								throw new Error(`Pi returned no result for ${t.name}`);
							return result as unknown as Result;
						} finally {
							updates.delete(token);
						}
					},
				}));
		},
		async close() {
			await Promise.all([...workers.values()].map((w) => w.close()));
			workers.clear();
		},
	};
}
