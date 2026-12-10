import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  McpClient,
  type McpModelContentOptions,
  normalizeMcpInputSchema,
  StdioTransport,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";
import { spawnSync } from "cross-spawn";

import { pdfPages } from "./pdf.ts";
import { type Category, record, type Settings, type Shell, shellSelection } from "./settings.ts";
import type { Content, Deliver, Json, NativeTool, ShellEnv, Source } from "./source.ts";

export const categories = new Map<string, Category>([
  ["Read", "edit"],
  ["Write", "edit"],
  ["Edit", "edit"],
  ["NotebookEdit", "edit"],
  ["Glob", "grep"],
  ["Grep", "grep"],
  ["WebSearch", "search"],
  ["WebFetch", "search"],
  ["Bash", "shell"],
  ["PowerShell", "shell"],
  ["TaskStop", "shell"],
  ["Monitor", "shell"],
]);
const shells: Record<Shell, string> = {
  bash: "Bash",
  zsh: "Bash",
  pwsh: "PowerShell",
};

function shellEnvironment(
  shell: Shell | undefined,
  parent: NodeJS.ProcessEnv,
): Record<string, string> {
  if (!shell) return {};
  if (shell === "pwsh") return { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" };
  const env: Record<string, string> = {
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "0",
    CLAUDE_CODE_SHELL: shell,
  };
  if (process.platform === "win32" && !parent.CLAUDE_CODE_GIT_BASH_PATH) {
    // Claude uses Git for Windows to enable the Bash tool even when it executes zsh.
    const git = spawnSync("git", ["var", "GIT_SHELL_PATH"], {
      encoding: "utf8",
      env: parent,
      windowsHide: true,
    });
    if (git.status === 0) env.CLAUDE_CODE_GIT_BASH_PATH = git.stdout.trim();
  }
  return env;
}
async function connect(
  cwd: string,
  shell: Shell | undefined,
  env: NodeJS.ProcessEnv,
  deliver: Deliver | undefined,
  owners: Map<string, NativeTool>,
) {
  const preload = new URL("../src/claude-render.mjs", import.meta.url).href;
  const option = `--preload=data:text/javascript,${encodeURIComponent(`await import(${JSON.stringify(preload)})`)}`;
  const transport = new StdioTransport({
    command: "claude",
    args: ["mcp", "serve"],
    cwd,
    inheritEnv: false,
    env: {
      ...env,
      ...shellEnvironment(shell, env),
      BUN_OPTIONS: [env.BUN_OPTIONS, option].filter(Boolean).join(" "),
    },
  });
  const shellEnv = new AsyncLocalStorage<ShellEnv | undefined>();
  const send = transport.send.bind(transport);
  transport.send = (message, ...rest) => {
    const env = shellEnv.getStore();
    if (env && "method" in message && message.method === "tools/call" && record(message.params))
      message = {
        ...message,
        params: {
          ...message.params,
          _meta: {
            ...(record(message.params._meta) && message.params._meta),
            "born-native/shellEnv": env,
          },
        },
      };
    return send(message, ...rest);
  };
  const client = new McpClient({
    name: "born-native",
    version: "0.1.1",
    requestTimeoutMs: 0,
  });
  let closed = false;
  let stop: NativeTool | undefined;
  client.onClose(() => {
    closed = true;
    for (const [id, t] of owners) if (t === stop) owners.delete(id);
  });
  client.onNotification("notifications/born-native/task", (params) => {
    if (!record(params) || typeof params.content !== "string") return;
    void Promise.resolve(
      deliver?.({
        kind: "task-notification",
        content: params.content,
        details: { taskId: params.taskId },
      }),
    ).catch((error) => console.error("Claude notification:", error));
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    if (!transport.stderr.includes("born-native: Claude renderer ready"))
      throw new Error("Claude Code did not load its model-facing MCP renderer");
    const tools: NativeTool[] = listed.flatMap((tool) => {
      const category = categories.get(tool.name);
      if (!category) return [];
      return [
        {
          disconnected: () => closed,
          name: tool.name,
          category,
          description: tool.description ?? tool.name,
          parameters: normalizeMcpInputSchema(tool.inputSchema),
          async call(args, signal, context) {
            const id = args.task_id ?? args.shell_id;
            const owner =
              tool.name === "TaskStop" && typeof id === "string" ? owners.get(id) : undefined;
            if (owner && owner !== stop) return owner.call(args, signal, context);
            const result = await shellEnv.run(context?.shellEnv, () =>
              client.callTool(tool.name, args, {
                ...(signal && { signal }),
                ...(context?.update && {
                  onProgress: ({ message }) => {
                    if (message)
                      context.update?.({
                        content: [{ type: "text", text: message }],
                      });
                  },
                }),
              }),
            );
            const { content: raw, structuredContent, ...metadata } = result;
            const options: McpModelContentOptions = {
              async saveOutput(data, extension) {
                const path = join(tmpdir(), `claude-${randomUUID()}${extension}`);
                await writeFile(path, data, { flag: "wx", mode: 0o600 });
                return path;
              },
            };
            const content: Content[] = [];
            let hasDocument = false;
            for (const block of raw) {
              const doc = block.type === "resource" ? block.resource : undefined;
              if (!result.isError && doc?.mimeType === "application/pdf" && "blob" in doc) {
                hasDocument = true;
                const input = (await context?.model?.())?.input;
                if (!input || input.includes("pdf"))
                  content.push({
                    type: "file",
                    uri: `data:application/pdf;base64,${doc.blob}`,
                    mimeType: doc.mimeType,
                    ...(typeof args.file_path === "string" && { name: basename(args.file_path) }),
                  });
                else
                  content.push(...(await pdfPages(doc.blob, input.includes("image"), env, signal)));
              } else
                content.push(...(await toMcpModelContent("claude", { content: [block] }, options)));
            }
            if (!raw.length) content.push(...(await toMcpModelContent("claude", result, options)));
            const fields = result._meta?.["born-native/display"];
            if (stop && record(fields) && typeof fields.backgroundTaskId === "string")
              owners.set(fields.backgroundTaskId, stop);
            if (tool.name === "TaskStop" && !result.isError && typeof id === "string")
              owners.delete(id);
            return {
              content,
              details:
                hasDocument || isDeepStrictEqual(raw, content)
                  ? metadata
                  : { ...metadata, content: raw },
              ...(result.isError && { isError: true }),
              ...(structuredContent !== undefined && {
                structuredContent: structuredContent as Json,
              }),
            };
          },
        },
      ];
    });
    stop = tools.find((t) => t.name === "TaskStop");
    return { tools, disconnected: () => closed, close: () => client.close() };
  } catch (error) {
    await client.close();
    const diagnostic = transport.stderr.replace("born-native: Claude renderer ready", "").trim();
    throw new Error(
      [error instanceof Error ? error.message : String(error), diagnostic]
        .filter(Boolean)
        .join("\n"),
      { cause: error },
    );
  }
}

export function claude(
  settings: Settings,
  environment = () => process.env,
  deliver?: Deliver,
): Source {
  const directories = new Map<string, Map<Shell | undefined, ReturnType<typeof connect>>>();
  const owners = new Map<string, Map<string, NativeTool>>();
  async function connection(
    cwd: string,
    connections: Map<Shell | undefined, ReturnType<typeof connect>>,
    shell?: Shell,
  ) {
    let promise = connections.get(shell);
    if (promise && (await promise).disconnected() && connections.get(shell) === promise)
      connections.delete(shell);
    promise = connections.get(shell);
    if (!promise) {
      const tasks = owners.get(cwd) ?? new Map<string, NativeTool>();
      owners.set(cwd, tasks);
      promise = connect(cwd, shell, environment(), deliver, tasks).catch((error) => {
        if (connections.get(shell) === promise) connections.delete(shell);
        throw error;
      });
      connections.set(shell, promise);
    }
    return promise;
  }
  return {
    shells: (choices) => shellSelection(choices, settings.shell, shells),
    async tools(cwd, choices) {
      const connections =
        directories.get(cwd) ?? new Map<Shell | undefined, ReturnType<typeof connect>>();
      directories.set(cwd, connections);
      const result = new Map<string, NativeTool>();
      const selected = shellSelection(choices, settings.shell, shells);
      const interpreters = [...selected.requested.values()].filter((s) => s !== undefined);
      if (choices.some((c) => c.category !== "shell")) {
        let primary: Awaited<ReturnType<typeof connect>> | undefined;
        for (const p of connections.values()) {
          const existing = await p;
          if (!existing.disconnected()) {
            primary = existing;
            break;
          }
        }
        primary ??= await connection(cwd, connections, interpreters[0]);
        for (const t of primary.tools) if (t.category !== "shell") result.set(t.name, t);
      }
      if (choices.some((c) => c.category === "shell")) {
        for (const shell of interpreters.length ? interpreters : [undefined])
          for (const tool of (await connection(cwd, connections, shell)).tools)
            if (
              tool.category === "shell" &&
              (!shell || !Object.values(shells).includes(tool.name) || tool.name === shells[shell])
            )
              result.set(tool.name, tool);
      }
      return [...result.values()];
    },
    async close() {
      await Promise.all(
        [...directories.values()].flatMap((connections) =>
          [...connections.values()].map(async (p) => (await p).close()),
        ),
      );
      directories.clear();
      owners.clear();
    },
  };
}
