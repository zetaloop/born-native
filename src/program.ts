import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";

import { jsonText, record } from "./json.ts";
import { type Content, mcpContent, type Program } from "./source.ts";
import type { Stdio } from "./stdio.ts";

export const programValue = new AsyncLocalStorage<{
  source: string;
  name: string;
  encoded?: boolean;
}>();

export class ProgramTurns extends EventTarget {
  private active = false;
  set(active: boolean) {
    if (this.active === active) return;
    this.active = active;
    if (active) this.dispatchEvent(new Event("turn"));
  }
  ready = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    while (!this.active) await once(this, "turn", { signal });
  };
}

export function applyStore(state: Map<string, unknown>, delta: unknown) {
  if (!record(delta) || !record(delta.set) || !Array.isArray(delta.delete)) return state;
  for (const k of delta.delete) if (typeof k === "string") state.delete(k);
  for (const [k, value] of Object.entries(delta.set)) state.set(k, value);
  return state;
}

export function branchStore(
  branch: () => readonly {
    type: string;
    customType?: string;
    data?: unknown;
  }[],
  append: (type: string, data: unknown) => void,
) {
  const type = "codemode-store";
  return {
    read() {
      const state = new Map<string, unknown>();
      for (const e of branch()) {
        if (e.type === "custom" && e.customType === type) applyStore(state, e.data);
      }
      return Object.fromEntries(state);
    },
    write: (changes: unknown) => append(type, changes),
  };
}

export function programTools(tools: Program["tools"]) {
  return tools.map(
    ({
      name,
      description,
      parameters,
      outputSchema,
      grammar,
      promptGuidelines,
      namespace,
      exposure,
    }) => ({
      name,
      description,
      parameters,
      ...(outputSchema && { outputSchema }),
      ...(grammar && { grammar }),
      ...(promptGuidelines?.length && { promptGuidelines }),
      ...(namespace && { namespace }),
      ...(exposure && { exposure }),
    }),
  );
}

export function programCatalog(tools: Program["tools"]) {
  return tools
    .map(
      (t) =>
        `${t.name}: ${t.description}\n${JSON.stringify(t.parameters)}${t.outputSchema ? ` → ${JSON.stringify(t.outputSchema)}` : ""}`,
    )
    .join("\n");
}

export class ProgramCalls {
  readonly scopes = new Map<
    string,
    {
      program: Program;
      signal: AbortSignal | undefined;
      files?: Content[];
      mcp?: boolean;
      details?: boolean;
    }
  >();
  private running = new Map<string, AbortController>();
  receive(message: Record<string, unknown>, rpc: Stdio) {
    if (!record(message.params)) return;
    const { token, name, args } = message.params;
    if (message.method === "program/end") {
      this.scopes.delete(String(token));
      return;
    }
    if (message.method === "nested/cancel") {
      this.running.get(String(message.id))?.abort();
      return;
    }
    if (message.method !== "nested/call" || typeof message.id !== "string") return;
    const id = message.id,
      scope = this.scopes.get(String(token)),
      ctl = new AbortController();
    this.running.set(id, ctl);
    const run = async () => {
      if (!scope || typeof name !== "string" || !scope.program.tools.some((t) => t.name === name))
        throw new Error(`No program binding for ${jsonText(name)}`);
      const { content, structuredContent, isError, details } = await scope.program.call(
        name,
        args,
        scope.signal ? AbortSignal.any([scope.signal, ctl.signal]) : ctl.signal,
      );
      scope.files?.push(...content.filter((b) => b.type === "file"));
      return {
        content: scope.mcp ? mcpContent(content) : content,
        structuredContent,
        ...(scope.details && { details }),
        isError,
      };
    };
    void run()
      .then(
        (result) => ({ result }),
        (e) => ({ error: e instanceof Error ? e.message : String(e) }),
      )
      .then((reply) => rpc.send({ method: "nested/result", id, params: reply }))
      .finally(() => this.running.delete(id))
      .catch(() => {});
  }
  close() {
    for (const ctl of this.running.values()) ctl.abort();
    this.scopes.clear();
  }
}
