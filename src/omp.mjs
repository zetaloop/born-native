import { AsyncLocalStorage } from "node:async_hooks";

import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { BUILTIN_TOOLS } from "@oh-my-pi/pi-coding-agent/tools";
import { normalizeToolName } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";

import {
  catalogs,
  createSources,
  endTurn,
  linkedTools,
  loadout,
  needsDiscovery,
  searchHistory,
} from "./catalog.ts";
import { loading } from "./loading.ts";
import { evalBindings } from "./omp-eval.mjs";
import { renderHistory, toolRenderers } from "./omp-render.mjs";
import { withOrigin } from "./origin.ts";
import { approval } from "./permissions.ts";
import { branchStore, ProgramTurns } from "./program.ts";
import { readSettings } from "./settings.ts";
import { inlineFiles, inlineResult, ompResult } from "./source.ts";

const programmatic = new AsyncLocalStorage();

const builtins = {
  edit: ["read", "write", "edit", "ast_edit", "lsp", "resolve", "reject"],
  shell: ["bash", "wait"],
  grep: ["grep", "glob", "find", "ast_grep"],
  search: ["web_search"],
  codemode: ["eval"],
};
const categories = new Map(
  Object.entries(builtins).flatMap(([category, names]) => names.map((name) => [name, category])),
);

// The extension facade exposes metadata. The session owns the live implementations and shell mounts.
function hostSession(omp) {
  const prototype = omp.pi.AgentSession.prototype,
    original = prototype.getAllToolInfos;
  let session;
  try {
    prototype.getAllToolInfos = function () {
      session = this;
      return original.call(this);
    };
    omp.getAllTools();
  } finally {
    prototype.getAllToolInfos = original;
  }
  if (!session) throw new Error("Cannot access OMP's session tool registry");
  return session;
}

function definition(name, tool, cwd, bindings, stage) {
  return {
    name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    outputSchema: tool.outputSchema,
    approval: (args) => approval(tool, args),
    defaultInactive: true,
    ...toolRenderers({ ...tool, name: tool.nativeName.replaceAll(".", "_") }, cwd),
    loadMode: "essential",
    ...(tool.grammar && {
      customFormat: { syntax: "lark", definition: tool.grammar },
    }),
    async execute(id, args, signal, update, ctx) {
      const nested = programmatic.getStore() === true;
      const history = () =>
        searchHistory(
          ctx.sessionManager
            .getBranch()
            .filter((e) => e.type === "message")
            .map((e) => e.message),
        );
      const result = await tool.call(args, signal, {
        shellEnv: { PI_TOOL_CALL_ID: id },
        display: "rows",
        ...(tool.category === "browser" && {
          confirm: (title, message) => ctx.ui.confirm(title, message, { signal }),
        }),
        structured: nested,
        ...(!nested &&
          tool.source === "omp" &&
          tool.nativeName === "read" && {
            media: {
              sessionId: ctx.sessionManager.getSessionId(),
              artifactsDir: ctx.sessionManager.getArtifactsDir(),
              supportsVideoRead: ctx.model?.compat?.supportsVideoRead === true,
            },
          }),
        ...(stage && { stage: (finish) => stage(id, tool, finish) }),
        ...(tool.category === "codemode" && {
          program: bindings(id, ctx, tool.bindings, tool.source),
        }),
        ...(update && { update: (partial) => update(inlineFiles(partial)) }),
        searchHistory: history,
        userText: () => history().at(-1)?.text,
      });
      if (nested) return inlineResult(ompResult(result));
      const visible = inlineFiles(result);
      return { ...visible, details: withOrigin(tool, visible.details) };
    },
  };
}

