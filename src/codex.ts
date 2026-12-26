import { randomUUID } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { batch } from "./batch.ts";
import { browserTools, codexBrowser } from "./codex-browser.ts";
import { CodexHandles } from "./codex-handles.ts";
import { commandOutput } from "./codex-output.ts";
import type { codexProgram } from "./codex-program.ts";
import { searchRoute } from "./codex-search.ts";
import { codexServer } from "./codex-server.ts";
import type { localEndpoint } from "./endpoint.ts";
import { jsonText, record } from "./json.ts";
import type { Category, Settings } from "./settings.ts";
import type {
  Confirm,
  ConversationText,
  NativeTool,
  Result,
  ShellEnv,
  Source,
  Update,
} from "./source.ts";

type ToolCall = Record<string, unknown> & { name: string };

interface Invocation {
  unwatch?: () => void;
  complete?: () => void;
  id: string;
  item?: ToolCall;
  sent?: boolean;
  result?: Result;
  details?: {
    command?: string;
    actions?: unknown[];
    changes?: unknown[];
    resultCount?: number;
  };
  output: string;
  process?: { callId: string; command: string };
  sessionId?: string;
  value?: { name: string; input: unknown };
  observation?: string;
  nativeId?: string;
  captured?: boolean;
  failed?: boolean;
  permissionMode?: string;
  history?: ConversationText[];
  update?: Update;
  confirm?: Confirm;
  signal?: AbortSignal;
}

export const toolCategories = {
  apply_patch: "edit",
  view_image: "edit",
  "web.run": "search",
  exec_command: "shell",
  write_stdin: "shell",
  exec: "codemode",
  wait: "codemode",
  ...browserTools,
} as const;

