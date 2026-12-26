import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

import { nestedCall, programBindings, withExecutionMode } from "./dsh-program.mjs";
import { categories } from "./dsh-tools.mjs";
import { programClient } from "./program-worker.mjs";

export const name = "born-native";
export const inject = ["appReady", "appExit", "agents", "tools", "llm"];
const host = createRequire(process.argv[1]);
const modelSelection = { provider: "born-native", model: "external" };

function displayMeta(tool, args, result, display) {
  const { meta, value } = result;
  if (!display || result.isError) return meta;
  if (tool.name === "read" && Array.isArray(meta?.lines)) {
    const { lines, ...window } = meta;
    return {
      ...window,
      card: "read",
      numLines: lines.length,
      ...(display === "rows" && { lines }),
    };
  }
  if (meta?.shape === "matches" || meta?.shape === "paths") {
    const { files: _files, paths: _paths, ...counts } = meta;
    return { ...(display === "rows" ? meta : counts), card: "search" };
  }
  if (tool.name === "web_search" && Array.isArray(meta?.sources))
    return {
      ...(display === "rows"
        ? meta
        : { sourceCount: meta.sources.length, truncated: meta.truncated }),
      card: "web",
    };
  if (tool.name === "web_fetch") return { ...meta, card: "web" };
  if (value?.job) return { ...meta, job: value.job, outcome: value.outcome };
  if (value?.kind === "background" || value?.kind === "promoted")
    return {
      ...meta,
      kind: value.kind,
      jobId: value.jobId,
      timeoutMs: value.timeoutMs,
    };
  if (value?.kind === "foreground") {
    const view = tool.presentResult?.(args, result);
    if (view?.card === "terminal") {
      const raw = result.content[0]?.text;
      return {
        ...meta,
        card: "terminal",
        exitCode: view.exitCode,
        signal: view.signal,
        ...(raw !== view.output &&
          raw?.startsWith(view.output) && {
            outputSuffix: raw.slice(view.output.length),
          }),
      };
    }
  }
  return meta;
}

