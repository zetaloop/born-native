import { randomUUID } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import spawn from "cross-spawn";
import { localEndpoint } from "./endpoint.ts";
import { record, type Settings } from "./settings.ts";
import type { Confirm, NativeTool, Result, Source } from "./source.ts";
import { Stdio } from "./stdio.ts";

interface Invocation {
	id: string;
	item?: Record<string, unknown>;
	sent?: boolean;
	result?: Result;
	changes?: unknown[];
	failed?: boolean;
	confirm?: Confirm;
	done: PromiseWithResolvers<void>;
}

const toolCategories = {
	apply_patch: "edit",
	view_image: "edit",
	exec_command: "shell",
	write_stdin: "shell",
} as const;

async function start(cwd: string, settings: Settings) {
	const directory = await mkdtempDisposable(
		join(tmpdir(), "born-native-codex-"),
	);
	let active: Invocation | undefined;
	let rpc: Stdio | undefined;
	let threadId: string;
	let declarations: NativeTool[] = [];
	let queue: Promise<unknown> = Promise.resolve();
	let closed = false;
	const endpoint = await localEndpoint((path, body) => {
		if (path !== "/v1/responses" || !active)
			throw new Error(`Unexpected Codex request: ${path}`);
		if (!declarations.length && Array.isArray(body.tools)) {
			declarations = body.tools.filter(record).flatMap((spec) => {
				if (
					typeof spec.name !== "string" ||
					!Object.hasOwn(toolCategories, spec.name) ||
					typeof spec.description !== "string"
				)
					return [];
				const name = spec.name as keyof typeof toolCategories;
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
											name,
											arguments: JSON.stringify(input),
										},
								signal,
								context?.confirm,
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
	): Promise<Result> {
		signal?.throwIfAborted();
		if (!rpc || closed) throw new Error("Codex session is closed");
		const call: Invocation = {
			id: randomUUID(),
			done: Promise.withResolvers<void>(),
			failed: item?.name === "apply_patch",
			...(item && { item }),
			...(confirm && { confirm }),
		};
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
			const started = await rpc.request("turn/start", {
				threadId,
				input: [
					{
						type: "text",
						text: item ? `Call ${item.name}.` : "List available tools.",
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
				...(call.changes && { details: { changes: call.changes } }),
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
	) {
		const next = queue.then(() => turn(item, signal, confirm));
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
			message.method === "item/completed" &&
			item.type === "fileChange"
		) {
			if (active) {
				active.failed = item.status !== "completed";
				if (item.id === active.id && Array.isArray(item.changes))
					active.changes = item.changes;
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
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			windowsHide: true,
		});
		if (catalog.error || catalog.status !== 0)
			throw catalog.error ?? new Error(catalog.stderr);
		const bundled: unknown = JSON.parse(catalog.stdout);
		const model =
			record(bundled) && Array.isArray(bundled.models)
				? bundled.models.find(
						(m) =>
							m.apply_patch_tool_type === "freeform" &&
							m.shell_type === "unified_exec",
					)
				: undefined;
		if (!model)
			throw new Error(
				"Codex has no local tool catalog with Unified Exec and apply_patch",
			);
		// Ask Codex to declare its native tools directly to our local Responses endpoint.
		const path = join(directory.path, "models.json");
		await writeFile(
			path,
			JSON.stringify({
				models: [
					{
						...model,
						slug: "born-native",
						tool_mode: "direct",
						use_responses_lite: false,
					},
				],
			}),
		);
		const provider = `model_providers.born_native={name="Born Native",base_url="${endpoint.url}/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false}`;
		rpc = new Stdio(
			"codex",
			[
				"-c",
				provider,
				"-c",
				'model_provider="born_native"',
				"-c",
				'model="born-native"',
				"-c",
				`model_catalog_json=${JSON.stringify(path)}`,
				"app-server",
			],
			{ cwd },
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
		const started = await rpc.request("thread/start", { ephemeral: true, cwd });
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

export function codex(settings: Settings): Source {
	let session: ReturnType<typeof start> | undefined;
	return {
		async tools(cwd) {
			session ??= start(cwd, settings).catch((error) => {
				session = undefined;
				throw error;
			});
			return (await session).tools;
		},
		async close() {
			await (await session)?.close();
		},
	};
}
