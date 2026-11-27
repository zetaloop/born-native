import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

export const name = "born-native";
export const inject = ["appReady", "appExit", "agents", "tools", "web"];
const names = new Set([
	"web_search",
	"web_fetch",
	"bash",
	"pwsh",
	"job_output",
	"job_kill",
]);
const modelSelection = { provider: "born-native", model: "external" };

export function apply(ctx) {
	ctx.effect(() => {
		const lifetime = new AbortController();
		const running = new Map();
		let handle;
		let input;
		let queue = Promise.resolve();
		function send(message) {
			process.stdout.write(`${JSON.stringify(message)}\n`);
		}
		async function request({ id, method, params }) {
			if (method === "cancel") {
				running.get(params.id)?.abort();
				return;
			}
			const ctl = new AbortController();
			running.set(id, ctl);
			try {
				const { agent } = handle;
				const work = queue.then(() =>
					agent.runMaintenance(async (maintenance) => {
						const signal = AbortSignal.any([
							ctl.signal,
							maintenance,
							lifetime.signal,
						]);
						signal.throwIfAborted();
						const toolSet = await ctx.tools.resolve({
							agent,
							modelSelection,
							signal,
						});
						try {
							if (method === "tools/list")
								return ctx.tools
									.schemas(agent, toolSet)
									.filter((tool) => names.has(tool.name));
							if (method !== "tools/call" || !names.has(params.name))
								throw new Error(`Unknown tool: ${params.name}`);
							const batch = await ctx.agents.withInitiator(agent, () =>
								ctx.tools.execute({
									agent,
									toolSet,
									signal,
									calls: [
										{
											type: "tool-call",
											id: `born-native-${id}`,
											name: params.name,
											arguments: JSON.stringify(params.arguments),
										},
									],
								}),
							);
							const { result } = batch.results[0];
							return {
								content: result.content,
								isError: result.isError,
								structuredContent: result.value,
								details: result.meta,
							};
						} finally {
							toolSet.dispose();
						}
					}),
				);
				queue = work.catch(() => {});
				send({ id, result: await work });
			} catch (error) {
				send({
					id,
					error: {
						message: error instanceof Error ? error.message : String(error),
					},
				});
			} finally {
				running.delete(id);
			}
		}
		const stop = ctx.appReady.onReady(() => {
			void (async () => {
				if (ctx.get("sessionPersistence"))
					throw new Error("The DSH tool session requires in-memory storage");
				handle = await ctx.agents.create({
					sessionId: `born-native-${randomUUID()}`,
					meta: { cwd: process.cwd() },
				});
				input = createInterface({ input: process.stdin });
				for await (const line of input) void request(JSON.parse(line));
				lifetime.abort();
				await queue;
				ctx.appExit(0);
			})().catch((error) => {
				process.stderr.write(`${error}\n`);
				ctx.appExit(1);
			});
		});
		return async () => {
			stop();
			lifetime.abort();
			input?.close();
			await handle?.dispose();
		};
	}, "born-native tools");
}
