import { isDeepStrictEqual } from "node:util";
import { Tool } from "@opencode/plugin/effect";
import { Context, Effect, Stream } from "effect";
import {
	catalogs,
	createSources,
	linkedTools,
	loadout,
	searchHistory,
} from "./catalog.ts";
import {
	currentBinding,
	currentProgram,
	programFor,
	readStore,
	requestPrograms,
	storeKey,
} from "./opencode-program.mjs";
import { ProgramTurns, programCatalog } from "./program.ts";
import { readSettings } from "./settings.ts";

const id = "@zetaloop/born-native";
const output = Context.Service("@opencode/ToolOutput");
const categories = new Map(
	Object.entries({
		read: "edit",
		write: "edit",
		edit: "edit",
		patch: "edit",
		glob: "grep",
		grep: "grep",
		shell: "shell",
		webfetch: "search",
		websearch: "search",
	}),
);

const close = (sources) =>
	Promise.all(Object.values(sources).map((s) => s.close?.()));
const failed = (error) =>
	new Tool.Error({
		message: error instanceof Error ? error.message : String(error),
		error,
	});
const sameForm = (a, b) =>
	a.grammar === b.grammar && isDeepStrictEqual(a.parameters, b.parameters);

export default {
	id,
	effect: (host) =>
		Effect.gen(function* () {
			const settings = yield* Effect.promise(() => readSettings("opencode"));
			const providers = Object.keys(settings.providers ?? {});
			if (!providers.length) return;
			const cwd = host.location.directory;
			const plans = new Map(),
				slots = new Map(),
				sessions = new Map();
			const templates = createSources(settings);
			try {
				for (const provider of providers) {
					const groups = yield* Effect.promise(() =>
						catalogs(settings, provider, templates, cwd),
					);
					plans.set(provider, groups);
					for (const group of groups)
						for (const tool of group.tools) {
							const forms = [tool];
							for (const f of tool.forms ?? [])
								if (!forms.some((t) => sameForm(t, f)))
									forms.push({ ...tool, ...f, grammar: f.grammar });
							for (const t of forms) {
								const key = `born_native_${slots.size}_${t.name}`;
								slots.set(key, { provider, tool: t });
							}
						}
				}
			} finally {
				yield* Effect.promise(() => close(templates));
			}

			const programScopes = [...slots.values()].some(
				({ tool }) => tool.category === "codemode",
			)
				? yield* requestPrograms(host)
				: undefined;
			const run = Effect.runPromiseWith(yield* Effect.context());
			function session(sid) {
				let state = sessions.get(sid);
				if (!state) {
					state = {
						sources: createSources(settings, {
							deliver: ({ kind, content }) =>
								run(deliver(sid, state, kind, content)),
						}),
						tools: new Map(),
						history: [],
						warnings: new Set(),
						turns: new ProgramTurns(),
						interrupted: false,
					};
					sessions.set(sid, state);
				}
				return state;
			}
			const deliver = Effect.fnUntraced(function* (sid, state, kind, content) {
				if (sessions.get(sid) !== state) return;
				const parts = [];
				for (const b of typeof content === "string"
					? [{ type: "text", text: content }]
					: content) {
					if (b.type === "text") parts.push(b.text);
					else {
						const ext = /^image\/(\w+)$/.exec(b.mimeType)?.[1];
						parts.push(
							yield* (yield* output).save(
								Buffer.from(b.data, "base64"),
								ext ? `.${ext}` : "",
							),
						);
					}
				}
				yield* host.session.synthetic({
					sessionID: sid,
					text: parts.join("\n"),
					description: kind,
					resume: !state.interrupted,
				});
			});
			function release(sid) {
				const state = sessions.get(sid);
				sessions.delete(sid);
				return state ? close(state.sources) : Promise.resolve();
			}
			yield* Effect.addFinalizer(() =>
				Effect.promise(() => Promise.all(Array.from(sessions.keys(), release))),
			);
			yield* host.event
				.subscribe({
					types: [
						"session.deleted",
						"session.execution.interrupted",
						"session.execution.succeeded",
					],
				})
				.pipe(
					Stream.runForEach((e) =>
						e.type === "session.deleted"
							? Effect.promise(() => release(e.data.sessionID))
							: Effect.sync(() => {
									const s = sessions.get(e.data.sessionID);
									if (s)
										s.interrupted =
											e.type === "session.execution.interrupted" &&
											e.data.reason === "user";
								}),
					),
					Effect.forkScoped,
				);
			yield* host.session.hook("experimental.idle", (e) =>
				Effect.sync(() => sessions.get(e.sessionID)?.turns.set(false)),
			);

			let original = new Map();
			const backing = new Map();
			yield* host.tool.transform((editor) => {
				original = new Map(editor.list().map((t) => [t.id, t]));
				backing.clear();
				for (const [key, { provider, tool }] of slots) {
					if (editor.get(key))
						throw new Error(`OpenCode tool ${key} is already registered`);
					const action = `born_native_${tool.source}_${tool.nativeName.replaceAll(".", "_")}`;
					editor.add({
						name: key,
						description: tool.description,
						input: tool.parameters,
						...(tool.outputSchema && { output: tool.outputSchema }),
						...(tool.grammar && {
							freeform: {
								type: "lark",
								field: Object.keys(tool.parameters.properties)[0],
								grammar: tool.grammar,
							},
						}),
						options: { codemode: false, permission: action },
						execute: (args, call) =>
							Effect.gen(function* () {
								const state = session(call.sessionID);
								const access = (metadata) =>
									host.permission.assert({
										sessionID: call.sessionID,
										agent: call.agent,
										action,
										resources: ["*"],
										save: ["*"],
										source: {
											type: "tool",
											id: call.id,
											messageID: call.messageID,
										},
										metadata,
									});
								yield* access({ input: args });
								const run = Effect.runPromiseWith(yield* Effect.context());
								const program =
									tool.category === "codemode"
										? (yield* currentProgram)?.bind(call, run)
										: undefined;
								let writes;
								if (program) {
									program.ready = state.turns.ready;
									program.notify = (text) =>
										run(
											host.session.synthetic({
												sessionID: call.sessionID,
												text,
												description: "Code Mode",
												metadata: { source: "codemode", callID: call.id },
											}),
										);
									program.store = {
										read: () => run(readStore(call.sessionID)),
										write: (delta) => {
											writes = delta;
										},
									};
								}
								const group = state.tools
									.get(provider)
									?.groups.find((g) => g.category === tool.category);
								const pinned = yield* currentBinding;
								const target =
									pinned?.key === key
										? pinned.tool
										: group?.tools.find(
												(t) => t.name === tool.name && t.source === tool.source,
											);
								if (!target)
									return yield* failed(
										group?.error ??
											`${tool.source}/${tool.name} is unavailable`,
									);
								const task = Effect.tryPromise({
									try: (signal) =>
										target.call(args, signal, {
											display: "summary",
											structured: !!tool.outputSchema,
											...(program && { program }),
											searchHistory: () => state.history,
											userText: () => state.history.at(-1)?.text,
											confirm: async (title, message) => {
												await Effect.runPromise(
													access({ title, message, input: args }),
													{ signal },
												);
												return true;
											},
											update: (partial) => {
												void Effect.runPromise(
													call.progress({
														output: partial.content
															.filter((b) => b.type === "text")
															.map((b) => b.text)
															.join("\n"),
													}),
													{ signal },
												).catch(() => {});
											},
										}),
									catch: failed,
								});
								const result = yield* call.cancel
									? Effect.raceFirst(
											task,
											Effect.andThen(call.cancel, Effect.interrupt),
										)
									: task;
								if (result.isError)
									return yield* new Tool.Error({
										message: result.content
											.filter((b) => b.type === "text")
											.map((b) => b.text)
											.join("\n"),
										metadata: result.details,
									});
								return {
									...(tool.outputSchema && {
										output: result.structuredContent,
									}),
									content: result.content.map((b) =>
										b.type !== "text"
											? {
													type: "file",
													mime: b.mimeType,
													uri: `data:${b.mimeType};base64,${b.data}`,
												}
											: b,
									),
									...((result.details || writes) && {
										metadata: {
											...result.details,
											...(writes && { [storeKey]: writes }),
										},
									}),
								};
							}),
					});
					backing.set(key, editor.get(key));
				}
			});
			function select(event) {
				return Effect.gen(function* () {
					const current = new Map(
						(yield* host.tool.list()).map((t) => [t.id, t]),
					);
					const offered = new Map();
					for (const [key, definition] of backing) {
						if (
							current.get(key) !== definition ||
							!Object.hasOwn(event.tools, key)
						)
							continue;
						offered.set(key, event.tools[key]);
						delete event.tools[key];
					}
					const provider = event.model.providerID;
					sessions.get(event.sessionID)?.turns.set(true);
					if (!plans.has(provider)) return;
					const state = session(event.sessionID);
					state.turns.set(true);
					state.history = searchHistory(event.messages);
					let entry = state.tools.get(provider);
					if (entry?.model !== event.model.id) {
						const run = Effect.runPromiseWith(yield* Effect.context());
						const groups = yield* Effect.promise(() =>
							catalogs(settings, provider, state.sources, cwd, async () => {
								const { data } = await run(host.model.list());
								const info = data.find(
									(m) => m.providerID === provider && m.id === event.model.id,
								);
								return (
									info && {
										id: info.id,
										provider,
										input: info.capabilities.input,
									}
								);
							}),
						);
						entry = { model: event.model.id, groups };
						state.tools.set(provider, entry);
					}
					const groups = entry.groups;
					const plugins = (yield* host.plugin.list()).data;
					const pos = plugins.findIndex((p) => p.id === id);
					// The editor exposes identity but not ownership. Only the first external plugin sees the built-in baseline.
					const builtin =
						pos >= 0 &&
						plugins.slice(0, pos).every((p) => p.source.type === "builtin");
					const registered = new Map(
						[...current].map(([key, d]) => [
							key,
							builtin && original.get(key) === d
								? categories.get(key)
								: undefined,
						]),
					);
					const enabled = new Set(Object.keys(event.tools));
					for (const name of enabled)
						if (!registered.has(name)) registered.set(name, undefined);
					if (enabled.has("execute")) registered.set("execute", "codemode");
					const keys = new Map();
					for (const { tools } of groups)
						for (const t of tools) {
							const slot = [...slots].find(
								([key, s]) =>
									s.provider === provider &&
									offered.has(key) &&
									s.tool.name === t.name &&
									s.tool.source === t.source &&
									sameForm(s.tool, t),
							);
							if (slot) keys.set(t, slot[0]);
						}
					const scope = programScopes?.get(event.messages);
					const admitted = groups.map((g) => ({
						...g,
						error:
							g.error ??
							(g.category === "codemode" &&
							g.tools.length &&
							(!enabled.has("execute") || !scope?.snapshot?.codeModeCatalog)
								? "OpenCode did not admit Code Mode"
								: undefined) ??
							(g.tools.some((t) => !keys.has(t))
								? `OpenCode did not admit all ${g.category} tools`
								: undefined),
					}));
					const plan = loadout(admitted, registered, enabled);
					const linked = linkedTools(plan.tools);
					const controls = [...linked.values()].filter(
						(t) => t.category === "codemode",
					);
					const program = controls.length
						? yield* programFor(scope.snapshot, admitted, registered, keys)
						: undefined;
					if (scope) scope.program = program;
					if (
						enabled.has("execute") &&
						(!plan.active.has("execute") || plan.tools.has("execute"))
					) {
						for (const part of event.system) {
							const metadata = part.metadata?.experimental;
							const sources = metadata?.instructions;
							const catalog = sources?.find((s) => s.key === "core/codemode");
							if (!catalog) continue;
							// Other plugins may already have edited the assembled text.
							part.text = part.text.replace(catalog.text, "").trim();
							part.metadata = {
								...part.metadata,
								experimental: {
									...metadata,
									instructions: sources.filter((s) => s !== catalog),
								},
							};
						}
						event.messages = event.messages.filter((m) => {
							const sources = m.metadata?.instructionSources;
							return !(
								m.metadata?.notice === "instructions" &&
								sources?.length === 1 &&
								sources[0] === "core/codemode"
							);
						});
					}
					for (const name of enabled)
						if (!plan.active.has(name)) delete event.tools[name];
					for (const [name, t] of plan.tools) {
						if (
							program &&
							t.category !== "codemode" &&
							[...program.nested].some(
								(n) => registered.get(n) === t.category,
							) &&
							![...enabled].some((n) => registered.get(n) === t.category)
						)
							continue;
						const key = keys.get(t);
						event.tools[name] = offered.get(key);
						if (
							event.tools[name].description === slots.get(key).tool.description
						)
							event.tools[name].description = linked.get(name).description;
						if (program && t.category === "codemode" && !t.describe)
							event.tools[name].description +=
								`\n\n${programCatalog(program.tools)}`;
					}
					if (program)
						for (const t of controls)
							if (t.describe) {
								const descriptions = yield* Effect.promise(() =>
									t.describe(
										program.tools,
										Object.keys(event.tools).filter((n) =>
											program.tools.some((p) => p.name === n),
										),
									),
								);
								for (const [name, text] of Object.entries(descriptions))
									if (event.tools[name]) event.tools[name].description = text;
							}
					for (const error of plan.errors)
						if (!state.warnings.has(error)) {
							state.warnings.add(error);
							yield* Effect.logWarning(error);
						}
				});
			}
			for (const hook of ["context", "generate", "compaction"])
				yield* host.session.hook(hook, select);
		}),
};
