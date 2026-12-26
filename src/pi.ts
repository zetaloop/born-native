import { AsyncLocalStorage } from "node:async_hooks";

import {
  AgentSession,
  createCodingTools,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  catalogs,
  endTurn,
  linkedTools,
  loadout,
  needsDiscovery,
  type SelectedTool,
  searchHistory,
} from "./catalog.ts";
import { record } from "./json.ts";
import { loading } from "./loading.ts";
import { withOrigin } from "./origin.ts";
import { branchStore, ProgramTurns, programCatalog } from "./program.ts";
import { toolRenderers } from "./render.ts";
import { type Category, readSettings, type Settings } from "./settings.ts";
import {
  type Deliver,
  inlineResult,
  type NativeTool,
  type ProgramTool,
  type ShellEnv,
  type Source,
} from "./source.ts";

const builtins: Record<Category, readonly string[]> = {
  edit: ["read", "write", "edit"],
  shell: ["bash", "powershell"],
  grep: ["grep", "find", "ls"],
  search: [],
  codemode: ["codemode"],
  browser: [],
};
const categoriesByName = new Map(
  Object.entries(builtins).flatMap(([category, names]) =>
    names.map((n) => [n, category as Category] as const),
  ),
);
const scriptName = (name: string) => name.replace(/^[^A-Za-z_$]|[^A-Za-z0-9_$]/gu, "_");

