import { AsyncLocalStorage } from "node:async_hooks";
import {
	AgentSession,
	createCodingTools,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { discover, type SelectedTool, searchHistory } from "./catalog.ts";
import { branchStore, ProgramTurns, programCatalog } from "./program.ts";
import { toolRenderers } from "./render.ts";
import {
	type Category,
	type Choice,
	readSettings,
	record,
	type Settings,
	selections,
} from "./settings.ts";
import {
	type Deliver,
	inlineResult,
	type NativeTool,
	type ProgramTool,
	type Source,
} from "./source.ts";

const builtins: Record<Category, readonly string[]> = {
	edit: ["read", "write", "edit"],
	shell: ["bash", "powershell"],
	grep: ["grep", "find", "ls"],
	search: [],
	codemode: ["codemode"],
};
const managedBuiltins = new Set(Object.values(builtins).flat());

// Pi's nested runner resolves by name even through an older tool context.
// Scope only that lookup; arguments, permissions and events still go through the runner.
function programBindings(session: AgentSession) {
	const host = session as unknown as {
		_getCallableTools(
			active?: ReadonlySet<string>,
		): ExtensionToolContext["tools"];
		_nestedToolCalls?: { scopes: Map<string, unknown> };
	};
	const scope = new AsyncLocalStorage<ExtensionToolContext["tools"]>();
	let restore: (() => void) | undefined;
	return {
		turns: new ProgramTurns(),
		capture(tools: ExtensionToolContext["tools"], id: string) {
			if (!restore) {
				const lookup = host._getCallableTools;
				const own = Object.getOwnPropertyDescriptor(host, "_getCallableTools");
				const selected: typeof lookup = (active) =>
					(active ? undefined : scope.getStore()) ?? lookup.call(host, active);
				host._getCallableTools = selected;
				restore = () => {
					if (host._getCallableTools !== selected) return;
					if (own) Object.defineProperty(host, "_getCallableTools", own);
					else Reflect.deleteProperty(host, "_getCallableTools");
				};
			}
			let parent: unknown;
			return <T>(run: () => T) =>
				scope.run(tools, () => {
					const entries = host._nestedToolCalls?.scopes;
					// Pi retires the parent recorder at yield. Continue its child ID sequence for late calls.
					const retired = parent && entries && !entries.has(id);
					if (retired) entries?.set(id, parent);
					try {
						const result = run();
						parent ??= host._nestedToolCalls?.scopes.get(id);
						return result;
					} finally {
						if (retired) entries?.delete(id);
					}
				});
		},
		close() {
			restore?.();
			scope.disable();
		},
	};
}

function definition(
	tool: SelectedTool,
	cwd: string,
	source: string,
	pi: ExtensionAPI,
	guides: Map<ToolDefinition, () => Promise<Record<string, string>>>,
	bindings: ReturnType<typeof programBindings>,
): ToolDefinition {
	let callable: ProgramTool[] = [],
		direct: string[] = [];
	let guide: Promise<Record<string, string>> | undefined;
	const def: ToolDefinition = {
		...toolRenderers(tool.nativeName, cwd, source),
		name: tool.name,
		label: tool.name,
		description: tool.description,
		parameters: tool.parameters as ToolDefinition["parameters"],
		...(tool.promptSnippet && { promptSnippet: tool.promptSnippet }),
		...(tool.promptGuidelines && {
			promptGuidelines: [...tool.promptGuidelines],
		}),
		...(tool.namespace && { namespace: tool.namespace }),
		...(tool.grammar && {
			constrainedSampling: {
				type: "grammar",
				variants: { openai_lark: tool.grammar },
			},
		}),
		...(tool.outputSchema && {
			outputSchema: tool.outputSchema as ToolDefinition["parameters"],
		}),
		defaultActive: false,
		...(tool.category === "codemode" && {
			exposure: "model-only" as const,
			prepareLoadout(loadout) {
				const only = pi.getSettings().codemode?.mode === "only";
				guide = undefined;
				callable = loadout.callable.map((t) => {
					const namespace = loadout.getNamespace(t.name);
					const sampling = t.constrainedSampling;
					return {
						...t,
						...(sampling &&
							sampling.type === "grammar" &&
							sampling.variants.openai_lark && {
								grammar: sampling.variants.openai_lark,
							}),
						promptGuidelines: loadout.getPromptGuidelines(t.name),
						exposure: loadout.getExposure(t.name),
						...(namespace && { namespace }),
					};
				});
				direct = only
					? []
					: loadout.declared
							.filter((t) => loadout.getExposure(t.name) === "direct")
							.map((t) => t.name);
				const nested = only
					? loadout.callable
					: loadout.callable.filter(
							(t) =>
								loadout.getExposure(t.name) !== "direct" &&
								loadout.getExposure(t.name) !== "deferred",
						);
				return {
					descriptions: {
						[tool.name]: [
							tool.description,
							tool.describe ? "" : programCatalog(nested),
						]
							.filter(Boolean)
							.join("\n\n"),
					},
					...(only && {
						hiddenDeclarations: loadout.callable
							.filter((t) => loadout.getExposure(t.name) === "direct")
							.map((t) => t.name),
					}),
				};
			},
		}),
		async execute(_id, args, signal, update, ctx) {
			if (!record(args))
				throw new Error(`Expected an argument object for ${tool.name}`);
			const captured =
				tool.bindings === "snapshot"
					? bindings.capture(ctx.tools, _id)
					: undefined;
			const result = await tool.call(args, signal, {
				display: "summary",
				...(tool.category === "codemode" && {
					program: {
						ready: bindings.turns.ready,
						notify: (text) =>
							pi.sendMessage({
								customType: "codemode-notify",
								content: text,
								display: true,
								details: { toolCallId: _id },
							}),
						tools: ctx.tools.map(
							(t) => callable.find((d) => d.name === t.name) ?? t,
						),
						store: branchStore(
							() => ctx.sessionManager.getBranch(),
							(type, data) => pi.appendEntry(type, data),
						),
						async call(name, args, signal) {
							const invoke = () => ctx.executeTool(name, args, { signal });
							const { result, isError } = await (captured
								? captured(invoke)
								: invoke());
							return { ...result, isError } as Awaited<
								ReturnType<NativeTool["call"]>
							>;
						},
					},
				}),
				...(ctx.hasUI && {
					confirm: (title: string, message: string) =>
						ctx.ui.confirm(title, message, signal ? { signal } : undefined),
				}),
				userText() {
					const entry = ctx.sessionManager
						.getBranch()
						.findLast((e) => e.type === "message" && e.message.role === "user");
					if (entry?.type !== "message" || entry.message.role !== "user")
						return;
					const { content } = entry.message;
					return typeof content === "string"
						? content
						: content
								.filter((b) => b.type === "text")
								.map((b) => b.text)
								.join("\n");
				},
				searchHistory() {
					return searchHistory(
						ctx.sessionManager
							.getBranch()
							.filter((e) => e.type === "message")
							.map((e) => e.message),
					);
				},
				...(update && {
					update: (result) => {
						const visible = inlineResult(result);
						update({ ...visible, details: visible.details });
					},
				}),
			});
			const visible = inlineResult(result);
			return { ...visible, details: visible.details };
		},
	};
	const describe = tool.describe;
	if (describe) guides.set(def, () => (guide ??= describe(callable, direct)));
	return def;
}

// Pi exposes registration but no inverse. Its SDK session owns the original tool registry.
function agentSession(pi: ExtensionAPI) {
	let session: AgentSession | undefined;
	const original = AgentSession.prototype.getAllTools;
	try {
		AgentSession.prototype.getAllTools = function () {
			session = this;
			return original.call(this);
		};
		pi.getAllTools();
	} finally {
		AgentSession.prototype.getAllTools = original;
	}
	if (!session) throw new Error("Cannot access the Pi session tool registry");
	return session;
}

function unregister(session: AgentSession, tools: Set<ToolDefinition>) {
	const { extensions, runtime } = session.resourceLoader.getExtensions();
	for (const { tools: registered } of extensions) {
		for (const tool of tools) {
			if (registered.get(tool.name)?.definition === tool)
				registered.delete(tool.name);
		}
	}
	runtime.refreshTools();
}

type PiToolOptions = {
	_allowedTools: AgentSession["_allowedTools"];
	_initialActiveToolNames: AgentSession["_initialActiveToolNames"];
	_usesDefaultTools: AgentSession["_usesDefaultTools"];
	_defaultToolModifiers: AgentSession["_defaultToolModifiers"];
	_baseToolsOverride: AgentSession["_baseToolsOverride"];
};

// Pi restores the transcript before session_start. The SDK keeps the startup
// selection on the session; reload re-reads settings with the same CLI options.
function builtinSelection(session: AgentSession, cwd: string, reload: boolean) {
	const options = session as unknown as PiToolOptions;
	if (options._allowedTools) return options._allowedTools;
	const fromSettings =
		options._usesDefaultTools && (reload || !options._initialActiveToolNames);
	const configured = fromSettings
		? session.settingsManager.getDefaultTools()
		: options._initialActiveToolNames;
	const names = new Set(
		configured ??
			(options._baseToolsOverride
				? Object.keys(options._baseToolsOverride)
				: createCodingTools(cwd).map((tool) => tool.name)),
	);
	if (fromSettings)
		for (const entry of options._defaultToolModifiers) {
			if (entry.startsWith("+")) names.add(entry.slice(1));
			else names.delete(entry.slice(1));
		}
	return (name: string) => names.has(name);
}

export function registerSources(
	pi: ExtensionAPI,
	createSources: (
		settings: Settings,
		deliver: Deliver,
	) => Readonly<Record<string, Source>>,
	load: (host: string) => Promise<Settings> = readSettings,
) {
	let settings: Settings = {};
	let sources: Readonly<Record<string, Source>> = {};
	let host:
		| {
				session: AgentSession;
				interrupted: boolean;
				configured: (name: string) => boolean;
				bindings: ReturnType<typeof programBindings>;
		  }
		| undefined;
	const owned = new Set<ToolDefinition>();
	const guides = new Map<
		ToolDefinition,
		() => Promise<Record<string, string>>
	>();
	let revision = 0;
	let clearLoading: (() => void) | undefined;

	async function select(
		ctx: ExtensionContext,
		model: ExtensionContext["model"],
	) {
		if (!host) return;
		const { session, configured } = host;
		const current = ++revision;
		clearLoading?.();
		const plan = selections(settings, model?.provider);
		const pending = new Set<string>();
		if (ctx.hasUI) {
			let animation: NodeJS.Timeout | undefined;
			const timer = setTimeout(() => {
				if (!pending.size) return;
				const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
				let frame = 0;
				const draw = () => {
					ctx.ui.setStatus(
						"born-native",
						`${frames[frame]} Loading ${[...pending].join(", ")}…`,
					);
					frame = (frame + 1) % frames.length;
				};
				draw();
				animation = setInterval(draw, 80);
			}, 300);
			clearLoading = () => {
				clearTimeout(timer);
				if (animation) {
					clearInterval(animation);
					ctx.ui.setStatus("born-native", undefined);
				}
				clearLoading = undefined;
			};
		}
		const catalogs = await Promise.all(
			Array.from(plan, async ([category, choices]) => {
				const groups = Map.groupBy(
					choices.filter((c) => c.source !== "builtin"),
					(c) => c.source,
				);
				const results = await Promise.allSettled(
					Array.from(groups, async ([source, group]) => {
						const label = `${source}/${category}`;
						pending.add(label);
						try {
							return await discover(
								source,
								Object.hasOwn(sources, source) ? sources[source] : undefined,
								ctx.cwd,
								group,
								() => model,
							);
						} finally {
							pending.delete(label);
						}
					}),
				);
				return { category, choices, results };
			}),
		);
		if (current !== revision) return;
		clearLoading?.();
		const baseline = new Set(pi.getActiveTools());
		if (owned.size) {
			for (const tool of owned) {
				guides.delete(tool);
				if (session.getToolDefinition(tool.name) === tool)
					baseline.delete(tool.name);
			}
			unregister(session, owned);
			owned.clear();
		}
		const info = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
		const isBuiltin = (name: string) =>
			info.get(name)?.sourceInfo.source === "builtin";
		for (const [name, tool] of info) {
			if (tool.sourceInfo.source !== "builtin" || !managedBuiltins.has(name))
				continue;
			if (configured(name)) baseline.add(name);
			else baseline.delete(name);
		}
		const selected = new Map<string, { source: string; tool: SelectedTool }>();
		const errors: string[] = [];
		function reject(category: Category, message: string) {
			plan.delete(category);
			errors.push(message);
		}
		const keepBuiltin = (choices: Choice[], name: string) =>
			choices.some(
				(c) =>
					c.source === "builtin" &&
					(c.name === name || (!c.name && baseline.has(name))),
			);
		for (const { category, choices, results } of catalogs) {
			for (const { source, name } of choices) {
				if (
					source === "builtin" &&
					name &&
					(!builtins[category].includes(name) || !isBuiltin(name))
				)
					reject(
						category,
						`Pi offers no built-in ${category} tool named ${name}`,
					);
			}
			for (const result of results) {
				if (result.status === "rejected") {
					reject(category, String(result.reason));
					continue;
				}
				const { source } = result.value;
				for (const tool of result.value.selected) {
					const owner = info.get(tool.name)?.sourceInfo.path;
					const other = selected.get(tool.name);
					const replacesBuiltin =
						isBuiltin(tool.name) &&
						builtins[category].includes(tool.name) &&
						!keepBuiltin(choices, tool.name);
					if (owner && !replacesBuiltin)
						reject(
							category,
							`${source}/${tool.name}: Pi tool name already registered by ${owner}`,
						);
					else if (other) {
						plan.delete(other.tool.category);
						reject(
							category,
							`Tool name ${tool.name} is selected from both ${other.source} and ${source}`,
						);
					} else selected.set(tool.name, { source, tool });
				}
			}
		}
		function hostActive(name: string) {
			if (isBuiltin(name)) {
				for (const [category, choices] of plan) {
					if (builtins[category].includes(name))
						return keepBuiltin(choices, name);
				}
			}
			return baseline.has(name);
		}
		if (
			hostActive("codemode") ||
			(plan.has("codemode") &&
				[...selected.values()].some((t) => t.tool.category === "codemode"))
		) {
			const scriptName = (name: string) =>
				name.replace(/^[^A-Za-z_$]|[^A-Za-z0-9_$]/gu, "_");
			const names = new Map<string, string>();
			for (const { name, exposure } of info.values()) {
				if (
					exposure === "deferred" ||
					exposure === "codemode" ||
					(exposure === "direct" && hostActive(name))
				)
					names.set(scriptName(name), name);
			}
			for (const [name, { tool }] of selected) {
				if (!plan.has(tool.category)) continue;
				const key = scriptName(name);
				const other = names.get(key);
				if (other && other !== name) {
					const previous = selected.get(other);
					if (previous) plan.delete(previous.tool.category);
					reject(
						tool.category,
						`Code Mode exposes both ${other} and ${name} as tools.${key}`,
					);
				} else names.set(key, name);
			}
		}
		for (const [category, group] of Map.groupBy(
			selected.values(),
			({ tool }) => tool.category,
		)) {
			if (!plan.has(category)) continue;
			const pending = new Set<ToolDefinition>();
			try {
				for (const { source, tool } of group) {
					const native = definition(
						tool,
						ctx.cwd,
						source,
						pi,
						guides,
						host.bindings,
					);
					pending.add(native);
					pi.registerTool(native);
					if (session.getToolDefinition(tool.name) !== native)
						throw new Error(
							`${source}/${tool.name} is unavailable in Pi's tool registry`,
						);
				}
				for (const native of pending) owned.add(native);
			} catch (error) {
				for (const native of pending) guides.delete(native);
				unregister(session, pending);
				reject(
					category,
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		const active = new Set([...baseline, ...info.keys()].filter(hostActive));
		for (const { name } of owned) active.add(name);
		const currentNames = pi.getActiveTools();
		if (
			active.size !== currentNames.length ||
			currentNames.some((name) => !active.has(name))
		)
			pi.setActiveTools([...active]);
		if (errors.length) throw new Error(errors.join("; "));
	}
	pi.on("session_start", async (event, ctx) => {
		settings = await load("pi");
		const session = agentSession(pi);
		host = {
			session,
			interrupted: false,
			bindings: programBindings(session),
			configured: builtinSelection(session, ctx.cwd, event.reason === "reload"),
		};
		const owner = host;
		sources = createSources(settings, ({ kind, content, details }) => {
			if (host === owner)
				pi.sendMessage(
					{ customType: kind, content, details, display: true },
					{ triggerTurn: !owner.interrupted, deliverAs: "followUp" },
				);
		});
		await select(ctx, ctx.model);
	});
	pi.on("model_select", (event, ctx) => select(ctx, event.model));
	pi.on("turn_start", () => host?.bindings.turns.set(true));
	pi.on("turn_end", () => host?.bindings.turns.set(false));
	pi.on("agent_end", () => host?.bindings.turns.set(false));
	pi.on("agent_before_settle", ({ outcome }) => {
		if (host) host.interrupted = outcome === "aborted";
	});
	pi.on("context_with_system", async ({ messages }) => {
		if (!guides.size) return;
		const declarations = new Map<string, object>();
		for (const m of messages) {
			if (m.role !== "system") continue;
			for (const t of m.toolsRemoved ?? []) declarations.delete(t.name);
			for (const t of m.toolsAdded ?? []) declarations.set(t.name, t);
		}
		const descriptions = new Map<object, string>();
		for (const [def, describe] of guides) {
			if (
				!declarations.has(def.name) ||
				host?.session.getToolDefinition(def.name) !== def
			)
				continue;
			for (const [name, text] of Object.entries(await describe())) {
				const t = declarations.get(name);
				if (t) descriptions.set(t, text);
			}
		}
		return {
			messages: messages.map((m) =>
				m.role === "system" && m.toolsAdded?.some((t) => descriptions.has(t))
					? {
							...m,
							toolsAdded: m.toolsAdded.map((t) => ({
								...t,
								description: descriptions.get(t) ?? t.description,
							})),
						}
					: m,
			),
		};
	});
	pi.on("session_tree", (_event, ctx) => select(ctx, ctx.model));
	pi.on("session_shutdown", async () => {
		revision++;
		host?.bindings.close();
		host = undefined;
		guides.clear();
		clearLoading?.();
		await Promise.all(Object.values(sources).map((s) => s.close?.()));
		sources = {};
	});
}
