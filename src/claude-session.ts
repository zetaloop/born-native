import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { glob } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { record } from "./settings.ts";
import type { Deliver, ShellEnv, Update } from "./source.ts";
import { Stdio } from "./stdio.ts";

const plugin = fileURLToPath(new URL("../src/claude-mod", import.meta.url));
const catalogCommand = "born-native-tools";
type Message = Record<string, unknown>;
export interface ClaudeReply {
  blocks: unknown;
  data: unknown;
  error: boolean;
}

function session(
  cwd: string,
  env: NodeJS.ProcessEnv,
  names: string[],
  flags: string[],
  deliver?: Deliver,
) {
  const sid = randomUUID();
  const controls = new Map<string, PromiseWithResolvers<Message>>();
  let active:
    | {
        id: string;
        uuid: string;
        done: PromiseWithResolvers<string>;
        reply?: ClaudeReply;
        update?: Update;
        stop: AbortController;
      }
    | undefined;
  const transport = new Stdio(
    "claude",
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--replay-user-messages",
      "--no-session-persistence",
      "--session-id",
      sid,
      "--plugin-dir",
      plugin,
      "--allowedTools",
      names.join(","),
      ...flags,
    ],
    { cwd, env },
    receive,
    (e) => {
      for (const p of controls.values()) p.reject(e);
      controls.clear();
      active?.done.reject(e);
    },
  );

  function control(subtype: string, params: Message = {}) {
    const id = randomUUID();
    const pending = Promise.withResolvers<Message>();
    transport.send({ type: "control_request", request_id: id, request: { subtype, ...params } });
    controls.set(id, pending);
    return pending.promise;
  }
  async function observe(task: string, update: Update, signal: AbortSignal) {
    const base = env.CLAUDE_CODE_TMPDIR || (process.platform === "darwin" ? "/tmp" : tmpdir());
    const root = join(base, process.getuid ? `claude-${process.getuid()}` : "claude");
    let reading = false,
      dirty = false,
      bytes = 0;
    async function changed() {
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        while (dirty && !signal.aborted) {
          dirty = false;
          const r = await control("get_task_output", { task_id: task });
          if (
            !signal.aborted &&
            typeof r.output === "string" &&
            typeof r.total_bytes === "number" &&
            r.total_bytes > bytes
          ) {
            bytes = r.total_bytes;
            update({ content: [{ type: "text", text: r.output }] });
          }
        }
      } finally {
        reading = false;
      }
    }
    const failure = (e: unknown) => {
      if (!signal.aborted) console.error("Claude task output:", e);
    };
    for await (const dir of glob(`*/${sid}/tasks`, { cwd: root })) {
      if (signal.aborted) return;
      watch(join(root, dir), { signal }, (_, file) => {
        if (file === `${task}.output`) void changed().catch(failure);
      }).on("error", failure);
      break;
    }
    if (!signal.aborted) await changed();
  }
  function receive(m: Message) {
    if (m.type === "control_response" && record(m.response)) {
      const { request_id, subtype, response, error } = m.response;
      const p = controls.get(String(request_id));
      controls.delete(String(request_id));
      if (subtype === "success") p?.resolve(record(response) ? response : {});
      else p?.reject(new Error(String(error)));
      return;
    }
    if (record(m.origin) && m.origin.kind === "task-notification") {
      // A notice folded into a turn is replayed as a user message; an idle one opens its own turn.
      const content =
        m.type === "result"
          ? m.result
          : m.type === "user" && m.isReplay && record(m.message) && m.message.content;
      if (typeof content === "string" && content) {
        void Promise.resolve(
          deliver?.({ kind: "task-notification", content, details: m.origin }),
        ).catch((e) => console.error("Claude notification:", e));
      }
    } else if (
      active &&
      m.type === "user" &&
      record(m.message) &&
      Array.isArray(m.message.content)
    ) {
      const block = m.message.content.find(
        (b) => b.type === "tool_result" && b.tool_use_id === active?.id,
      );
      if (block)
        active.reply = {
          blocks: block.content,
          error: block.is_error === true,
          data: m.tool_use_result,
        };
    }
    if (!active) return;
    if (
      m.subtype === "task_started" &&
      m.tool_use_id === active.id &&
      !m.is_backgrounded &&
      m.task_type === "local_bash" &&
      active.update &&
      typeof m.task_id === "string"
    ) {
      const { stop, update } = active;
      void observe(m.task_id, update, stop.signal).catch((e) => {
        if (!stop.signal.aborted) console.error("Claude task output:", e);
      });
    }
    if (m.type !== "result" || m.user_message_uuid !== active.uuid) return;
    if (m.is_error) active.done.reject(new Error(String(m.result ?? JSON.stringify(m.errors))));
    else active.done.resolve(String(m.result));
  }
  let queue = Promise.resolve(),
    closing = false;
  function enqueue<T>(run: () => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = queue.then(run);
    queue = result.then(
      () => {},
      () => {},
    );
    if (!signal) return result;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    return Promise.race([result, cancelled.promise]).finally(() =>
      signal.removeEventListener("abort", abort),
    );
  }
  function turn(
    request: { name: string; args: Message; catalog?: string[] } | string,
    signal?: AbortSignal,
    context?: { update?: Update; shellEnv?: ShellEnv },
  ) {
    return enqueue(async () => {
      signal?.throwIfAborted();
      if (closing) throw new Error("Claude tool session is closed");
      if (context?.shellEnv)
        await control("apply_flag_settings", { settings: { env: context.shellEnv } });
      signal?.throwIfAborted();
      const uuid = randomUUID(),
        id = `toolu_${uuid.replaceAll("-", "")}`;
      const stop = new AbortController(),
        done = Promise.withResolvers<string>();
      const call: NonNullable<typeof active> = {
        id,
        uuid,
        done,
        stop,
        ...(context?.update && { update: context.update }),
      };
      active = call;
      const abort = () => {
        void control("interrupt", { cancel_queued: true }).then((r) => {
          if (Array.isArray(r.cancelled) && r.cancelled.includes(uuid)) done.reject(signal?.reason);
        }, done.reject);
      };
      try {
        const message = typeof request === "string" ? request : JSON.stringify({ id, ...request });
        transport.send({
          type: "user",
          uuid,
          message: { role: "user", content: message },
          parent_tool_use_id: null,
          session_id: sid,
        });
        signal?.addEventListener("abort", abort, { once: true });
        return { text: await done.promise, reply: call.reply };
      } finally {
        signal?.removeEventListener("abort", abort);
        stop.abort();
        active = undefined;
      }
    }, signal);
  }
  return {
    transport,
    async close() {
      closing = true;
      try {
        if (active && !transport.disconnected) {
          const r = await control("interrupt", { cancel_queued: true });
          if (Array.isArray(r.cancelled) && active && r.cancelled.includes(active.uuid))
            active.done.reject(new Error("Claude tool session closed"));
        }
      } finally {
        await transport.close();
      }
    },
    async ready() {
      const init = await control("initialize");
      if (!Array.isArray(init.commands) || !init.commands.some((c) => c.name === catalogCommand))
        throw new Error("Claude Code did not load the Born Native tool mod");
    },
    turn,
  };
}

