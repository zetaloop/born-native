import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { spawnSync } from "cross-spawn";

import { grokProgram } from "./grok-program.mjs";
import { hookBundle } from "./grok-runtime.mjs";
import { serve } from "./worker.mjs";

function factories(bundle) {
  // Use the installed tool factories without starting the daemon that owns chat storage.
  hookBundle(
    bundle,
    (source) => `${source}init_managed_local_feature_flags();
// Execute uses Grok's workflow runtime, but the calling host owns agent delegation.
agentShape = agentShape.bind(null, undefined);
module.exports={createGrokStitchOptions,createGrokGitExecutor,createContext,createReadTool,createWriteTool,createDeleteTool,createStrReplaceTool,createEditNotebookTool,createGrepTool,createGlobTool,createShellTool,createAwaitTool,createGrokFeatures,createHeadlessHooksOverlay,startGrokHostServer,HeadlessBackgroundWorkRegistry,toProtoBackgroundTaskCompletion,renderBackgroundCompletionsNotification,conversationIdKey,turnIdKey,ConversationStateHandle,ConversationStateStructure,toRedactedConversationStateStructure,InMemoryBlobStore,PrivacyMode,MANAGED_LOCAL_FEATURE_FLAGS,FileOperationLockManager,InteractionHandler,buildDescriptionGeneratorProps,toolHookMode,getToolPreToolUse,raisingToolHooks,
  createWebSearchTool,createWebFetchTool,createSmartModeWebFetchReviewGate,Responses,loadPackagedPermissionRules,CustomToolCallError,ToolErrorClassification,
  createGrokExecuteService,createExecuteTool,SessionWorkspaceRegistry,createNoopHeadlessMcpLease,HeapGuard,ExecuteOutcome,LEGACY_LOCAL_WAKEUP_CONVERSATION_ID,requestModelNameKey,McpToolNotFoundError,
  setPowerShellEnv(getEnv) {
    const render = wrapperCommandAndDump;
    wrapperCommandAndDump = (...args) => powerShellEnvAssignments(getEnv()) + render(...args);
  }
};`,
  );
  return createRequire(import.meta.url)(bundle);
}

async function agentHost(cwd) {
  const { paired } = await import("../dist/stdio.js");
  const entry = new URL("./grok-host.mjs", import.meta.url);
  const env = { ...process.env, GROK_AGENT_HOST_NODE_ARGS: `--import=${entry}` };
  return paired("grok", ["agent", "--no-leader", "stdio"], cwd, env, undefined, async (request) => {
    const { authMethods } = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    if (authMethods.some((auth) => auth.id === "cached_token"))
      await request("authenticate", { methodId: "cached_token", _meta: { headless: true } });
    // Authentication alone doesn't start agent-host. Listing the workspace starts it without creating a chat.
    await request("session/list", { cwd });
  });
}