// Pi's nested runner resolves by name even through an older tool context.
// Scope only that lookup; arguments, permissions and events still go through the runner.
function programBindings(session: AgentSession) {
  const host = session as unknown as {
    _getCallableTools(active?: ReadonlySet<string>): ExtensionToolContext["tools"];
    _nestedToolCalls?: { scopes: Map<string, unknown> };
  };
  const scope = new AsyncLocalStorage<ExtensionToolContext["tools"]>();
  let restore: (() => void) | undefined;
  return {
    turns: new ProgramTurns(),
    capture(tools: ExtensionToolContext["tools"], id: string) {
      if (!restore) {
        const lookup = host._getCallableTools.bind(host);
        const own = Object.getOwnPropertyDescriptor(host, "_getCallableTools");
        const selected: typeof lookup = (active) =>
          (active ? undefined : scope.getStore()) ?? lookup(active);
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
    ...toolRenderers(tool.nativeName.replaceAll(".", "_"), cwd, source),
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
      ...(source === "pi" && {
        directCallError(name, { declared, callable }) {
          if (declared.some((t) => t.name === name) || !callable.some((t) => t.name === name))
            return;
          return `Tool ${name} is not available as a direct tool call: call it from a ${tool.name} script, as \`await tools.${scriptName(name)}(args)\``;
        },
      }),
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
            [tool.name]: [tool.description, tool.describe ? "" : programCatalog(nested)]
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
      if (!record(args)) throw new Error(`Expected an argument object for ${tool.name}`);
      const captured = tool.bindings === "snapshot" ? bindings.capture(ctx.tools, _id) : undefined;
      const result = await tool.call(args, signal, {
        display: "summary",
        ...(tool.category === "browser" && {
          confirm: (title, message) => ctx.ui.confirm(title, message, signal ? { signal } : {}),
        }),
        ...(tool.category === "codemode" && {
          program: {
            sessionId: ctx.sessionManager.getSessionId(),
            ready: bindings.turns.ready,
            notify: (text, hidden) =>
              pi.sendMessage({
                customType: "codemode-notify",
                content: text,
                display: !hidden,
                details: { toolCallId: _id },
              }),
            tools: ctx.tools.map((t) => callable.find((d) => d.name === t.name) ?? t),
            store: branchStore(
              () => ctx.sessionManager.getBranch(),
              (type, data) => pi.appendEntry(type, data),
            ),
            async call(name, args, signal) {
              const invoke = () => ctx.executeTool(name, args, { signal });
              const { result, isError } = await (captured ? captured(invoke) : invoke());
              return { ...result, isError } as Awaited<ReturnType<NativeTool["call"]>>;
            },
          },
        }),

        userText() {
          const entry = ctx.sessionManager
            .getBranch()
            .findLast((e) => e.type === "message" && e.message.role === "user");
          if (entry?.type !== "message" || entry.message.role !== "user") return;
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
  if (tool.describe)
    guides.set(def, () => (guide ??= tool.describe?.(callable, direct) ?? Promise.resolve({})));
  return def;
}

// Pi exposes registration but no inverse. Its SDK session owns the original tool registry.
function agentSession(pi: ExtensionAPI) {
  let session: AgentSession | undefined;
  const original = Reflect.get(AgentSession.prototype, "getAllTools");
  try {
    AgentSession.prototype.getAllTools = new Proxy(original, {
      apply(target, receiver: AgentSession) {
        session = receiver;
        return target.call(receiver);
      },
    });
    pi.getAllTools();
  } finally {
    AgentSession.prototype.getAllTools = original;
  }
  if (!session) throw new Error("Cannot access the Pi session tool registry");
  return session;
}

function unregister(session: AgentSession, tools: Map<ToolDefinition, SelectedTool>) {
  const { extensions, runtime } = session.resourceLoader.getExtensions();
  for (const { tools: registered } of extensions) {
    for (const tool of tools.keys()) {
      if (registered.get(tool.name)?.definition === tool) registered.delete(tool.name);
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
  const fromSettings = options._usesDefaultTools && (reload || !options._initialActiveToolNames);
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
    shellEnv: () => ShellEnv,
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
        catalog: Awaited<ReturnType<typeof catalogs>>;
        bindings: ReturnType<typeof programBindings>;
      }
    | undefined;
  const owned = new Map<ToolDefinition, SelectedTool>();
  const guides = new Map<ToolDefinition, () => Promise<Record<string, string>>>();
  let revision = 0;
  let dirty = true;
  let clearLoading: (() => void) | undefined;

  pi.registerToolRenderer(
    (name, next) =>
      next() ?? toolRenderers(name, host?.session.sessionManager.getCwd() ?? process.cwd()),
  );

  async function select(ctx: ExtensionContext, model: ExtensionContext["model"]) {
    if (!host) return;
    const { session, configured } = host;
    const current = ++revision;
    clearLoading?.();
    const pending = new Set<string>();
    if (ctx.hasUI) clearLoading = loading(pending, (text) => ctx.ui.setStatus("born-native", text));
    const groups = await catalogs(
      settings,
      model?.provider,
      sources,
      ctx.cwd,
      () => model,
      undefined,
      pending,
    );
    if (current !== revision) return;
    host.catalog = groups;
    dirty = false;
    clearLoading?.();
    const baseline = new Set(pi.getActiveTools());
    if (owned.size) {
      for (const tool of owned.keys()) {
        guides.delete(tool);
        if (session.getToolDefinition(tool.name) === tool) baseline.delete(tool.name);
      }
      unregister(session, owned);
      owned.clear();
    }
    const info = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
    const registered = new Map<string, Category | undefined>();
    for (const [name, tool] of info) {
      const category =
        tool.sourceInfo.source === "builtin" ? categoriesByName.get(name) : undefined;
      registered.set(name, category);
      if (!category) continue;
      if (configured(name)) baseline.add(name);
      else baseline.delete(name);
    }
    const { tools: selected, active, errors } = loadout(groups, registered, baseline);
    function reject(category: Category, message: string) {
      errors.push(message);
      for (const [name, t] of selected)
        if (t.category === category) {
          selected.delete(name);
          active.delete(name);
        }
      for (const [name, owner] of registered)
        if (owner === category) {
          if (baseline.has(name)) active.add(name);
          else active.delete(name);
        }
    }
    if (active.has("codemode") || [...selected.values()].some((t) => t.category === "codemode")) {
      const names = new Map<string, string>();
      for (const { name, exposure } of info.values()) {
        if (
          exposure === "deferred" ||
          exposure === "codemode" ||
          (exposure === "direct" && active.has(name))
        )
          names.set(scriptName(name), name);
      }
      for (const [name, tool] of selected) {
        const key = scriptName(name);
        const other = names.get(key);
        if (other && other !== name) {
          const previous = selected.get(other);
          if (previous && previous.category !== tool.category)
            reject(previous.category, `Code Mode name conflict: ${other}`);
          reject(tool.category, `Code Mode exposes both ${other} and ${name} as tools.${key}`);
        } else names.set(key, name);
      }
    }
    for (const [category, group] of Map.groupBy(selected.values(), (tool) => tool.category)) {
      const pending = new Map<ToolDefinition, SelectedTool>();
      try {
        for (const tool of group) {
          const { source } = tool;
          const native = definition(tool, ctx.cwd, source, pi, guides, host.bindings);
          pending.set(native, tool);
          pi.registerTool(native);
          if (session.getToolDefinition(tool.name) !== native)
            throw new Error(`${source}/${tool.name} is unavailable in Pi's tool registry`);
        }
        for (const [native, tool] of pending) owned.set(native, tool);
      } catch (error) {
        for (const native of pending.keys()) guides.delete(native);
        unregister(session, pending);
        reject(category, error instanceof Error ? error.message : String(error));
      }
    }
    let refresh = false;
    for (const [name, linked] of linkedTools(selected)) {
      const tool = selected.get(name);
      const def = session.getToolDefinition(name);
      if (!tool || linked === tool || !def || !owned.has(def)) continue;
      refresh = true;
      Object.assign(tool, linked);
      def.description = linked.description;
      if (linked.promptSnippet) def.promptSnippet = linked.promptSnippet;
      if (linked.promptGuidelines) def.promptGuidelines = [...linked.promptGuidelines];
    }
    if (refresh) session.resourceLoader.getExtensions().runtime.refreshTools();
    const currentNames = pi.getActiveTools();
    if (active.size !== currentNames.length || currentNames.some((name) => !active.has(name)))
      pi.setActiveTools([...active]);
    if (errors.length) throw new Error(errors.join("; "));
  }
  pi.on("session_start", async (event, ctx) => {
    settings = await load("pi");
    const session = agentSession(pi);
    host = {
      session,
      interrupted: false,
      catalog: [],
      bindings: programBindings(session),
      configured: builtinSelection(session, ctx.cwd, event.reason === "reload"),
    };
    const owner = host;
    sources = createSources(
      settings,
      ({ kind, content, details }) => {
        if (host !== owner) return false;
        pi.sendMessage(
          { customType: kind, content, details, display: true },
          { triggerTurn: !owner.interrupted, deliverAs: "followUp" },
        );
        return true;
      },
      () => {
        const file = session.sessionManager.getSessionFile();
        return {
          AI_AGENT: process.env.AI_AGENT || "pi",
          PI_SESSION_ID: session.sessionManager.getSessionId(),
          ...(file && { PI_SESSION_FILE: file }),
          ...(session.model && { PI_PROVIDER: session.model.provider, PI_MODEL: session.model.id }),
          PI_REASONING_LEVEL: session.thinkingLevel,
        };
      },
    );
    dirty = true;
  });
  const invalidate = () => {
    dirty = true;
    revision++;
    clearLoading?.();
  };
  pi.on("model_select", invalidate);
  pi.on("tool_result", (event) => {
    if (event.parentToolCallId) return;
    const def = host?.session.getToolDefinition(event.toolName);
    const tool = def && owned.get(def);
    if (tool) return { details: withOrigin(tool, event.details) };
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    if (host && (dirty || needsDiscovery(host.catalog)))
      do {
        await select(ctx, ctx.model);
      } while (host && dirty);
  });
  pi.on("turn_start", () => host?.bindings.turns.set(true));
  pi.on("turn_end", () => host?.bindings.turns.set(false));
  pi.on("agent_end", async () => {
    host?.bindings.turns.set(false);
    await endTurn(sources);
  });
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
      if (!declarations.has(def.name) || host?.session.getToolDefinition(def.name) !== def)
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
  pi.on("session_tree", invalidate);
  pi.on("session_shutdown", async () => {
    revision++;
    host?.bindings.close();
    host = undefined;
    guides.clear();
    clearLoading?.();
    await Promise.all(Object.values(sources).map((s) => s.close()));
    sources = {};
  });
}