export async function discover(cwd: string, env: NodeJS.ProcessEnv, names: string[]) {
  // Keep the original backend and model; even a disabled fetch hook must not send a discovery turn.
  const probe = session(cwd, env, names, [
    "--settings",
    JSON.stringify({
      env: {
        https_proxy: "http://offline.invalid",
        http_proxy: "http://offline.invalid",
        no_proxy: "",
        NO_PROXY: "",
      },
    }),
  ]);
  try {
    await probe.ready();
    const failure = await probe
      .turn({
        name: "ToolSearch",
        args: { query: `select:${names.join(",")}`, max_results: names.length },
        catalog: names,
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    const { text } = await probe.turn(`/${catalogCommand}`);
    const catalog: unknown = JSON.parse(text.slice(text.indexOf(": ") + 2) || "null");
    if (!Array.isArray(catalog))
      throw failure ?? new Error("Claude Code did not provide its tool catalog");
    return catalog as { name: string; description: string; input_schema: object }[];
  } finally {
    await probe.close();
  }
}

export async function execution(
  cwd: string,
  env: NodeJS.ProcessEnv,
  names: string[],
  deliver?: Deliver,
) {
  const host = session(cwd, env, names, [], deliver);
  try {
    await host.ready();
    return host;
  } catch (e) {
    await host.close();
    throw e;
  }
}
