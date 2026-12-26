import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { batch } from "./batch.ts";
import { type Json, record } from "./json.ts";
import { ProgramCalls, programTools } from "./program.ts";
import { type Settings, shellSelection } from "./settings.ts";
import type {
  Confirm,
  Content,
  Deliver,
  ModelLookup,
  NativeTool,
  Result,
  Source,
  Update,
} from "./source.ts";
import { Stdio } from "./stdio.ts";

const patch = (name: string) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));
function start(
  cwd: string,
  shells: ("bash" | "pwsh")[],
  permissionMode: string | undefined,
  parent: NodeJS.ProcessEnv,
  program: boolean,
  deliver?: Deliver,
) {
  const args = ["acp", "--patch", patch("dsh.patch.yml")];
  for (const shell of shells) args.push("--patch", patch(`dsh-${shell}.patch.yml`));
  if (program) args.push("--patch", patch("dsh-ptc.patch.yml"));
  const programs = new ProgramCalls();
  const prompts = new Map<string, Confirm>();
  const updates = new Map<string, Update>();
  const env = {
    ...parent,
    ...(permissionMode && { DSH_PERMISSION_MODE: permissionMode }),
  };
  const rpc = new Stdio("dsh", args, { cwd, env }, (message) => {
    programs.receive(message, rpc);
    if (!record(message.params)) return;
    if (message.method === "notice") {
      const { content } = message.params;
      void Promise.resolve()
        .then(() => deliver?.({ kind: "tool-jobs", content: String(content) }))
        .then(Boolean, () => false)
        .then((accepted) => {
          if (!rpc.disconnected)
            rpc.send({
              method: "notice/result",
              id: message.id,
              params: { accepted },
            });
        });
      return;
    }
    if (message.method === "output" && typeof message.params.text === "string") {
      updates.get(String(message.params.token))?.({
        content: [{ type: "text", text: message.params.text }],
      });
      return;
    }
    if (message.method !== "approval") return;
    const { token, reason, command } = message.params;
    const confirm = prompts.get(String(token));
    const answer = confirm
      ? confirm("DeepSeek Harness approval", [reason, command].filter(Boolean).join("\n")).then(
          (ok) => (ok ? "allowed-once" : "rejected"),
          () => "cancelled",
        )
      : Promise.resolve("unavailable");
    void answer
      .then((outcome) => {
        if (prompts.has(String(token)) || !confirm)
          rpc.send({ method: "decision", params: { id: message.id, outcome } });
      })
      .catch(() => {});
  });
  const together = batch(async (calls: Record<string, unknown>[], signal) => {
    const results = await rpc.request("tools/batch", { calls }, signal);
    if (!Array.isArray(results)) throw new Error("Invalid DSH tool batch");
    return results;
  });
  let listing: Promise<unknown> | undefined;
  async function list(lookup?: ModelLookup): Promise<NativeTool[]> {
    listing ??= rpc.request("tools/list", {}).finally(() => {
      listing = undefined;
    });
    const schemas = await listing;
    if (!Array.isArray(schemas)) throw new Error("Invalid DSH tool catalog");
    const model =
      lookup && (program || schemas.some((t) => t.name === "read_image"))
        ? await lookup()
        : undefined;
    return schemas
      .filter((t) => t.name !== "read_image" || !lookup || model?.input.includes("image"))
      .map((tool): NativeTool => ({
        disconnected: () => rpc.disconnected,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        outputSchema: tool.outputSchema,
        category: tool.category,
        ...(program && {
          bindings: "snapshot",
          async describe(tools) {
            return (await rpc.request("tools/describe", {
              tools: programTools(tools),
            })) as Record<string, string>;
          },
        }),
        async project(args: Record<string, unknown>, value: Json, signal: AbortSignal) {
          const projection = await rpc.request(
            "tools/project",
            { name: tool.name, arguments: args, value },
            signal,
          );
          if (!record(projection) || !Array.isArray(projection.content))
            throw new Error(`DSH returned no projection for ${tool.name}`);
          return { ...projection, structuredContent: value } as Result;
        },
        async call(args, signal, context) {
          const token = randomUUID();
          const files: Content[] = [];
          if (program && !context?.program)
            throw new Error("DSH PTC needs this host's program bindings");
          if (context?.program)
            programs.scopes.set(token, {
              program: context.program,
              signal,
              files,
              mcp: true,
            });
          if (context?.confirm) prompts.set(token, context.confirm);
          if (context?.update) updates.set(token, context.update);
          try {
            const parentMode =
              context?.permissionMode !== permissionMode ? context?.permissionMode : undefined;
            const params = {
              name: tool.name,
              arguments: args,
              token,
              parentMode,
              shellEnv: context?.shellEnv,
              ...(context?.program && {
                tools: programTools(context.program.tools),
              }),
              display: context?.display,
              structured: context?.structured,
              ...((program || tool.name === "read_image") && { model }),
              ...(context?.update && { observe: true }),
              ...(tool.name === "web_search" && {
                question: context?.userText?.(),
              }),
            };
            const parallel = !parentMode && tool.parallel && !program && tool.name !== "web_search";
            if (!parallel) void together.flush();
            const result = parallel
              ? await together(params, signal)
              : await rpc.request("tools/call", params, signal);
            if (!record(result) || !Array.isArray(result.content))
              throw new Error(`DSH returned no result for ${tool.name}`);
            const { written, shared, ...value } = result;
            if (files.length) value.content = [...result.content, ...files];
            if (record(value.structuredContent)) {
              if (written) value.structuredContent.after = args.content;
              if (record(shared) && record(value.details))
                for (const [key, from] of Object.entries(shared))
                  if (typeof from === "string") value.details[key] = value.structuredContent[from];
            }
            return value as unknown as Result;
          } finally {
            prompts.delete(token);
            updates.delete(token);
            programs.scopes.delete(token);
          }
        },
      }));
  }
  return {
    list,
    disconnected: () => rpc.disconnected,
    close: () => {
      programs.close();
      return rpc.close();
    },
  };
}
export function dsh(
  settings: Settings,
  permissionMode = "danger-full-access",
  environment = () => process.env,
  deliver?: Deliver,
  writableRoots: string[] = [],
): Source {
  const sessions = new Map<string, ReturnType<typeof start>>();
  const jobs = new Map<string, Map<string, NativeTool[]>>();
  return {
    channel: (category) => (category === "codemode" ? "program" : "tools"),
    shells: (choices) => shellSelection(choices, settings.shell),
    async tools(cwd, choices, model) {
      const shells = shellSelection(choices, settings.shell);
      const profiles = (["bash", "pwsh"] as const).filter((s) => shells.requested.has(s));
      const program = choices.some((c) => c.category === "codemode");
      const key = JSON.stringify([cwd, program, profiles]);
      let session = sessions.get(key);
      if (!session || session.disconnected()) {
        if (session) void session.close().catch(() => {});
        session = start(
          cwd,
          profiles,
          permissionMode,
          { ...environment(), BORN_NATIVE_WRITABLE_ROOTS: JSON.stringify(writableRoots) },
          program,
          deliver,
        );
        sessions.set(key, session);
      }
      const tools = await session
        .list(
          program ||
            choices.some((c) => c.category === "edit" && (!c.name || c.name === "read_image"))
            ? model
            : undefined,
        )
        .catch(async (error) => {
          if (sessions.get(key) === session) {
            sessions.delete(key);
            await session.close();
          }
          throw error;
        });
      if (program) return tools;
      const owners = jobs.get(cwd) ?? new Map<string, NativeTool[]>();
      jobs.set(cwd, owners);
      return tools.map((tool) =>
        tool.category !== "shell"
          ? tool
          : ({
              ...tool,
              async call(args, signal, context) {
                const id = args.job_id;
                if (
                  (tool.name === "job_output" || tool.name === "job_kill") &&
                  typeof id === "string"
                ) {
                  const owner = owners.get(id)?.find((t) => t.name === tool.name);
                  if (owner) return owner.call(args, signal, context);
                }
                const result = await tool.call(args, signal, context);
                const value = result.structuredContent ?? result.details;
                if (record(value) && typeof value.jobId === "string")
                  owners.set(value.jobId, tools);
                return result;
              },
            } satisfies NativeTool),
      );
    },
    async close() {
      await Promise.all([...sessions.values()].map((s) => s.close()));
      sessions.clear();
      jobs.clear();
    },
  };
}
