import { createRequire } from "node:module";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  catalogs,
  createSources,
  endTurn,
  linkedTools,
  loadout,
  needsDiscovery,
  searchHistory,
} from "./catalog.ts";
import { presentation } from "./dsh-display.mjs";
import { nestedCall, withExecutionMode } from "./dsh-program.mjs";
import { withOrigin } from "./origin.ts";
import { approval } from "./permissions.ts";
import { applyStore, ProgramTurns, programCatalog } from "./program.ts";
import { readSettings } from "./settings.ts";
import { mcpContent } from "./source.ts";

export const name = "born-native-tools";

const owners = new Map(
  [
    ["tool-fs", "edit"],
    ["tool-fs-search", "grep"],
    ["tool-web", "search"],
    ["tool-bash", "shell"],
    ["tool-pwsh", "shell"],
    ["tool-jobs", "shell"],
    ["tool-bash-persistent", "shell"],
    ["tool-pwsh-persistent", "shell"],
  ].map(([plugin, category]) => [`@deepseek-ai/dsh-${plugin}`, category]),
);

export async function apply(ctx) {
  const settings = await readSettings("dsh");
  if (Object.keys(settings.providers ?? {}).length) {
    let current, detach;
    ctx.on("internal/service", (key, service) => {
      if (key !== "tools" || service === current) return;
      current = service;
      detach?.();
      detach = service ? attach(ctx, service, settings) : undefined;
    });
  }
  // Subscribe before the registry is provided: tools can register as soon as it activates.
  ctx.provide("bornNative", true);
}

