import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { dsh } from "./dsh.ts";
import { grok } from "./grok.ts";
import { record } from "./json.ts";
import { omp } from "./omp-source.ts";
import { pi } from "./pi-source.ts";
import { programValue } from "./program.ts";
import { reconnect } from "./reconnect.ts";
import { type Category, type Choice, type Settings, selections } from "./settings.ts";
import type {
  ConversationText,
  Deliver,
  ModelLookup,
  NativeTool,
  ShellEnv,
  Source,
} from "./source.ts";

export type SelectedTool = NativeTool & { source: string; nativeName: string };

export async function endTurn(sources: Readonly<Record<string, Source>>) {
  await Promise.all(Object.values(sources).flatMap((source) => source.endTurn?.() ?? []));
}

export function createSources(
  settings: Settings,
  {
    permissionMode = "danger-full-access",
    writableRoots = [],
    environment,
    deliver,
    shellEnv,
  }: {
    permissionMode?: string;
    writableRoots?: string[];
    environment?: () => NodeJS.ProcessEnv;
    shellEnv?: () => ShellEnv;
    deliver?: Deliver;
  } = {},
) {
  return {
    codex: reconnect(codex(settings, environment, permissionMode, writableRoots), shellEnv),
    claude: reconnect(claude(settings, environment, deliver), shellEnv),
    dsh: reconnect(dsh(settings, permissionMode, environment, deliver, writableRoots), shellEnv),
    grok: reconnect(grok(environment, settings.shell, deliver, permissionMode), shellEnv),
    pi: reconnect(pi(settings, environment), shellEnv),
    omp: reconnect(omp(settings, environment, deliver), shellEnv),
  };
}

function selectTools(
  source: string,
  available: NativeTool[],
  choices: Choice[],
  sourceChoices: Choice[],
  normalize = (name: string) => name,
  model?: ModelLookup,
) {
  const selected = new Set<NativeTool>();
  for (const { category, name } of choices) {
    const found = available.filter(
      (tool) =>
        (tool.category === category || tool.also?.includes(category)) &&
        (!name || tool.name === name),
    );
    if (!found.length)
      throw new Error(`${source} offers no ${name ?? category} tool in this session`);
    for (const tool of found) selected.add(tool);
  }
  return Array.from(selected, (tool): SelectedTool => {
    const aliases = new Set(
      sourceChoices.flatMap((c) =>
        c.name === tool.name &&
        c.alias &&
        (c.category === tool.category || tool.also?.includes(c.category))
          ? [c.alias]
          : [],
      ),
    );
    if (aliases.size > 1)
      throw new Error(`Conflicting aliases for ${source}/${tool.name}: ${[...aliases].join(", ")}`);
    const nativeName = tool.name,
      name = normalize(aliases.values().next().value ?? nativeName.replaceAll(".", "_"));
    return {
      ...tool,
      source,
      name,
      nativeName,
      async call(args, signal, context) {
        const scope = programValue.getStore();
        if (model) context = { ...context, model };
        if (scope?.source !== source || scope.name !== name || tool.category === "codemode")
          return tool.call(args, signal, context);
        const result = await tool.call(args, signal, {
          ...context,
          programValue: true,
        });
        scope.encoded = true;
        return result;
      },
    };
  });
}

