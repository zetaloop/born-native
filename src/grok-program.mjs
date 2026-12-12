import { programClient } from "./program-worker.mjs";

export function grokProgram(g, scope, send, sessionId, workspacePath) {
  const client = programClient(send);
  const workspaces = new g.SessionWorkspaceRegistry();
  const accessors = new Map();
  let executor;
  let foreground = Promise.resolve();

  // Grok's persistent realm dispatches every cell from the first cell's event loop.
  function tool(call, resources) {
    const resourceAccessor = {
      get(key) {
        const resource = resources.get(key);
        if (!resource?.execute) return resource;
        return {
          ...resource,
          execute: (...args) => scope.run(call, () => resource.execute(...args)),
        };
      },
    };
    return g.createExecuteTool(executor.service, {
      sessionId,
      workspacePath,
      resourceAccessor,
      mcp: {},
    });
  }

  return {
    workspaces,
    sessions: { accessors, onSessionGone: (id) => executor?.sessionGone(id) },
    client,
    lease: {
      ...g.createNoopHeadlessMcpLease(),
      async getTools() {
        return scope.getStore()?.bindings ?? [];
      },
      async getToolSet() {
        const { id, bindings } = scope.getStore();
        return {
          execute(name, args, _callId, _elicitation, signal) {
            const binding = bindings.find((t) => t.name === name);
            if (!binding)
              throw new g.McpToolNotFoundError(
                name,
                bindings.map((t) => t.name),
              );
            return client.call(id, binding.toolName, args, signal);
          },
        };
      },
    },
    async list(config, props) {
      if (!config) return [];
      executor ??= g.createGrokExecuteService({
        runtime: config.runtime,
        cacheParent: config.cacheParent,
        heapGuard: new g.HeapGuard(),
        accessors,
        ...(config.workflows && { workflows: { accessors, workspaces } }),
      });
      const t = g.createExecuteTool(executor.service, {});
      return [
        {
          name: t.name,
          parameters: t.parameters.jsonSchema,
          description: await t.descriptionGenerator(props),
        },
      ];
    },
    run(call, resources, signal, invoke) {
      const run = async () => invoke(tool(call, resources));
      if (call.args.background) return run();
      // Grok changes the shared realm's host bindings at submission, before the cell runs.
      const result = Promise.withResolvers();
      const cancel = () => result.reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      foreground = foreground.then(async () => {
        signal.removeEventListener("abort", cancel);
        if (!signal.aborted) await run().then(result.resolve, result.reject);
      });
      return result.promise;
    },
    result(outcome, result) {
      if (outcome.case === "backgrounded")
        return { ...result, details: { kind: "background", jobId: outcome.value.taskId } };
      return {
        ...result,
        isError: outcome.case !== "success" || outcome.value.outcome !== g.ExecuteOutcome.COMPLETED,
      };
    },
    async close() {
      client.close();
      await executor?.dispose();
    },
  };
}
