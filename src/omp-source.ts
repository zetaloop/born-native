import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { record } from "./json.ts";
import { ProgramCalls, programCatalog, programTools } from "./program.ts";
import { type Settings, shellSelection } from "./settings.ts";
import type {
  ConsumerModel,
  Content,
  Deliver,
  NativeTool,
  Notice,
  Result,
  Source,
  Update,
} from "./source.ts";
import { paired } from "./stdio.ts";

async function start(cwd: string, env: NodeJS.ProcessEnv, deliver: Deliver | undefined) {
  const programs = new ProgramCalls();
  const updates = new Map<string, Update>();
  const worker = fileURLToPath(new URL("../src/omp-worker.mjs", import.meta.url));
  const rpc = await paired(
    "omp",
    ["--mode", "rpc", "--no-session", "--trusted-extension", worker],
    cwd,
    env,
    (m) => {
      const p = m.params;
      if (!record(p)) return;
      programs.receive(m, rpc);
      if (
        m.method === "notice" &&
        typeof p.kind === "string" &&
        (typeof p.content === "string" || Array.isArray(p.content))
      ) {
        void Promise.resolve(deliver?.(p as unknown as Notice)).catch((e) =>
          console.error("OMP notification:", e),
        );
        return;
      }
      if (m.method === "output" && record(p.result) && Array.isArray(p.result.content))
        updates.get(String(p.token))?.(p.result as unknown as Result);
    },
  );
  void rpc.closed.then(() => programs.close());
  const catalogs = new Map<string | undefined, Promise<unknown>>();
  return {
    rpc,
    async list(model?: ConsumerModel) {
      const key = JSON.stringify(model);
      let catalog = catalogs.get(key);
      if (!catalog) {
        catalog = rpc.request("tools/list", { model }).finally(() => {
          catalogs.delete(key);
        });
        catalogs.set(key, catalog);
      }
      const available = await catalog;
      if (!Array.isArray(available)) throw new Error("Invalid OMP tool catalog");
      return available.map((t): NativeTool & { shellCommand?: boolean } => ({
        ...t,
        disconnected: () => rpc.disconnected,
        ...(t.category === "codemode" && {
          bindings: "snapshot" as const,
          async describe(tools: Parameters<typeof programTools>[0], direct: readonly string[]) {
            const guides = (await rpc.request("tools/describe", {
              name: t.name,
              tools: programTools(tools),
            })) as Record<string, string>;
            return {
              [t.name]: [
                guides[t.name],
                programCatalog(tools.filter((t) => !direct.includes(t.name))),
              ]
                .filter(Boolean)
                .join("\n\n"),
            };
          },
        }),
        async call(args, signal, context) {
          const token = randomUUID();
          const program = context?.program,
            files: Content[] = [];
          if (t.category === "codemode" && !program)
            throw new Error("OMP eval needs this host's program bindings");
          if (program)
            programs.scopes.set(token, {
              program,
              signal,
              files,
              details: true,
            });
          let background = false;
          if (context?.update) updates.set(token, context.update);

          try {
            const r = await rpc.request(
              "tools/call",
              {
                token,
                name: t.name,
                args,
                shellEnv: context?.shellEnv,
                media: context?.media,
                ...(program && { tools: programTools(program.tools) }),
                model,
                observe: !!context?.update,
                ...(context?.stage && { stage: true }),

                structured: context?.programValue || context?.display === "rows",
              },
              signal,
            );
            if (!record(r) || !Array.isArray(r.content))
              throw new Error(`OMP returned no result for ${t.name}`);
            const { sharedDisplayText, proposal, guide, ...value } = r;
            if (typeof guide === "string") await program?.notify?.(guide, true);
            if (proposal)
              context?.stage?.(
                async (decision) =>
                  (await rpc.request("proposal/finish", { id: proposal, decision })) as Result,
              );
            background = !!(
              program &&
              record(value.details) &&
              record(value.details.async) &&
              value.details.async.jobId
            );
            if (background) {
              const scope = programs.scopes.get(token);
              if (scope) scope.signal = undefined;
            }
            if (files.length) value.content = [...r.content, ...files];
            if (
              sharedDisplayText &&
              context?.programValue &&
              record(value.details) &&
              record(value.details.displayContent)
            )
              value.details.displayContent.text = r.content[0].text;
            return {
              ...value,
              isError:
                r.isError === true ||
                (record(r.details) &&
                  (r.details.isError === true ||
                    (t.name === "web_search" && typeof r.details.error === "string"))),
            } as Result;
          } finally {
            if (!background) programs.scopes.delete(token);
            updates.delete(token);
          }
        },
      }));
    },
  };
}

export function omp(
  settings: Settings,
  environment = () => process.env,
  deliver?: Deliver,
): Source {
  const sessions = new Map<string, ReturnType<typeof start>>();
  return {
    shells: (choices) => shellSelection(choices, settings.shell),
    async tools(cwd, choices, lookup, shellEnv) {
      let worker = sessions.get(cwd);
      if (worker && (await worker).rpc.disconnected && sessions.get(cwd) === worker) {
        sessions.delete(cwd);
        void worker.then((w) => w.rpc.close()).catch(() => {});
      }
      worker = sessions.get(cwd);
      if (!worker) {
        worker = start(cwd, { ...environment(), ...shellEnv }, deliver);
        sessions.set(cwd, worker);
      }
      let tools: (NativeTool & { shellCommand?: boolean })[];
      try {
        const model = await lookup?.();
        tools = await (
          await worker
        ).list(
          model && {
            id: model.id,
            ...(model.provider && { provider: model.provider }),
            input: model.input,
          },
        );
      } catch (e) {
        if (sessions.get(cwd) === worker) {
          sessions.delete(cwd);
          await worker.then(
            (w) => w.rpc.close(),
            () => {},
          );
        }
        throw e;
      }
      const { requested } = shellSelection(choices, settings.shell);
      const bash =
        tools.some((t) => t.name === "bash") &&
        choices.some((c) => c.category === "shell" && (!c.name || c.name === "bash")) &&
        (requested.has("bash") || ![...requested.values()].some(Boolean));
      return tools.filter(
        (t) => !t.shellCommand || !bash || choices.some((c) => c.name === t.name),
      );
    },
    async close() {
      await Promise.all([...sessions.values()].map(async (w) => (await w).rpc.close()));
      sessions.clear();
    },
  };
}
