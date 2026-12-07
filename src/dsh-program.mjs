import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

const { createMcpToolDefinition } = createRequire(process.argv[1])("@deepseek-ai/dsh-mcp-client");

export function programBindings(ctx, agent, params, client) {
  const registered = new Map(),
    scope = agent.ctx.get("tools"),
    owned = [];
  try {
    for (const t of params.tools) {
      const envelope = createMcpToolDefinition(ctx, {
        ...t,
        rawName: t.name,
        inputSchema: t.parameters,
        call: (args, exec) => client.call(params.token, t.name, args, exec.signal),
      });
      const views = new WeakMap();
      const def = {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        async execute(args, exec) {
          const result = await envelope.execute(args, exec);
          const fallback = envelope.output.render(args, result);
          const content =
            envelope.projectContent(exec, {
              value: result,
              isError: false,
              content: fallback,
            }) ?? fallback;
          const value =
            result.structuredContent !== undefined
              ? result.structuredContent
              : result.content.every((b) => b.type === "text")
                ? result.content.map((b) => b.text).join("\n")
                : result;
          views.set(args, { content, value });
          return value;
        },
        output: {
          schema: envelope.output.schema.properties.structuredContent,
          render(args, value) {
            const v = views.get(args);
            return v && isDeepStrictEqual(v.value, value)
              ? v.content
              : [
                  {
                    type: "text",
                    text: typeof value === "string" ? value : JSON.stringify(value),
                  },
                ];
          },
        },
      };
      owned.push(scope.register(def));
      registered.set(t.name, def);
    }
  } catch (e) {
    for (const dispose of owned) dispose();
    throw e;
  }
  return {
    view: (current) => (current === agent ? registered : new Map()),
    dispose() {
      registered.clear();
      for (const dispose of owned) dispose();
    },
  };
}
