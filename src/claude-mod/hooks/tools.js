export function register(on) {
  const submitted = new Map();
  const turns = new Map();
  let discovering = false;
  let catalog;

  on("session.start", async ($, e, next) => {
    await $.command.register({ name: "born-native-tools", description: "Read the tool catalog." });
    return next(e);
  });
  on("command.run", { command: "born-native-tools" }, () => ({
    text: JSON.stringify(catalog ?? null),
    isTextDisplayOnly: true,
  }));
  on("prompt.submit", ($, e, next) => {
    if (e.origin.kind !== "sdk" || e.command) return next(e);
    const call = JSON.parse(e.text);
    submitted.set(call.id, call);
    return next({ ...e, text: call.id });
  });
  on("turn.start", ($, e, next) => {
    const call = submitted.get(e.text);
    if (call && !e.agentId) {
      submitted.delete(e.text);
      turns.set(e.turnId, call);
    } else if (!e.agentId) turns.set(e.turnId, { notice: e.text });
    return next(e);
  });
  on("turn.step", async function* ($, e, next) {
    const call = turns.get(e.turnId);
    if (call?.catalog && e.index === 1) {
      discovering = call.catalog;
      try {
        return yield* next(e);
      } finally {
        discovering = false;
      }
    }
    const use = call?.name && e.index === 0;
    const stopReason = use ? "tool_use" : "end_turn";
    const answer = use ? "" : call?.notice || "done";
    if (use) {
      yield { kind: "tool", index: 0, id: call.id, name: call.name };
      yield { kind: "input", index: 0, json: JSON.stringify(call.args) };
    } else {
      yield { kind: "text", index: 0, text: answer };
    }
    yield { kind: "stop", stopReason, usage: null };
    return {
      turnId: e.turnId,
      index: e.index,
      answer,
      toolUses: use ? [{ id: call.id, name: call.name, input: call.args }] : [],
      stopReason,
      usage: null,
    };
  });
  on("turn.complete", ($, e, next) => {
    turns.delete(e.turnId);
    return next(e);
  });
  on("http.fetch", ($, e, next) => {
    if (!discovering || typeof e.init?.body !== "string" || !e.init.body.startsWith("{"))
      return next(e);
    const request = JSON.parse(e.init.body);
    if (!Array.isArray(request.tools) || !Array.isArray(request.messages)) return next(e);
    catalog = request.tools.filter((t) => discovering.includes(t.name) && t.input_schema);
    // Discovery ends at the outgoing request; no backend response is needed.
    return { value: { status: 400, ok: false, headers: {}, text: "Tool catalog collected" } };
  });
}