async function start(
  cwd: string,
  settings: Settings,
  mode: "tools" | "search" | "program" | "browser",
  env: NodeJS.ProcessEnv,
  server: ReturnType<typeof codexServer>,
  handles: ReturnType<CodexHandles["session"]>,
  permissionMode: string,
  writableRoots: string[],
  shellEnv?: ShellEnv,
) {
  let calls: Invocation[] = [];
  let completion: PromiseWithResolvers<void> | undefined;
  let threadId: string;
  let slug: string;
  const valueModel = "born-native-program";
  let declarations: NativeTool[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const processes = new Map<string, NonNullable<Invocation["process"]>>();
  let closed = false;
  let route: Awaited<ReturnType<typeof searchRoute>> | undefined;
  let program: Awaited<ReturnType<typeof codexProgram>> | undefined;
  const receiver = `born_native_${randomUUID().replaceAll("-", "")}`;
  const browser =
    mode === "browser"
      ? codexBrowser(async (signal) => {
          await turn([{ id: randomUUID(), output: "" }], signal);
        })
      : undefined;
  const http: Parameters<typeof localEndpoint>[0] = async (path, body, headers, signal) => {
    const first = calls[0];
    const pathname = path.split("?")[0];
    if (pathname === "/v1/alpha/search" && route && first?.item?.namespace === "web") {
      // The private thread also contains our tool-discovery and dispatch turns.
      // Only the consumer's messages belong in the search request.
      const users = first.history?.filter((m) => m.role === "user").length ?? 0;
      if (!users) body.input = null;
      else if (users === 1 && Array.isArray(body.input))
        body.input = body.input.slice(body.input.findLastIndex((m) => m.role === "user"));
      return route.forward(path, body, headers, signal);
    }
    if (pathname !== "/v1/responses" || !first)
      throw new Error(`Unexpected Codex request: ${path}`);
    if (!browser && !declarations.length && Array.isArray(body.tools)) {
      declarations = body.tools
        .filter(record)
        .flatMap((spec) =>
          spec.type === "namespace" &&
          (spec.name === "web" || (mode === "program" && spec.name === "functions")) &&
          Array.isArray(spec.tools)
            ? spec.tools.filter(record).map((fn) => ({ ...fn, namespace: spec.name }))
            : [spec],
        )
        .flatMap((spec: Record<string, unknown>) => {
          const toolName = spec.name;
          if (typeof toolName !== "string") return [];
          const namespace = typeof spec.namespace === "string" ? spec.namespace : undefined;
          const qualified =
            namespace && namespace !== "functions" ? `${namespace}.${toolName}` : toolName;
          if (!Object.hasOwn(toolCategories, qualified) || typeof spec.description !== "string")
            return [];
          const name = qualified as keyof typeof toolCategories;
          const control = toolCategories[name] === "codemode";
          if (control !== (mode === "program")) return [];
          const description = spec.description;
          const custom = spec.type === "custom";
          const grammar =
            record(spec.format) && typeof spec.format.definition === "string"
              ? spec.format.definition
              : undefined;
          if ((custom && !grammar) || (!custom && !record(spec.parameters))) return [];
          return [
            {
              name,
              disconnected,
              category: toolCategories[name],
              description,
              parameters: custom
                ? {
                    type: "object",
                    properties: { input: { type: "string" } },
                    required: ["input"],
                  }
                : (spec.parameters as object),
              ...(grammar && { grammar }),
              ...(control && {
                ...(name === "exec" && { bindings: "snapshot" as const }),
                async describe(tools, direct) {
                  return {
                    [name]:
                      name === "wait"
                        ? description
                        : [
                            description,
                            program?.catalog(tools.filter((t) => !direct.includes(t.name))),
                          ]
                            .filter(Boolean)
                            .join("\n\n"),
                  };
                },
              }),
              call(args, signal, context) {
                if (control) {
                  if (!program) throw new Error("Codex Code Mode is unavailable");
                  return program.call(name, args, signal, context?.program);
                }
                const input =
                  name === "write_stdin"
                    ? {
                        ...args,
                        session_id: Number(handles.resolve(String(args.session_id))),
                      }
                    : name === "exec_command" && settings.shell && args.shell === undefined
                      ? { ...args, shell: settings.shell }
                      : args;
                const result = enqueue(
                  custom
                    ? { type: "custom_tool_call", name, input: args.input }
                    : {
                        type: "function_call",
                        name: toolName,
                        ...(namespace && { namespace }),
                        arguments: JSON.stringify(input),
                      },
                  signal,
                  context?.confirm,
                  name === "web.run" ? context?.searchHistory?.() : undefined,
                  context?.update,
                  context?.programValue && mode === "tools"
                    ? {
                        name: name.replace(".", "__"),
                        input: custom ? args.input : input,
                      }
                    : undefined,
                  context?.permissionMode,
                );
                if (context?.programValue && name === "web.run")
                  return result.then((r) =>
                    r.isError
                      ? r
                      : {
                          ...r,
                          content: [
                            {
                              type: "text",
                              text: JSON.stringify(
                                r.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
                              ),
                            },
                          ],
                        },
                  );
                return result;
              },
            } satisfies NativeTool,
          ];
        });
    }
    const items: Record<string, unknown>[] = browser ? await browser.take() : [];
    for (const active of calls) {
      if (!active.sent && active.signal?.aborted) continue;
      let item: Record<string, unknown> | undefined;
      if (active.item && !active.sent) {
        item = active.value
          ? {
              type: "custom_tool_call",
              name: "exec",
              call_id: active.id,
              input: `const value = await tools[${JSON.stringify(active.value.name)}](${JSON.stringify(active.value.input)}); await tools.${receiver}({value});`,
            }
          : { ...active.item, call_id: active.id };
        active.sent = true;
      } else if (active.item) {
        const output = Array.isArray(body.input)
          ? body.input.findLast(
              (v: unknown) =>
                record(v) &&
                v.call_id === (active?.observation ?? active?.id) &&
                (v.type === "function_call_output" || v.type === "custom_tool_call_output"),
            )?.output
          : undefined;
        if (active.value) {
          if (!active.captured) {
            const head = Array.isArray(output) && record(output[0]) ? output[0].text : output;
            const cell =
              typeof head === "string"
                ? /^Script running with cell ID ([^\r\n]+)/.exec(head)?.[1]
                : undefined;
            if (cell) {
              active.observation = randomUUID();
              item = {
                type: "function_call",
                name: "wait",
                call_id: active.observation,
                arguments: JSON.stringify({ cell_id: cell }),
              };
            } else {
              const failure = Array.isArray(output)
                ? output
                    .filter(record)
                    .map((b) => b.text)
                    .filter(Boolean)
                    .join("\n")
                : String(output);
              active.result = { content: [{ type: "text", text: failure }] };
              active.failed = true;
            }
          }
        } else if (typeof output === "string")
          active.result = { content: [{ type: "text", text: output }] };
        else if (Array.isArray(output))
          active.result = {
            content: output.map((block) => {
              if (record(block)) {
                if (typeof block.text === "string") return { type: "text", text: block.text };
                if (block.type === "input_image" && typeof block.image_url === "string") {
                  const prefix = /^data:(image\/[\w.+-]+);base64,/.exec(block.image_url);
                  if (prefix?.[1])
                    return {
                      type: "image",
                      mimeType: prefix[1],
                      data: block.image_url.slice(prefix[0].length),
                    };
                }
              }
              throw new Error("Unexpected Codex tool content");
            }),
          };
        if (!active.value && (active.item.namespace === "web" || active.item.name === "view_image"))
          active.failed = typeof output === "string";
        if (
          !active.value &&
          (active.item.name === "write_stdin" || active.item.name === "exec_command") &&
          typeof output === "string"
        ) {
          commandResult(active, output);
        }
      }
      if (item) items.push(item);
    }
    if (!items.length)
      items.push({
        type: "message",
        role: "assistant",
        id: `msg_${randomUUID()}`,
        content: [{ type: "output_text", text: "Done" }],
      });
    const id = `resp_${randomUUID()}`;
    const events = [
      { type: "response.created", response: { id } },
      ...items.map((item) => ({ type: "response.output_item.done", item })),
      {
        type: "response.completed",
        response: {
          id,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
      },
    ];
    return {
      type: "text/event-stream",
      body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    };
  };
  function commandResult(active: Invocation, output: string) {
    active.result = { content: [{ type: "text", text: output }] };
    const status = commandOutput(output);
    active.failed = !status || (status.exitCode !== undefined && status.exitCode !== 0);
    if (status?.sessionId && active.process) {
      processes.set(status.sessionId, active.process);
      const id = handles.publish(status.sessionId);
      if (id !== status.sessionId && active.result)
        active.result.content = [
          {
            type: "text",
            text: output.replace(
              `Process running with session ID ${status.sessionId}`,
              `Process running with session ID ${id}`,
            ),
          },
        ];
    } else if (status?.exitCode !== undefined && active.sessionId)
      processes.delete(active.sessionId);
  }
  function reply(call: Invocation): Result {
    return {
      ...(call.result ?? { content: [] }),
      ...(call.details && { details: call.details }),
      ...(call.failed && { isError: true }),
    };
  }
  async function turn(entries: Invocation[], signal?: AbortSignal): Promise<Result[]> {
    signal?.throwIfAborted();
    if (closed) throw new Error("Codex session is closed");
    calls = entries.filter((c) => !c.signal?.aborted);
    const first = calls[0];
    if (!first) return entries.map(() => ({ content: [] }));
    const { item, value, history, permissionMode: sandbox = permissionMode } = first;
    for (const call of calls) {
      const item = call.item;
      if (
        (item?.name === "exec_command" || item?.name === "write_stdin") &&
        typeof item.arguments === "string"
      ) {
        const args = JSON.parse(item.arguments);
        if (item.name === "exec_command") call.process = { callId: call.id, command: args.cmd };
        else {
          call.sessionId = String(args.session_id);
          const original = processes.get(call.sessionId);
          if (original) {
            call.process = original;
            call.details = { command: original.command };
            call.update?.({ content: [], details: call.details });
          }
        }
      }
    }
    completion = Promise.withResolvers<void>();
    // The process can exit before the turn/start response arrives.
    void completion.promise.catch(() => {});
    let turnId: unknown;
    const interrupt = () => {
      if (turnId) void rpc.request("turn/interrupt", { threadId, turnId }).catch(() => {});
    };
    try {
      if (history && history.length > 1)
        await rpc.request("thread/inject_items", {
          threadId,
          items: history.slice(0, -1).map((m) => ({
            type: "message",
            role: m.role,
            content: [
              {
                type: m.role === "user" ? "input_text" : "output_text",
                text: m.text,
              },
            ],
          })),
        });
      const started = await rpc.request("turn/start", {
        threadId,
        approvalPolicy: !browser && sandbox === "danger-full-access" ? "never" : "on-request",
        sandboxPolicy:
          sandbox === "danger-full-access"
            ? { type: "dangerFullAccess" }
            : sandbox === "read-only"
              ? { type: "readOnly", networkAccess: true }
              : { type: "workspaceWrite", writableRoots, networkAccess: true },
        ...(mode === "tools" && { model: value ? valueModel : slug }),
        input: [
          {
            type: "text",
            text: history?.at(-1)?.text ?? (item ? `Call ${item.name}.` : "List available tools."),
          },
        ],
      });
      if (record(started) && record(started.turn)) turnId = started.turn.id;
      signal?.addEventListener("abort", interrupt, { once: true });
      if (signal?.aborted) interrupt();
      await completion.promise;
      signal?.throwIfAborted();
      return entries.map((call) => {
        if (call.item && !call.result && !call.signal?.aborted)
          throw new Error(`Codex returned no tool result for ${call.item.name}`);
        return reply(call);
      });
    } finally {
      signal?.removeEventListener("abort", interrupt);
      for (const c of calls) c.unwatch?.();
      calls = [];
      completion = undefined;
    }
  }
  function schedule(entries: Invocation[], signal?: AbortSignal) {
    const next = queue.then(() => turn(entries, signal));
    queue = next.catch(() => {});
    return next;
  }
  const direct = batch<Invocation, Result>((entries, signal, complete) => {
    for (const [i, c] of entries.entries()) c.complete = () => complete(i, reply(c));
    return schedule(entries, signal);
  });
  let batchMode = permissionMode;
  function enqueue(
    item: ToolCall,
    signal?: AbortSignal,
    confirm?: Confirm,
    history?: ConversationText[],
    update?: Update,
    value?: Invocation["value"],
    sandbox = permissionMode,
  ) {
    const call: Invocation = {
      id: randomUUID(),
      item,
      permissionMode: sandbox,
      output: "",
      failed: item.name === "apply_patch",
      ...(value && { value }),
      ...(signal && { signal }),
      ...(confirm && { confirm }),
      ...(history && { history }),
      ...(update && { update }),
    };
    if (!value && mode === "tools" && item.name !== "apply_patch") {
      // Codex applies one sandbox policy to every tool in a turn.
      if (batchMode !== sandbox) void direct.flush();
      batchMode = sandbox;
      return direct(
        call,
        signal,
        item.name === "write_stdin"
          ? String(JSON.parse(String(item.arguments)).session_id)
          : undefined,
      );
    }
    void direct.flush();
    return schedule([call], signal).then(([r]) => r as Result);
  }
  async function respond(message: Record<string, unknown>) {
    const params = record(message.params) ? message.params : {};
    const item = record(params.item) ? params.item : {};
    if (browser && message.method === "mcpServer/elicitation/request") {
      rpc.send({ id: message.id, result: await browser.approval(params) });
      return;
    }
    if (browser && message.method === "item/completed" && item.type === "mcpToolCall")
      browser.complete(item);
    if (
      message.method === "rawResponseItem/completed" &&
      item.type === "function_call_output" &&
      typeof item.output === "string"
    ) {
      const c = calls.find((c) => c.id === item.call_id);
      if (c?.complete && (c.item?.name === "exec_command" || c.item?.name === "write_stdin")) {
        c.unwatch?.();
        commandResult(c, item.output);
        c.complete();
      }
      return;
    }
    const id = item.id ?? params.itemId ?? params.callId;
    const active =
      calls.length === 1 ? calls[0] : calls.find((c) => c.id === id || c.process?.callId === id);
    if (
      message.method === "item/started" &&
      active?.item?.name === "exec_command" &&
      active.signal &&
      item.type === "commandExecution" &&
      item.source === "unifiedExecStartup" &&
      typeof item.processId === "string"
    ) {
      const { signal } = active;
      const turn = completion;
      const stop = () => {
        void rpc
          .request("thread/backgroundTerminals/terminate", {
            threadId,
            processId: item.processId,
          })
          .catch((error) => turn?.reject(error));
      };
      signal.addEventListener("abort", stop, { once: true });
      active.unwatch = () => signal.removeEventListener("abort", stop);
      if (signal.aborted) stop();
    }
    if (
      message.method === "item/tool/call" &&
      params.tool === receiver &&
      active?.value &&
      record(params.arguments) &&
      Object.hasOwn(params.arguments, "value")
    ) {
      let value = params.arguments.value;
      if (record(value) && typeof value.session_id === "number" && active.process) {
        const originalId = String(value.session_id);
        processes.set(originalId, active.process);
        value = { ...value, session_id: Number(handles.publish(originalId)) };
      }
      active.result = {
        content: [{ type: "text", text: JSON.stringify(value) }],
      };
      active.captured = true;
      active.failed = false;
      rpc.send({
        id: message.id,
        result: { contentItems: [], success: true },
      });
    } else if (
      message.method === "item/started" &&
      active?.value &&
      typeof item.id === "string" &&
      ["commandExecution", "fileChange", "webSearch", "imageView"].includes(String(item.type))
    ) {
      active.nativeId = item.id;
    } else if (message.method === "turn/completed" && record(params.turn)) {
      if (params.turn.status === "completed") completion?.resolve();
      else
        completion?.reject(
          new Error(
            record(params.turn.error)
              ? jsonText(params.turn.error.message)
              : `Codex turn ${jsonText(params.turn.status)}`,
          ),
        );
    } else if (
      message.method === "item/commandExecution/outputDelta" &&
      active?.update &&
      params.threadId === threadId &&
      (params.itemId === (active.nativeId ?? active.id) ||
        (active.process && params.itemId === active.process.callId)) &&
      typeof params.delta === "string"
    ) {
      active.output += params.delta;
      active.update({
        content: [{ type: "text", text: active.output }],
        details: active.details,
      });
    } else if (
      message.method === "item/completed" &&
      item.type === "commandExecution" &&
      active &&
      item.id === (active.nativeId ?? active.id) &&
      Array.isArray(item.commandActions) &&
      item.commandActions.length &&
      item.commandActions.every((action) => record(action) && action.type !== "unknown")
    ) {
      active.details = { actions: item.commandActions };
    } else if (
      message.method === "item/completed" &&
      item.type === "webSearch" &&
      active &&
      item.id === (active.nativeId ?? active.id) &&
      Array.isArray(item.results)
    ) {
      active.details = { resultCount: item.results.length };
    } else if (message.method === "item/completed" && item.type === "fileChange") {
      if (active && item.id === (active.nativeId ?? active.id)) {
        active.failed = item.status !== "completed";
        if (Array.isArray(item.changes)) active.details = { changes: item.changes };
      }
    } else if (message.id !== undefined) {
      if (message.method === "item/permissions/requestApproval") {
        const ok = await active?.confirm?.(
          "Codex permissions",
          [params.reason, JSON.stringify(params.permissions)].filter(Boolean).join("\n"),
        );
        rpc.send({
          id: message.id,
          result: { permissions: ok ? params.permissions : {}, scope: "turn" },
        });
      } else if (
        message.method === "item/fileChange/requestApproval" ||
        message.method === "item/commandExecution/requestApproval"
      ) {
        const ok = await active?.confirm?.(
          "Codex approval",
          jsonText(params.command ?? active?.item?.input ?? params.reason ?? message.method),
        );
        rpc.send({
          id: message.id,
          result: { decision: ok ? "accept" : "decline" },
        });
      } else
        rpc.send({
          id: message.id,
          error: {
            code: -32601,
            message: `Unsupported Codex request: ${jsonText(message.method)}`,
          },
        });
    }
  }
  const channel = await server.open(mode, {
    http,
    message: respond,
    fail: (e) => completion?.reject(e),
  });
  const { rpc } = channel;
  function disconnected() {
    return closed || (mode === "program" ? !!program?.disconnected() : rpc.disconnected);
  }
  let attached = true;
  async function detach() {
    if (attached) {
      attached = false;
      await channel.close();
    }
  }
  async function close() {
    closed = true;
    route?.close();
    try {
      await browser?.endTurn();
      await program?.close();
    } finally {
      await detach();
    }
  }
  try {
    const models = await server.models();
    const provider = {
      name: "Born Native",
      base_url: channel.url,
      wire_api: "responses",
      requires_openai_auth: false,
    };
    if (mode === "search") route = await searchRoute(rpc, cwd, provider.base_url, env);
    if (mode === "program")
      program = await (await import("./codex-program.ts")).codexProgram(rpc, cwd, env, handles);
    const sourceModel = route?.model;
    const model =
      (sourceModel && models.find((m) => m.slug === sourceModel)) ||
      models.find((m) => m.apply_patch_tool_type === "freeform" && m.shell_type === "unified_exec");
    if (!model) throw new Error("Missing Codex tool model in the local catalog");
    slug = route ? (route.model ?? model.slug) : "born-native";
    const base = {
      ...model,
      slug,
      tool_mode: mode === "program" ? "code_mode" : "direct",
      use_responses_lite: false,
    };
    async function openThread() {
      await using directory = await mkdtempDisposable(join(tmpdir(), "born-native-codex-"));
      const path = join(directory.path, "models.json");
      await writeFile(
        path,
        JSON.stringify({
          models:
            mode === "tools"
              ? [base, { ...base, slug: valueModel, tool_mode: "code_mode" }]
              : [base],
        }),
      );
      return await rpc.request("thread/start", {
        ephemeral: true,
        approvalPolicy:
          !browser && permissionMode === "danger-full-access" ? "never" : "on-request",
        sandbox: permissionMode,
        ...(mode === "tools" && { experimentalRawEvents: true }),
        cwd,
        model: slug,
        modelProvider: route?.provider ?? "born_native",
        ...(mode === "tools" && {
          dynamicTools: [
            {
              type: "function",
              name: receiver,
              description: "Return the program value to the caller.",
              inputSchema: {
                type: "object",
                properties: { value: {} },
                required: ["value"],
              },
            },
          ],
        }),
        config: {
          ...channel.config,
          ...Object.fromEntries(
            Object.entries(shellEnv ?? {}).map(([k, v]) => [
              `shell_environment_policy.set.${k}`,
              v,
            ]),
          ),
          model_catalog_json: path,
          ...(route
            ? { ...route.threadConfig, "features.standalone_web_search": true }
            : { "model_providers.born_native": provider }),
        },
      });
    }
    const started = await openThread();
    if (
      !record(started) ||
      !record(started.thread) ||
      typeof started.thread.id !== "string" ||
      started.thread.ephemeral !== true
    )
      throw new Error("Codex did not open an ephemeral thread");
    threadId = started.thread.id;
    channel.bind(threadId);
    if (browser)
      return {
        tools: await browser.tools(rpc, cwd, threadId, disconnected),
        endTurn: browser.endTurn,
        disconnected,
        close,
      };
    await turn([{ id: randomUUID(), output: "" }]);
    if (mode === "program") await detach();
    return { tools: declarations, disconnected, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function codex(
  settings: Settings,
  environment = () => process.env,
  permissionMode = "danger-full-access",
  writableRoots: string[] = [],
): Source {
  const sessions = new Map<string, ReturnType<typeof start>>();
  const servers = new Map<string, ReturnType<typeof codexServer>>();
  const handles = new Map<string, CodexHandles>();
  const channel = (category: Category) => {
    if (category === "codemode") return "program";
    if (category === "search" || category === "browser") return category;
    return "tools";
  };
  return {
    channel,
    async tools(cwd, choices, _model, shellEnv) {
      const groups = Map.groupBy(choices, ({ category }) => channel(category));
      return (
        await Promise.all(
          Array.from(groups, async ([mode, selection]) => {
            const key = JSON.stringify([cwd, mode]);
            let session = sessions.get(key);
            if (session && (await session).disconnected() && sessions.get(key) === session) {
              sessions.delete(key);
              void session.then((s) => s.close()).catch(() => {});
            }
            session = sessions.get(key);
            if (!session) {
              const env = environment();
              const serverKey = mode === "browser" ? key : cwd;
              let server = servers.get(serverKey);
              if (!server) {
                server = codexServer(cwd, env, mode === "browser");
                servers.set(serverKey, server);
              }
              let ids = handles.get(key);
              if (!ids) {
                ids = new CodexHandles();
                handles.set(key, ids);
              }
              session = start(
                cwd,
                settings,
                mode,
                env,
                server,
                ids.session(),
                permissionMode,
                writableRoots,
                shellEnv,
              ).catch((error) => {
                sessions.delete(key);
                throw error;
              });
              sessions.set(key, session);
            }
            return (await session).tools.filter((t) =>
              selection.some((c) => c.category === t.category),
            );
          }),
        )
      ).flat();
    },
    async endTurn() {
      await Promise.all(
        Array.from(sessions.values(), async (session) => (await session).endTurn?.()),
      );
    },
    async close() {
      await Promise.all(Array.from(sessions.values(), async (session) => (await session).close()));
      sessions.clear();
      servers.clear();
      handles.clear();
    },
  };
}
