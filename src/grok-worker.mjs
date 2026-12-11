import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { spawnSync } from "cross-spawn";

import { serve } from "./worker.mjs";

function factories(bundle) {
  const url = pathToFileURL(bundle).href;
  const hook = registerHooks({
    load(target, context, next) {
      if (target !== url) return next(target, context);
      const source = readFileSync(bundle, "utf8");
      const start = source.lastIndexOf("void runGrokAgentHostProcess(process.argv.slice(2)");
      if (start < 0) throw new Error("Unrecognized Grok agent-host entry point");
      // Use the installed tool factories without starting the daemon that owns chat storage.
      return {
        format: "commonjs",
        shortCircuit: true,
        source:
          source.slice(0, start) +
          `init_managed_local_feature_flags();
module.exports={createGrokStitchOptions,createGrokGitExecutor,createContext,createReadTool,createWriteTool,createDeleteTool,createStrReplaceTool,createEditNotebookTool,createGrepTool,createGlobTool,createGrokFeatures,createHeadlessHooksOverlay,startGrokHostServer,ConversationStateHandle,ConversationStateStructure,toRedactedConversationStateStructure,InMemoryBlobStore,PrivacyMode,MANAGED_LOCAL_FEATURE_FLAGS,FileOperationLockManager,InteractionHandler,buildDescriptionGeneratorProps,toolHookMode,getToolPreToolUse,raisingToolHooks};`,
      };
    },
  });
  try {
    return createRequire(import.meta.url)(bundle);
  } finally {
    hook.deregister();
  }
}

await serve(async (send) => {
  const [, , bundle, addonPath] = process.argv;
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
  const hooks = hookService.createHookExecutor({
    sessionId: id,
    workspacePath: cwd,
    workspaceTrusted: projectTrusted === true,
    approvalMode: () => "ask-every-time",
    backgroundWorkRegistry: { listWork: () => [] },
  });
  const calls = new Map(),
    decisions = new Map();
  async function ask(op) {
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
          name: op.hookToolName ?? op.type,
          path: op.details?.path,
          reason: [op.details?.path, op.details?.reason].filter(Boolean).join("\n"),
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
      permissions: {
        mode: "provider",
        provider: { requestApproval: ask, requestReadApproval: ask },
        permissions: {
          getPermissions: async () => ({
            allow: [],
            deny: [],
            approvalMode: "ask-every-time",
            readBoundary: "workspace",
            userConfiguredPolicy: { type: "workspace_write" },
          }),
        },
      },
    },
    features,
  );
  const factory = stitch.createAgentHostExec({
    workspacePaths: [cwd],
    ripgrepPath: dirname(bundle),
    projectDir: join(tmpdir(), `born-native-grok-${id}`),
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
      { sendUpdate: async () => {} },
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
  ].map((create) => ({ create, tool: create() }));
  const props = g.buildDescriptionGeneratorProps(tools.map((entry) => entry.tool));
  return {
    receive(m) {
      if (m.method !== "decision") return false;
      decisions.get(m.id)?.resolve(m.params.approved === true);
      return true;
    },
    async request(method, p, signal) {
      if (method === "tools/list")
        return Promise.all(
          tools.map(async ({ tool: t }) => ({
            name: t.name,
            parameters: t.parameters.jsonSchema,
            description: await t.descriptionGenerator(props),
          })),
        );
      const entry = tools.find(({ tool }) => tool.name === p.name);
      if (method !== "tools/call" || !entry)
        throw new Error(`Unknown Grok tool request: ${method}/${p.name}`);
      const tool = entry.create();
      const t =
        toolHooks.kind === "everyTool" && g.getToolPreToolUse(tool) === "none"
          ? g.raisingToolHooks({ tool, toolHooks })
          : tool;
      const [ctx, cancel] = g.createContext().withCancel();
      const abort = () => cancel(signal.reason);
      calls.set(p.id, signal);
      signal.addEventListener("abort", abort, { once: true });
      try {
        let raw;
        try {
          raw = await t.execute(ctx, interaction, [JSON.stringify(p.args)], {
            toolCallId: p.id,
            stateHandler: state,
          });
        } catch (error) {
          signal.throwIfAborted();
          raw = t.serializeError(error).tool.value.result;
        }
        const result = await t.render(ctx, raw, { ...props, blobStore: store });
        const d = raw.result?.case === "success" && raw.result.value;
        const details =
          d?.diffString?.startsWith("--- /dev/null\n") && t.name === "Write"
            ? { operation: "create" }
            : d?.diffString
              ? { changes: [{ path: d.path, kind: { type: "update" }, diff: d.diffString }] }
              : undefined;
        return {
          ...result,
          ...(raw.result?.case === "error" && { isError: true }),
          ...(details && { details }),
        };
      } finally {
        calls.delete(p.id);
        signal.removeEventListener("abort", abort);
        cancel();
      }
    },
    async close() {
      await resources.dispose();
      await factory.dispose();
      await hooks.dispose();
      hookService.dispose();
      await host.dispose();
    },
  };
});
