import { jsBackend, pythonBackend } from "@oh-my-pi/pi-coding-agent/eval";

const prefix = "born-native/explicit/";
const binding = "__born_native_tool_name";
const names = ["read", "write"];
const prelude = {
  name: "born-native-tools",
  documentation: "",
  exports: [binding],
  // OMP restores its owned globals immediately after syncing preludes. Substitute once, then restore the writable descriptor.
  javascript: `globalThis.${binding} = name => ${JSON.stringify(prefix)} + name;
(() => {
	const marker = Symbol.for("born-native/explicit");
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "tool");
	const native = descriptor.value;
	if (typeof native !== "function" || native[marker]) return;
	const explicit = new Proxy(native, {
		get(target, key, receiver) {
			if (key === marker) return true;
			if (key !== "read" && key !== "write") return Reflect.get(target, key, receiver);
			return (...args) => target[globalThis.${binding}?.(key) ?? key](...args);
		}
	});
	Object.defineProperty(globalThis, "tool", {
		configurable: true, enumerable: descriptor.enumerable, get: () => native,
		set(value) { Object.defineProperty(globalThis, "tool", {...descriptor, value: value === native ? explicit : value}); }
	});
})();`,
  python: `def ${binding}(name):
    return ${JSON.stringify(prefix)} + name
def _bind_session_tool(cls):
    if getattr(cls, "_born_native_bound", False):
        return
    original = cls.__call__
    async def call(self, *args, **kwargs):
        select = globals().get("${binding}")
        if select and self._name in ("read", "write"):
            self = cls(select(self._name))
        return await original(self, *args, **kwargs)
    cls.__call__ = call
    cls._born_native_bound = True
_bind_session_tool(type(tool.read))
del _bind_session_tool`,
};

const views = new Map(),
  restore = [];
function enable() {
  if (restore.length) return;
  for (const backend of [jsBackend, pythonBackend]) {
    const execute = backend.execute;
    const bound = function (code, options) {
      const session = views.get(options.session)?.();
      return execute.call(this, code, session ? { ...options, session } : options);
    };
    backend.execute = bound;
    restore.push(() => {
      if (backend.execute === bound) backend.execute = execute;
    });
  }
}

export function evalBindings(session, base, external) {
  const tool = session.getToolByName("eval");
  if (!session.hasBuiltInTool("eval") || tool?.session !== base) return;
  const resources = new Map(
    names.flatMap((name) => {
      const def = session.hasBuiltInTool(name) && session.getToolForEvalBridge(name);
      return def ? [[name, def]] : [];
    }),
  );
  if (!resources.size && !external) return;
  enable();
  views.set(base, () => {
    const lookup = external?.() ?? ((name) => base.getToolForEvalBridge(name));
    const scope = Object.create(base);
    scope.getEvalPreludes = () => [...(base.getEvalPreludes?.() ?? []), prelude];
    scope.getToolForEvalBridge = (name) =>
      name.startsWith(prefix)
        ? lookup(name.slice(prefix.length))
        : (resources.get(name) ?? lookup(name));
    return scope;
  });
  return {
    readsTopics: resources.has("read"),
    close() {
      views.delete(base);
      if (!views.size) for (const undo of restore.splice(0)) undo();
    },
  };
}
