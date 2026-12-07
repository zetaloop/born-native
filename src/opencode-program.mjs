import { Context, Effect, Schema } from "effect";

import { linkedTools, loadout } from "./catalog.ts";
import { applyStore } from "./program.ts";

const sessions = Context.Service("@opencode/SessionContext"),
  registry = Context.Service("@opencode/Tool"),
  history = Context.Service("@opencode/SessionStore");
const background = Context.Reference("@opencode/CodeModeJob", {
  defaultValue: () => undefined,
});
export const storeKey = "born-native/codemode-store";
export const readStore = (sessionID) =>
  Effect.gen(function* () {
    const messages = yield* (yield* history).messagesWithRefs({
      sessionID,
      type: "assistant",
      order: "asc",
    });
    const state = new Map();
    for (const m of messages)
      for (const p of m.content)
        if (p.type === "tool" && p.state.status === "completed" && p.state.metadata?.[storeKey])
          applyStore(state, p.state.metadata[storeKey]);
    return Object.fromEntries(state);
  });
export const currentRequest = Context.Reference("@zetaloop/born-native/Request", {
  defaultValue: () => undefined,
});
export const currentBinding = Context.Reference("@zetaloop/born-native/Binding", {
  defaultValue: () => undefined,
});
// Session hooks expose copied declarations. Pair them with the executor of that exact request.
export const requestPrograms = (host, discover) =>
  Effect.gen(function* () {
    const scopes = new WeakMap(),
      installed = new Map();
    yield* host.session.hook("experimental.model.resolve", () =>
      Effect.gen(function* () {
        const context = yield* sessions;
        const { request } = context;
        if (installed.has(request)) return;
        const originals = [];
        installed.set(request, originals);
        for (const name of ["primary", "compaction", "generate"]) {
          const original = request[name];
          const wrap = Effect.fnUntraced(function* (input) {
            const scope = yield* discover(input, context);
            if (!scope) return yield* original(input);
            scopes.set(input.messages, scope);
            const prepared = yield* original({
              ...input,
              tools: scope.snapshot,
            });
            return {
              ...prepared,
              executeTool: (args) =>
                Effect.provideService(prepared.executeTool(args), currentRequest, scope),
            };
          });
          originals.push([name, original, wrap]);
          request[name] = wrap;
        }
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const [request, items] of installed)
          for (const [name, original, wrap] of items)
            if (request[name] === wrap) request[name] = original;
      }),
    );
    return scopes;
  });
function paths(entries, base = "") {
  return entries.flatMap((t) =>
    t.type === "namespace" ? paths(t.tools, `${base}${t.name}.`) : [base + t.name],
  );
}
function schema(value, io) {
  if (value?.["~standard"]?.jsonSchema)
    return value["~standard"].jsonSchema[io]({ target: "draft-2020-12" });
  if (!Schema.isSchema(value)) return value;
  const d = Schema.toJsonSchemaDocument(value, { onExcessProperty: "error" });
  return Object.keys(d.definitions).length ? { ...d.schema, $defs: d.definitions } : d.schema;
}

export const programFor = (snapshot, groups, registered, slots) =>
  Effect.gen(function* () {
    const catalog = yield* (yield* registry).codeModeTools(paths(snapshot.codeModeCatalog.tools));
    const nested = new Map([...catalog.values()].map((t) => [t.id, t]));
    const plan = loadout(
      groups.filter((g) => g.category !== "codemode"),
      registered,
      new Set(nested.keys()),
    );
    const routed = new Map(),
      tools = [];
    const linked = linkedTools(plan.tools);
    const definitions = new Map(snapshot.definitions.map((d) => [d.name, d]));
    for (const n of plan.active) {
      const t = plan.tools.get(n);
      if (t) {
        const key = slots.get(t);
        if (!definitions.has(key)) continue;
        routed.set(n, definitions.get(key));
        tools.push(linked.get(n));
      } else if (nested.has(n)) {
        const d = nested.get(n),
          cm = d.options?.codemode;
        routed.set(n, { name: n });
        tools.push({
          name: n,
          description: cm?.description ?? d.description,
          parameters: schema(cm?.input ?? d.input, "input"),
          outputSchema: schema(cm?.output ?? d.output, "output"),
        });
      }
    }
    // OpenCode resolves a nested registration through its execute snapshot, including both tool hooks.
    routed.set("execute", definitions.get("execute"));
    return {
      tools,
      nested: new Set(nested.keys()),
      bind(call, run) {
        let seq = 0;
        return {
          tools,
          sessionId: call.sessionID,
          async call(name, input, signal) {
            const target = plan.tools.get(name);
            const operation = snapshot
              .execute({
                ...call,
                progress: () => Effect.void,
                cancel: undefined,
                definitions: routed,
                call: { id: `${call.id}/${++seq}`, name, input },
              })
              .pipe(Effect.provideService(background, undefined));
            if (!routed.has(name)) throw new Error(`No program binding for ${name}`);
            const r = await run(
              Effect.scoped(
                target
                  ? Effect.provideService(operation, currentBinding, {
                      key: slots.get(target),
                      tool: target,
                    })
                  : operation,
              ).pipe(
                Effect.catchTag("Tool.Error", (error) =>
                  error.error
                    ? Effect.fail(error)
                    : Effect.succeed({
                        content: [{ type: "text", text: error.message }],
                        metadata: error.metadata,
                        isError: true,
                      }),
                ),
              ),
              { signal },
            );
            const content = r.content.flatMap((b) => {
              if (b.type === "text") return [b];
              if (
                b.type === "file" &&
                (b.mime.startsWith("image/") || b.mime.startsWith("audio/")) &&
                b.uri.startsWith(`data:${b.mime};base64,`)
              )
                return [
                  {
                    type: b.mime.startsWith("image/") ? "image" : "audio",
                    mimeType: b.mime,
                    data: b.uri.slice(b.uri.indexOf(",") + 1),
                  },
                ];
              if (b.type === "file") {
                return [{ type: "file", uri: b.uri, mimeType: b.mime, name: b.name }];
              }
              throw new Error(`Unsupported OpenCode program result: ${b.type}`);
            });
            return {
              content,
              structuredContent: r.output,
              details: r.metadata,
              isError: r.isError,
            };
          },
        };
      },
    };
  });
