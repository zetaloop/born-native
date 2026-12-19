import { isDeepStrictEqual } from "node:util";

import { Tool } from "@opencode/plugin/effect";
import { Context, Effect, Stream } from "effect";

import {
  catalogs,
  createSources,
  endTurn,
  linkedTools,
  loadout,
  needsDiscovery,
  searchHistory,
} from "./catalog.ts";
import {
  currentBinding,
  currentRequest,
  programFor,
  readStore,
  requestPrograms,
  storeKey,
} from "./opencode-program.mjs";
import { withOrigin } from "./origin.ts";
import { ProgramTurns, programCatalog } from "./program.ts";
import { readSettings } from "./settings.ts";

const id = "@zetaloop/born-native";
const output = Context.Service("@opencode/ToolOutput");
const form = Context.Service("@opencode/Form");
const categories = new Map(
  Object.entries({
    read: "edit",
    write: "edit",
    edit: "edit",
    patch: "edit",
    glob: "grep",
    grep: "grep",
    shell: "shell",
    webfetch: "search",
    websearch: "search",
  }),
);

const close = (sources) => Promise.all(Object.values(sources).map((s) => s.close()));
const failed = (error) =>
  new Tool.Error({
    message: error instanceof Error ? error.message : String(error),
    error,
  });
const sameForm = (a, b) =>
  a.name === b.name &&
  a.source === b.source &&
  a.nativeName === b.nativeName &&
  a.grammar === b.grammar &&
  isDeepStrictEqual(a.parameters, b.parameters) &&
  isDeepStrictEqual(a.outputSchema, b.outputSchema);

