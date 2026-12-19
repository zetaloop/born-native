import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { serial } from "./batch.ts";
import { type Json, record } from "./json.ts";
import type { Confirm, NativeTool, Result } from "./source.ts";
import type { Stdio } from "./stdio.ts";

const server = "node_repl";
const timeout = 120_000;
export const browserTools = {
  "node_repl.js": "browser",
  "node_repl.js_reset": "browser",
  "node_repl.js_add_node_module_dir": "browser",
} as const;

async function catalog(rpc: Stdio, cwd: string, threadId: string) {
  const [plugins, status] = await Promise.all([
    rpc.request("plugin/list", { cwds: [cwd], marketplaceKinds: ["local"] }),
    rpc.request("mcpServerStatus/list", {
      threadId,
      serverName: server,
      detail: "toolsAndAuthOnly",
    }),
  ]);
  const chrome =
    record(plugins) &&
    Array.isArray(plugins.marketplaces) &&
    plugins.marketplaces
      .flatMap((m) => m.plugins)
      .find((p) => p.id === "chrome@openai-bundled" && p.installed && p.enabled);
  if (!chrome || chrome.source?.type !== "local")
    throw new Error("Enable the Chrome plugin in the ChatGPT desktop app");
  const tools =
    record(status) &&
    Array.isArray(status.data) &&
    status.data.find((s) => s.name === server)?.tools;
  if (!tools) throw new Error("Codex did not provide the Chrome plugin's Node REPL");
  const client = pathToFileURL(join(chrome.source.path, "scripts/browser-client.mjs")).href;
  const guide = `Use the ChatGPT extension in the user's browser. Initialize once per kernel:
const agent = await (await import(${JSON.stringify(client)})).setupBrowserRuntime();
nodeRepl.write(await agent.browsers.list());
Select the requested extension browser by ID, for example:
const browser = await agent.browsers.get("edge");
await browser.nameSession("🔎 Task");
nodeRepl.write(await browser.documentation());
Follow the browser's instructions. For an existing tab, pass the matching entry from await browser.user.openTabs() to await browser.user.claimTab(entry). For a new tab use await browser.tabs.new(). Reuse handles across calls.`;
  return Object.keys(browserTools).map((qualified) => {
    const name = qualified.slice(server.length + 1);
    const t = tools[name];
    if (!record(t) || !record(t.inputSchema) || typeof t.description !== "string")
      throw new Error(`Missing Codex tool ${server}.${name}`);
    const parameters = t.inputSchema;
    let description = t.description;
    if (name === "js") {
      const properties = parameters.properties;
      if (record(properties) && record(properties.timeout_ms)) {
        properties.timeout_ms.default = timeout;
        properties.timeout_ms.description = "Execution timeout in milliseconds.";
      }
      description = description
        .replace(/The default timeout is [^;]+;/, `The default timeout is ${timeout} ms;`)
        .replace(/`(js_reset|js_add_node_module_dir)`/g, "`node_repl.$1`");
      description += `\n\n${guide}`;
    }
    return { name, parameters, description };
  });
}

// The Chrome plugin releases tabs at the end of a Codex turn. One caller turn
// can contain several REPL calls, with model requests between them.
export function codexBrowser(run: (signal: AbortSignal) => Promise<void>) {
  type Step = { name: string; args: Record<string, unknown> };
  let next = Promise.withResolvers<Step | undefined>();
  let pending: PromiseWithResolvers<Result> | undefined;
  let confirm: Confirm | undefined;
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  const enqueue = serial();
  function start() {
    controller = new AbortController();
    running = run(controller.signal)
      .catch((error) => pending?.reject(error))
      .finally(() => {
        pending?.reject(new Error("Codex ended the browser turn without a result"));
        next.resolve(undefined);
        next = Promise.withResolvers();
        running = controller = undefined;
      });
  }
  function endTurn() {
    return enqueue(async () => {
      if (!running) return;
      next.resolve(undefined);
      await running;
    });
  }
  function call(step: Step, signal?: AbortSignal, ask?: Confirm) {
    return enqueue(async () => {
      if (!running) start();
      const request = Promise.withResolvers<Result>();
      pending = request;
      confirm = ask;
      const interrupt = () => controller?.abort();
      signal?.addEventListener("abort", interrupt, { once: true });
      next.resolve(step);
      try {
        return await request.promise;
      } finally {
        signal?.removeEventListener("abort", interrupt);
        pending = confirm = undefined;
        if (signal?.aborted) await running;
        signal?.throwIfAborted();
      }
    }, signal);
  }
  return {
    async tools(
      rpc: Stdio,
      cwd: string,
      threadId: string,
      disconnected: () => boolean,
    ): Promise<NativeTool[]> {
      return (await catalog(rpc, cwd, threadId)).map((t) => ({
        name: `${server}.${t.name}`,
        category: "browser",
        description: t.description,
        parameters: t.parameters,
        disconnected,
        call: (args, signal, context) => call({ name: t.name, args }, signal, context?.confirm),
      }));
    },
    async take() {
      const step = await next.promise;
      if (!step) return [];
      next = Promise.withResolvers();
      return [
        {
          type: "function_call",
          namespace: `mcp__${server}`,
          name: step.name,
          arguments: JSON.stringify(
            step.name === "js" ? { timeout_ms: timeout, ...step.args } : step.args,
          ),
          call_id: randomUUID(),
        },
      ];
    },
    async approval(params: Record<string, unknown>) {
      const schema = params.requestedSchema;
      const ok =
        params.serverName === server &&
        params.mode === "form" &&
        record(schema) &&
        record(schema.properties) &&
        !Object.keys(schema.properties).length &&
        typeof params.message === "string" &&
        (await confirm?.("Codex browser", params.message));
      return ok ? { action: "accept", content: {} } : { action: "decline" };
    },
    complete(item: Record<string, unknown>) {
      if (item.server !== server || !pending) return;
      if (record(item.error) && typeof item.error.message === "string") {
        pending.resolve({ content: [{ type: "text", text: item.error.message }], isError: true });
        return;
      }
      const r = item.result;
      if (!record(r) || !Array.isArray(r.content)) {
        pending.reject(new Error("Codex returned no browser result"));
        return;
      }
      pending.resolve({
        content: r.content,
        ...(r.structuredContent !== undefined && {
          structuredContent: r.structuredContent as Json,
        }),
        ...(item.status !== "completed" && { isError: true }),
      });
    },
    endTurn,
  };
}
