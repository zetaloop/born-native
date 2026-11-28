import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { dsh } from "./dsh.ts";
import {
	type Category,
	type Choice,
	record,
	type Settings,
	selections,
} from "./settings.ts";
import type { ConversationText, NativeTool, Source } from "./source.ts";

export function createSources(settings: Settings, permissionMode?: string) {
	return {
		codex: codex(settings),
		claude: claude(settings),
		dsh: dsh(settings, permissionMode),
	};
}

export async function discover(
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
	return {
		source,
		selected: Array.from(selected, (tool) =>
			tool.name.includes(".")
				? { ...tool, name: tool.name.replaceAll(".", "_") }
				: tool,
		),
	};
}

/** Registered names map to a category only for the host's own tools. */
export async function loadout(
	settings: Settings,
	provider: string,
	sources: Record<string, Source>,
	cwd: string,
	registered: ReadonlyMap<string, Category | undefined>,
	enabled: ReadonlySet<string>,
) {
	const plan = selections(settings, provider);
	const groups = await Promise.all(
		Array.from(plan, async ([category, choices]) => {
			const builtin = new Set<string>();
			const tools: NativeTool[] = [];
			try {
				for (const [source, group] of Map.groupBy(choices, (c) => c.source)) {
					if (source !== "builtin") {
						tools.push(
							...(
								await discover(
									source,
									Object.hasOwn(sources, source) ? sources[source] : undefined,
									cwd,
									group,
								)
							).selected,
						);
						continue;
					}
					for (const { name } of group) {
						if (name) {
							if (registered.get(name) !== category)
								throw new Error(`No built-in ${category} tool named ${name}`);
							builtin.add(name);
						} else
							for (const n of enabled)
								if (registered.get(n) === category) builtin.add(n);
					}
				}
				for (const { name } of tools)
					if (
						registered.has(name) &&
						(registered.get(name) !== category || builtin.has(name))
					)
						throw new Error(`Tool name ${name} is already registered`);
				return { category, builtin, tools };
			} catch (error) {
				return { category, builtin, tools, error: String(error) };
			}
		}),
	);
	const counts = new Map<string, number>();
	for (const group of groups)
		if (!group.error)
			for (const { name } of group.tools)
				counts.set(name, (counts.get(name) ?? 0) + 1);
	const tools = new Map<string, NativeTool>(),
		active = new Set(enabled),
		errors: string[] = [];
	for (const group of groups) {
		const duplicate = group.tools.find((t) => (counts.get(t.name) ?? 0) > 1);
		if (group.error || duplicate) {
			errors.push(group.error ?? `Conflicting tool name ${duplicate?.name}`);
			continue;
		}
		for (const name of enabled)
			if (registered.get(name) === group.category && !group.builtin.has(name))
				active.delete(name);
		for (const name of group.builtin) active.add(name);
		for (const t of group.tools) {
			tools.set(t.name, t);
			active.add(t.name);
		}
	}
	return { tools, active, errors };
}

export function searchHistory(
	messages: readonly unknown[],
): ConversationText[] {
	const history: ConversationText[] = [];
	let users = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!record(m) || (m.role !== "user" && !(users && m.role === "assistant")))
			continue;
		const text =
			typeof m.content === "string"
				? m.content
				: Array.isArray(m.content)
					? m.content
							.filter(
								(b) =>
									record(b) && b.type === "text" && typeof b.text === "string",
							)
							.map((b) => b.text)
							.join("\n")
					: "";
		if (!text) continue;
		history.unshift({ role: m.role as ConversationText["role"], text });
		if (m.role === "user" && ++users === 2) break;
	}
	return history;
}
