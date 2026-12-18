import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  createBashToolDefinition,
  createCodemodeExtension,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
  ProjectTrustStore,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { programClient } from "./program-worker.mjs";
import { serve } from "./worker.mjs";

async function open(send) {
  const cwd = process.cwd(),
    dir = getAgentDir();
  const settings = SettingsManager.create(cwd, dir, { projectTrusted: false });
  settings.setProjectTrusted(
    new ProjectTrustStore(dir).get(cwd) ?? settings.getDefaultProjectTrust() === "always",
  );
  const shellEnv = new AsyncLocalStorage();
  const shellOptions = {
    exposeSessionEnvironment: false,
    spawnHook: (s) => ({ ...s, env: { ...s.env, ...shellEnv.getStore() } }),
  };
  const bashOptions = {
    ...shellOptions,
    commandPrefix: settings.getShellCommandPrefix(),
  };
  const tools = new Map(
    [
      [
        "edit",
        [
          createReadToolDefinition(cwd, {
            autoResizeImages: settings.getImageAutoResize(),
          }),
          createWriteToolDefinition(cwd),
          createEditToolDefinition(cwd),
        ],
      ],
      [
        "grep",
        [createGrepToolDefinition(cwd), createFindToolDefinition(cwd), createLsToolDefinition(cwd)],
      ],
      [
        "shell",
        [
          createBashToolDefinition(cwd, {
            ...bashOptions,
            shellPath: settings.getShellPath(),
          }),
          createPowerShellToolDefinition(cwd, shellOptions),
        ],
      ],
    ].flatMap(([category, defs]) => defs.map((t) => [t.name, { category, ...t }])),
  );
  const shells = new Map();
  const programs = programClient(send),
    store = new Map();
  let models;
  async function codeMode(catalog = [], appendEntry, direct) {
    let code, prepare;
    const mode = direct?.length ? "on" : "only";
    await createCodemodeExtension({ mode })({
      registerTool: (t) => {
        code = t;
      },
      on(event, handler) {
        if (event === "before_agent_start") prepare = handler;
      },
      getAllTools: () => catalog,
      getActiveTools: () => [code.name, ...catalog.map((t) => t.name)],
      getPendingNamespaces: () => [],
      getSettings: () => settings.getSettings(),
      appendEntry,
    });
    if (!direct) return code;
    const sections = {};
    await prepare({ systemPromptOptions: { sections } });
    const { descriptions } = code.prepareLoadout({
      callable: catalog,
      declared: catalog.filter((t) => direct.includes(t.name)),
    });
    return {
      ...descriptions,
      [code.name]: [code.description, sections.codemode].filter(Boolean).join("\n\n"),
    };
  }
  const code = await codeMode();
  tools.set(code.name, { ...code, category: "codemode" });
  async function shellTool(shell) {
    if (!shells.has(shell)) {
      const shellPath =
        shell === "zsh"
          ? (
              await promisify(execFile)(
                process.platform === "win32" ? "where.exe" : "which",
                ["zsh"],
                { encoding: "utf8", windowsHide: true },
              )
            ).stdout.split(/\r?\n/)[0]
          : undefined;
      shells.set(shell, createBashToolDefinition(cwd, { ...bashOptions, shellPath }));
    }
    return shells.get(shell);
  }

  return {
    receive(m) {
      if (m.method !== "nested/result") return false;
      programs.result(m);
      return true;
    },
    close: () => programs.close(),
    async request(method, params, signal) {
      if (method === "tools/list") {
        if (params.shell) await shellTool(params.shell);
        return [...tools.values()].map(
          ({
            name,
            category,
            description,
            parameters,
            outputSchema,
            constrainedSampling,
            promptSnippet,
            promptGuidelines,
          }) => ({
            name,
            category,
            description,
            parameters,
            outputSchema,
            promptSnippet,
            promptGuidelines,
            grammar:
              constrainedSampling?.type === "grammar"
                ? constrainedSampling.variants.openai_lark
                : undefined,
          }),
        );
      }
      if (method === "tools/describe") {
        const { tools, direct } = params;
        const catalog = tools.map((t) => ({
          ...t,
          exposure:
            t.exposure ?? (!direct.length || direct.includes(t.name) ? "direct" : "codemode"),
        }));
        return codeMode(catalog, undefined, direct);
      }
      if (method !== "tools/call") throw new Error(`Unknown method: ${method}`);
      let tool = tools.get(params.name);
      if (!tool) throw new Error(`Unknown Pi tool: ${params.name}`);
      if (tool.name === "bash" && params.shell) tool = shells.get(params.shell);
      const args = tool.prepareArguments ? tool.prepareArguments(params.args) : params.args;
      const ctx = { cwd, model: params.model };
      let writes;
      if (tool.category === "codemode") {
        tool = await codeMode(params.tools, (_type, changes) => {
          if (params.store) writes = changes;
          else {
            for (const key of changes.delete) store.delete(key);
            for (const [key, v] of Object.entries(changes.set)) store.set(key, v);
          }
        });
        models ??= ModelRuntime.create().then((runtime) => new ModelRegistry(runtime));
        ctx.modelRegistry = await models;
        ctx.sessionManager = {
          getSessionId: () => params.sessionId,
          getBranch: () => [
            {
              type: "custom",
              customType: "codemode-store",
              data: {
                set: params.store ?? Object.fromEntries(store),
                delete: [],
              },
            },
          ],
        };
        ctx.tools = params.tools;
        let sequence = 0;
        ctx.executeTool = async (name, args, { signal }) => {
          const id = `${params.token}/${++sequence}`;
          try {
            const result = await programs.call(params.token, name, args, signal);
            return {
              toolCall: { id, name },
              isError: !!result.isError,
              result,
            };
          } catch (e) {
            return {
              toolCall: { id, name },
              isError: true,
              result: { content: [{ type: "text", text: e.message }] },
            };
          }
        };
      }
      const result = await shellEnv.run(params.shellEnv, () =>
        tool.execute(
          params.token,
          args,
          signal,
          params.observe
            ? (r) =>
                send({
                  method: "update",
                  params: { token: params.token, result: r },
                })
            : undefined,
          ctx,
        ),
      );
      return {
        ...(params.structured === false
          ? {
              content: result.content,
              details: result.details,
              isError: result.isError,
            }
          : result),
        ...(writes && { writes }),
      };
    },
  };
}
export default () => serve(open);
