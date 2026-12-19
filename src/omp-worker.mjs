import { AsyncLocalStorage } from "node:async_hooks";

import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { cfgToolsApproval } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { persistSessionMediaFile } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import { postmortem } from "@oh-my-pi/pi-utils";

import { evalBindings } from "./omp-eval.mjs";
import { IpcConnection, PtySession, Shell } from "./omp-natives.mjs";
import { programClient } from "./program-worker.mjs";
import { ompResult } from "./source.ts";
import { serve } from "./worker.mjs";

const proposalActions = ["resolve", "reject"];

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
  const settings = await sdk.Settings.loadReadOnly({
    cwd,
    overrides: {
      "tools.approvalMode": "yolo",
      "tools.approval": {},
      "tools.restrictedFolders": [],
      "bash.patterns": [],
    },
  });
  cfgToolsApproval.override(
    settings,
    Object.fromEntries(Object.keys(cfgToolsApproval.get(settings)).map((k) => [k, "allow"])),
  );
  const { session, setToolUIContext } = await sdk.createAgentSession({
    settings,
    cwd,
    sessionManager: sdk.SessionManager.inMemory(cwd),
    toolNames: [...categories.keys()],
    disableExtensionDiscovery: true,
    enableMCP: false,
    cacheWarming: "off",
  });
  const scope = new AsyncLocalStorage();
  const restore = [];
  for (const [proto, key] of [
    [Shell.prototype, "run"],
    [PtySession.prototype, "startArgv"],
  ]) {
    const run = proto[key];
    proto[key] = function (options, ...rest) {
      const env = scope.getStore()?.shellEnv;
      return run.call(
        this,
        env ? { ...options, env: { ...options.env, ...env } } : options,
        ...rest,
      );
    };
    restore.push(() => {
      proto[key] = run;
    });
  }
  const sendIpc = IpcConnection.prototype.send;
  IpcConnection.prototype.send = function (message, ...rest) {
    // Named services start in OMP's daemon, not the in-process shell.
    const call = scope.getStore();
    if (
      call?.shellEnv &&
      call.name === "bash" &&
      call.args.name &&
      typeof message === "string" &&
      message.startsWith("{")
    ) {
      const request = JSON.parse(message);
      if (
        request.op === "open" &&
        request.kind === "proc" &&
        request.key === call.args.name &&
        request.proc
      ) {
        request.proc.env = { ...request.proc.env, ...call.shellEnv };
        message = JSON.stringify(request);
      }
    }
    return sendIpc.call(this, message, ...rest);
  };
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
  const browser = base.getEvalPreludes().find((p) => p.name === "browser");
  base.getEvalPreludes = base.getAdvertisedEvalPreludes = () =>
    browser && browser.enabled?.() !== false ? [browser] : [];
  let guided = false;
  base.noteEvalPreludeCall = (name) => {
    const call = scope.getStore();
    if (call && browser && name === browser.name && !guided)
      call.guide = browser.firstCallDocumentation;
  };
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
  base.keepMediaFile = (path, kind) => {
    const media = scope.getStore()?.media;
    if (media)
      return persistSessionMediaFile(path, kind, {
        getSessionId: () => media.sessionId,
        getArtifactsDir: () => media.artifactsDir,
      });
  };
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
  const runner = session.extensionRunner;
  if (!runner) throw new Error("OMP did not provide its tool permission runner");
  const ui = Object.create(runner.getUIContext());
  ui.approve = async () => "once";
  setToolUIContext(ui, true);
  await initializeExtensions(session, {
    uiContext: ui,
    mode: "rpc",
    reportSendError: (_, e) => console.error(e),
    reportRuntimeError: (e) => console.error(e),
  });
  function native(name) {
    if (!session.hasBuiltInTool(name)) return;
    if (proposalActions.includes(name)) return session.getToolByName(name);
    if (categories.has(name)) return session.getToolForEvalBridge(name);
  }
  return {
    receive(m) {
      if (m.method === "nested/result") {
        programs.result(m);
        return true;
      }
      return false;
    },
    request(method, p, signal) {
      const m = p.model;
      const known = m?.provider ? session.modelRegistry.find(m.provider, m.id) : undefined;
      const model = m && {
        ...known,
        ...m,
        compat: { ...known?.compat, supportsVideoRead: p.media?.supportsVideoRead === true },
        identity: known?.identity ?? classifyModel(m.provider ?? "", m.id, { lenient: true }),
      };
      return scope.run({ ...p, model, signal, list: method === "tools/list" }, async () => {
        const queue = base.getToolChoiceQueue();
        if (method === "proposal/finish") {
          if (queue.peekPendingHead()?.id !== p.id)
            throw new Error("OMP proposal is no longer pending");
          return queue.peekPendingInvoker()(p.decision);
        }
        if (method === "tools/list") {
          const names = new Set(session.getEnabledToolNames());
          const commands =
            base.toolCommands &&
            base.isToolActive("bash") &&
            [...names].some((n) => native(n)?.deferrable);
          if (commands) for (const n of proposalActions) names.add(n);
          return [...names].flatMap((name) => {
            const t = native(name);
            if (!t || (name === "eval" && !bridge)) return [];
            return [
              {
                name,
                category: categories.get(name) ?? "edit",
                ...(commands && proposalActions.includes(name) && { shellCommand: true }),
                ...(t.deferrable && { deferrable: true }),
                ...(name === "eval" && base.getEvalPreludes().length && { also: ["browser"] }),
                description: t.description,
                ...form(t),
                ...(t.promptGuidelines && {
                  promptGuidelines: t.promptGuidelines,
                }),
              },
            ];
          });
        }
        const t = native(p.name);
        if (method === "tools/describe" && t?.name === "eval")
          return {
            eval: [
              t.description,
              "Use the eval read() helper for help:// topics.",
              browser?.guidance,
            ]
              .filter(Boolean)
              .join("\n\n"),
          };
        if (method !== "tools/call" || !t) throw new Error(`Unknown OMP tool: ${p.name}`);
        const args = validateAgentToolArguments(
          t,
          { type: "toolCall", id: p.token, name: p.name, arguments: p.args },
          "payload",
        );
        const previous = p.stage && queue.peekPendingHead()?.id;
        let result = await t.execute(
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
        const guide = scope.getStore().guide;
        if (guide && !guided) {
          guided = true;
          result = { ...result, guide };
        }
        if (p.stage) {
          const head = queue.peekPendingHead();
          if (head?.sourceToolName === t.name && head.id !== previous)
            result = { ...result, proposal: head.id };
        }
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
      for (const undo of restore) undo();
      IpcConnection.prototype.send = sendIpc;
      programs.close();
      bridge?.close();
      unsubscribe();

      await session.dispose();
    },
  };
}

export default (api) => serve((send) => open(api.pi, send), postmortem.exitProcess);
