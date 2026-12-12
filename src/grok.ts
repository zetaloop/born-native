import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { relative, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { spawn } from "cross-spawn";

import { type Category, record, type Shell } from "./settings.ts";
import type { Confirm, Deliver, NativeTool, Result, Source, ToolSpec, Update } from "./source.ts";
import { paired } from "./stdio.ts";

export const categories = new Map<string, Category>([
  ["Read", "edit"],
  ["Write", "edit"],
  ["StrReplace", "edit"],
  ["EditNotebook", "edit"],
  ["Delete", "edit"],
  ["Grep", "grep"],
  ["Glob", "grep"],
  ["Shell", "shell"],
  ["Await", "shell"],
  ["WebSearch", "search"],
  ["WebFetch", "search"],
]);

async function connect(
  cwd: string,
  env: NodeJS.ProcessEnv,
  permissionMode: string,
  shell?: Shell,
  deliver?: Deliver,
) {
  // The launcher resolves its own embedded runtime, including overrides and side-by-side updates.
  const cli = spawn("grok", ["agent-host", "run", "--help"], {
    cwd,
    env,
    windowsHide: true,
  });
  cli.stdin.end();
  const [[code], help, stderr] = await Promise.all([
    once(cli, "close"),
    text(cli.stdout),
    text(cli.stderr),
  ]);
  if (code !== 0) throw new Error(stderr.trim() || "Grok did not report its runtime");
  const runtime = Object.fromEntries(
    Array.from(
      help.matchAll(/\[env: GROK_AGENT_HOST_(NODE|BUNDLE|HOOK_SERVICE_ADDON)=(.+)\]$/gm),
      (m) => [m[1], m[2]],
    ),
  );
  if (!runtime.NODE || !runtime.BUNDLE || !runtime.HOOK_SERVICE_ADDON)
    throw new Error("Grok Build did not report its Node, tool bundle and host addon");
  const prompts = new Map<
    string,
    {
      confirm?: Confirm;
      admitted: boolean;
      name: string;
      path?: string;
      command?: string;
      update?: Update;
      output: string;
    }
  >();
  const path = fileURLToPath(new URL("../src/grok-worker.mjs", import.meta.url));
  const rpc = await paired(
    runtime.NODE,
    [path, runtime.BUNDLE, runtime.HOOK_SERVICE_ADDON, ...(shell ? [shell] : [])],
    cwd,
    env,
    (m) => {
      if (!record(m.params)) return;
      if (m.method === "notice" && typeof m.params.content === "string") {
        void Promise.resolve(
          deliver?.({ kind: "task-notification", content: m.params.content }),
        ).catch((e) => console.error("Grok notification:", e));
        return;
      }
      const { call, name, reason, path: target, command, cwd: workspace } = m.params;
      const request = prompts.get(String(call));
      if (m.method === "output" && request?.update && typeof m.params.text === "string") {
        request.output += m.params.text;
        request.update({ content: [{ type: "text", text: request.output }] });
        return;
      }
      if (m.method !== "approval") return;
      void Promise.resolve()
        .then(() => {
          if (!request) return false;
          // A host grant covers only the original tool and target, including after a hook rewrites input.
          if (
            request.admitted &&
            request.name === name &&
            request.command === command &&
            typeof target === "string" &&
            !!request.path &&
            typeof workspace === "string" &&
            relative(resolve(workspace, request.path), resolve(workspace, target)) === ""
          )
            return true;
          return request.confirm?.(String(name), String(reason)) ?? false;
        })
        .catch(() => false)
        .then((approved) => {
          if (!rpc.disconnected) rpc.send({ method: "decision", id: m.id, params: { approved } });
        });
    },
  );
  try {
    const specs = await rpc.request("tools/list", {});
    if (!Array.isArray(specs)) throw new Error("Invalid Grok tool catalog");
    const tools = (specs as ToolSpec[]).map((spec): NativeTool => {
      const category = categories.get(spec.name)!;
      return {
        ...spec,
        category,
        disconnected: () => rpc.disconnected,
        async call(args, signal, context) {
          const id = randomUUID();
          const target =
            args.path ??
            args.target_notebook ??
            args.target_directory ??
            args.working_directory ??
            (category === "grep" || spec.name === "Shell" ? "." : undefined);
          if (context)
            prompts.set(id, {
              name: spec.name,
              admitted: context.approved ?? !context.confirm,
              output: "",
              ...(typeof args.command === "string" && { command: args.command }),
              ...(context.update && { update: context.update }),
              ...(typeof target === "string" && { path: target }),
              ...(context.confirm && { confirm: context.confirm }),
            });
          try {
            const result = await rpc.request(
              "tools/call",
              {
                id,
                name: spec.name,
                args,
                shellEnv: context?.shellEnv,
                ...(spec.name === "Shell" && {
                  permissionMode: context?.approved ? "danger-full-access" : permissionMode,
                }),
              },
              signal,
            );
            if (!record(result) || !Array.isArray(result.content))
              throw new Error(`Grok returned no result for ${spec.name}`);
            return result as unknown as Result;
          } finally {
            prompts.delete(id);
          }
        },
      };
    });
    return { rpc, tools };
  } catch (e) {
    await rpc.close();
    throw e;
  }
}

export function grok(
  environment = () => process.env,
  shell?: Shell,
  deliver?: Deliver,
  permissionMode = "danger-full-access",
): Source {
  const clients = new Map<string, ReturnType<typeof connect>>();
  return {
    async tools(cwd) {
      let p = clients.get(cwd);
      if (p && (await p).rpc.disconnected && clients.get(cwd) === p) clients.delete(cwd);
      p = clients.get(cwd);
      if (!p) {
        p = connect(cwd, environment(), permissionMode, shell, deliver).catch((e) => {
          if (clients.get(cwd) === p) clients.delete(cwd);
          throw e;
        });
        clients.set(cwd, p);
      }
      return (await p).tools;
    },
    async close() {
      await Promise.all([...clients.values()].map(async (p) => (await p).rpc.close()));
      clients.clear();
    },
  };
}
