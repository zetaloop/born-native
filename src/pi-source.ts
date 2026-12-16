import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { record } from "./json.ts";
import { ProgramCalls, programTools } from "./program.ts";
import { type Settings, shellSelection } from "./settings.ts";
import type { Content, NativeTool, Result, Source, Update } from "./source.ts";
import { paired, type Stdio } from "./stdio.ts";

export function pi(settings: Settings, environment = () => process.env): Source {
  const workers = new Map<string, Promise<Stdio>>();
  const catalogs = new WeakMap<Stdio, Map<string | undefined, Promise<unknown>>>();
  const updates = new Map<string, Update>();
  const programs = new ProgramCalls();
  const selection = (choices: Parameters<typeof shellSelection>[0]) =>
    shellSelection(
      choices,
      settings.shell,
      { bash: "bash", zsh: "bash", pwsh: "powershell" },
      "bash",
    );
  async function start(cwd: string) {
    const worker = fileURLToPath(new URL("../src/pi-worker.mjs", import.meta.url));
    const rpc = await paired(
      "pi",
      ["--mode", "rpc", "--offline", "--no-session", "--no-extensions", "-e", worker],
      cwd,
      environment(),
      (m) => {
        programs.receive(m, rpc);
        if (m.method === "update" && record(m.params))
          updates.get(String(m.params.token))?.(m.params.result as Result);
      },
    );
    return rpc;
  }
  return {
    shells: selection,
    channel: (category) => (category === "shell" ? "shell" : "tools"),
    async tools(cwd, choices, model) {
      let worker = workers.get(cwd);
      if (worker && (await worker).disconnected && workers.get(cwd) === worker) workers.delete(cwd);
      worker = workers.get(cwd);
      if (!worker) {
        worker = start(cwd).catch((error) => {
          if (workers.get(cwd) === worker) workers.delete(cwd);
          throw error;
        });
        workers.set(cwd, worker);
      }
      const rpc = await worker;
      const shells = selection(choices);
      const shell = shells.requested.get("bash");
      let cache = catalogs.get(rpc);
      if (!cache) {
        cache = new Map();
        catalogs.set(rpc, cache);
      }
      let catalog = cache.get(shell);
      if (!catalog) {
        catalog = rpc.request("tools/list", { shell }).catch((error) => {
          cache.delete(shell);
          throw error;
        });
        cache.set(shell, catalog);
      }
      const specs = await catalog;
      if (!Array.isArray(specs)) throw new Error("Invalid Pi tool catalog");
      return specs.map((t): NativeTool => ({
        ...t,
        disconnected: () => rpc.disconnected,
        ...(t.category === "codemode" && {
          async describe(tools, direct) {
            return (await rpc.request("tools/describe", {
              tools: programTools(tools),
              direct,
            })) as Record<string, string>;
          },
        }),
        async call(args, signal, context) {
          const token = randomUUID();
          const files: Content[] = [];
          if (t.category === "codemode" && !context?.program)
            throw new Error("Pi Code Mode needs this host's program bindings");
          if (context?.program)
            programs.scopes.set(token, {
              program: context.program,
              signal,
              files,
            });
          if (context?.update) updates.set(token, context.update);
          try {
            const result = await rpc.request(
              "tools/call",
              {
                name: t.name,
                args,
                shell: shells.requested.get(t.name),
                token,
                shellEnv: context?.shellEnv,
                observe: !!context?.update,
                structured: context?.structured,
                ...(context?.program && {
                  sessionId: context.program.sessionId,
                  tools: programTools(context.program.tools),
                  store: await context.program.store?.read(),
                }),
                ...(t.name === "read" && model && { model: await model() }),
              },
              signal,
            );
            if (!record(result) || !Array.isArray(result.content))
              throw new Error(`Pi returned no result for ${t.name}`);
            const { writes, ...value } = result;
            if (files.length) value.content = [...result.content, ...files];
            if (writes) context?.program?.store?.write(writes);
            return value as unknown as Result;
          } finally {
            updates.delete(token);
            programs.scopes.delete(token);
          }
        },
      }));
    },
    async close() {
      programs.close();
      await Promise.all([...workers.values()].map(async (w) => (await w).close()));
      workers.clear();
    },
  };
}
