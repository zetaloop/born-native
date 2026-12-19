import { once } from "node:events";
import { text } from "node:stream/consumers";

import { spawn } from "cross-spawn";

import { localEndpoint } from "./endpoint.ts";
import { jsonText, record } from "./json.ts";
import { Stdio } from "./stdio.ts";

async function bundledModels(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn("codex", ["debug", "models", "--bundled"], {
    cwd,
    env,
    windowsHide: true,
  });
  child.stdin.end();
  const [[code], out, err] = await Promise.all([
    once(child, "close"),
    text(child.stdout),
    text(child.stderr),
  ]);
  if (code !== 0) throw new Error(err || `Codex model discovery exited (${code})`);
  const data = JSON.parse(out);
  if (!Array.isArray(data.models)) throw new Error("Missing bundled Codex models");
  return data.models as {
    slug: string;
    apply_patch_tool_type?: string;
    shell_type?: string;
  }[];
}

interface Channel {
  http: Parameters<typeof localEndpoint>[0];
  message(message: Record<string, unknown>): Promise<void>;
  fail(error: unknown): void;
}

export function codexServer(cwd: string, env: NodeJS.ProcessEnv, browser = false) {
  const channels = new Map<string, Channel>(),
    threads = new Map<string, Channel>();
  let server: ReturnType<typeof connect> | undefined;
  let models: ReturnType<typeof bundledModels> | undefined;
  let current: Stdio | undefined;
  async function connect() {
    let closing = false;
    const endpoint = await localEndpoint((path, ...args) => {
      const split = path.indexOf("/", 1),
        channel = channels.get(path.slice(1, split));
      if (!channel) throw new Error("Unknown Codex tool channel");
      return channel.http(path.slice(split), ...args);
    });
    const rpc = new Stdio(
      "codex",
      ["app-server", "--disable", "apps", ...(browser ? [] : ["--disable", "plugins"])],
      { cwd, env },
      (m) => {
        const thread =
          record(m.params) && typeof m.params.threadId === "string"
            ? threads.get(m.params.threadId)
            : undefined;
        if (thread) void thread.message(m).catch((error) => thread.fail(error));
        else if (m.id !== undefined)
          rpc.send({
            id: m.id,
            error: {
              code: -32601,
              message: `Unsupported Codex request: ${jsonText(m.method)}`,
            },
          });
      },
      (error) => {
        if (!closing && current === rpc) {
          for (const c of channels.values()) c.fail(error);
          server = undefined;
          current = undefined;
          models = undefined;
          channels.clear();
          threads.clear();
          endpoint.close();
        }
      },
    );
    current = rpc;
    try {
      await rpc.request("initialize", {
        clientInfo: { name: "born-native", version: "0.3.2" },
        capabilities: { experimentalApi: true },
      });
      rpc.send({ method: "initialized" });
      const [settings, hooks] = await Promise.all([
        rpc.request("config/read", { cwd }),
        rpc.request("hooks/list", { cwds: [cwd] }),
      ]);
      if (
        !record(settings) ||
        !record(settings.config) ||
        !record(hooks) ||
        !Array.isArray(hooks.data)
      )
        throw new Error("Missing Codex tool environment");
      const servers = settings.config.mcp_servers;
      // Synthetic prompts are dispatch plumbing. Tool and permission hooks still belong to the call.
      const sessionEvents = new Set([
        "sessionStart",
        "sessionEnd",
        "userPromptSubmit",
        "preModelRequest",
        "postModelRequest",
        "stop",
        "interrupt",
        "preCompact",
        "postCompact",
        "subagentStart",
        "subagentStop",
      ]);
      const state: Record<string, { enabled: false }> = {};
      const requiredServers = new Set<string>();
      if (browser) requiredServers.add("node_repl");
      for (const hook of hooks.data.flatMap((group) => group.hooks)) {
        if (!hook.enabled) continue;
        if (browser && hook.server === "node_repl" && hook.tool === "turn_ended") continue;
        if (!hook.isManaged && sessionEvents.has(hook.eventName))
          state[hook.key] = { enabled: false };
        else if (hook.handlerType === "mcpTool") requiredServers.add(hook.server);
      }
      const config = {
        ...(record(servers) && {
          mcp_servers: Object.fromEntries(
            Object.keys(servers)
              .filter((name) => !requiredServers.has(name))
              .map((name) => [name, { enabled: false }]),
          ),
        }),
        ...(Object.keys(state).length && { hooks: { state } }),
      };
      return {
        rpc,
        config,
        url: endpoint.url,
        async close() {
          closing = true;
          if (current === rpc) current = undefined;
          try {
            await rpc.close();
          } finally {
            endpoint.close();
          }
        },
      };
    } catch (e) {
      endpoint.close();
      await rpc.close();
      throw e;
    }
  }
  return {
    models: () =>
      (models ??= bundledModels(cwd, env).catch((e) => {
        models = undefined;
        throw e;
      })),
    async open(mode: string, channel: Channel) {
      channels.set(mode, channel);
      server ??= connect();
      const pending = server;
      const connection = await pending.catch((e) => {
        channels.delete(mode);
        if (server === pending) server = undefined;
        throw e;
      });
      const { rpc, url } = connection;
      let threadId: string | undefined;
      return {
        rpc,
        config: connection.config,
        url: `${url}/${mode}/v1`,
        bind(id: string) {
          threadId = id;
          threads.set(id, channel);
        },
        async close() {
          if (channels.get(mode) !== channel) return;
          try {
            // The channel owns the shared transport until Codex acknowledges its unsubscribe.
            if (threadId && channels.size > 1)
              await rpc.request("thread/unsubscribe", { threadId });
          } finally {
            if (threadId) threads.delete(threadId);
            if (channels.get(mode) === channel) {
              channels.delete(mode);
              if (!channels.size) {
                server = undefined;
                await connection.close();
              }
            }
          }
        },
      };
    },
  };
}