/** Resolve references against the tools admitted together, including names normalized by the host. */
export function linkedTools(selected: ReadonlyMap<string, SelectedTool>) {
  const linked = new Map(selected);
  for (const tools of Map.groupBy(selected.values(), (t) => t.source).values()) {
    const names = new Map(
      tools.filter((t) => t.nativeName !== t.name).map((t) => [t.nativeName, t.name]),
    );
    if (!names.size) continue;
    const references = (s: string) =>
      s.replace(
        /(?<=`)[\w.-]+(?=`|\()|(?<=\btools\.)[\w-]+|(?<=\b(?:[Uu]se|[Cc]all|[Ii]nvoke) )[A-Z][\w.-]*|\b[\w.-]+(?= tools?\b)/g,
        (ref) => names.get(ref) ?? ref,
      );
    for (const tool of tools) {
      const description = references(tool.description);
      const describe = tool.describe?.bind(tool);
      linked.set(tool.name, {
        ...tool,
        description,
        ...(tool.promptSnippet && {
          promptSnippet: references(tool.promptSnippet),
        }),
        ...(tool.promptGuidelines && {
          promptGuidelines: tool.promptGuidelines.map(references),
        }),
        ...(describe && {
          async describe(catalog, direct) {
            const guides = await describe(catalog, direct);
            return Object.fromEntries(
              Object.entries(guides).map(([key, value]) => [
                names.get(key) ?? key,
                references(value),
              ]),
            );
          },
        }),
      });
    }
  }
  return linked;
}

export async function catalogs(
  settings: Settings,
  provider: string | undefined,
  sources: Record<string, Source>,
  cwd: string,
  model?: ModelLookup,
  normalize?: (name: string) => string,
  pending?: Set<string>,
) {
  const plan = selections(settings, provider);
  let modelInfo: Promise<Awaited<ReturnType<ModelLookup>>> | undefined;
  const lookup = model && (() => (modelInfo ??= Promise.resolve().then(model)));
  const choicesBySource = Map.groupBy([...plan.values()].flat(), (c) => c.source);
  const listings = new Map<string, Promise<NativeTool[]>>();
  function available(source: string, category: Category) {
    const adapter = Object.hasOwn(sources, source) && sources[source];
    if (!adapter) throw new Error(`Unknown tool source: ${source}`);
    const channel = adapter.channel?.(category);
    const key = JSON.stringify([source, channel]);
    let tools = listings.get(key);
    if (!tools) {
      const choices = choicesBySource.get(source) ?? [];
      tools = adapter.tools(
        cwd,
        choices.filter((c) => adapter.channel?.(c.category) === channel),
        lookup,
      );
      listings.set(key, tools);
    }
    return tools;
  }
  const groups = await Promise.all(
    Array.from(plan, async ([category, choices]) => {
      const builtin = choices.filter((choice) => choice.source === "builtin");
      try {
        const groups = Map.groupBy(
          choices.filter((c) => c.source !== "builtin"),
          (c) => c.source,
        );
        const selected = await Promise.all(
          Array.from(groups, async ([source, group]) => {
            const label = `${source}/${category}`;
            pending?.add(label);
            try {
              const tools = await available(source, category);
              const shells = category === "shell" && sources[source]?.shells?.(group);
              return selectTools(
                source,
                shells ? shells.select(tools) : tools,
                group,
                choicesBySource.get(source) ?? group,
                normalize,
                lookup,
              );
            } finally {
              pending?.delete(label);
            }
          }),
        );
        return { category, builtin, tools: selected.flat() };
      } catch (error) {
        return { category, builtin, tools: [], error: String(error) };
      }
    }),
  );
  // A program can provide another category through the same entry point.
  for (const group of groups) {
    group.tools = group.tools.filter((t) => {
      if (t.category === group.category) return true;
      const primary = groups.find((g) => g.category === t.category);
      return !primary?.tools.some((p) => p.source === t.source && p.nativeName === t.nativeName);
    });
  }
  return groups;
}

export function needsDiscovery(groups: Awaited<ReturnType<typeof catalogs>>) {
  return groups.some((g) => g.error || g.tools.some((t) => t.disconnected?.()));
}

/** Registered names map to a category only for the host's own tools. */
export function loadout(
  groups: Awaited<ReturnType<typeof catalogs>>,
  registered: ReadonlyMap<string, Category | undefined>,
  enabled: ReadonlySet<string>,
  admitted?: ReadonlySet<string>,
) {
  const tools = new Map<string, SelectedTool>(),
    active = new Set(enabled),
    errors: string[] = [];
  const candidates = [];
  const counts = new Map<string, number>();
  for (const group of groups) {
    const keep = new Set<string>();
    let error = group.error;
    for (const { name } of group.builtin) {
      if (name) {
        if (registered.get(name) !== group.category || (admitted && !admitted.has(name)))
          error = `No built-in ${group.category} tool named ${name}`;
        keep.add(name);
      } else for (const n of enabled) if (registered.get(n) === group.category) keep.add(n);
    }
    for (const { name, category } of group.tools) {
      if (registered.has(name) && (registered.get(name) !== category || keep.has(name)))
        error = `Tool name ${name} is already registered`;
      if (admitted && !admitted.has(name)) error = `${name} is unavailable in this tool scope`;
    }
    if (error) {
      errors.push(error);
      continue;
    }
    candidates.push({ group, keep });
    for (const { name } of group.tools) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const { group, keep } of candidates) {
    const duplicate = group.tools.find((t) => counts.get(t.name) !== 1);
    if (duplicate) {
      errors.push(`Conflicting tool name ${duplicate.name}`);
      continue;
    }
    for (const name of enabled)
      if (registered.get(name) === group.category && !keep.has(name)) active.delete(name);
    for (const name of keep) active.add(name);
    for (const t of group.tools) tools.set(t.name, t);
  }
  for (const name of tools.keys()) active.add(name);
  return { tools, active, errors };
}

export function searchHistory(messages: readonly unknown[]): ConversationText[] {
  const history: ConversationText[] = [];
  let users = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!record(m) || (m.role !== "user" && !(users && m.role === "assistant"))) continue;
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter((b) => record(b) && b.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join("\n")
          : "";
    if (!text) continue;
    history.unshift({ role: m.role as ConversationText["role"], text });
    if (m.role === "user" && ++users === 2) break;
  }
  return history;
}
