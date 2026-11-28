import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

export const name = "born-native";
export const inject = ["appReady", "appExit", "agents", "tools"];
const categories = new Map([
	["read", "edit"],
	["write", "edit"],
	["edit", "edit"],
	["glob", "grep"],
	["grep", "grep"],
	["bash", "shell"],
	["pwsh", "shell"],
	["zsh", "shell"],
	["job_list", "shell"],
	["job_output", "shell"],
	["job_kill", "shell"],
	["web_search", "search"],
	["web_fetch", "search"],
]);
const modelSelection = { provider: "born-native", model: "external" };

export function apply(ctx) {
	ctx.effect(() => {
		const lifetime = new AbortController();
		const running = new Map();
		let handle;
		let input;
		let queue = Promise.resolve();
		let current;
		let previousQuestion;
		let observed;
		ctx.on("session/event", (session, event) => {
			if (
				current &&
				session === handle.agent.session &&
				event.type === "job/registered" &&
				event.data.toolCall?.callId === observed?.callId
			)
				observed.jobId = event.data.jobId;
		});
		const decisions = new Map();
		ctx.on("approval/request", async (req, next) => {
			if (!current || req.agent !== handle?.agent) return next();
			const id = randomUUID();
			const pending = Promise.withResolvers();
			decisions.set(id, pending);
			const cancel = () => pending.resolve("cancelled");
			const signal = req.signal ?? lifetime.signal;
			signal.addEventListener("abort", cancel, { once: true });
			try {
				if (signal.aborted) return "cancelled";
				send({
					id,
					method: "approval",
					params: {
						token: current.token,
						reason: req.reason,
						command: current.arguments.command,
					},
				});
				return await pending.promise;
			} finally {
				decisions.delete(id);
				signal.removeEventListener("abort", cancel);
			}
		});
		function send(message) {
			process.stdout.write(`${JSON.stringify(message)}\n`);
		}
		async function request({ id, method, params }) {
			if (method === "cancel") {
				running.get(params.id)?.abort();
				return;
			}
			if (method === "decision") {
				decisions.get(params.id)?.resolve(params.outcome);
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
								return ctx.tools.schemas(agent, toolSet).flatMap((tool) => {
									const category = categories.get(tool.name);
									return category ? [{ ...tool, category }] : [];
								});
							if (method !== "tools/call" || !categories.has(params.name))
								throw new Error(`Unknown tool: ${params.name}`);
							agent.session.append("turn/start", { turn: id });
							current = params;
							const callId = `born-native-${id}`;
							if (params.observe && categories.get(params.name) === "shell")
								observed = { callId, total: 0 };
							if (
								params.name === "web_search" &&
								previousQuestion !== params.question
							) {
								agent.session.append(
									"user/message",
									{
										role: "user",
										id: randomUUID(),
										source: { kind: "user" },
										content: [{ type: "text", text: params.question ?? "" }],
									},
									{ surfaceOp: "append" },
								);
								previousQuestion = params.question;
							}
							const batch = await ctx.agents.withInitiator(agent, () =>
								ctx.tools.execute({
									agent,
									toolSet,
									signal,
									calls: [
										{
											type: "tool-call",
											id: callId,
											name: params.name,
											arguments: JSON.stringify(params.arguments),
										},
									],
								}),
							);
							const { result } = batch.results[0];
							const tool = ctx.tools.get(params.name, agent, toolSet);
							const view = tool?.presentResult?.(params.arguments, result);
							const value = result.value;
							let details = view ? { ...result.meta, ...view } : result.meta;
							if (
								view?.card === "read" &&
								Array.isArray(value?.lines) &&
								isDeepStrictEqual(details.lines, value.lines)
							) {
								details.numLines = value.lines.length;
								delete details.lines;
								const body = view.content?.[0];
								if (
									view.content?.length === 1 &&
									body.type === "text" &&
									result.content.length === 1 &&
									result.content[0].type === "text" &&
									result.content[0].text ===
										`<path>${view.path}</path>\n<type>file</type>\n<content>\n${body.text}\n</content>`
								)
									delete details.content;
							}
							if (
								view?.card === "terminal" &&
								!batch.additionalContexts.length &&
								result.content.length === 1 &&
								result.content[0].type === "text" &&
								details.output === result.content[0].text
							)
								delete details.output;
							if (value?.kind === "background" || value?.kind === "promoted")
								details = {
									...result.meta,
									kind: value.kind,
									jobId: value.jobId,
									timeoutMs: value.timeoutMs,
								};
							else if (value?.job)
								details = {
									...result.meta,
									job: value.job,
									outcome: value.outcome,
								};
							return {
								content: await Promise.all(
									[
										...result.content,
										...batch.additionalContexts.flatMap(
											(message) => message.content,
										),
									].map(async (block) => {
										if (block.type !== "image") return block;
										const image = await ctx.attachments.readImage(
											block.attachment,
											signal,
										);
										return {
											type: "image",
											data: Buffer.from(image.data).toString("base64"),
											mimeType: image.ref.mediaType,
										};
									}),
								),
								isError: result.isError,
								structuredContent: result.value,
								details,
							};
						} finally {
							if (current) {
								observed = undefined;
								current = undefined;
								agent.session.append("turn/end", {
									turn: id,
									reason: signal.aborted
										? { kind: "aborted", reason: { kind: "user" } }
										: { kind: "completed" },
								});
							}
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
				const jobs = ctx.get("jobs");
				jobs?.events.subscribe({ owner: handle.agent.id }, (event) => {
					if (
						!current ||
						event.type !== "output" ||
						event.id !== observed?.jobId ||
						event.total === observed.total
					)
						return;
					// The observer reads the retained ring; job_output has its own consuming cursor.
					observed.total = event.total;
					const { chunks } = jobs.readAt(event.id, 0, handle.agent.id);
					const out = chunks
						.filter((c) => c.channel === "stdout")
						.map((c) => c.text)
						.join("");
					const err = chunks
						.filter((c) => c.channel === "stderr")
						.map((c) => c.text)
						.join("");
					send({
						method: "output",
						params: {
							token: current.token,
							text:
								out +
								(err
									? `${out && !out.endsWith("\n") ? "\n" : ""}[stderr]\n${err}`
									: ""),
						},
					});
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