function attach(ctx, service, config) {
  const register = service.register,
    setRoot = service.setRoot;
  const categories = new WeakMap(),
    offers = new WeakMap(),
    selections = new WeakMap();
  const attached = new Map();
  let registrations;
  const agents = new Map();
  const failures = new WeakMap();
  const projections = new WeakMap();

  // Use the Host's image admission, attachment store and PTC output contract.
  const host = createRequire(process.argv[1]);
  const { createMcpToolDefinition } = host("@deepseek-ai/dsh-mcp-client");
  const { scrubbedParentEnv } = host("@deepseek-ai/dsh-subprocess");
  const { ToolExecutionPipeline } = host("@deepseek-ai/dsh-tools/pipeline");
  const { projectToolSchema } = host("@deepseek-ai/dsh-tools");
  const { appendPluginRecord, pluginRecordOf } = host("@deepseek-ai/dsh-session-store");
  const recordType = "plugin:born-native/codemode-store";
  let storeProjection;
  function store(session) {
    return {
      async read() {
        if (!storeProjection) {
          const { z } = host("zod");
          storeProjection = ctx.get("sessionProjections").register({
            key: recordType,
            stateVersion: 1,
            stateSchema: z.record(z.string(), z.json()),
            init: () => ({}),
            apply(state, event) {
              const row = pluginRecordOf(event);
              return row?.type === recordType
                ? Object.fromEntries(applyStore(new Map(Object.entries(state)), row.data))
                : state;
            },
          });
        }
        return (await storeProjection).stateOf(session);
      },
      write: (delta) => appendPluginRecord(session, recordType, delta),
    };
  }
  const grammars = new WeakMap();
  const specs = (defs) =>
    Array.from(defs, (d) => ({
      ...projectToolSchema(d, false),
      ...(grammars.has(d) && { grammar: grammars.get(d) }),
      outputSchema: d.output.schema,
    }));
  const windows = new WeakMap();
  const jobPolicies = new WeakMap(),
    wakeCounts = new WeakMap(),
    interrupted = new WeakSet();
  ctx.on("agent/inbox/claimed", ({ agent, message }) => {
    if (message.source.kind === "user") wakeCounts.delete(agent);
  });
  ctx.on("session/event", (s, e) => {
    if (e.type === "turn/end") {
      const { reason } = e.data;
      if (reason.kind === "aborted" && reason.reason.kind === "user") interrupted.add(s);
      else if (reason.kind === "completed") interrupted.delete(s);
      for (const [agent, sessions] of agents)
        if (agent.session === s) for (const { sources } of sessions.values()) void endTurn(sources);
    }
    const turns = windows.get(s);
    if (e.type === "step/start") turns?.set(true);
    else if (e.type === "turn/end" || e.type === "step/end") turns?.set(false);
  });
  async function deliver(agent, notice) {
    if (!agents.has(agent)) return false;
    const policy = jobPolicies.get(registrations.get("job_list", agent)) ?? {};
    const raw =
      typeof notice.content === "string"
        ? [{ type: "text", text: notice.content }]
        : notice.content;
    const message = host("@deepseek-ai/dsh-llm").createUserMessage({
      content: raw.some((b) => b.type === "image")
        ? await ctx
            .get("attachments")
            .admitPromptContent(
              raw.map((b) =>
                b.type === "image" ? { type: "image", data: b.data, mediaType: b.mimeType } : b,
              ),
            )
        : raw,
      source: { kind: "born-native", form: "notice", summary: notice.kind },
    });
    const count = wakeCounts.get(agent) ?? 0;
    if (!agents.has(agent)) return false;
    if (
      agent.status === "idle" &&
      !interrupted.has(agent.session) &&
      policy.completionDelivery !== "quiet" &&
      (policy.maxConsecutiveWakes === undefined || count < policy.maxConsecutiveWakes)
    ) {
      if (policy.maxConsecutiveWakes !== undefined) wakeCounts.set(agent, count + 1);
      agent.followup(message);
    } else agent.inject(message);
    return true;
  }
  function bindings(exec, mode) {
    const view = selections.get(exec.agent);
    const tools = specs(view.bindings.values());
    const nested = new ToolExecutionPipeline(exec.agent.ctx, {
      get: (name) => (mode === "snapshot" ? view.bindings.get(name) : view.lookup(name)),
    });
    const session = exec.agent.session;
    let turns = windows.get(session);
    if (!turns) {
      turns = new ProgramTurns();
      windows.set(session, turns);
    }
    turns.set(true);
    let seq = 0;
    return {
      tools,
      sessionId: session.id,
      ready: turns.ready,
      notify: (text) =>
        exec.agent.inject(
          host("@deepseek-ai/dsh-llm").createUserMessage({
            content: [{ type: "text", text }],
            source: {
              kind: "born-native",
              form: "notice",
              summary: "Code Mode",
              callId: exec.callId,
            },
          }),
        ),
      store: store(exec.agent.session),
      async call(name, args, signal) {
        const r = await nestedCall(nested, exec, {
          name,
          arguments: args,
          signal,
          callId: `${exec.callId}/${++seq}`,
          rootCallId: exec.rootCallId,
          agent: exec.agent,
          toolStep: exec.toolStep,
        });
        for (const c of r.additionalContexts ?? []) exec.deferContext(c);
        if (r.concludesTurn) exec.concludeTurn();
        const content = await Promise.all(
          r.content.map(async (b) => {
            if (b.type !== "image") return b;
            const im = await ctx.get("attachments").readImage(b.attachment, signal);
            return {
              type: "image",
              data: Buffer.from(im.data).toString("base64"),
              mimeType: im.ref.mediaType,
            };
          }),
        );
        return {
          content,
          structuredContent: r.value,
          details: r.meta,
          isError: r.isError,
        };
      },
    };
  }
  function definition(tool, cwd) {
    const { name, description, parameters, outputSchema, project, category, grammar } = tool;
    const views = new WeakMap();
    const replacements = new WeakMap();
    const definition = createMcpToolDefinition(ctx, {
      name,
      rawName: name,
      description,
      inputSchema: parameters,
      outputSchema,
      async call(args, exec) {
        const request = {
          agent: exec.agent,
          callId: exec.callId,
          toolName: name,
          signal: exec.signal,
        };
        const confirm = async (title, message) =>
          (await ctx.get("approval")?.request({ ...request, reason: `${title}\n${message}` })) ===
          "allowed-once";
        const mode = ctx.get("sandboxPolicy")?.resolve({
          session: exec.agent.session,
          parent: exec.parent?.token,
        }).mode;
        const fullAccess = mode === "danger-full-access";
        const needsApproval =
          !fullAccess &&
          (tool.source !== "codex" || category === "browser") &&
          tool.source !== "dsh" &&
          approval(tool, args) !== "read";
        if (
          !replacements.has(exec) &&
          needsApproval &&
          !(await confirm(name, "This tool executes outside the session's file sandbox."))
        )
          throw new Error(`Permission denied for ${name}`);
        const history = () =>
          searchHistory(
            exec.agent.session
              .deriveMessages()
              .filter((m) => m.role !== "user" || m.source.kind === "user"),
          );
        const invoke = (permissionMode) =>
          tool.call(args, exec.signal, {
            ...((category === "shell" || category === "codemode") && {
              shellEnv: ctx.get("shellEnv")?.collect(exec),
            }),
            ...(category === "codemode" && {
              program: bindings(exec, tool.bindings),
            }),
            searchHistory: history,
            userText: () => history().at(-1)?.text,
            confirm,
            approved: fullAccess || needsApproval,
            permissionMode,
          });
        let result;
        if (replacements.has(exec))
          result = await tool.project(args, replacements.get(exec), exec.signal);
        else if (
          tool.source === "dsh" &&
          category === "codemode" &&
          args.sandbox_permissions !== undefined
        ) {
          // An imported run_code executes in the source, but its bindings run back in this Agent.
          const { approveEscalation, validateEscalationArgs } = host("@deepseek-ai/dsh-sandbox");
          const { sandbox_permissions: requestedMode, justification } = args;
          validateEscalationArgs(requestedMode, justification);
          const granted = await approveEscalation(
            { requestedMode, justification, effectiveMode: mode, subject: "program" },
            { ...request, approver: ctx.get("approval") },
          );
          result =
            granted === mode
              ? await invoke(mode)
              : await withExecutionMode(ctx, exec.token, granted, () => invoke(granted));
        } else result = await invoke(mode);
        const view = presentation(tool, args, result, cwd);
        const meta = exec.parent ? view : withOrigin(tool, view);
        // DSH programs receive a foreground process value even for a nonzero exit.
        const isError = !!result.isError && !(project && result.structuredContent !== undefined);
        if (isError)
          failures.set(exec, {
            ...(meta != null && { meta }),
            ...(project &&
              result.error && {
                error: result.error,
                ...(result.content.every((b) => b.type === "text") && {
                  content: result.content,
                }),
              }),
          });
        else views.set(args, meta);
        return {
          content: mcpContent(result.content),
          isError,
          ...(result.structuredContent !== undefined && {
            structuredContent: result.structuredContent,
          }),
        };
      },
    });
    definition.output.presentationMeta = (args) => {
      const meta = views.get(args);
      views.delete(args);
      return meta ?? null;
    };
    if (project) {
      const prepared = new WeakMap();
      const execute = async (args, exec) => {
        const envelope = await definition.execute(args, exec);
        const value = envelope.structuredContent;
        const content =
          definition.projectContent(exec, {
            isError: false,
            value: envelope,
            content: definition.output.render(args, envelope),
          }) ?? envelope.content;
        prepared.set(args, {
          value,
          content,
          meta: definition.output.presentationMeta(args, envelope),
        });
        return value;
      };
      const native = {
        name,
        description,
        parameters,
        execute,
        output: {
          schema: outputSchema,
          render(args, value) {
            const ready = prepared.get(args);
            if (!ready || !isDeepStrictEqual(ready.value, value))
              throw new Error(`Missing source projection for ${name}`);
            return ready.content;
          },
          presentationMeta(args) {
            return prepared.get(args).meta;
          },
        },
      };
      // DSH renders synchronously. Prepare a host policy's replacement with the source's own renderer.
      projections.set(native, async (exec, value) => {
        if (isDeepStrictEqual(prepared.get(exec.arguments)?.value, value)) return;
        replacements.set(exec, value);
        try {
          await execute(exec.arguments, exec);
        } finally {
          replacements.delete(exec);
        }
      });
      if (grammar) grammars.set(native, grammar);
      return native;
    }
    if (grammar) grammars.set(definition, grammar);
    return definition;
  }

  // The root exposes direct entries. PTC consumes the same selection as program bindings.
  function provide(root) {
    const owner = this.ctx.fiber.entry?.options?.name;
    if (
      owner !== "@deepseek-ai/dsh-tool-registry-native" &&
      owner !== "@deepseek-ai/dsh-tool-registry-ptc"
    )
      return setRoot.call(this, root);
    return setRoot.call(this, {
      include(source) {
        registrations = source;
        return root.include({
          get(name, scope) {
            const view = selections.get(scope);
            return view ? view.lookup(name) : source.get(name, scope);
          },
          getAll(scope) {
            const view = selections.get(scope);
            return view ? view.list(view.bindings) : source.getAll(scope);
          },
        });
      },
      get(name, scope) {
        const view = selections.get(scope);
        return view ? view.lookup(name, view.direct) : root.get(name, scope);
      },
      getAll(scope) {
        const view = selections.get(scope);
        return view ? view.list(view.direct) : root.getAll(scope);
      },
    });
  }

  function track(tool) {
    const dispose = register.call(this, tool);
    if (
      this.ctx.fiber.entry?.options?.name === "@deepseek-ai/dsh-tool-jobs" &&
      tool.name === "job_list"
    )
      jobPolicies.set(tool, this.ctx.fiber.config ?? {});
    const category = owners.get(this.ctx.fiber.entry?.options?.name);
    if (category) categories.set(tool, category);
    return dispose;
  }
  async function select(agent, modelSelection, signal) {
    selections.get(agent)?.removeGuide?.();
    selections.delete(agent);
    offers.delete(agent);
    if (!modelSelection || !Object.hasOwn(config.providers, modelSelection.provider)) return;
    const directory = ctx.get("workingDirectory");
    if (!directory) throw new Error("DSH has no working directory service");
    const cwd = await directory.ensure(agent, signal);
    const policy = ctx.get("sandboxPolicy")?.resolve({ session: agent.session });
    const mode = policy?.mode;
    const writableRoots = policy
      ? [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
      : [];
    let sessions = agents.get(agent);
    if (!sessions) {
      sessions = new Map();
      agents.set(agent, sessions);
    }
    const key = JSON.stringify([cwd, mode, writableRoots]);
    if (!sessions.has(key))
      sessions.set(key, {
        sources: createSources(config, {
          permissionMode: mode,
          writableRoots,
          environment: scrubbedParentEnv,
          shellEnv() {
            const registry = ctx.get("shellEnv"),
              profile = ctx.get("profileContext");
            return {
              DSH_SHELL: "1",
              DSH_SESSION_ID: agent.session.header.id,
              ...(registry && { DSH_HOME: registry.dshHome }),
              ...(profile && {
                DSH_PROFILE: profile.name,
                DSH_PROFILE_DIR: profile.dir,
                DSH_INSTALL_DIR: dirname(profile.installAnchor),
              }),
              ...(!process.getBuiltinModule("node:sea")?.isSea() && {
                DSH_NODE_EXECUTABLE: process.execPath,
              }),
            };
          },
          deliver: (notice) => deliver(agent, notice),
        }),
      });
    const state = sessions.get(key);
    const modelKey = JSON.stringify([modelSelection.provider, modelSelection.model]);
    if (state.catalog?.model !== modelKey || needsDiscovery(state.catalog.groups)) {
      const groups = await catalogs(
        config,
        modelSelection.provider,
        state.sources,
        cwd,
        async () => {
          const m = await ctx
            .get("llm")
            .resolveModelInfo(modelSelection.provider, modelSelection.model, signal);
          return {
            id: m.id,
            provider: modelSelection.provider,
            input: m.inputModalities ?? [],
          };
        },
      );
      signal.throwIfAborted();
      state.catalog = { model: modelKey, groups, guides: new Map() };
    }
    const { groups, guides } = state.catalog;
    signal.throwIfAborted();
    const program = service.get("run_code", agent);
    const original = registrations.getAll(agent);
    const registered = new Map(original.map((d) => [d.name, categories.get(d)]));
    const enabled = new Set(registered.keys());
    if (program) {
      registered.set(program.name, "codemode");
      enabled.add(program.name);
    }
    // Newly named tools enter at the global layer so scoped DSH restrictions apply to them too.
    const extra = new Map(),
      candidates = new Map();
    for (const group of groups)
      for (const tool of group.tools) {
        if (registered.has(tool.name) || tool.name === "run_code") continue;
        const inherited = registrations.get(tool.name);
        if (inherited) registered.set(tool.name, categories.get(inherited));
        else {
          const def = definition(tool, cwd);
          candidates.set(tool, def);
          extra.set(tool.name, def);
        }
      }
    offers.set(agent, extra);
    const admitted = new Map(registrations.getAll(agent).map((d) => [d.name, d]));
    const allowed = new Set(admitted.keys());
    if (
      program ||
      groups.some((g) => g.category === "codemode" && g.tools.some((t) => t.name === "run_code"))
    )
      allowed.add("run_code");
    const plan = loadout(groups, registered, enabled, allowed);
    if (plan.errors.length) ctx.logger.warn(plan.errors.join("; "));
    const linked = linkedTools(plan.tools);
    const direct = new Map(),
      bound = new Map();
    for (const name of plan.active) {
      const tool = linked.get(name);
      let def = name === "run_code" ? program : admitted.get(name);
      if (tool) {
        def = candidates.get(plan.tools.get(name)) ?? definition(tool, cwd);
        def.description = tool.description;
      }
      const control = def === program || tool?.category === "codemode";
      if (!control) bound.set(name, def);
      if (!program || control) direct.set(name, def);
    }
    const view = {
      direct,
      bindings: bound,
      lookup(name, entries = bound) {
        if (name !== "run_code" && registrations.get(name, agent) !== admitted.get(name)) return;
        return entries.get(name);
      },
      list(entries) {
        return [...entries.values()].filter((d) => this.lookup(d.name, entries) === d);
      },
    };
    let complete;
    for (const t of linked.values()) {
      if (t.category !== "codemode") continue;
      complete ??= specs(bound.values());
      if (!t.describe) {
        if (program) direct.get(t.name).description += `\n\n${programCatalog(complete)}`;
        continue;
      }
      const names = program ? [] : [...bound.keys()];
      let guide = guides.get(t.name);
      if (
        !guide ||
        !isDeepStrictEqual(guide.tools, complete) ||
        !isDeepStrictEqual(guide.direct, names)
      ) {
        guide = { tools: complete, direct: names, descriptions: await t.describe(complete, names) };
        guides.set(t.name, guide);
      }
      for (const [n, text] of Object.entries(guide.descriptions))
        if (linked.has(n)) (direct.get(n) ?? bound.get(n)).description = text;
    }
    if (program && direct.get(program.name) === program && direct.size > 1) {
      const prompt = agent.ctx.get("systemPrompt");
      view.removeGuide = prompt.section({
        name: "tools:ptc-only",
        order: prompt.getSectionOrder("PTC_ONLY"),
        interpolate: false,
        text: `Call ${[...direct.keys()].map((n) => `\`${n}\``).join(" or ")} directly. Use the other tools from inside a program.`,
      });
    }
    selections.set(agent, view);
  }

  function watch({ agent }) {
    const original = agent.preStep;
    // The loop captures ToolStep before emitting agent/pre-step.
    async function prepare(...args) {
      let model;
      do {
        model = agent.model.current();
        await select(agent, model, agent.phase.abort.signal);
      } while (!isDeepStrictEqual(model, agent.model.current()));
      return original.apply(agent, args);
    }
    agent.preStep = prepare;
    attached.set(agent, () => {
      if (agent.preStep === prepare) delete agent.preStep;
      selections.get(agent)?.removeGuide?.();
      selections.delete(agent);
      offers.delete(agent);
    });
  }

  async function close(agent) {
    attached.get(agent)?.();
    attached.delete(agent);
    const sessions = agents.get(agent);
    agents.delete(agent);
    if (sessions)
      await Promise.all(
        [...sessions.values()].flatMap(({ sources }) =>
          Object.values(sources).map((a) => a.close()),
        ),
      );
  }
  return ctx.effect(() => {
    function project(exec, value) {
      return projections.get(exec.definition)?.(exec, value);
    }
    const unwatch = ctx.on(
      "tools/execute",
      async (exec, next) => {
        const result = await next();
        if (!result.isError) await project(exec, result.value);
        const failure = failures.get(exec);
        return result.isError && result.error?.info?.code === "MCP_TOOL_ERROR" && failure
          ? { ...result, ...failure }
          : result;
      },
      { prepend: true },
    );
    const unproject = ctx.on(
      "tools/post-execute",
      async (exec, _result, next) => {
        const decision = await next();
        if (decision.kind === "accept" && Object.hasOwn(decision, "value"))
          await project(exec, decision.value);
        return decision;
      },
      { prepend: true },
    );
    const unlisten = ctx.on("agent/disposed", ({ agent }) => close(agent));
    const created = ctx.on("agent/created", watch);
    const remove = ctx.get("tools").include({
      get: (name, scope) => offers.get(scope)?.get(name),
      getAll: (scope) => [...(offers.get(scope)?.values() ?? [])],
    });
    service.register = track;
    service.setRoot = provide;
    return async () => {
      unwatch();
      unproject();
      created();
      unlisten();
      remove();
      if (service.register === track) delete service.register;
      if (service.setRoot === provide) delete service.setRoot;
      await Promise.all([...attached.keys()].map(close));
    };
  });
}