await serve(async (send) => {
  const [, , bundle, addonPath, shell] = process.argv;
  const g = factories(bundle),
    cwd = process.cwd(),
    id = randomUUID(),
    home = homedir();
  const inspect = spawnSync("grok", ["inspect", "--json"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (inspect.error) throw inspect.error;
  if (inspect.status !== 0)
    throw new Error(inspect.stderr.trim() || "Grok workspace inspection failed");
  const { projectTrusted } = JSON.parse(inspect.stdout);
  const log = (text) => console.error(text);
  const host = await g.startGrokHostServer({ addonPath, env: process.env, log });
  const features = g.createGrokFeatures({ localLoop: true, hooks: { env: process.env } });
  const hookService = features.hooks.serve(host, { userHome: home, log });
  const jobs = new g.HeadlessBackgroundWorkRegistry();
  const scope = new AsyncLocalStorage();
  const program = grokProgram(g, scope, send, id, cwd);
  // PowerShell restores its environment from the previous command after process startup.
  const shellEnv = () => scope.getStore()?.shellEnv ?? {};
  g.setPowerShellEnv(shellEnv);
  const projectDir = join(tmpdir(), `born-native-grok-${id}`),
    terminalsFolder = join(projectDir, "terminals");
  let hint = shell;
  if (
    process.platform === "win32" &&
    (shell === "bash" || (!shell && process.env.MSYSTEM && !process.env.EXEPATH))
  ) {
    const git = spawnSync("git", ["var", "GIT_SHELL_PATH"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (git.status === 0) hint = join(dirname(git.stdout.trim()), "bash.exe");
  }
  const waits = new Map();
  function notify() {
    const awaiting = new Set(waits.values());
    const held = [],
      pending = [];
    for (const notice of jobs.pull(id)) {
      if (awaiting.has(notice.id)) held.push(notice.id);
      else pending.push(notice);
    }
    for (const notice of jobs.pull(g.LEGACY_LOCAL_WAKEUP_CONVERSATION_ID)) {
      send({ method: "program/end", params: { token: notice.payload.toolCallId } });
      pending.push(notice);
    }
    jobs.nack(held, { requeue: true });
    jobs.ack(pending.map((n) => n.id));
    if (pending.length)
      send({
        method: "notice",
        params: {
          content: g.renderBackgroundCompletionsNotification(
            pending.map((n) => g.toProtoBackgroundTaskCompletion(n.payload)),
          ),
        },
      });
  }
  jobs.setOnCompletionEnqueued(notify);
  const hooks = hookService.createHookExecutor({
    sessionId: id,
    workspacePath: cwd,
    workspaceTrusted: projectTrusted === true,
    approvalMode: () => "ask-every-time",
    backgroundWorkRegistry: jobs,
  });
  const calls = new Map(),
    decisions = new Map();
  let agent, rules;
  async function requestHost(method, args, signal) {
    try {
      const previous = agent;
      if (previous && (await previous).disconnected && agent === previous) {
        void (await previous).close();
        agent = undefined;
      }
      agent ??= agentHost(cwd).catch((error) => {
        agent = undefined;
        throw error;
      });
      return await (await agent).request(method, args, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new g.CustomToolCallError(g.ToolErrorClassification.PROVIDER_ERROR, {
        clientVisibleErrorMessage: error.message,
        modelVisibleErrorMessage: error.message,
        error: error.message,
      });
    }
  }
  async function ask(op) {
    const cell = scope.getStore();
    if (cell?.name === "Execute" && cell.approved) return { approved: true };
    const signal = calls.get(op.toolCallId);
    if (!signal || signal.aborted) return { approved: false };
    const key = randomUUID(),
      pending = Promise.withResolvers();
    decisions.set(key, pending);
    const cancel = () => pending.resolve(false);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      send({
        method: "approval",
        id: key,
        params: {
          call: op.toolCallId,
          cwd,
          name: op.hookToolName ?? op.type,
          path: op.details?.path ?? op.details?.workingDirectory,
          command: op.details?.command,
          reason: [
            op.details?.command,
            op.details?.path ?? op.details?.workingDirectory,
            op.details?.reason,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      });
      return (await pending.promise)
        ? { approved: true }
        : { approved: false, reason: "Permission denied by the calling session" };
    } finally {
      signal.removeEventListener("abort", cancel);
      decisions.delete(key);
    }
  }
  const stitch = g.createGrokStitchOptions(
    {
      localLoop: true,
      agentsDir: process.env.GROK_HOME || join(home, ".grok"),
      env: process.env,
      toolResultHost: host,
      mediaHost: host,
      sessionWorkspaces: program.workspaces,
      sessionAccessors: program.sessions,
      permissions: {
        mode: "provider",
        provider: { requestApproval: ask, requestReadApproval: ask, requestToolApproval: ask },
        permissions: {
          getPermissions: async () => ({
            allow: [],
            deny: [],
            approvalMode: "ask-every-time",
            readBoundary: "workspace",
            userConfiguredPolicy: {
              type:
                scope.getStore()?.permissionMode === "danger-full-access"
                  ? "insecure_none"
                  : scope.getStore()?.permissionMode === "read-only"
                    ? "workspace_readonly"
                    : "workspace_readwrite",
            },
          }),
        },
      },
    },
    features,
  );
  const factory = stitch.createAgentHostExec({
    workspacePaths: [cwd],
    ripgrepPath: dirname(bundle),
    projectDir,
    configureSession: () => ({
      overrides: {
        userTerminalHint: hint,
        shellExtraEnvProvider(_ctx, command) {
          command.requestScopedEnv = { ...command.requestScopedEnv, ...shellEnv() };
        },
      },
    }),
    wrapResources: ({ provider }) =>
      g.createHeadlessHooksOverlay({
        provider,
        hookExecutor: hooks.hookExecutor,
        toolHookPolicy: stitch.toolHookPolicy,
        context: {
          conversation_id: id,
          generation_id: id,
          model: "grok",
          model_id: "grok",
          model_params: [],
        },
      }),
  });
  const resources = factory.createResources({
    sessionId: id,
    rootSessionId: id,
    mcpLease: program.lease,
    backgroundWorkRegistry: jobs,
    gitExecutor: g.createGrokGitExecutor(),
  });
  await hooks.hookExecutor.whenConfigReady();
  const store = new g.InMemoryBlobStore(),
    format = {},
    version = "latest",
    flags = g.MANAGED_LOCAL_FEATURE_FLAGS;
  const state = new g.ConversationStateHandle(
    store,
    g.toRedactedConversationStateStructure(
      new g.ConversationStateStructure(),
      g.PrivacyMode.NO_STORAGE,
    ),
    undefined,
    format,
  );
  const locks = new g.FileOperationLockManager(),
    interaction = new g.InteractionHandler(
      {
        async query(_ctx, { id, query }) {
          const search = query.case === "webSearchRequestQuery";
          if (!search && query.case !== "webFetchRequestQuery")
            throw new Error(`Unknown Grok interaction: ${query.case}`);
          const { args } = query.value;
          const target = search ? args.searchTerm : args.url;
          const policy = await (rules ??= g.loadPackagedPermissionRules(cwd));
          const decision = search ? policy?.checkWebSearch(target) : policy?.checkWebFetch(target);
          const original = scope.getStore().args;
          let allowed = decision?.decision !== "deny";
          let reason = decision?.reason;
          if (
            allowed &&
            (target !== (search ? original.search_term : original.url) ||
              query.value.hookApprovalRequirement ||
              query.value.smartModeApproval ||
              decision?.decision === "ask")
          ) {
            const reply = await ask({
              type: search ? "WebSearch" : "WebFetch",
              toolCallId: args.toolCallId,
              details: { reason: target },
            });
            allowed = reply.approved;
            reason = reply.reason;
          }
          if (search)
            return allowed
              ? g.Responses.webSearchApproved(id)
              : g.Responses.webSearchRejected(id, reason);
          return allowed
            ? g.Responses.webFetchApproved(id)
            : g.Responses.webFetchRejected(id, reason);
        },
        sendUpdate: async (_ctx, { message }) => {
          if (message.case !== "toolCallDelta") return;
          const { callId, toolCallDelta } = message.value,
            delta = toolCallDelta?.delta;
          if (
            delta?.case === "shellToolCallDelta" &&
            ["stdout", "stderr"].includes(delta.value.delta.case)
          )
            send({
              method: "output",
              params: { call: callId, text: delta.value.delta.value.content },
            });
        },
      },
      { recordToolCall: () => {} },
      id,
    );
  const toolHooks = g.toolHookMode({
    props: { resourceAccessor: resources },
    hookOptions: { enableExecuteHookExec: true },
  });
  if (toolHooks.kind === "everyTool")
    toolHooks.options = {
      ...toolHooks.options,
      get configuredSteps() {
        return hooks.hooksConfig?.configuredSteps;
      },
    };
  const options = { promptVersion: version, featureFlags: flags, toolHooks };
  const webOptions = {
    resourceAccessor: resources,
    projectFolder: projectDir,
    osPlatform: process.platform,
    enableExecuteHookExec: true,
    get configuredSteps() {
      return hooks.hooksConfig?.configuredSteps;
    },
  };
  const jobOptions = {
    terminalsFolder,
    enableJobCompletionNotifications: flags.disableBackgroundTaskFollowUp === false,
  };
  // Grok's model steps get fresh tools; retaining Grep would cache matches across file changes.
  const tools = [
    () =>
      g.createReadTool(resources, format, version, {
        featureFlags: flags,
        enableNegativeOffset: flags.enableReadToolNegativeOffset,
        fileOperationLockManager: locks,
      }),
    () => g.createWriteTool(resources, locks, state, version, undefined, flags),
    () => g.createStrReplaceTool(resources, format, locks, state, options),
    () => g.createEditNotebookTool(resources, format, locks, state, options),
    () => g.createDeleteTool(resources, locks, state, version),
    () => g.createGrepTool(resources, version, flags),
    () => g.createGlobTool(resources, version),
    () =>
      g.createWebSearchTool(
        (ctx, args) => requestHost("WebSearch", args, ctx.signal),
        "cursor-0226",
        webOptions,
      ),
    () =>
      g.createWebFetchTool(
        (ctx, url) => requestHost("WebFetch", { url }, ctx.signal),
        "cursor-0226",
        {
          ...webOptions,
          stripCredentialedUrls: flags.stripCredentialedUrls,
          keepSpilledMarkdown: flags.webFetchSpilledMarkdownTrimDisabled,
          createReviewGate: g.createSmartModeWebFetchReviewGate({ smartModeClassifierMode: true }),
        },
      ),
    () =>
      g.createShellTool(
        resources,
        {
          ...jobOptions,
          enableBlockUntilMs: true,
          enableTerminalFiles: true,
          fileOutputThresholdBytes: 40000n,
          enableJobProgressNotifications: flags.enableBackgroundTaskProgress,
          enableCloseStdin: flags.closeStdin,
        },
        version,
      ),
    () =>
      g.createAwaitTool(
        resources,
        {
          ...jobOptions,
          enableSubagentAwaiting: true,
          enableBoundedSubagentAwait: true,
          matchPatternOnPlainText: flags.shellPatternsMatchPlainText,
        },
        version,
      ),
  ].map((create) => ({ create, tool: create() }));
  const props = g.buildDescriptionGeneratorProps(tools.map((entry) => entry.tool));
  return {
    receive(m) {
      if (m.method === "nested/result") {
        program.client.result(m);
        return true;
      }
      if (m.method !== "decision") return false;
      decisions.get(m.id)?.resolve(m.params.approved === true);
      return true;
    },
    async request(method, p, signal) {
      if (method === "program/list") {
        const runtime = await requestHost("runtime", {}, signal);
        return program.list(runtime, props);
      }
      if (method === "tools/list")
        return Promise.all(
          tools.map(async ({ tool: t }) => ({
            name: t.name,
            parameters: t.parameters.jsonSchema,
            description: await t.descriptionGenerator(props),
          })),
        );
      if (method !== "tools/call")
        throw new Error(`Unknown Grok tool request: ${method}/${p.name}`);
      if (p.name === "Execute")
        return program.run(p, resources, signal, (tool) => invoke(tool, p, signal));
      const entry = tools.find(({ tool }) => tool.name === p.name);
      if (!entry) throw new Error(`Unknown Grok tool: ${p.name}`);
      return invoke(entry.create(), p, signal);
    },
    async close() {
      jobs.close();
      jobs.abortAllWork({ kind: "shell" }, { suppressWakeups: true });
      await program.close();
      if (agent) await (await agent).close();
      await resources.dispose();
      await factory.dispose();
      await hooks.dispose();
      hookService.dispose();
      await host.dispose();
    },
  };
  async function invoke(tool, p, signal) {
    signal.throwIfAborted();
    const t =
      toolHooks.kind === "everyTool" && g.getToolPreToolUse(tool) === "none"
        ? g.raisingToolHooks({ tool, toolHooks })
        : tool;
    const [ctx, cancel] = g
      .createContext()
      .with(g.conversationIdKey, id)
      .with(g.turnIdKey, p.id)
      .with(g.requestModelNameKey, p.model)
      .withCancel();
    const abort = () => cancel(signal.reason);
    calls.set(p.id, signal);
    if (t.name === "Await" && p.args.task_id) waits.set(p.id, p.args.task_id);
    signal.addEventListener("abort", abort, { once: true });
    try {
      let raw;
      try {
        raw = await scope.run(p, () =>
          t.execute(ctx, interaction, [JSON.stringify(p.args)], {
            toolCallId: p.id,
            stateHandler: state,
            workspacePaths: [cwd],
          }),
        );
      } catch (error) {
        signal.throwIfAborted();
        raw = t.serializeError(error).tool.value.result;
      }
      const result = await t.render(ctx, raw, { ...props, blobStore: store });
      const d = raw.result?.case === "success" && raw.result.value;
      if (t.name === "Execute") return program.result(raw.result, result);
      if (t.name === "Await" && d?.awaitResult?.case === "complete" && d.awaitResult.value.taskId)
        jobs.suppress(id, d.awaitResult.value.taskId);
      if (t.name === "Shell") {
        const shell = raw.result;
        return {
          ...result,
          isError: !["success", "backgrounded"].includes(shell?.case),
          details: {
            ...(!shell?.value?.shellId &&
              shell?.case !== "backgrounded" &&
              shell?.value?.exitCode !== undefined && { exitCode: shell.value.exitCode }),
            ...(shell?.value?.shellId && {
              jobId: String(shell.value.shellId),
              kind: "background",
            }),
          },
        };
      }
      const details =
        d?.diffString?.startsWith("--- /dev/null\n") && t.name === "Write"
          ? { operation: "create" }
          : d?.diffString
            ? { changes: [{ path: d.path, kind: { type: "update" }, diff: d.diffString }] }
            : undefined;
      return {
        ...result,
        ...((raw.result?.case === "error" || raw.result?.case === "rejected") && {
          isError: true,
        }),
        ...(details && { details }),
      };
    } finally {
      calls.delete(p.id);
      if (waits.delete(p.id)) notify();
      signal.removeEventListener("abort", abort);
      cancel();
    }
  }
});
