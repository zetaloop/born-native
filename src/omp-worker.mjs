import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";

import { evalBindings } from "./omp-eval.mjs";
import { programClient } from "./program-worker.mjs";
import { ompResult } from "./source.ts";
import { serve } from "./worker.mjs";

const categories = new Map(
  Object.entries({
    read: "edit",
    write: "edit",
    edit: "edit",
    ast_edit: "edit",
    lsp: "edit",
    glob: "grep",
    grep: "grep",
    ast_grep: "grep",
    find: "grep",
    web_search: "search",
    bash: "shell",
    wait: "shell",
    eval: "codemode",
  }),
);
const form = (t) => ({
  parameters: toolWireSchema(t),
  ...(t.customFormat?.syntax === "lark" && {
    grammar: t.customFormat.definition,
  }),
});

async function open(sdk, send) {
  const cwd = process.cwd();
  const { session, setToolUIContext } = await sdk.createAgentSession({
    cwd,
    sessionManager: sdk.SessionManager.inMemory(cwd),
    toolNames: [...categories.keys()],
    disableExtensionDiscovery: true,
    enableMCP: false,
    cacheWarming: "off",
  });
  const scope = new AsyncLocalStorage();
  session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
  const unsubscribe = session.subscribe((event) => {
    const m = event.message;
    if (
      event.type === "message_end" &&
      m?.role === "custom" &&
      ["async-result", "async-notify", "launch-completion", "lsp-late-diagnostic"].includes(
        m.customType,
      )
    )
      send({
        method: "notice",
        params: { kind: m.customType, content: m.content, details: m.details },
      });
  });
  const base = session
    .getAllToolNames()
    .map((n) => session.getToolByName(n)?.session)
    .find((t) => t?.toolRegistry instanceof Map);
  if (!base) throw new Error("OMP did not expose its tool session");
  const programs = programClient(send);
  base.getEvalPreludes = base.getAdvertisedEvalPreludes = () => [];
  const bridge = evalBindings(session, base, () => {
    const { token, tools } = scope.getStore();
    return (name) => {
      const declared = tools.find((t) => t.name === name);
      if (!declared) return;
      return {
        name,
        parameters: declared.parameters,
        ...(declared.grammar && {
          customFormat: { syntax: "lark", definition: declared.grammar },
        }),
        execute: async (_id, args, signal) =>
          ompResult(await programs.call(token, name, args, signal)),
      };
    };
  });
  const active = base.isToolActive;
  base.isToolActive = (name) =>
    name === "wait" && scope.getStore()?.tools
      ? scope.getStore().tools.some((t) => t.name === "wait")
      : active?.(name);
  const advertised = base.getAdvertisedEvalToolNames;
  base.getAdvertisedEvalToolNames = () =>
    scope.getStore()?.tools?.map((t) => t.name) ?? advertised?.();
  const sourceModel = base.getActiveModel,
    sourceName = base.getActiveModelString;
  base.getActiveModelString = () => {
    const m = scope.getStore()?.model;
    return m ? (m.provider ? `${m.provider}/${m.id}` : m.id) : sourceName?.();
  };
  base.getActiveModel = () => {
    const current = scope.getStore();
    return current?.model && (current.list || current.name === "read")
      ? current.model
      : sourceModel?.();
  };
  const approvals = new Map();
  const runner = session.extensionRunner;
  if (!runner) throw new Error("OMP did not provide its tool permission runner");
  const ui = Object.create(runner.getUIContext());
  ui.approve = async (prompt) => {
    const call = scope.getStore();
    if (!call?.confirm) return "deny";
    const id = randomUUID(),
      response = Promise.withResolvers();
    approvals.set(id, response);
    const cancel = () => response.resolve(false);
    call.signal.addEventListener("abort", cancel, { once: true });
    try {
      call.signal.throwIfAborted();
      send({
        method: "approval",
        id,
        params: { token: call.token, text: prompt.full },
      });
      return (await response.promise) ? "once" : "deny";
    } finally {
      approvals.delete(id);
      call.signal.removeEventListener("abort", cancel);
    }
  };
  setToolUIContext(ui, true);
  await initializeExtensions(session, {
    uiContext: ui,
    mode: "rpc",
    reportSendError: (_, e) => console.error(e),
    reportRuntimeError: (e) => console.error(e),
  });
  function native(name) {
    return categories.has(name) && session.hasBuiltInTool(name)
      ? session.getToolForEvalBridge(name)
      : undefined;
  }
  return {
    receive(m) {
      if (m.method === "nested/result") {
        programs.result(m);
        return true;
      }
      if (m.method !== "decision") return false;
      approvals.get(m.id)?.resolve(m.params.approved);
      return true;
    },
    request(method, p, signal) {
      const m = p.model;
      const known = m?.provider ? session.modelRegistry.find(m.provider, m.id) : undefined;
      const model = m && {
        ...known,
        ...m,
        identity: known?.identity ?? classifyModel(m.provider ?? "", m.id, { lenient: true }),
      };
      return scope.run({ ...p, model, signal, list: method === "tools/list" }, async () => {
        if (method === "tools/list")
          return session.getEnabledToolNames().flatMap((name) => {
            const t = native(name);
            if (!t || (name === "eval" && !bridge)) return [];
            return [
              {
                name,
                category: categories.get(name),
                description: t.description,
                ...form(t),
                ...(t.promptGuidelines && {
                  promptGuidelines: t.promptGuidelines,
                }),
              },
            ];
          });
        const t = native(p.name);
        if (method === "tools/describe" && t?.name === "eval")
          return {
            eval: `${t.description}\nUse the eval read() helper for help:// topics.`,
          };
        if (method !== "tools/call" || !t) throw new Error(`Unknown OMP tool: ${p.name}`);
        const args = validateAgentToolArguments(
          t,
          { type: "toolCall", id: p.token, name: p.name, arguments: p.args },
          "payload",
        );
        const result = await t.execute(
          p.token,
          args,
          signal,
          p.observe
            ? (r) =>
                send({
                  method: "output",
                  params: { token: p.token, result: r },
                })
            : undefined,
          base.getToolContext?.(),
        );
        const job = t.name === "eval" && result.details?.async?.jobId;
        if (job) {
          const manager = base.asyncJobManager;
          const done = () => {
            if (manager.getJob(job)?.status === "running") return;
            off();
            send({ method: "program/end", params: { token: p.token } });
          };
          const off = manager.onJobSettled(done);
          done();
        }
        if (p.name === "web_search" && !p.structured && result.details?.response) {
          const { response, ...details } = result.details;
          return {
            ...result,
            details: {
              ...details,
              provider: response.provider,
              sourceCount: response.sources.length,
            },
          };
        }
        const display = result.details?.displayContent;
        if (
          display &&
          result.content.length === 1 &&
          result.content[0].type === "text" &&
          display.text === result.content[0].text
        ) {
          const { text: _, ...rows } = display;
          return {
            ...result,
            details: { ...result.details, displayContent: rows },
            sharedDisplayText: true,
          };
        }
        return result;
      });
    },
    async close() {
      programs.close();
      bridge?.close();
      unsubscribe();
      for (const p of approvals.values()) p.resolve(false);
      await session.dispose();
    },
  };
}

export default (api) => serve((send) => open(api.pi, send));
