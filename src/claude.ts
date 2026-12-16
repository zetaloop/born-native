import { basename } from "node:path";

import { spawnSync } from "cross-spawn";

import { discover, execution, type ClaudeReply } from "./claude-session.ts";
import { record } from "./json.ts";
import { pdfPages } from "./pdf.ts";
import { type Category, type Settings, type Shell, shellSelection } from "./settings.ts";
import type { Content, Deliver, ModelLookup, NativeTool, Source } from "./source.ts";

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
function displayFields(name: string, data: unknown) {
  if (!record(data)) return;
  switch (name) {
    case "Read":
      if (data.type === "text" && record(data.file)) {
        const { startLine, numLines, totalLines } = data.file;
        return { startLine, numLines, totalLines };
      }
      break;
    case "Edit":
      return { structuredPatch: data.structuredPatch };
    case "NotebookEdit":
      return { oldText: data.old_source ?? null };
    case "Write":
      return {
        type: data.type,
        structuredPatch: data.structuredPatch,
        lines:
          typeof data.content === "string"
            ? data.content === ""
              ? 0
              : data.content.replace(/\r?\n$/, "").split("\n").length
            : undefined,
      };
    case "Glob":
      return {
        totalMatches: data.totalMatches,
        numFiles: data.numFiles,
        countIsComplete: data.countIsComplete,
        truncated: data.truncated,
      };
    case "Grep":
      return {
        mode: data.mode,
        numFiles: data.numFiles,
        numMatches: data.numMatches,
        numLines: data.numLines,
      };
    case "WebFetch":
      return { bytes: data.bytes, code: data.code, codeText: data.codeText };
    case "WebSearch":
      return {
        searchCount: data.searchCount,
        durationSeconds: data.durationSeconds,
      };
    case "Bash":
    case "PowerShell":
      if (data.backgroundTaskId) return { backgroundTaskId: data.backgroundTaskId };
      break;
    case "Monitor":
      return { backgroundTaskId: data.taskId };
  }
}

async function content(
  reply: ClaudeReply,
  args: Record<string, unknown>,
  model: ModelLookup | undefined,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  if (typeof reply.blocks === "string") return [{ type: "text" as const, text: reply.blocks }];
  if (!Array.isArray(reply.blocks)) throw new Error("Claude tool returned no content");
  const result: Content[] = [];
  for (const b of reply.blocks) {
    if (b.type === "text") result.push({ type: "text", text: b.text });
    else if (b.type === "image" && b.source.type === "base64")
      result.push({ type: "image", data: b.source.data, mimeType: b.source.media_type });
    else if (
      b.type === "document" &&
      b.source.type === "base64" &&
      b.source.media_type === "application/pdf"
    ) {
      const input = (await model?.())?.input;
      if (!input || input.includes("pdf"))
        result.push({
          type: "file",
          mimeType: b.source.media_type,
          uri: `data:application/pdf;base64,${b.source.data}`,
          ...(typeof args.file_path === "string" && { name: basename(args.file_path) }),
        });
      else result.push(...(await pdfPages(b.source.data, input.includes("image"), env, signal)));
    } else throw new Error(`Unsupported Claude tool result: ${b.type}`);
  }
  return result;
}

async function connect(
  cwd: string,
  shell: Shell | undefined,
  parent: NodeJS.ProcessEnv,
  deliver: Deliver | undefined,
  owners: Map<string, NativeTool>,
) {
  const env = { ...parent, ...shellEnvironment(shell, parent) };
  const names = [...categories.keys()];
  const catalog = await discover(cwd, env, names);
  let host: ReturnType<typeof execution> | undefined,
    closed = false,
    stop: NativeTool | undefined;
  const disconnected = () => closed;
  const tools: NativeTool[] = catalog.flatMap((t) => {
    const category = categories.get(t.name);
    if (!category) return [];
    return [
      {
        name: t.name,
        category,
        description: t.description,
        parameters: t.input_schema,
        disconnected,
        async call(args, signal, ctx) {
          const id = args.task_id ?? args.shell_id;
          const owner =
            t.name === "TaskStop" && typeof id === "string" ? owners.get(id) : undefined;
          if (owner && owner !== stop) return owner.call(args, signal, ctx);
          host ??= execution(cwd, { ...env, ...ctx?.shellEnv }, names, deliver)
            .then((h) => {
              void h.transport.closed.then(() => {
                closed = true;
                for (const [id, t] of owners) if (t === stop) owners.delete(id);
              });
              return h;
            })
            .catch((e) => {
              closed = true;
              throw e;
            });
          const { reply } = await (await host).turn({ name: t.name, args }, signal, ctx);
          if (!reply) throw new Error(`Claude did not execute ${t.name}`);
          const fields = displayFields(t.name, reply.data);
          if (
            stop &&
            fields &&
            "backgroundTaskId" in fields &&
            typeof fields.backgroundTaskId === "string"
          )
            owners.set(fields.backgroundTaskId, stop);
          if (t.name === "TaskStop" && !reply.error && typeof id === "string") owners.delete(id);
          return {
            content: await content(reply, args, ctx?.model, env, signal),
            ...(fields && { details: fields }),
            ...(reply.error && { isError: true }),
          };
        },
      },
    ];
  });
  stop = tools.find((t) => t.name === "TaskStop");
  return {
    tools,
    disconnected,
    async close() {
      closed = true;
      if (host)
        await host.then(
          (h) => h.close(),
          () => {},
        );
    },
  };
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
