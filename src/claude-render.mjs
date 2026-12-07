import { mock } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

// BUN_OPTIONS is inherited by commands the Bash tool launches.
const inherited = process.env.BUN_OPTIONS.split(" ").slice(0, -1).join(" ");
if (inherited) process.env.BUN_OPTIONS = inherited;
else delete process.env.BUN_OPTIONS;

const root = posix.dirname(Bun.main.replaceAll("\\", "/"));
let entry, renderer, capabilities, registry, calls;
for (const name of readdirSync(root)) {
  if (!name.endsWith(".js")) continue;
  const path = posix.join(root, name);
  const source = readFileSync(path, "utf8");
  if (/export\s*\{[^}]*\bstartMCPServer\b/.test(source)) entry = path;
  if (/export\s*\{[^}]*\brenderToolResultForMCP\b/.test(source)) renderer = path;
  if (source.includes("disableBackgroundCompletionNotice(){")) capabilities = path;
  if (/export\s*\{[^}]*\bcheckPlainCall\b/.test(source)) calls = path;
  if (
    source.includes("applyOffsetsAndEvict(") &&
    source.includes("takeConcurrencySlot(") &&
    source.includes("getTranscript(")
  ) {
    registry ??= Object.values(await import(path)).find(
      (fn) =>
        typeof fn === "function" &&
        [".tasks", "applyOffsetsAndEvict(", "getTranscript(", "takeConcurrencySlot("].every((key) =>
          String(fn).includes(key),
        ),
    );
  }
  if (entry && renderer && capabilities && registry && calls) break;
}
if (!entry || !renderer) throw new Error("Claude Code's native MCP renderer is unavailable");
if (!capabilities || !registry || !calls)
  throw new Error("Claude Code's native background tasks are unavailable");
const caps = Object.values(await import(capabilities)).find(
  (c) => c?.prototype?.disableBackgroundCompletionNotice,
);
caps.prototype.disableBackgroundCompletionNotice = () => {};
const plain = { ...(await import(calls)) };
let tasks;
mock.module(calls, () => ({
  ...plain,
  checkPlainCall(tool, args, ctx, ...rest) {
    if (!tasks) {
      // The stdio server supplies a shared no-op task registry and fresh state per call.
      let state = ctx.getAppState();
      tasks = registry(
        () => state,
        (update) => {
          state = update(state);
        },
      );
      Object.assign(ctx.taskRegistry, tasks);
      const queue = ctx.messageQueue;
      queue.subscribe(() => {
        for (const item of queue.dequeueAllMatching((m) => m.mode === "task-notification"))
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/born-native/task", params: { content: item.value, taskId: item.taskId } })}\n`,
          );
      });
    }
    return plain.checkPlainCall(tool, args, ctx, ...rest);
  },
}));

function displayFields(name, data) {
  if (!data || typeof data !== "object") return;
  switch (name) {
    case "Read":
      if (data.type === "text") {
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
        lines: data.content === "" ? 0 : data.content?.replace(/\r?\n$/, "").split("\n").length,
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

const native = { ...(await import(renderer)) };
const display = new WeakMap();
mock.module(renderer, () => ({
  ...native,
  async renderToolResultForMCP(tool, result, context) {
    const answer = await native.renderToolResultForMCP(tool, result, context);
    const fields = displayFields(tool.name, result.data);
    if (fields) display.set(answer, fields);
    return answer;
  },
  withinAnswerLimit(tool, answer) {
    // Claude measures the model answer before attaching any display-only metadata.
    const checked = native.withinAnswerLimit(tool, answer);
    if (!checked.tooLarge && display.has(answer))
      checked.answer._meta = {
        ...checked.answer._meta,
        "born-native/display": display.get(answer),
      };
    return checked;
  },
}));

// The public CLI starts the same stdio server with its raw result format.
const exports = { ...(await import(entry)) };
mock.module(entry, () => ({
  ...exports,
  startMCPServer(cwd, debug, verbose, storage, _format, ...rest) {
    process.stderr.write("born-native: Claude renderer ready\n");
    return exports.startMCPServer(cwd, debug, verbose, storage, "rendered", ...rest);
  },
}));
