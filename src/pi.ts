import {
	AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	type Category,
	type Choice,
	readSettings,
	record,
	type Settings,
	selections,
} from "./settings.ts";
import type { NativeTool, Source } from "./source.ts";

const builtins: Record<Category, readonly string[]> = {
	edit: ["read", "write", "edit"],
	shell: ["bash", "powershell"],
	grep: ["grep", "find", "ls"],
	search: [],
	codemode: ["codemode"],
};

function definition(tool: NativeTool): ToolDefinition {
	return {
		name: tool.name,
		label: tool.name,
		description: tool.description,
		parameters: tool.parameters as ToolDefinition["parameters"],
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
		async execute(_id, args, signal, _update, ctx) {
			if (!record(args))
				throw new Error(`Expected an argument object for ${tool.name}`);
			const result = await tool.call(args, signal, {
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
			});
			return { ...result, details: result.details };
		},
	};
}

// Pi exposes registration but no inverse. Its SDK session owns the original tool registry.
function registry(pi: ExtensionAPI) {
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
	return session.resourceLoader.getExtensions();
}

const entryType = "born-native.tools";
interface Changes {
	removed: string[];
	added: string[];
}
function restored(ctx: ExtensionContext): Changes {
	const entry = ctx.sessionManager
		.getBranch()
		.findLast((e) => e.type === "custom" && e.customType === entryType);
	if (entry?.type === "custom" && record(entry.data)) {
		const { removed, added } = entry.data;
		if (
			Array.isArray(removed) &&
			Array.isArray(added) &&
			[...removed, ...added].every((n) => typeof n === "string")
		)
			return { removed, added };
	}
	return { removed: [], added: [] };
}

async function discover(
	source: string,
	adapter: Source | undefined,
	cwd: string,
	choices: Choice[],
) {
	if (!adapter) throw new Error(`Unknown tool source: ${source}`);
	const available = await adapter.tools(cwd, choices);
	const selected = new Set<NativeTool>();
	for (const { category, name } of choices) {
		const found = available.filter(
			(tool) => tool.category === category && (!name || tool.name === name),
		);
		if (!found.length)
			throw new Error(
				`${source} offers no ${name ?? category} tool in this session`,
			);
		for (const tool of found) selected.add(tool);
	}
	return { source, selected };
}

export function registerSources(
	pi: ExtensionAPI,
	createSources: (settings: Settings) => Readonly<Record<string, Source>>,
	load: (host: string) => Promise<Settings> = readSettings,
) {
	let settings: Settings = {};
	let sources: Readonly<Record<string, Source>> = {};
	let changes: Changes = { removed: [], added: [] };
	const owned = new Set<ToolDefinition>();
	let revision = 0;

	async function select(ctx: ExtensionContext, provider: string | undefined) {
		const current = ++revision;
		const plan = selections(settings, provider);
		const catalogs = await Promise.all(
			Array.from(plan, async ([category, choices]) => {
				const groups = Map.groupBy(
					choices.filter((c) => c.source !== "builtin"),
					(c) => c.source,
				);
				const results = await Promise.allSettled(
					Array.from(groups, ([source, group]) =>
						discover(
							source,
							Object.hasOwn(sources, source) ? sources[source] : undefined,
							ctx.cwd,
							group,
						),
					),
				);
				return { category, choices, results };
			}),
		);
		if (current !== revision) return;
		if (
			!plan.size &&
			!owned.size &&
			!changes.added.length &&
			!changes.removed.length
		)
			return;
		const baseline = new Set(pi.getActiveTools());
		if (owned.size) {
			const registrations = registry(pi);
			for (const ext of registrations.extensions)
				for (const [name, tool] of ext.tools) {
					if (owned.has(tool.definition)) {
						ext.tools.delete(name);
						baseline.delete(name);
					}
				}
			owned.clear();
			registrations.runtime.refreshTools();
		}
		const info = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
		const isBuiltin = (name: string) =>
			info.get(name)?.sourceInfo.source === "builtin";
		for (const name of changes.added)
			if (isBuiltin(name)) baseline.delete(name);
		for (const name of changes.removed) if (isBuiltin(name)) baseline.add(name);
		const selected = new Map<string, { source: string; tool: NativeTool }>();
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
		const active = new Set(baseline);
		for (const [category, choices] of plan) {
			for (const name of builtins[category]) {
				if (!isBuiltin(name)) continue;
				if (keepBuiltin(choices, name)) active.add(name);
				else active.delete(name);
			}
		}
		const removed = Array.from(baseline)
			.filter((n) => !active.has(n))
			.sort();
		const added = Array.from(active)
			.filter((n) => !baseline.has(n))
			.sort();
		for (const [name, { tool }] of selected) {
			if (!plan.has(tool.category)) continue;
			const native = definition(tool);
			pi.registerTool(native);
			owned.add(native);
			active.add(name);
			if (isBuiltin(name) && !baseline.has(name)) added.push(name);
		}
		const currentNames = pi.getActiveTools();
		if (
			active.size !== currentNames.length ||
			currentNames.some((name) => !active.has(name))
		)
			pi.setActiveTools([...active]);
		if (JSON.stringify(changes) !== JSON.stringify({ removed, added })) {
			changes = { removed, added };
			pi.appendEntry(entryType, changes);
		}
		if (errors.length) throw new Error(errors.join("; "));
	}
	pi.on("session_start", async (_event, ctx) => {
		settings = await load("pi");
		sources = createSources(settings);
		changes = restored(ctx);
		await select(ctx, ctx.model?.provider);
	});
	pi.on("model_select", (event, ctx) => select(ctx, event.model.provider));
	pi.on("session_tree", (_event, ctx) => {
		changes = restored(ctx);
		return select(ctx, ctx.model?.provider);
	});
	pi.on("session_shutdown", async () => {
		revision++;
		await Promise.all(Object.values(sources).map((s) => s.close?.()));
		sources = {};
	});
}
