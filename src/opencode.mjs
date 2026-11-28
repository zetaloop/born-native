import { Tool } from "@opencode/plugin/effect";
import { Effect, Stream } from "effect";
import { catalogs, createSources, loadout, searchHistory } from "./catalog.ts";
import { readSettings } from "./settings.ts";

const id = "@zetaloop/born-native";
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
							const key = `born_native_${slots.size}_${tool.name}`;
							slots.set(key, { provider, tool });
						}
				}
			} finally {
				yield* Effect.promise(() => close(templates));
			}

			function session(sid) {
				let state = sessions.get(sid);
				if (!state) {
					state = {
						sources: createSources(settings),
						tools: new Map(),
						history: [],
						warnings: new Set(),
					};
					sessions.set(sid, state);
				}
				return state;
			}
			function release(sid) {
				const state = sessions.get(sid);
				sessions.delete(sid);
				return state ? close(state.sources) : Promise.resolve();
			}
			yield* Effect.addFinalizer(() =>
				Effect.promise(() => Promise.all(Array.from(sessions.keys(), release))),
			);
			yield* host.event.subscribe({ types: ["session.deleted"] }).pipe(
				Stream.runForEach((e) =>
					Effect.promise(() => release(e.data.sessionID)),
				),
				Effect.forkScoped,
			);

			let original = new Map();
			const backing = new Map();
			yield* host.tool.transform((editor) => {
				original = new Map(editor.list().map((t) => [t.id, t]));
				backing.clear();
				for (const [key, { provider, tool }] of slots) {
					if (editor.get(key))
						throw new Error(`OpenCode tool ${key} is already registered`);
					const action = `born_native_${tool.source}_${tool.name}`;
					editor.add({
						name: key,
						description: tool.description,
						input: tool.parameters,
						...(tool.grammar && {
							freeform: { type: "lark", field: "input", grammar: tool.grammar },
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
								const group = state.tools
									.get(provider)
									?.groups.find((g) => g.category === tool.category);
								const target = group?.tools.find(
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
											structured: false,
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
									content: result.content.map((b) =>
										b.type === "image"
											? {
													type: "file",
													mime: b.mimeType,
													uri: `data:${b.mimeType};base64,${b.data}`,
												}
											: b,
									),
									...(result.details && { metadata: result.details }),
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
					if (!plans.has(provider)) return;
					const state = session(event.sessionID);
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
								return info && { id: info.id, input: info.capabilities.input };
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
					const visible = new Map(
						[...slots]
							.filter(([key, s]) => s.provider === provider && offered.has(key))
							.map(([key, s]) => [
								`${s.tool.source}/${s.tool.name}`,
								offered.get(key),
							]),
					);
					const plan = loadout(
						groups.map((g) => ({
							...g,
							error:
								g.error ??
								(g.tools.some((t) => !visible.has(`${t.source}/${t.name}`))
									? `OpenCode did not admit all ${g.category} tools`
									: undefined),
						})),
						registered,
						enabled,
					);
					for (const name of enabled)
						if (!plan.active.has(name)) delete event.tools[name];
					for (const [name, t] of plan.tools)
						event.tools[name] = visible.get(`${t.source}/${t.name}`);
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