export default {
  id,
  effect: (host) =>
    Effect.gen(function* () {
      const settings = yield* Effect.promise(() => readSettings("opencode"));
      const providers = Object.keys(settings.providers ?? {});
      if (!providers.length) return;
      const cwd = host.location.directory;
      const slots = new Map(),
        sessions = new Map();
      const refreshed = new WeakMap();
      yield* requestPrograms(
        host,
        Effect.fnUntraced(function* (input, context) {
          const { providerID: provider, id } = input.model.ref;
          if (!input.tools || !providers.includes(provider)) return;
          const state = session(input.session.id);
          let entry = state.tools.get(provider);
          if (entry?.model !== id || needsDiscovery(entry.groups)) {
            const groups = yield* Effect.promise(() =>
              catalogs(settings, provider, state.sources, cwd, () => ({
                provider,
                id,
                input: input.model.capabilities.input,
              })),
            );
            const keys = new Map();
            let changed = false;
            for (const group of groups)
              for (const t of group.tools) {
                let key = [...slots].find(
                  ([, s]) => s.provider === provider && sameForm(s.tool, t),
                )?.[0];
                if (!key) {
                  key = `born_native_${slots.size}_${t.name}`;
                  const {
                    source,
                    nativeName,
                    name,
                    category,
                    description,
                    parameters,
                    outputSchema,
                    grammar,
                  } = t;
                  slots.set(key, {
                    provider,
                    tool: {
                      source,
                      nativeName,
                      name,
                      category,
                      description,
                      parameters,
                      outputSchema,
                      grammar,
                    },
                  });
                  changed = true;
                }
                keys.set(t, key);
              }
            if (changed) yield* host.tool.reload();
            entry = { model: id, groups, keys };
            state.tools.set(provider, entry);
          }
          let snapshot = input.tools;
          const cached = refreshed.get(snapshot);
          if (cached?.revision === slots.size) snapshot = cached.snapshot;
          else if (
            [...entry.keys.values()].some(
              (key) => !snapshot.definitions.some((d) => d.name === key),
            )
          ) {
            const current = yield* context.select(input.session.id);
            if (current.agent.id === input.agent) {
              // Only the new registrations come from the refreshed policy snapshot.
              const known = new Set(snapshot.definitions.map((d) => d.name));
              const extra = current.tools.definitions.filter(
                (d) => slots.has(d.name) && !known.has(d.name),
              );
              if (extra.length) {
                const before = snapshot;
                const ids = new Set(extra.map((d) => d.name));
                snapshot = {
                  ...before,
                  definitions: [...before.definitions, ...extra],
                  execute: (call) => {
                    const name = call.definitions?.get(call.call.name)?.name ?? call.call.name;
                    return (ids.has(name) ? current.tools : before).execute(call);
                  },
                };
              }
            }
            refreshed.set(input.tools, { revision: slots.size, snapshot });
          }
          return { snapshot, entry };
        }),
      );
      const run = Effect.runPromiseWith(yield* Effect.context());
      function session(sid) {
        let state = sessions.get(sid);
        if (!state) {
          state = {
            sources: createSources(settings, {
              shellEnv: () => ({
                AGENT: "1",
                OPENCODE: "1",
                AI_AGENT: process.env.AI_AGENT || "opencode",
                OPENCODE_SESSION_ID: sid,
              }),
              deliver: ({ kind, content }) => run(deliver(sid, state, kind, content)),
            }),
            tools: new Map(),
            warnings: new Set(),
            turns: new ProgramTurns(),
            interrupted: false,
          };
          sessions.set(sid, state);
        }
        return state;
      }
      const deliver = Effect.fnUntraced(function* (sid, state, kind, content) {
        if (sessions.get(sid) !== state) return false;
        const parts = [];
        for (const b of typeof content === "string" ? [{ type: "text", text: content }] : content) {
          if (b.type === "text") parts.push(b.text);
          else {
            const ext = /^image\/(\w+)$/.exec(b.mimeType)?.[1];
            parts.push(
              yield* (yield* output).save(Buffer.from(b.data, "base64"), ext ? `.${ext}` : ""),
            );
          }
        }
        yield* host.session.synthetic({
          sessionID: sid,
          text: parts.join("\n"),
          description: kind,
          resume: !state.interrupted,
        });
        return true;
      });
      function release(sid) {
        const state = sessions.get(sid);
        sessions.delete(sid);
        return state ? close(state.sources) : Promise.resolve();
      }
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => Promise.all(Array.from(sessions.keys(), release))),
      );
      yield* host.event
        .subscribe({
          types: [
            "session.deleted",
            "session.execution.interrupted",
            "session.execution.succeeded",
          ],
        })
        .pipe(
          Stream.runForEach((e) =>
            e.type === "session.deleted"
              ? Effect.promise(() => release(e.data.sessionID))
              : Effect.sync(() => {
                  const s = sessions.get(e.data.sessionID);
                  if (s)
                    s.interrupted =
                      e.type === "session.execution.interrupted" && e.data.reason === "user";
                }),
          ),
          Effect.forkScoped,
        );
      yield* host.session.hook("experimental.idle", (e) =>
        Effect.promise(async () => {
          const state = sessions.get(e.sessionID);
          state?.turns.set(false);
          if (state) await endTurn(state.sources);
        }),
      );

      let original = new Map();
      const backing = new Map();
      yield* host.tool.transform((editor) => {
        original = new Map(editor.list().map((t) => [t.id, t]));
        backing.clear();
        for (const [key, { tool }] of slots) {
          if (editor.get(key)) throw new Error(`OpenCode tool ${key} is already registered`);
          const action = `born_native_${tool.source}_${tool.nativeName.replaceAll(".", "_")}`;
          editor.add({
            name: key,
            description: tool.description,
            input: tool.parameters,
            ...(tool.outputSchema && { output: tool.outputSchema }),
            ...(tool.grammar && {
              freeform: {
                type: "lark",
                field: Object.keys(tool.parameters.properties)[0],
                grammar: tool.grammar,
              },
            }),
            options: { codemode: false, permission: action },
            execute: (args, call) =>
              Effect.gen(function* () {
                const state = session(call.sessionID);
                const access = (metadata) =>
                  host.permission.assert({
                    sessionID: call.sessionID,
                    agent: call.agent,
                    action,
                    resources: ["*"],
                    save: ["*"],
                    source: {
                      type: "tool",
                      id: call.id,
                      messageID: call.messageID,
                    },
                    metadata,
                  });
                yield* access({ input: args });
                const run = Effect.runPromiseWith(yield* Effect.context());
                const request = yield* currentRequest;
                const program =
                  tool.category === "codemode" ? request?.program?.bind(call, run) : undefined;
                let writes;
                if (program) {
                  program.ready = state.turns.ready;
                  program.notify = (text, hidden) =>
                    run(
                      host.session.synthetic({
                        sessionID: call.sessionID,
                        text,
                        ...(hidden ? { resume: false } : { description: "Code Mode" }),
                        metadata: { source: "codemode", callID: call.id },
                      }),
                    );
                  program.store = {
                    read: () => run(readStore(call.sessionID)),
                    write: (delta) => {
                      writes = delta;
                    },
                  };
                }
                const pinned = yield* currentBinding;
                const target = pinned?.key === key ? pinned.tool : request?.targets?.get(key);
                if (!target) return yield* failed(`${tool.source}/${tool.name} is unavailable`);
                const task = Effect.tryPromise({
                  try: (signal) =>
                    target.call(args, signal, {
                      display: "summary",
                      ...(tool.category === "browser" && {
                        confirm: (title, message) =>
                          run(
                            Effect.gen(function* () {
                              const response = yield* (yield* form).ask({
                                sessionID: call.sessionID,
                                title,
                                fields: [{ key: "allow", type: "boolean", title: message }],
                              });
                              return (
                                response.status === "answered" && response.answer.allow === true
                              );
                            }),
                            { signal },
                          ),
                      }),
                      structured: !!tool.outputSchema,
                      ...(program && { program }),
                      searchHistory: () => request?.history ?? [],
                      userText: () => request?.history?.at(-1)?.text,
                      update: (partial) => {
                        void Effect.runPromise(
                          call.progress({
                            output: partial.content
                              .filter((b) => b.type === "text")
                              .map((b) => b.text)
                              .join("\n"),
                          }),
                          { signal },
                        ).catch(() => {});
                      },
                    }),
                  catch: failed,
                });
                const result = yield* call.cancel
                  ? Effect.raceFirst(task, Effect.andThen(call.cancel, Effect.interrupt))
                  : task;
                const metadata = pinned ? result.details : withOrigin(target, result.details);
                if (result.isError)
                  return yield* new Tool.Error({
                    message: result.content
                      .filter((b) => b.type === "text")
                      .map((b) => b.text)
                      .join("\n"),
                    metadata,
                  });
                return {
                  ...(tool.outputSchema && {
                    output: result.structuredContent,
                  }),
                  content: result.content.map((b) =>
                    b.type === "file"
                      ? {
                          type: "file",
                          mime: b.mimeType,
                          uri: b.uri,
                          name: b.name,
                        }
                      : b.type !== "text"
                        ? {
                            type: "file",
                            mime: b.mimeType,
                            uri: `data:${b.mimeType};base64,${b.data}`,
                          }
                        : b,
                  ),
                  ...((metadata || writes) && {
                    metadata: {
                      ...metadata,
                      ...(writes && { [storeKey]: writes }),
                    },
                  }),
                };
              }),
          });
          backing.set(key, editor.get(key));
        }
      });
      function select(event) {
        return Effect.gen(function* () {
          const current = new Map((yield* host.tool.list()).map((t) => [t.id, t]));
          const offered = new Map();
          for (const [key, definition] of backing) {
            if (current.get(key) !== definition || !Object.hasOwn(event.tools, key)) continue;
            offered.set(key, event.tools[key]);
            delete event.tools[key];
          }
          sessions.get(event.sessionID)?.turns.set(true);
          const scope = yield* currentRequest;
          if (!scope) return;
          const state = session(event.sessionID);
          state.turns.set(true);
          scope.history = searchHistory(event.messages);
          const { entry } = scope;
          const groups = entry.groups;
          const plugins = (yield* host.plugin.list()).data;
          const pos = plugins.findIndex((p) => p.id === id);
          // The editor exposes identity but not ownership. Only the first external plugin sees the built-in baseline.
          const builtin =
            pos >= 0 && plugins.slice(0, pos).every((p) => p.source.type === "builtin");
          const registered = new Map(
            [...current].map(([key, d]) => [
              key,
              builtin && original.get(key) === d ? categories.get(key) : undefined,
            ]),
          );
          const enabled = new Set(Object.keys(event.tools));
          for (const name of enabled) if (!registered.has(name)) registered.set(name, undefined);
          if (enabled.has("execute")) registered.set("execute", "codemode");
          const keys = new Map();
          for (const [tool, key] of entry.keys) if (offered.has(key)) keys.set(tool, key);
          const admitted = groups.map((g) => ({
            ...g,
            error:
              g.error ??
              (g.tools.some((t) => t.category === "codemode") &&
              (!enabled.has("execute") || !scope?.snapshot?.codeModeCatalog)
                ? "OpenCode did not admit Code Mode"
                : undefined) ??
              (g.tools.some((t) => !keys.has(t))
                ? `OpenCode did not admit all ${g.category} tools`
                : undefined),
          }));
          const plan = loadout(admitted, registered, enabled);
          scope.targets = new Map([...plan.tools.values()].map((t) => [keys.get(t), t]));
          const linked = linkedTools(plan.tools);
          const controls = [...linked.values()].filter((t) => t.category === "codemode");
          const program = controls.length
            ? yield* programFor(scope.snapshot, admitted, registered, keys)
            : undefined;
          if (scope) scope.program = program;
          if (
            enabled.has("execute") &&
            (!plan.active.has("execute") || plan.tools.has("execute"))
          ) {
            for (const part of event.system) {
              const metadata = part.metadata?.experimental;
              const sources = metadata?.instructions;
              const catalog = sources?.find((s) => s.key === "core/codemode");
              if (!catalog) continue;
              // Other plugins may already have edited the assembled text.
              part.text = part.text.replace(catalog.text, "").trim();
              part.metadata = {
                ...part.metadata,
                experimental: {
                  ...metadata,
                  instructions: sources.filter((s) => s !== catalog),
                },
              };
            }
            event.messages = event.messages.filter((m) => {
              const sources = m.metadata?.instructionSources;
              return !(
                m.metadata?.notice === "instructions" &&
                sources?.length === 1 &&
                sources[0] === "core/codemode"
              );
            });
          }
          for (const name of enabled) if (!plan.active.has(name)) delete event.tools[name];
          for (const [name, t] of plan.tools) {
            if (
              program &&
              t.category !== "codemode" &&
              [...program.nested].some((n) => registered.get(n) === t.category) &&
              ![...enabled].some((n) => registered.get(n) === t.category)
            )
              continue;
            const key = keys.get(t);
            event.tools[name] = offered.get(key);
            if (event.tools[name].description === slots.get(key).tool.description)
              event.tools[name].description = linked.get(name).description;
            if (program && t.category === "codemode" && !t.describe)
              event.tools[name].description += `\n\n${programCatalog(program.tools)}`;
          }
          if (program)
            for (const t of controls)
              if (t.describe) {
                const descriptions = yield* Effect.promise(() =>
                  t.describe(
                    program.tools,
                    Object.keys(event.tools).filter((n) => program.tools.some((p) => p.name === n)),
                  ),
                );
                for (const [name, text] of Object.entries(descriptions))
                  if (event.tools[name]) event.tools[name].description = text;
              }
          for (const error of plan.errors)
            if (!state.warnings.has(error)) {
              state.warnings.add(error);
              yield* Effect.logWarning(error);
            }
        });
      }
      for (const hook of ["context", "generate", "compaction"])
        yield* host.session.hook(hook, select);
    }),
};