export default async function bornNative(omp) {
  const settings = await readSettings("omp");
  let session, registry, toolSession, sources, requested;
  let catalog = [];
  const changed = new Map(),
    owned = new Map(),
    proposals = new Map();
  // OMP runs session commands in its native shell even behind an imported bash.
  function stage(id, tool, finish) {
    const key = `born-native:${id}`;
    proposals.set(key, tool);
    session.toolChoiceQueue.registerPendingInvoker(key, tool.name, async (decision) => {
      const result = await finish(decision);
      session.toolChoiceQueue.removePendingInvoker(key);
      proposals.delete(key);
      return result;
    });
  }
  const restoreDocs = [];
  let releaseEval, releaseHistory;
  const turns = new ProgramTurns();
  let queue = Promise.resolve();
  function programTools() {
    return session.getEvalBridgeToolNames().flatMap((name) => {
      const t = session.getToolForEvalBridge(name);
      return !t || name !== t.name || owned.get(name)?.program || name === "eval"
        ? []
        : [
            {
              name,
              description: t.description,
              parameters: toolWireSchema(t),
              ...(t.customFormat?.syntax === "lark" && {
                grammar: t.customFormat.definition,
              }),
              outputSchema: t.outputSchema,
            },
          ];
    });
  }
  function bindings(parentToolCallId, ctx, mode, source) {
    const tools = programTools();
    let scope = toolSession;
    if (mode === "snapshot") {
      const original = new Map(tools.map((t) => [t.name, session.getToolForEvalBridge(t.name)]));
      scope = Object.assign(Object.create(toolSession), {
        getToolForEvalBridge: (name) => original.get(name),
        getToolByName: (name) => original.get(name),
      });
    }
    return {
      tools,
      sessionId: ctx.sessionManager.getSessionId(),
      ready: turns.ready,
      notify: (text, hidden) =>
        omp.sendMessage({
          customType: "codemode-notify",
          content: text,
          display: !hidden,
          details: { toolCallId: parentToolCallId },
        }),
      store: branchStore(
        () => ctx.sessionManager.getBranch(),
        (type, data) => omp.appendEntry(type, data),
      ),
      async call(name, args, signal) {
        const value = await callSessionTool(name, args, {
          session: scope,
          parentToolCallId,
          signal,
        });
        const text = typeof value === "string" ? value : (value?.text ?? JSON.stringify(value));
        const { structuredContent = value } = value?.details ?? {};
        return {
          content: [
            { type: "text", text },
            ...(value?.images ?? []).map((i) => ({ ...i, type: "image" })),
          ],
          ...(source === "omp" ? { details: value?.details } : { structuredContent }),
          isError: value?.hasError === true,
        };
      },
    };
  }

  function restore(enabled, mounted) {
    for (const restore of restoreDocs.splice(0)) restore();
    for (const [name, prior] of owned) {
      if (omp.extension.tools.get(name) === prior.registration) omp.extension.tools.delete(name);
      if (registry.get(name) !== prior.installed) {
        changed.delete(name);
        continue;
      }
      if (prior.original) registry.set(name, prior.original);
      else registry.delete(name);
      session.setToolBuiltIn(name, !!prior.original);
    }
    for (const [name, prior] of changed) {
      if (prior.enabled) enabled.add(name);
      else enabled.delete(name);
      if (prior.mounted) mounted.add(name);
      else mounted.delete(name);
    }
    changed.clear();
    owned.clear();
  }

  async function select(next, context) {
    const { cwd } = context;
    const enabled = new Set(session.getEnabledToolNames()),
      mounted = new Set(session.getMountedToolCommandNames());
    for (const [name, prior] of changed)
      if (prior.enabled) enabled.add(name);
      else enabled.delete(name);
    const registered = new Map(
      omp
        .getAllTools()
        .map((t) => [
          t.name,
          t.sourceInfo.source === "builtin" ? categories.get(t.name) : undefined,
        ]),
    );
    for (const [name, prior] of owned) {
      if (registry.get(name) !== prior.installed) continue;
      if (prior.original) registered.set(name, categories.get(name));
      else registered.delete(name);
    }
    const pending = new Set();
    const clear = context.hasUI
      ? loading(pending, (text) => context.ui.setStatus("born-native", text))
      : () => {};
    let groups;
    try {
      groups = await catalogs(
        settings,
        next?.provider,
        sources,
        cwd,
        () => next,
        normalizeToolName,
        pending,
      );
    } finally {
      clear();
    }
    if (next !== session.model) return;
    return install(groups, cwd, enabled, mounted, registered);
  }
  async function install(groups, cwd, enabled, mounted, registered) {
    const plan = loadout(groups, registered, enabled);
    catalog = groups;
    const selected = linkedTools(plan.tools);
    const paired =
      selected.get("resolve")?.source === "omp" && selected.get("reject")?.source === "omp";
    const commands =
      plan.active.has("bash") &&
      toolSession.toolCommands &&
      (selected.get("bash")?.source === "omp" || paired);
    for (const [key, t] of proposals)
      if (!commands || t.disconnected?.() || selected.get(t.name)?.source !== t.source) {
        session.toolChoiceQueue.removePendingInvoker(key);
        proposals.delete(key);
      }
    if (
      !owned.size &&
      !changed.size &&
      !plan.tools.size &&
      enabled.size === plan.active.size &&
      [...enabled].every((n) => plan.active.has(n))
    ) {
      if (plan.errors.length) throw new Error(plan.errors.join("; "));
      return;
    }
    restore(enabled, mounted);
    const remember = (name) => {
      if (!changed.has(name))
        changed.set(name, {
          enabled: enabled.has(name),
          mounted: mounted.has(name),
        });
    };
    try {
      for (const [name, tool] of selected) {
        remember(name);
        const original = registry.get(name);
        const def = definition(name, tool, cwd, bindings, tool.deferrable && commands && stage);
        if (tool.deferrable && paired) def.deferrable = true;
        omp.registerTool(def);
        const registration = omp.extension.tools.get(name);
        const installed = registry.get(name);
        if (
          !installed ||
          installed === original ||
          session.extensionRunner.getRegisteredTool(name) !== registration
        ) {
          if (registration?.definition === def) omp.extension.tools.delete(name);
          throw new Error(`OMP did not accept ${name}`);
        }
        // The OMP extension wrapper omits the programmatic flag from ExtensionContext.
        const execute = installed.execute.bind(installed);
        installed.execute = (id, args, signal, update, context) =>
          programmatic.run(context?.programmatic === true, () =>
            execute(id, args, signal, update, context),
          );
        owned.set(name, {
          original,
          installed,
          registration,
          program: tool.category === "codemode",
        });
      }
      for (const n of new Set([...enabled, ...plan.active]))
        if (enabled.has(n) !== plan.active.has(n)) remember(n);
      if (!plan.active.has("read") || owned.has("read")) {
        for (const name of ["eval", "write"]) {
          if (!plan.active.has(name) || owned.has(name) || !session.hasBuiltInTool(name)) continue;
          const tool = registry.get(name);
          const original = Object.getOwnPropertyDescriptor(tool, "description");
          const helper = name === "eval" && releaseEval?.readsTopics;
          const view = await BUILTIN_TOOLS[name](
            Object.assign(Object.create(toolSession), {
              isToolActive: (n) => (n === "read" ? !!helper : toolSession.isToolActive(n)),
            }),
          );
          const get = () =>
            helper
              ? `${view.description}\nUse the eval read() helper for help:// topics.`
              : view.description;
          Object.defineProperty(tool, "description", {
            configurable: true,
            enumerable: true,
            get,
          });
          restoreDocs.push(() => {
            if (Object.getOwnPropertyDescriptor(tool, "description")?.get !== get) return;
            if (original) Object.defineProperty(tool, "description", original);
            else delete tool.description;
          });
        }
      }
      // setActiveTools drains OMP's asynchronous extension registrations.
      await omp.setActiveTools([...plan.active]);
      await session.setActiveToolPresentation(
        [...plan.active],
        [...mounted].filter((n) => plan.active.has(n) && !owned.has(n)),
      );
      const admitted = new Set(session.getEnabledToolNames());
      if (commands && paired) {
        admitted.add("resolve");
        admitted.add("reject");
      }
      const missing = [...selected.values()].filter((t) => !admitted.has(t.name));
      if (missing.length)
        return install(
          groups.map((g) => {
            const t = missing.find((t) => g.tools.some((item) => item.name === t.name));
            return t
              ? {
                  ...g,
                  error: `OMP did not expose ${t.name}; use an alias for ${t.source}/${t.nativeName}`,
                }
              : g;
          }),
          cwd,
          enabled,
          mounted,
          registered,
        );
      for (const t of selected.values()) {
        if (!t.describe) continue;
        const tools = programTools();
        const descriptions = await t.describe(
          tools,
          session.getActiveToolNames().filter((n) => tools.some((s) => s.name === n)),
        );
        for (const [n, text] of Object.entries(descriptions)) {
          const item = owned.get(normalizeToolName(n));
          if (item) item.registration.definition.description = text;
        }
      }
    } catch (error) {
      restore(enabled, mounted);
      await session.setActiveToolPresentation([...enabled], [...mounted]);
      throw error;
    }
    if (plan.errors.length) throw new Error(plan.errors.join("; "));
  }
  function refresh(context) {
    const next = session.model;
    if (requested === next && !needsDiscovery(catalog)) return queue;
    catalog = [];
    requested = next;
    queue = queue
      .catch(() => {})
      .then(async () => {
        if (next !== requested) return;
        await session.runToolRegistryMutation(() => select(next, context));
      });
    return queue;
  }
  async function close() {
    turns.set(false);

    await queue.catch(() => {});
    for (const key of proposals.keys()) session.toolChoiceQueue.removePendingInvoker(key);
    proposals.clear();
    releaseHistory?.();
    releaseHistory = undefined;
    releaseEval?.close();
    releaseEval = undefined;
    if (session && (changed.size || owned.size)) {
      const enabled = new Set(session.getEnabledToolNames()),
        mounted = new Set(session.getMountedToolCommandNames());
      restore(enabled, mounted);
      await session.setActiveToolPresentation([...enabled], [...mounted]);
    }
    const previous = sources;
    sources = requested = undefined;
    catalog = [];
    await Promise.all(Object.values(previous ?? {}).map((s) => s.close()));
    queue = Promise.resolve();
  }
  async function start(_event, context) {
    await close();
    session = hostSession(omp);
    if (context.ui.supportsEditor) releaseHistory = await renderHistory(session, categories);
    if (session.restrictToolNames || !Object.keys(settings.providers ?? {}).length) return;
    toolSession = session
      .getAllToolNames()
      .filter((n) => session.hasBuiltInTool(n))
      .map((n) => session.getToolByName(n)?.session)
      .find((s) => s?.toolRegistry instanceof Map);
    registry = toolSession?.toolRegistry;
    if (!registry) throw new Error("OMP did not expose this session's tool registry");
    releaseEval = evalBindings(session, toolSession);
    const owner = createSources(settings, {
      shellEnv: () => ({
        AGENT: "1",
        PI_SESSION_ID: session.sessionManager.getSessionId(),
        PI_SESSION_FILE: session.sessionManager.getSessionFile() ?? "",
      }),
      deliver({ kind, content, details }) {
        if (sources !== owner) return false;
        omp.sendMessage(
          { customType: kind, content, details, display: true },
          { deliverAs: "aside", triggerTurn: true },
        );
        return true;
      },
    });
    sources = owner;
  }
  omp.on("session_start", start);
  omp.on("turn_start", () => turns.set(true));
  omp.on("turn_end", () => turns.set(false));
  omp.on("agent_end", async () => {
    turns.set(false);
    if (sources) await endTurn(sources);
  });
  omp.on("session_switch", start);
  omp.on("before_agent_start", async (_event, context) => {
    if (sources)
      do {
        await refresh(context);
      } while (sources && requested !== session.model);
  });
  omp.on("session_shutdown", close);
}
