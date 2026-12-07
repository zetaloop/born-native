import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";

import {
  CodeModeHost,
  type ExecutionOutcome,
  type Notification,
  OutputTruncation,
  type ToolCall,
  ToolKind,
} from "../dist/codex.code_mode.v1_pb.js";
import type { CodexHandles } from "./codex-handles.ts";
import { codeHost, GrpcError } from "./codex-host.ts";
import { programValue } from "./program.ts";
import { record } from "./settings.ts";
import type { Content, Program, ProgramTool, Result } from "./source.ts";
import type { Stdio } from "./stdio.ts";

const rpc = CodeModeHost.method;
const utf8 = (value: unknown) => Buffer.from(JSON.stringify(value));

async function executable(server: Stdio, cwd: string) {
  // Codex prepends its own package's codex-path after resolving the platform launcher.
  const result = await server.request("command/exec", {
    command: ["node", "-p", "process.env.PATH"],
    cwd,
  });
  if (!record(result) || result.exitCode !== 0 || typeof result.stdout !== "string")
    throw new Error(record(result) ? String(result.stderr) : "Missing Codex execution environment");
  const dirs = result.stdout.trimEnd().split(delimiter);
  const file = `codex-code-mode-host${process.platform === "win32" ? ".exe" : ""}`;
  const packaged = dirs.find(
    (d) => basename(d) === "codex-path" && existsSync(join(dirname(d), "codex-package.json")),
  );
  const locations = packaged
    ? [join(dirname(packaged), "codex-resources"), join(dirname(packaged), "bin")]
    : dirs;
  for (const dir of locations) {
    const candidate = join(dir, file);
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  throw new Error(`Missing ${file} in the Codex installation`);
}

function count(value: unknown, name: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${name} must be a non-negative safe integer`);
  return BigInt(value);
}

function input(source: unknown) {
  if (typeof source !== "string" || !source.trim())
    throw new Error("exec expects non-empty JavaScript source");
  const newline = source.indexOf("\n");
  const first = source.slice(0, newline < 0 ? source.length : newline).trimStart();
  if (!first.startsWith("// @exec:")) return { source };
  const body = newline < 0 ? "" : source.slice(newline + 1);
  if (!body.trim())
    throw new Error("exec pragma must be followed by JavaScript source on subsequent lines");
  const options: unknown = JSON.parse(first.slice("// @exec:".length));
  if (!record(options)) throw new Error("exec pragma must be an object");
  for (const key of Object.keys(options))
    if (key !== "yield_time_ms" && key !== "max_output_tokens")
      throw new Error(
        `exec pragma only supports \`yield_time_ms\` and \`max_output_tokens\`; got \`${key}\``,
      );
  return {
    source: body,
    ...(options.yield_time_ms != null && {
      yieldTimeMs: count(options.yield_time_ms, "yield_time_ms"),
    }),
    ...(options.max_output_tokens != null && {
      maxOutputTokens: count(options.max_output_tokens, "max_output_tokens"),
    }),
  };
}

function result(outcome: ExecutionOutcome, elapsed: number, overhead: boolean): Result {
  const { cellId, codeModeHostDurationNs, contentItems } = outcome,
    state = outcome.outcome;
  const failed = state.case === "completed" && state.value.errorText !== undefined;
  const status =
    state.case === "yielded"
      ? `Script running with cell ID ${cellId}`
      : state.case === "terminated"
        ? "Script terminated"
        : failed
          ? "Script failed"
          : "Script completed";
  if (!state.case) throw new Error("Missing Codex cell status");
  const host = Number(codeModeHostDurationNs) / 1e9;
  const timing = overhead
    ? `${elapsed.toFixed(3)} seconds (code-mode ${host.toFixed(3)} seconds; overhead ${(elapsed - host).toFixed(3)} seconds)`
    : `${elapsed.toFixed(1)} seconds`;
  const content: Content[] = [{ type: "text", text: `${status}\nWall time ${timing}\nOutput:\n` }];
  for (const { item } of contentItems) {
    if (item.case === "text") content.push({ type: "text", text: item.value.text });
    else if (item.case === "image" || item.case === "audio") {
      const url = item.case === "image" ? item.value.imageUrl : item.value.audioUrl;
      const match = /^data:((?:image|audio)\/[\w.+-]+);base64,/.exec(url);
      if (!match?.[1]?.startsWith(`${item.case}/`))
        throw new Error(`Unexpected Codex program ${item.case} URL`);
      content.push({
        type: item.case,
        mimeType: match[1],
        data: url.slice(match[0].length),
      });
    } else throw new Error(`Unsupported program result: ${item.case}`);
  }
  return { content, ...(failed && { isError: true }) };
}

