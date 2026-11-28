import { randomUUID } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import spawn from "cross-spawn";
import { commandOutput } from "./codex-output.ts";
import { searchRoute } from "./codex-search.ts";
import { localEndpoint } from "./endpoint.ts";
import { record, type Settings } from "./settings.ts";
import type {
	Confirm,
	ConversationText,
	NativeTool,
	Result,
	Source,
	Update,
} from "./source.ts";
import { Stdio } from "./stdio.ts";

interface Invocation {
	id: string;
	item?: Record<string, unknown>;
	sent?: boolean;
	result?: Result;
	details?: {
		command?: string;
		actions?: unknown[];
		changes?: unknown[];
		resultCount?: number;
	};
	output: string;
	process?: { callId: string; command: string };
	sessionId?: string;
	failed?: boolean;
	history?: ConversationText[];
	update?: Update;
	confirm?: Confirm;
	done: PromiseWithResolvers<void>;
}

const toolCategories = {
	apply_patch: "edit",
	view_image: "edit",
	"web.run": "search",
	exec_command: "shell",
	write_stdin: "shell",
} as const;

async function start(
	cwd: string,
	settings: Settings,
	search: boolean,
	env: NodeJS.ProcessEnv,
) {
	const directory = await mkdtempDisposable(
		join(tmpdir(), "born-native-codex-"),
	);
	let active: Invocation | undefined;
	let rpc: Stdio | undefined;
	let threadId: string;
	let declarations: NativeTool[] = [];
	let queue: Promise<unknown> = Promise.resolve();
	const processes = new Map<string, NonNullable<Invocation["process"]>>();
	let closed = false;
	let route: Awaited<ReturnType<typeof searchRoute>> | undefined;
	const endpoint = await localEndpoint(async (path, body, headers, signal) => {
		const pathname = path.split("?")[0];
		if (
			pathname === "/v1/alpha/search" &&
			route &&
			active?.item?.namespace === "web"
		) {
			// The private thread also contains our tool-discovery and dispatch turns.
			// Only the consumer's messages belong in the search request.
			const users =
				active.history?.filter((m) => m.role === "user").length ?? 0;
			if (!users) body.input = null;
			else if (users === 1 && Array.isArray(body.input))
				body.input = body.input.slice(
					body.input.findLastIndex((m) => m.role === "user"),
				);
			return route.forward(path, body, headers, signal);
		}
		if (pathname !== "/v1/responses" || !active)
			throw new Error(`Unexpected Codex request: ${path}`);
		if (!declarations.length && Array.isArray(body.tools)) {
			declarations = body.tools
				.filter(record)
				.flatMap((spec) =>
					spec.type === "namespace" &&
					spec.name === "web" &&
					Array.isArray(spec.tools)
						? spec.tools
								.filter(record)
								.map((fn) => ({ ...fn, namespace: "web" }))
						: [spec],
				)
				.flatMap((spec: Record<string, unknown>) => {
					const qualified = spec.namespace
						? `${spec.namespace}.${spec.name}`
						: spec.name;
					if (
						typeof qualified !== "string" ||
						!Object.hasOwn(toolCategories, qualified) ||
						typeof spec.description !== "string"
					)
						return [];
					const name = qualified as keyof typeof toolCategories;
					const custom = spec.type === "custom";
					const grammar =
						record(spec.format) && typeof spec.format.definition === "string"
							? spec.format.definition
							: undefined;
					if ((custom && !grammar) || (!custom && !record(spec.parameters)))
						return [];
					return [
						{
							name,
							category: toolCategories[name],
							description: spec.description,
							parameters: custom
								? {
										type: "object",
										properties: { input: { type: "string" } },
										required: ["input"],
									}
								: (spec.parameters as object),
							...(grammar && { grammar }),
							call(args, signal, context) {
								const input =
									name === "exec_command" &&
									settings.shell &&
									args.shell === undefined
										? { ...args, shell: settings.shell }
										: args;
								return enqueue(
									custom
										? { type: "custom_tool_call", name, input: args.input }
										: {
												type: "function_call",
												name: spec.name,
												...(spec.namespace
													? { namespace: spec.namespace }
													: {}),
												arguments: JSON.stringify(input),
											},
									signal,
									context?.confirm,
									name === "web.run" ? context?.searchHistory?.() : undefined,
									context?.update,
								);
							},
						} satisfies NativeTool,
					];
				});
		}
		let item: Record<string, unknown> = {
			type: "message",
			role: "assistant",
			id: `msg_${randomUUID()}`,
			content: [{ type: "output_text", text: "Done" }],
		};
		if (active.item && !active.sent) {
			item = { ...active.item, call_id: active.id };
			active.sent = true;
		} else if (active.item) {
			const output = Array.isArray(body.input)
				? body.input.findLast(
						(v: unknown) =>
							record(v) &&
							v.call_id === active?.id &&
							(v.type === "function_call_output" ||
								v.type === "custom_tool_call_output"),
					)?.output
				: undefined;
			if (typeof output === "string")
				active.result = { content: [{ type: "text", text: output }] };
			else if (Array.isArray(output))
				active.result = {
					content: output.map((block) => {
						if (record(block)) {
							if (typeof block.text === "string")
								return { type: "text", text: block.text };
							if (
								block.type === "input_image" &&
								typeof block.image_url === "string"
							) {
								const prefix = /^data:(image\/[\w.+-]+);base64,/.exec(
									block.image_url,
								);
								if (prefix?.[1])
									return {
										type: "image",
										mimeType: prefix[1],
										data: block.image_url.slice(prefix[0].length),
									};
							}
						}
						throw new Error("Unexpected Codex tool content");
					}),
				};
			if (active.item.namespace === "web" || active.item.name === "view_image")
				active.failed = typeof output === "string";
			if (
				(active.item.name === "write_stdin" ||
					active.item.name === "exec_command") &&
				typeof output === "string"
			) {
				const status = commandOutput(output);
				active.failed =
					!status || (status.exitCode !== undefined && status.exitCode !== 0);
				if (status?.sessionId && active.process)
					processes.set(status.sessionId, active.process);
				else if (status?.exitCode !== undefined && active.sessionId)
					processes.delete(active.sessionId);
			}
		}
		const id = `resp_${randomUUID()}`;
		const events = [
			{ type: "response.created", response: { id } },
			{ type: "response.output_item.done", item },
			{
				type: "response.completed",
				response: {
					id,
					usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
				},
			},
		];
		return {
			type: "text/event-stream",
			body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
		};
	});
	async function turn(
		item?: Record<string, unknown>,
		signal?: AbortSignal,
		confirm?: Confirm,
		history?: ConversationText[],
		update?: Update,
	): Promise<Result> {
		signal?.throwIfAborted();
		if (!rpc || closed) throw new Error("Codex session is closed");
		const call: Invocation = {
			id: randomUUID(),
			output: "",
			done: Promise.withResolvers<void>(),
			failed: item?.name === "apply_patch",
			...(item && { item }),
			...(confirm && { confirm }),
			...(history && { history }),
			...(update && { update }),
		};
		if (
			(item?.name === "exec_command" || item?.name === "write_stdin") &&
			typeof item.arguments === "string"
		) {
			const args = JSON.parse(item.arguments);
			if (item.name === "exec_command")
				call.process = { callId: call.id, command: args.cmd };
			else {
				call.sessionId = String(args.session_id);
				const original = processes.get(call.sessionId);
				if (original) {
					call.process = original;
					call.details = { command: original.command };
					call.update?.({ content: [], details: call.details });
				}
			}
		}
		active = call;
		// The process can exit before the turn/start response arrives.
		void call.done.promise.catch(() => {});
		let turnId: unknown;
		const interrupt = () => {
			if (rpc && turnId)
				void rpc
					.request("turn/interrupt", { threadId, turnId })
					.catch(() => {});
		};
		try {
			if (history && history.length > 1)
				await rpc.request("thread/inject_items", {
					threadId,
					items: history.slice(0, -1).map((m) => ({
						type: "message",
						role: m.role,
						content: [
							{
								type: m.role === "user" ? "input_text" : "output_text",
								text: m.text,
							},
						],
					})),
				});
			const started = await rpc.request("turn/start", {
				threadId,
				input: [
					{
						type: "text",
						text:
							history?.at(-1)?.text ??
							(item ? `Call ${item.name}.` : "List available tools."),
					},
				],
			});
			if (record(started) && record(started.turn)) turnId = started.turn.id;
			signal?.addEventListener("abort", interrupt, { once: true });
			if (signal?.aborted) interrupt();
			await call.done.promise;
			signal?.throwIfAborted();
			if (item && !call.result)
				throw new Error(`Codex returned no tool result for ${item.name}`);
			return {
				...(call.result ?? { content: [] }),
				...(call.details && { details: call.details }),
				...(call.failed && { isError: true }),
			};
		} finally {
			signal?.removeEventListener("abort", interrupt);
			active = undefined;
		}
	}
	function enqueue(
		item: Record<string, unknown>,
		signal?: AbortSignal,
		confirm?: Confirm,
		history?: ConversationText[],
		update?: Update,
	) {
		const next = queue.then(() => turn(item, signal, confirm, history, update));
		queue = next.catch(() => {});
		return next;
	}
	async function respond(message: Record<string, unknown>) {
		const params = record(message.params) ? message.params : {};
		const item = record(params.item) ? params.item : {};
		if (message.method === "turn/completed" && record(params.turn)) {
			if (params.turn.status === "completed") active?.done.resolve();
			else
				active?.done.reject(
					new Error(
						record(params.turn.error)
							? String(params.turn.error.message)
							: `Codex turn ${params.turn.status}`,
					),
				);
		} else if (
			message.method === "item/commandExecution/outputDelta" &&
			active?.update &&
			params.threadId === threadId &&
			(params.itemId === active.id ||
				(active.process && params.itemId === active.process.callId)) &&
			typeof params.delta === "string"
		) {
			active.output += params.delta;
			active.update({
				content: [{ type: "text", text: active.output }],
				details: active.details,
			});
		} else if (
			message.method === "item/completed" &&
			item.type === "commandExecution" &&
			active &&
			item.id === active.id &&
			Array.isArray(item.commandActions) &&
			item.commandActions.length &&
			item.commandActions.every(
				(action) => record(action) && action.type !== "unknown",
			)
		) {
			active.details = { actions: item.commandActions };
		} else if (
			message.method === "item/completed" &&
			item.type === "webSearch" &&
			active &&
			item.id === active.id &&
			Array.isArray(item.results)
		) {
			active.details = { resultCount: item.results.length };
		} else if (
			message.method === "item/completed" &&
			item.type === "fileChange"
		) {
			if (active && item.id === active.id) {
				active.failed = item.status !== "completed";
				if (Array.isArray(item.changes))
					active.details = { changes: item.changes };
			}
		} else if (message.id !== undefined) {
			if (message.method === "item/permissions/requestApproval") {
				const ok = await active?.confirm?.(
					"Codex permissions",
					[params.reason, JSON.stringify(params.permissions)]
						.filter(Boolean)
						.join("\n"),
				);
				rpc?.send({
					id: message.id,
					result: { permissions: ok ? params.permissions : {}, scope: "turn" },
				});
			} else if (
				message.method === "item/fileChange/requestApproval" ||
				message.method === "item/commandExecution/requestApproval"
			) {
				const ok = await active?.confirm?.(
					"Codex approval",
					String(
						params.command ??
							active?.item?.input ??
							params.reason ??
							message.method,
					),
				);
				rpc?.send({
					id: message.id,
					result: { decision: ok ? "accept" : "decline" },
				});
			} else
				rpc?.send({
					id: message.id,
					error: {
						code: -32601,
						message: `Unsupported Codex request: ${message.method}`,
					},
				});
		}
	}
	async function close() {
		closed = true;
		try {
			await rpc?.close();
		} finally {
			endpoint.close();
			await directory.remove();
		}
	}
	try {
		const catalog = spawn.sync("codex", ["debug", "models", "--bundled"], {
			cwd,
			env,
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			windowsHide: true,
		});
		if (catalog.error || catalog.status !== 0)
			throw catalog.error ?? new Error(catalog.stderr);
		const bundled: unknown = JSON.parse(catalog.stdout);
		const models =
			record(bundled) && Array.isArray(bundled.models) ? bundled.models : [];
		// Ask Codex to declare its native tools directly to our local Responses endpoint.
		const path = join(directory.path, "models.json");
		const provider = {
			name: "Born Native",
			base_url: `${endpoint.url}/v1`,
			wire_api: "responses",
			requires_openai_auth: false,
		};
		rpc = new Stdio(
			"codex",
			["app-server"],
			{ cwd, env },
			(message) => {
				void respond(message).catch((error) => active?.done.reject(error));
			},
			(error) => active?.done.reject(error),
		);
		await rpc.request("initialize", {
			clientInfo: { name: "born-native", version: "0.1.0" },
			capabilities: { experimentalApi: true },
		});
		rpc.send({ method: "initialized" });
		if (search) route = await searchRoute(rpc, cwd, provider.base_url, env);
		const sourceModel = route?.model;
		const model =
			(sourceModel && models.find((m) => m.slug === sourceModel)) ||
			models.find(
				(m) =>
					m.apply_patch_tool_type === "freeform" &&
					m.shell_type === "unified_exec",
			);
		if (!model)
			throw new Error("Missing Codex tool model in the local catalog");
		const slug = route ? (route.model ?? model.slug) : "born-native";
		await writeFile(
			path,
			JSON.stringify({
				models: [
					{
						...model,
						slug,
						tool_mode: "direct",
						use_responses_lite: false,
					},
				],
			}),
		);
		const started = await rpc.request("thread/start", {
			ephemeral: true,
			cwd,
			model: slug,
			modelProvider: route?.provider ?? "born_native",
			config: {
				model_catalog_json: path,
				...(route
					? { ...route.threadConfig, "features.standalone_web_search": true }
					: { "model_providers.born_native": provider }),
			},
		});
		if (
			!record(started) ||
			!record(started.thread) ||
			typeof started.thread.id !== "string" ||
			started.thread.ephemeral !== true
		)
			throw new Error("Codex did not open an ephemeral thread");
		threadId = started.thread.id;
		await turn();
		return { tools: declarations, close };
	} catch (error) {
		await close();
		throw error;
	}
}

export function codex(
	settings: Settings,
	environment = () => process.env,
): Source {
	const sessions = new Map<boolean, ReturnType<typeof start>>();
	return {
		async tools(cwd, choices) {
			const groups = new Set(
				choices.map((choice) => choice.category === "search"),
			);
			return (
				await Promise.all(
					Array.from(groups, async (search) => {
						let session = sessions.get(search);
						if (!session) {
							session = start(cwd, settings, search, environment()).catch(
								(error) => {
									sessions.delete(search);
									throw error;
								},
							);
							sessions.set(search, session);
						}
						return (await session).tools.filter(
							(t) => (t.category === "search") === search,
						);
					}),
				)
			).flat();
		},
		async close() {
			await Promise.all(
				Array.from(sessions.values(), async (session) =>
					(await session).close(),
				),
			);
			sessions.clear();
		},
	};
}
