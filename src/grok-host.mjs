import { hookBundle } from "./grok-runtime.mjs";
import { listen } from "./worker.mjs";

// The CLI selects the script sandbox and owns account sign-in and refresh.
function attach(runtime, signedIn, search, fetch, createContext) {
  return listen(() => ({
    async request(method, params, signal) {
      if (method === "runtime") return runtime;
      if (!signedIn()) throw new Error("Sign in with grok login");
      const [ctx, cancel] = createContext().withCancel();
      const abort = () => cancel(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        if (method === "WebSearch") return await search(ctx, params);
        if (method === "WebFetch") return await fetch(ctx, params.url);
        throw new Error(`Unknown Grok web tool: ${method}`);
      } finally {
        signal.removeEventListener("abort", abort);
        cancel();
      }
    },
    close() {},
  }));
}

// Once the daemon starts, it can only load modules from its own runtime.
process.once("born-native:ready", attach);
hookBundle(
  process.argv[1],
  (source, start) => `${source}{
  let runtime = null;
  const execute = createGrokExecuteService;
  createGrokExecuteService = (options) => {
    runtime = { runtime: options.runtime, cacheParent: options.cacheParent, workflows: !!options.workflows };
    return execute(options);
  };
  const create = createAgentHostBackendClients;
  createAgentHostBackendClients = async (network, ...args) => {
    const clients = await create(network, ...args);
    const api = clients.managedAgentToolsClient;
    process.emit("born-native:ready",
      runtime, () => network.credentialManager.hasAuthentication,
      createManagedLocalWebSearchService(api, {}), createManagedLocalWebFetchService(api), createContext
    );
    return clients;
  };
}${start}`,
);