function definition(t: ProgramTool) {
  const name = t.name.replace(/^[^a-zA-Z_$]|[^a-zA-Z0-9_$]/gu, "_");
  const argument = t.grammar ? "string" : JSON.stringify(t.parameters);
  return {
    name,
    toolName: { name: t.name },
    kind: t.grammar ? ToolKind.FREEFORM : ToolKind.FUNCTION,
    description: `${t.description}\n\ntools.${name}(${argument})${t.outputSchema ? ` → ${JSON.stringify(t.outputSchema)}` : ""}`,
    ...(!t.grammar && { inputSchemaJson: utf8(t.parameters) }),
    ...(t.outputSchema && { outputSchemaJson: utf8(t.outputSchema) }),
  };
}

export async function codexProgram(
  server: Stdio,
  cwd: string,
  env: NodeJS.ProcessEnv,
  handles: ReturnType<CodexHandles["session"]>,
) {
  const config = await server.request("config/read", { cwd });
  const settings =
    record(config) &&
    record(config.config) &&
    record(config.config.features) &&
    record(config.config.features.code_mode)
      ? config.config.features.code_mode
      : {};
  const yieldTimeMs = count(
    settings.default_exec_yield_time_ms ?? 30000,
    "default_exec_yield_time_ms",
  );
  const host = codeHost(await executable(server, cwd), cwd, env);
  const life = new AbortController();
  const scopes = new Map<
    string,
    { program: Program; controller: AbortController; cell?: string }
  >();
  const pending = new Map<string, AbortController>(),
    cancelled = new Set<string>();
  const notifications = new Map<string, AbortController>();
  const files = new Map<string, Content[]>();
  const events = host.stream(rpc.openSession, {
    outputTruncation: OutputTruncation.SERVER,
  });
  try {
    const first = await events.next();
    if (first.done || first.value.event.case !== "opened")
      throw new Error("Codex did not open a Code Mode session");
    const opened = first.value.event.value,
      sessionId = opened.sessionId;
    if (opened.outputTruncation !== OutputTruncation.SERVER)
      throw new Error("Codex did not accept host-side output truncation");
    let closed = false;
    const fail = (error: unknown) => {
      if (!life.signal.aborted) {
        life.abort(error);
        if (!closed) host.abort(error instanceof Error ? error : new Error(String(error)));
      }
    };
    async function complete(request: ToolCall) {
      if (request.heartbeat) return;
      const { executionId, invocationId, toolName } = request;
      if (cancelled.delete(invocationId)) return;
      const scope = scopes.get(executionId),
        controller = new AbortController();
      pending.set(invocationId, controller);
      try {
        const program = scope?.program;
        const tool = program?.tools.find((t) => t.name === toolName?.name);
        if (!scope || !program || !tool) throw new Error(`No binding for ${toolName?.name}`);
        const signal = AbortSignal.any([life.signal, scope.controller.signal, controller.signal]);
        const value: unknown = request.inputJson?.length
          ? JSON.parse(Buffer.from(request.inputJson).toString("utf8"))
          : {};
        let args = value;
        if (tool.grammar) {
          const props =
            record(tool.parameters) && record(tool.parameters.properties)
              ? Object.keys(tool.parameters.properties)
              : [];
          if (typeof value !== "string" || !props[0])
            throw new Error(`Invalid freeform input for ${tool.name}`);
          args = { [props[0]]: value };
        }
        await program.ready?.(signal);
        signal.throwIfAborted();
        const format: { source: string; name: string; encoded?: boolean } = {
          source: "codex",
          name: tool.name,
        };
        const r = await programValue.run(format, () => program.call(tool.name, args, signal));
        if (scope.cell) files.get(scope.cell)?.push(...r.content.filter((b) => b.type === "file"));
        signal.throwIfAborted();
        if (r.isError)
          throw new Error(
            r.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n"),
          );
        const output = format.encoded
          ? JSON.parse(r.content.map((b) => (b.type === "text" ? b.text : "")).join(""))
          : r.content.every((b) => b.type === "text")
            ? r.structuredContent !== undefined
              ? r.structuredContent
              : r.content.map((b) => b.text).join("\n")
            : {
                content: r.content,
                ...(r.structuredContent !== undefined && {
                  structuredContent: r.structuredContent,
                }),
              };
        await host.unary(rpc.completeToolCall, {
          sessionId,
          invocationId,
          outcome: { case: "succeeded", value: { outputJson: utf8(output) } },
        });
      } catch (e) {
        if (e instanceof GrpcError) {
          if (e.code === "5") return;
          throw e;
        }
        if (!life.signal.aborted && !controller.signal.aborted && !scope?.controller.signal.aborted)
          await host
            .unary(rpc.completeToolCall, {
              sessionId,
              invocationId,
              outcome: {
                case: "failed",
                value: { message: e instanceof Error ? e.message : String(e) },
              },
            })
            .catch((error) => {
              if (!(error instanceof GrpcError && error.code === "5")) throw error;
            });
      } finally {
        pending.delete(invocationId);
      }
    }
    async function notify(n: Notification) {
      const program = scopes.get(n.executionId)?.program,
        controller = new AbortController();
      notifications.set(n.notificationId, controller);
      try {
        const signal = AbortSignal.any([life.signal, controller.signal]);
        await program?.ready?.(signal);
        signal.throwIfAborted();
        if (!program?.notify) throw new Error("Code Mode notification delivery is unavailable");
        await program.notify(n.text);
        await host.unary(rpc.acknowledgeNotification, {
          sessionId,
          notificationId: n.notificationId,
        });
      } catch (e) {
        if (
          !controller.signal.aborted &&
          !life.signal.aborted &&
          !(e instanceof GrpcError && e.code === "5")
        )
          throw e;
      } finally {
        notifications.delete(n.notificationId);
      }
    }
    const lease = (async () => {
      for await (const { event } of events) {
        if (event.case === "toolCallCancelled") {
          const id = event.value.invocationId,
            c = pending.get(id);
          if (c) c.abort();
          else cancelled.add(id);
        } else if (event.case === "cellClosed") {
          const id = event.value.executionId;
          scopes.get(id)?.controller.abort();
          scopes.delete(id);
        } else if (event.case === "notification") {
          void notify(event.value).catch(fail);
        } else if (event.case === "notificationCancelled") {
          notifications.get(event.value.notificationId)?.abort();
        }
      }
      if (!closed) throw new Error("Codex Code Mode session closed");
    })().catch(fail);
    const calls = (async () => {
      for await (const call of host.stream(rpc.subscribeToToolCalls, {
        sessionId,
      })) {
        void complete(call).catch(fail);
      }
      if (!closed) throw new Error("Codex Code Mode tool subscription closed");
    })().catch(fail);
    async function call(
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
      program?: Program,
    ) {
      life.signal.throwIfAborted();
      signal?.throwIfAborted();
      const start = performance.now(),
        id = randomUUID();
      let outcome: ExecutionOutcome | undefined;
      if (name === "exec") {
        if (!program) throw new Error("Codex exec needs this host's program bindings");
        const params = input(args.input);
        const tools = program.tools.map(definition);
        if (new Set(tools.map((t) => t.name)).size !== tools.length)
          throw new Error("Duplicate Codex program tool name");
        const scope: {
          program: Program;
          controller: AbortController;
          cell?: string;
        } = { program, controller: new AbortController() };
        scopes.set(id, scope);
        const abort = () => {
          scope.controller.abort();
          if (scope.cell)
            void host.unary(rpc.terminate, { sessionId, cellId: scope.cell }).catch(fail);
        };
        signal?.addEventListener("abort", abort, { once: true });
        try {
          for await (const { event } of host.stream(rpc.execute, {
            sessionId,
            executionId: id,
            toolCallId: id,
            yieldTimeMs,
            ...params,
            enabledTools: tools,
          })) {
            if (event.case === "started") {
              scope.cell = event.value.cellId;
              files.set(scope.cell, []);
              if (signal?.aborted) abort();
            }
            if (event.case === "outcome") outcome = event.value;
          }
        } finally {
          signal?.removeEventListener("abort", abort);
          if (!scope.cell) {
            scope.controller.abort();
            scopes.delete(id);
          }
        }
      } else {
        if (typeof args.cell_id !== "string") throw new Error("wait expects a string cell_id");
        const params = {
          sessionId,
          cellId: handles.resolve(args.cell_id),
          ...(args.max_tokens != null && {
            maxOutputTokens: count(args.max_tokens, "max_tokens"),
          }),
        };
        const abort = () => {
          void host.unary(rpc.cancelWait, { sessionId, waitId: id }).catch(fail);
        };
        if (!args.terminate) signal?.addEventListener("abort", abort, { once: true });
        try {
          const response = args.terminate
            ? await host.unary(rpc.terminate, params)
            : await host.unary(rpc.wait, {
                ...params,
                waitId: id,
                yieldTimeMs: count(args.yield_time_ms ?? 10000, "yield_time_ms"),
              });
          outcome = response.state.value;
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      }
      life.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (!outcome) throw new Error(`No Codex result for ${name}`);
      const collected = files.get(outcome.cellId);
      if (outcome.outcome.case !== "yielded") files.delete(outcome.cellId);
      const reply = result(
        outcome.outcome.case === "yielded"
          ? { ...outcome, cellId: handles.publish(outcome.cellId) }
          : outcome,
        (performance.now() - start) / 1000,
        settings.experimental_show_cell_overhead === true,
      );
      if (collected?.length) reply.content.push(...collected.splice(0));
      return reply;
    }
    return {
      disconnected: () => life.signal.aborted,
      call,
      catalog: (tools: readonly ProgramTool[]) =>
        tools.map((t) => definition(t).description).join("\n\n"),
      async close() {
        const lost = life.signal.aborted;
        closed = true;
        fail(new Error("Codex Code Mode session closed"));
        try {
          if (!lost) await host.unary(rpc.closeSession, { sessionId });
        } finally {
          await host.close();
          await Promise.all([lease, calls]);
        }
      },
    };
  } catch (e) {
    await host.close();
    throw e;
  }
}
