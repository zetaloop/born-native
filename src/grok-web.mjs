import { fileURLToPath } from "node:url";

import { hookBundle } from "./grok-runtime.mjs";
import { listen } from "./worker.mjs";

// The CLI owns sign-in and refresh. Only the two managed tool services use the private pipe.
export function attach(search, fetch, createContext) {
  return listen(() => ({
    async request(method, params, signal) {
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

hookBundle(
  process.argv[1],
  (source, start) => `${source}{
  const create = createAgentHostBackendClients;
  createAgentHostBackendClients = async (...args) => {
    const clients = await create(...args);
    const api = clients.managedAgentToolsClient;
    if (!api) throw new Error("Grok account tools are unavailable");
    require(${JSON.stringify(fileURLToPath(import.meta.url))}).attach(
      createManagedLocalWebSearchService(api, {}), createManagedLocalWebFetchService(api), createContext
    );
    return clients;
  };
}${start}`,
);
