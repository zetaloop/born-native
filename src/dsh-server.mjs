import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { programBindings } from "./dsh-program.mjs";
import { programClient } from "./program-worker.mjs";

export const name = "born-native";
export const inject = ["appReady", "appExit", "agents", "tools", "llm"];
const categories = new Map([
	["read", "edit"],
	["read_image", "edit"],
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

function displayMeta(tool, args, result, display) {
	const { meta, value } = result;
	if (!display || result.isError) return meta;
	if (tool.name === "read" && Array.isArray(meta?.lines)) {
		const { lines, ...window } = meta;
		return {
			...window,
			card: "read",
			numLines: lines.length,
			...(display === "rows" && { lines }),
		};
	}
	if (meta?.shape === "matches" || meta?.shape === "paths") {
		const { files, paths, ...counts } = meta;
		return { ...(display === "rows" ? meta : counts), card: "search" };
	}
	if (tool.name === "web_search" && Array.isArray(meta?.sources))
		return {
			...(display === "rows"
				? meta
				: { sourceCount: meta.sources.length, truncated: meta.truncated }),
			card: "web",
		};
	if (tool.name === "web_fetch") return { ...meta, card: "web" };
	if (value?.job) return { ...meta, job: value.job, outcome: value.outcome };
	if (value?.kind === "background" || value?.kind === "promoted")
		return {
			...meta,
			kind: value.kind,
			jobId: value.jobId,
			timeoutMs: value.timeoutMs,
		};
	if (value?.kind === "foreground") {
		const view = tool.presentResult?.(args, result);
		if (view?.card === "terminal") {
			const raw = result.content[0]?.text;
			return {
				...meta,
				card: "terminal",
				exitCode: view.exitCode,
				signal: view.signal,
				...(raw !== view.output &&
					raw?.startsWith(view.output) && {
						outputSuffix: raw.slice(view.output.length),
					}),
			};
		}
	}
	return meta;
}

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
		ctx.llm.registerAdapter([modelSelection.provider], {
			providerInfo: (id) => ({ id, name: id }),
			providerRetryPolicy: () => undefined,
			resolveModel: (provider, id) => ({
				provider,
				id,
				name: current?.model?.id ?? id,
				inputModalities: current?.model?.input?.includes("image")
					? ["text", "image"]
					: ["text"],
			}),
		});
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
		const notices = new Map();
		ctx.on("agent/inbox/inserted", ({ agent, message }) => {
			if (
				agent !== handle?.agent ||
				message.source.kind !== "tool-jobs" ||
				lifetime.signal.aborted
			)
				return;
			const pending = Promise.withResolvers();
			notices.set(message.id, pending);
			send({
				method: "notice",
				id: message.id,
				params: { content: message.content.map((b) => b.text).join("\n") },
			});
		});
		lifetime.signal.addEventListener("abort", () => {
			for (const pending of notices.values()) pending.resolve();
			notices.clear();
		});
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
		const programs = programClient(send);
		async function request({ id, method, params }) {
			if (method === "notice/result") {
				const agent = handle.agent;
				const message = agent.inbox.nextStep.find((m) => m.id === id);
				if (
					params.accepted &&
					notices.has(id) &&
					message &&
					agent.inbox.remove(id)
				)
					agent.session.append("user/message", message, {
						surfaceOp: "append",
					});
				notices.get(id)?.resolve();
				notices.delete(id);
				return;
			}
			if (method === "nested/result") {
				programs.result({ id, params });
				return;
			}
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
						if (method === "tools/describe") {
							const executor = ctx.tools.selectExecutor(agent);
							const tools = params.tools.map((t) => ({
								...t,
								output: { schema: t.outputSchema ?? {} },
							}));
							const transport = executor.requirePtcTransport();
							const sdk = executor.sections
								.find((s) => s.name === "tools:sdk")
								.text(tools);
							return { [transport.name]: `${transport.description}\n\n${sdk}` };
						}
						const toolSet = params.tools
							? programBindings(ctx, agent, params, programs)
							: await ctx.tools.resolve({
									agent,
									modelSelection,
									signal,
								});
						try {
							const transport = params.program
								? ctx.tools.selectExecutor(agent).requirePtcTransport()
								: undefined;
							if (method === "tools/list")
								return (
									transport
										? [transport]
										: ctx.tools.definitions(agent, toolSet)
								).flatMap(({ name, description, parameters, output }) => {
									const category = transport
										? "codemode"
										: categories.get(name);
									return category
										? [
												{
													name,
													description,
													parameters,
													outputSchema: output.schema,
													category,
												},
											]
										: [];
								});
							if (
								!categories.has(params.name) &&
								transport?.name !== params.name
							)
								throw new Error(`Unknown tool: ${params.name}`);
							const tool =
								transport ?? ctx.tools.get(params.name, agent, toolSet);
							if (!tool) throw new Error(`Unavailable tool: ${params.name}`);
							if (method === "tools/project") {
								const { output } = tool;
								return {
									content: await contentBlocks(
										output.render(params.arguments, params.value),
										signal,
									),
									details: output.presentationMeta?.(
										params.arguments,
										params.value,
									),
								};
							}
							if (method !== "tools/call")
								throw new Error(`Unknown method: ${method}`);
							if (params.name === "job_output" && notices.size)
								await Promise.all(
									Array.from(notices.values(), (n) => n.promise),
								);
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
							const { value } = result;
							const meta = displayMeta(
								tool,
								params.arguments,
								result,
								params.display,
							);
							const details = meta && { ...meta };
							let structuredContent =
								params.structured === false ? undefined : value;
							const shared = {};
							if (structuredContent && details)
								for (const [key, field] of Object.entries(details)) {
									const from = key === "answer" ? "content" : key;
									if (
										((field && typeof field === "object") ||
											key === "answer") &&
										isDeepStrictEqual(field, structuredContent[from])
									) {
										shared[key] = from;
										delete details[key];
									}
								}
							const written =
								params.name === "write" &&
								typeof params.arguments.content === "string" &&
								structuredContent?.after === params.arguments.content;
							if (written) {
								const { after, ...rest } = structuredContent;
								structuredContent = rest;
							}
							return {
								content: await contentBlocks(
									[
										...result.content,
										...batch.additionalContexts.flatMap(
											(message) => message.content,
										),
									],
									signal,
								),
								isError:
									result.isError ||
									(categories.get(params.name) === "shell" &&
										value?.kind === "foreground" &&
										(value.timedOut === true ||
											value.aborted === true ||
											typeof value.signal === "string" ||
											(typeof value.exitCode === "number" &&
												value.exitCode !== 0))),
								structuredContent,
								details,
								...(!params.display && result.error && { error: result.error }),
								...(written && { written }),
								...(Object.keys(shared).length && { shared }),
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
		function contentBlocks(blocks, signal) {
			return Promise.all(
				blocks.map(async (block) => {
					if (block.type !== "image") return block;
					const image = await ctx
						.get("attachments")
						.readImage(block.attachment, signal);
					return {
						type: "image",
						data: Buffer.from(image.data).toString("base64"),
						mimeType: image.ref.mediaType,
					};
				}),
			);
		}
		const stop = ctx.appReady.onReady(() => {
			void (async () => {
				if (ctx.get("sessionPersistence"))
					throw new Error("The DSH tool session requires in-memory storage");
				handle = await ctx.agents.create({
					sessionId: `born-native-${randomUUID()}`,
					agentOptions: modelSelection,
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
				programs.close();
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
