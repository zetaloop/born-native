import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  catalogs,
  createSources,
  linkedTools,
  loadout,
  needsDiscovery,
  searchHistory,
} from "./catalog.ts";
import { presentation } from "./dsh-display.mjs";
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
    resolve = service.resolve;
  const categories = new WeakMap(),
    slots = new Map(),
    preparing = new WeakMap(),
    routes = new WeakMap();
  const agents = new Map();
  const failures = new WeakMap();
  const projections = new WeakMap();
  const postCall = new AsyncLocalStorage();
  const controls = new WeakSet(),
    modes = new WeakMap(),
    lists = new WeakMap();

  // Use the Host's image admission, attachment store and PTC output contract.
  const host = createRequire(process.argv[1]);
  const { createMcpToolDefinition } = host("@deepseek-ai/dsh-mcp-client");
  const { scrubbedParentEnv } = host("@deepseek-ai/dsh-subprocess");
  const { ToolExecutionPipeline, executeToolBatch } = host("@deepseek-ai/dsh-tools/pipeline");
  const { projectToolSchema } = host("@deepseek-ai/dsh-tools");
  const { appendPluginRecord, pluginRecordOf } = host("@deepseek-ai/dsh-session");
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
  const pipelines = new WeakMap();
  const grammars = new WeakMap();
  const specs = (defs) =>
    defs
      .filter((d) => !controls.has(d))
      .map((d) => ({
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
    }
    const turns = windows.get(s);
    if (e.type === "step/start") turns?.set(true);
    else if (e.type === "turn/end" || e.type === "step/end") turns?.set(false);
  });
  async function deliver(agent, notice) {
    if (!agents.has(agent)) return false;
    const policy = jobPolicies.get(service.get("job_list", agent)) ?? {};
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
    const nested = pipelines.get(service.selectExecutor(exec.agent));
    if (!nested) throw new Error("This DSH executor does not expose program bindings");
    const tools = specs(service.definitions(exec.agent, exec.toolSet));
    const session = exec.agent.session;
    let turns = windows.get(session);
    if (!turns) {
      turns = new ProgramTurns();
      windows.set(session, turns);
    }
    turns.set(true);
    let toolSet = exec.toolSet;
    if (mode === "snapshot") {
      const original = new Map(toolSet.view(exec.agent));
      toolSet = {
        view: (scope) => (scope === exec.agent ? original : new Map()),
      };
      routes.set(toolSet, routes.get(exec.toolSet));
    }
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
        const prep = await nested.prepare({
          name,
          arguments: args,
          signal,
          callId: `${exec.callId}/${++seq}`,
          rootCallId: exec.rootCallId,
          parent: exec.token,
          agent: exec.agent,
          toolSet,
        });
        const r = await nested.complete(
          prep.exec,
          prep.kind === "dispatch" ? await nested.dispatch(prep.exec) : prep,
        );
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
  function definition(
    { name, description, parameters, outputSchema, project, category, grammar },
    cwd,
  ) {
    const views = new WeakMap();
    const replacements = new WeakMap();
    const definition = createMcpToolDefinition(ctx, {
      name,
      rawName: name,
      description,
      inputSchema: parameters,
      outputSchema,
      async call(args, exec) {
        const tool = routes.get(exec.toolSet)?.get(name);
        if (!tool) throw new Error(`Tool ${name} is unavailable for this step`);
        const confirm = async (title, message) =>
          (await ctx.get("approval")?.request({
            agent: exec.agent,
            callId: exec.callId,
            toolName: name,
            reason: `${title}\n${message}`,
            signal: exec.signal,
          })) === "allowed-once";
        const fullAccess =
          ctx.get("sandboxPolicy")?.resolve({ session: exec.agent.session }).mode ===
          "danger-full-access";
        const needsApproval =
          !fullAccess &&
          tool.source !== "codex" &&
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
        const result = replacements.has(exec)
          ? await tool.project(args, replacements.get(exec), exec.signal)
          : await tool.call(args, exec.signal, {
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
            });
        const meta = presentation(tool, args, result, cwd);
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
      if (category === "codemode") controls.add(native);
      if (grammar) grammars.set(native, grammar);
      return native;
    }
    if (category === "codemode") controls.add(definition);
    if (grammar) grammars.set(definition, grammar);
    return definition;
  }

  // PTC's transport is owned by the executor, not by its registry of program bindings.
  const setExecutor = service.setExecutor,
    definitions = service.definitions;
  function provide(executor) {
    const owner = this.ctx.fiber.entry?.options?.name;
    const ptc = owner === "@deepseek-ai/dsh-tool-executor-ptc";
    if (!ptc && owner !== "@deepseek-ai/dsh-tool-executor-native")
      return setExecutor.call(this, executor);
    const nested = executor.pipeline;
    if (!ptc) {
      pipelines.set(executor, nested);
      return setExecutor.call(this, executor);
    }
    const root = new ToolExecutionPipeline(this.ctx, {
      get: (name, scope, step) => {
        const mode = modes.get(step);
        if (name === "run_code" && mode?.builtin && !mode.tools.has(name))
          return executor.requirePtcTransport();
        return mode?.tools.has(name) ? step.view(scope).get(name) : undefined;
      },
    });
    const adapter = {
      sections: executor.sections.map((s) => ({
        ...s,
        text: (defs) => {
          const mode = lists.get(defs);
          if (!mode) return typeof s.text === "function" ? s.text(defs) : s.text;
          if (s.name === "tools:sdk" && !mode.builtin)
            return mode.guided || !mode.tools.size ? "" : programCatalog(specs(defs));
          if (s.name === "tools:ptc-only") {
            const names = [...mode.tools.keys(), ...(mode.builtin ? ["run_code"] : [])];
            return names.length
              ? `Call ${names.map((n) => `\`${n}\``).join(" or ")} directly. Use the other tools from inside a program.`
              : "";
          }
          return typeof s.text === "function" ? s.text(defs) : s.text;
        },
      })),
      describe(defs) {
        const mode = lists.get(defs);
        if (!mode) return executor.describe(defs);
        const schemas = [
          ...(mode.builtin ? executor.describe(defs).schemas : []),
          ...[...mode.tools.values()].map((d) => projectToolSchema(d, false)),
        ];
        return { schemas, knownNames: schemas.map((d) => d.name) };
      },
      execute: (input) =>
        modes.has(input.toolSet)
          ? executeToolBatch(input, root, executor.maxParallel)
          : executor.execute(input),
    };
    pipelines.set(adapter, nested);
    return setExecutor.call(this, adapter);
  }
  function list(scope, step) {
    const defs = definitions.call(this, scope, step);
    const mode = modes.get(step);
    if (!mode) return defs;
    const visible = defs.filter((d) => !controls.has(d));
    lists.set(visible, mode);
    return visible;
  }

  function track(tool, options) {
    const dispose = register.call(this, tool, options);
    if (
      this.ctx.fiber.entry?.options?.name === "@deepseek-ai/dsh-tool-jobs" &&
      tool.name === "job_list"
    )
      jobPolicies.set(tool, this.ctx.fiber.config ?? {});
    const category = owners.get(this.ctx.fiber.entry?.options?.name);
    if (category) categories.set(tool, category);
    return dispose;
  }
  async function select(context) {
    const { agent, modelSelection, signal } = context;
    if (!Object.hasOwn(config.providers ?? {}, modelSelection.provider))
      return resolve.call(this, context);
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
    const candidates = new Set(),
      held = new Set();
    let base;
    function release() {
      base?.dispose();
      for (const tool of held) {
        const slot = slots.get(tool);
        if (--slot.steps === 0) {
          slots.delete(tool);
          slot.dispose();
        }
      }
      held.clear();
    }
    try {
      for (const group of groups)
        for (const t of group.tools) {
          const name = t.name;
          if (candidates.has(name) || (t.category === "codemode" && name === "run_code")) continue;
          candidates.add(name);
          let tool = this.get(name, agent) ?? this.get(name);
          if (!tool) {
            tool = definition(t, cwd);
            const dispose = ctx.get("tools").register(tool, {
              when: (step) => preparing.get(step)?.has(name) ?? false,
            });
            slots.set(tool, { dispose, steps: 0 });
          }
          const slot = slots.get(tool);
          if (slot) {
            slot.steps++;
            held.add(tool);
          }
        }
      preparing.set(context, candidates);
      base = await resolve.call(this, context);
      const admitted = base.view(agent);
      const registered = new Map(
        this.definitions(agent)
          .filter((d) => !slots.has(d))
          .map((d) => [d.name, categories.get(d)]),
      );
      const enabled = new Set([...admitted].filter(([, d]) => !slots.has(d)).map(([name]) => name));
      const allowed = new Set(admitted.keys());
      const control = groups.find((g) => g.category === "codemode");
      const originals =
        control && this.selectExecutor(agent).describe([...admitted.values()]).schemas;
      const hasPtc = originals?.some((s) => s.name === "run_code");
      if (hasPtc) {
        registered.set("run_code", "codemode");
        enabled.add("run_code");
      }
      if (hasPtc || control?.tools.some((t) => t.name === "run_code")) allowed.add("run_code");
      const plan = loadout(groups, registered, enabled, allowed);
      const linked = linkedTools(plan.tools);
      const external = new Map([...linked].map(([name, t]) => [name, definition(t, cwd)]));
      if (plan.errors.length) ctx.logger.warn(plan.errors.join("; "));
      const step = {
        dispose: () => {
          routes.delete(step);
          modes.delete(step);
          release();
        },
        view(scope) {
          const selected = new Map();
          for (const [name, current] of base.view(scope)) {
            if (!plan.active.has(name) || current !== admitted.get(name)) continue;
            selected.set(name, external.get(name) ?? current);
          }
          if (scope === agent && external.has("run_code"))
            selected.set("run_code", external.get("run_code"));
          return selected;
        },
      };
      routes.set(step, plan.tools);
      for (const t of linked.values()) {
        if (!t.describe) continue;
        const complete = specs([...step.view(agent).values()]);
        const direct = hasPtc ? [] : complete.map((d) => d.name);
        let guide = guides.get(t.name);
        if (
          !guide ||
          !isDeepStrictEqual(guide.tools, complete) ||
          !isDeepStrictEqual(guide.direct, direct)
        ) {
          guide = {
            tools: complete,
            direct,
            descriptions: await t.describe(complete, direct),
          };
          guides.set(t.name, guide);
        }
        const { descriptions } = guide;
        for (const [n, text] of Object.entries(descriptions))
          if (external.has(n)) external.get(n).description = text;
      }
      if (control && !control.error && control.tools.every((t) => plan.tools.get(t.name) === t)) {
        const selected = new Map([...external].filter(([, d]) => controls.has(d)));
        if (hasPtc && (selected.size || !plan.active.has("run_code")))
          modes.set(step, {
            tools: selected,
            guided: [...selected.keys()].every((name) => plan.tools.get(name).describe),
            builtin: hasPtc && plan.active.has("run_code") && !selected.has("run_code"),
          });
      }
      return step;
    } catch (e) {
      release();
      throw e;
    } finally {
      preparing.delete(context);
    }
  }

  async function close(agent) {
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
      const tool = exec.toolSet?.view(exec.agent).get(exec.name);
      return projections.get(tool)?.(exec, value);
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
        const decision = await postCall.run(exec, next);
        if (decision.kind === "accept" && Object.hasOwn(decision, "value"))
          await project(exec, decision.value);
        return decision;
      },
      { prepend: true },
    );
    const unlisten = ctx.on("agent/disposed", ({ agent }) => close(agent));
    const prevRegister = Object.getOwnPropertyDescriptor(service, "register");
    const prevResolve = Object.getOwnPropertyDescriptor(service, "resolve");
    const prevExecutor = Object.getOwnPropertyDescriptor(service, "setExecutor"),
      prevDefinitions = Object.getOwnPropertyDescriptor(service, "definitions");
    const prevGet = Object.getOwnPropertyDescriptor(service, "get"),
      get = service.get;
    // First-party post-execute hooks check their definition's identity with an unqualified get().
    function current(name, scope, step) {
      const exec = postCall.getStore();
      return get.call(
        this,
        name,
        scope,
        step ??
          (exec && exec.name === name && exec.agent === scope && routes.has(exec.toolSet)
            ? exec.toolSet
            : undefined),
      );
    }
    service.register = track;
    service.resolve = select;
    service.setExecutor = provide;
    service.definitions = list;
    service.get = current;
    return async () => {
      unwatch();
      unproject();
      unlisten();
      if (service.setExecutor === provide) {
        if (prevExecutor) Object.defineProperty(service, "setExecutor", prevExecutor);
        else delete service.setExecutor;
      }
      if (service.definitions === list) {
        if (prevDefinitions) Object.defineProperty(service, "definitions", prevDefinitions);
        else delete service.definitions;
      }
      if (service.get === current) {
        if (prevGet) Object.defineProperty(service, "get", prevGet);
        else delete service.get;
      }
      if (service.register === track) {
        if (prevRegister) Object.defineProperty(service, "register", prevRegister);
        else delete service.register;
      }
      if (service.resolve === select) {
        if (prevResolve) Object.defineProperty(service, "resolve", prevResolve);
        else delete service.resolve;
      }
      await Promise.all([...agents.keys()].map(close));
    };
  });
}
