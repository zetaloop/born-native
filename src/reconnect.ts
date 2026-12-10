import { isDeepStrictEqual } from "node:util";

import type { NativeTool, ShellEnv, Source } from "./source.ts";

/** A declaration can outlive its source process. Rebind before dispatch, never replay a dispatched call. */
export function reconnect(source: Source, shellEnv?: () => ShellEnv): Source {
  let closed = false;
  return {
    ...source,
    async tools(cwd, choices, model) {
      if (closed) throw new Error("Tool source is closed");
      const load = (env = shellEnv?.()) => source.tools(cwd, choices, model, env);
      const current = new Map((await load()).map((t) => [t.name, t]));
      let refreshing: Promise<void> | undefined;
      function resolve(declared: NativeTool, env?: ShellEnv): NativeTool | Promise<NativeTool> {
        if (closed) throw new Error("Tool source is closed");
        const tool = current.get(declared.name);
        if (!tool)
          throw new Error(
            `${declared.name} changed after the source restarted; reload the tool catalog`,
          );
        if (!tool.disconnected?.()) return tool;
        refreshing ??= load(env)
          .then((next) => {
            for (const [name, old] of current) {
              const replacement = next.find((t) => t.name === name);
              if (
                replacement &&
                replacement.category === old.category &&
                replacement.grammar === old.grammar &&
                isDeepStrictEqual(replacement.parameters, old.parameters) &&
                isDeepStrictEqual(replacement.outputSchema, old.outputSchema)
              )
                current.set(name, replacement);
              else current.delete(name);
            }
          })
          .finally(() => {
            refreshing = undefined;
          });
        return refreshing.then(() => {
          const result = current.get(declared.name);
          if (closed || !result || result.disconnected?.())
            throw new Error(`Unable to restore ${declared.name}; reload the tool catalog`);
          return result;
        });
      }
      return [...current.values()].map((t): NativeTool => ({
        ...t,
        disconnected: () => closed || !!t.disconnected?.(),
        async call(args, signal, context) {
          signal?.throwIfAborted();
          if (shellEnv && (t.category === "shell" || t.category === "codemode"))
            context = { ...context, shellEnv: { ...shellEnv(), ...context?.shellEnv } };
          const tool = await resolve(t, context?.shellEnv);
          signal?.throwIfAborted();
          return tool.call(args, signal, context);
        },
        ...(t.describe && {
          async describe(tools, direct) {
            const impl = await resolve(t);
            if (!impl.describe) throw new Error(`Missing guide for ${t.name}`);
            return impl.describe(tools, direct);
          },
        }),
        ...(t.project && {
          async project(args, value, signal) {
            signal.throwIfAborted();
            const impl = await resolve(t);
            if (!impl.project) throw new Error(`Missing result projection for ${t.name}`);
            return impl.project(args, value, signal);
          },
        }),
      }));
    },
    async close() {
      closed = true;
      await source.close?.();
    },
  };
}