export function apply(ctx) {
  const { ToolExecutionPipeline, ToolStep } = host("@deepseek-ai/dsh-tools/pipeline");
  ctx.effect(() => {
    const nested = new ToolExecutionPipeline(ctx, {
      get(name, agent, step) {
        const tool = ctx.tools.get(name, agent);
        if (tool && step.declares(tool)) return tool;
      },
    });
    const lifetime = new AbortController();
    const running = new Map();
    let handle;
    let input;
    let queue = Promise.resolve();
    let current;
    const contexts = new Map();
    const shellEnv = new AsyncLocalStorage();
    let restoreSpawn;
    let previousQuestion;
    const observations = new Map();
    ctx.llm.registerAdapter([modelSelection.provider], {
      providerInfo: (id) => ({ id, name: id }),
      providerRetryPolicy: () => undefined,
      resolveModel: (provider, id) => ({
        provider,
        id,
        name: current?.model?.id ?? id,
        inputModalities: current?.model?.input?.includes("image") ? ["text", "image"] : ["text"],
      }),
    });
    ctx.on("session/event", (session, event) => {
      if (session === handle?.agent.session && event.type === "job/registered") {
        const params = contexts.get(event.data.toolCall?.callId);
        if (params?.observe) observations.set(event.data.jobId, { token: params.token, total: 0 });
      }
    });
    const decisions = new Map();
    const notices = new Map();
    ctx.on("agent/inbox/inserted", ({ agent, message }) => {
      if (agent !== handle?.agent || message.source.kind !== "tool-jobs" || lifetime.signal.aborted)
        return;
      const pending = Promise.withResolvers();
      notices.set(message.id, pending);
      send({
        method: "notice",
        id: message.id,
        params: { content: message.content.map((b) => b.text).join("\n") },
      });
    });
    lifetime.signal.addEventListener("abort", () => {
      for (const pending of notices.values()) pending.resolve();
      notices.clear();
    });
    ctx.on("approval/request", async (req, next) => {
      const request = contexts.get(req.callId);
      if (!request || req.agent !== handle?.agent) return next();
      const id = randomUUID();
      const pending = Promise.withResolvers();
      decisions.set(id, pending);
      const cancel = () => pending.resolve("cancelled");
      const signal = req.signal ?? lifetime.signal;
      signal.addEventListener("abort", cancel, { once: true });
      try {
        if (signal.aborted) return "cancelled";
        send({
          id,
          method: "approval",
          params: {
            token: request.token,
            reason: req.reason,
            command: request.arguments.command,
          },
        });
        return await pending.promise;
      } finally {
        decisions.delete(id);
        signal.removeEventListener("abort", cancel);
      }
    });
    function send(message) {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    }
    const programs = programClient(send);
    async function request({ id, method, params }) {
      if (method === "notice/result") {
        const agent = handle.agent;
        const message = agent.inbox.nextStep.find((m) => m.id === id);
        if (params.accepted && notices.has(id) && message && agent.inbox.remove(id))
          agent.session.append("user/message", message, {
            surfaceOp: "append",
          });
        notices.get(id)?.resolve();
        notices.delete(id);
        return;
      }
      if (method === "nested/result") {
        programs.result({ id, params });
        return;
      }
      if (method === "cancel") {
        running.get(params.id)?.abort();
        return;
      }
      if (method === "decision") {
        decisions.get(params.id)?.resolve(params.outcome);
        return;
      }
      const ctl = new AbortController();
      running.set(id, ctl);
      try {
        const { agent } = handle;
        const work = queue.then(() =>
          agent.runMaintenance(async (maintenance) => {
            const signal = AbortSignal.any([ctl.signal, maintenance, lifetime.signal]);
            signal.throwIfAborted();
            if (method === "tools/describe") {
              const { renderToolsSdk } = host("@deepseek-ai/dsh-tool-registry-ptc");
              const tools = params.tools.map((t) => ({
                ...t,
                output: t.outputSchema ?? {},
              }));
              const transport = ctx.tools.get("run_code", agent);
              const sdk = renderToolsSdk(tools, ctx.get("ptcRuntime").programFormat);
              return { [transport.name]: `${transport.description}\n\n${sdk}` };
            }
            const release = params.tools && programBindings(ctx, agent, params, programs);
            try {
              const toolStep = ToolStep.capture(ctx.tools, agent);
              if (method === "tools/list")
                return toolStep.declarations.flatMap(
                  ({ name, description, parameters, output, isConcurrencySafe }) => {
                    const category = categories.get(name);
                    return category
                      ? [
                          {
                            name,
                            description,
                            parameters,
                            outputSchema: output.schema,
                            parallel: !!isConcurrencySafe,
                            category,
                          },
                        ]
                      : [];
                  },
                );
              const resolve = (name) => {
                const tool =
                  categories.has(name) && toolStep.declarations.find((t) => t.name === name);
                if (!tool) throw new Error(`Unavailable tool: ${name}`);
                return tool;
              };
              if (method === "tools/project") {
                const { output } = resolve(params.name);
                return {
                  content: await contentBlocks(
                    output.render(params.arguments, params.value),
                    signal,
                  ),
                  details: output.presentationMeta?.(params.arguments, params.value),
                };
              }
              if (method !== "tools/call" && method !== "tools/batch")
                throw new Error(`Unknown method: ${method}`);
              const entries = method === "tools/batch" ? params.calls : [params];
              const tools = entries.map((p) => resolve(p.name));
              if (entries.some((p) => p.name === "job_output") && notices.size)
                await Promise.all(Array.from(notices.values(), (n) => n.promise));
              agent.session.append("turn/start", { turn: id });
              current = entries.find((p) => p.model) ?? entries[0];
              for (const p of entries) contexts.set(p.token, p);
              if (params.name === "web_search" && previousQuestion !== params.question) {
                agent.session.append(
                  "user/message",
                  {
                    role: "user",
                    id: randomUUID(),
                    source: { kind: "user" },
                    content: [{ type: "text", text: params.question ?? "" }],
                  },
                  { surfaceOp: "append" },
                );
                previousQuestion = params.question;
              }
              const batch = await shellEnv.run(params.shellEnv, () =>
                ctx.agents.withInitiator(agent, async () => {
                  if (params.parentMode) {
                    const token = Symbol();
                    const result = await withExecutionMode(ctx, token, params.parentMode, () =>
                      nestedCall(
                        nested,
                        { token },
                        {
                          agent,
                          toolStep,
                          signal,
                          name: params.name,
                          callId: params.token,
                          arguments: params.arguments,
                        },
                      ),
                    );
                    return { results: [{ result }] };
                  }
                  return ctx.tools.execute({
                    agent,
                    toolStep,
                    signal,
                    calls: entries.map((p) => ({
                      type: "tool-call",
                      id: p.token,
                      name: p.name,
                      arguments: JSON.stringify(p.arguments),
                    })),
                  });
                }),
              );
              const replies = await Promise.all(
                batch.results.map(async ({ result }, index) => {
                  const params = entries[index],
                    tool = tools[index];
                  const { value } = result;
                  const meta = displayMeta(tool, params.arguments, result, params.display);
                  const details = meta && { ...meta };
                  let structuredContent = params.structured === false ? undefined : value;
                  const shared = {};
                  if (structuredContent && details)
                    for (const [key, field] of Object.entries(details)) {
                      const from = key === "answer" ? "content" : key;
                      if (
                        ((field && typeof field === "object") || key === "answer") &&
                        isDeepStrictEqual(field, structuredContent[from])
                      ) {
                        shared[key] = from;
                        delete details[key];
                      }
                    }
                  const written =
                    params.name === "write" &&
                    typeof params.arguments.content === "string" &&
                    structuredContent?.after === params.arguments.content;
                  if (written) {
                    const { after: _after, ...rest } = structuredContent;
                    structuredContent = rest;
                  }
                  return {
                    content: await contentBlocks(
                      [
                        ...result.content,
                        ...(result.additionalContexts ?? []).flatMap((message) => message.content),
                      ],
                      signal,
                    ),
                    isError:
                      result.isError ||
                      (categories.get(params.name) === "shell" &&
                        value?.kind === "foreground" &&
                        (value.timedOut === true ||
                          value.aborted === true ||
                          typeof value.signal === "string" ||
                          (typeof value.exitCode === "number" && value.exitCode !== 0))),
                    structuredContent,
                    details,
                    ...(!params.display && result.error && { error: result.error }),
                    ...(written && { written }),
                    ...(Object.keys(shared).length && { shared }),
                  };
                }),
              );
              return method === "tools/batch" ? replies : replies[0];
            } finally {
              if (current) {
                observations.clear();
                contexts.clear();
                current = undefined;
                agent.session.append("turn/end", {
                  turn: id,
                  reason: signal.aborted
                    ? { kind: "aborted", reason: { kind: "user" } }
                    : { kind: "completed" },
                });
              }
              release?.();
            }
          }),
        );
        queue = work.catch(() => {});
        send({ id, result: await work });
      } catch (error) {
        send({
          id,
          error: {
            message: error instanceof Error ? error.message : String(error),
          },
        });
      } finally {
        running.delete(id);
      }
    }
    function contentBlocks(blocks, signal) {
      return Promise.all(
        blocks.map(async (block) => {
          if (block.type !== "image") return block;
          const image = await ctx.get("attachments").readImage(block.attachment, signal);
          return {
            type: "image",
            data: Buffer.from(image.data).toString("base64"),
            mimeType: image.ref.mediaType,
          };
        }),
      );
    }
    const stop = ctx.appReady.onReady(() => {
      void (async () => {
        if (ctx.get("sessionPersistence"))
          throw new Error("The DSH tool session requires in-memory storage");
        const subprocess = ctx.get("subprocess");
        if (subprocess) {
          const spawn = subprocess.spawn;
          subprocess.spawn = function (spec) {
            const env = spec.env?.DSH_SHELL === "1" && shellEnv.getStore();
            return spawn.call(this, env ? { ...spec, env: { ...spec.env, ...env } } : spec);
          };
          restoreSpawn = () => {
            subprocess.spawn = spawn;
          };
        }
        handle = await ctx.agents.create({
          sessionId: `born-native-${randomUUID()}`,
          agentOptions: modelSelection,
          meta: { cwd: process.cwd() },
        });
        const jobs = ctx.get("jobs");
        jobs?.events.subscribe({ owner: handle.agent.id }, (event) => {
          const observed = observations.get(event.id);
          if (event.type !== "output" || !observed || event.total === observed.total) return;
          // The observer reads the retained ring; job_output has its own consuming cursor.
          observed.total = event.total;
          const { chunks } = jobs.readAt(event.id, 0, handle.agent.id);
          const out = chunks
            .filter((c) => c.channel === "stdout")
            .map((c) => c.text)
            .join("");
          const err = chunks
            .filter((c) => c.channel === "stderr")
            .map((c) => c.text)
            .join("");
          send({
            method: "output",
            params: {
              token: observed.token,
              text: out + (err ? `${out && !out.endsWith("\n") ? "\n" : ""}[stderr]\n${err}` : ""),
            },
          });
        });
        input = createInterface({ input: process.stdin });
        for await (const line of input) void request(JSON.parse(line));
        lifetime.abort();
        programs.close();
        await queue;
        ctx.appExit(0);
      })().catch((error) => {
        process.stderr.write(`${error}\n`);
        ctx.appExit(1);
      });
    });
    return async () => {
      stop();
      lifetime.abort();
      input?.close();
      await handle?.dispose();
      restoreSpawn?.();
    };
  }, "born-native tools");
}
