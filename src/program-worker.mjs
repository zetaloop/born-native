import { randomUUID } from "node:crypto";

export function programClient(send) {
  const pending = new Map();
  return {
    result({ id, params }) {
      const call = pending.get(id);
      if (params.error !== undefined) call?.reject(new Error(params.error));
      else call?.resolve(params.result);
    },
    async call(token, name, args, signal) {
      signal.throwIfAborted();
      const id = randomUUID(),
        p = Promise.withResolvers();
      pending.set(id, p);
      const cancel = () => send({ method: "nested/cancel", id, params: { token } });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        send({ method: "nested/call", id, params: { token, name, args } });
        const result = await p.promise;
        signal.throwIfAborted();
        return result;
      } finally {
        pending.delete(id);
        signal.removeEventListener("abort", cancel);
      }
    },
    close() {
      for (const p of pending.values()) p.reject(new Error("Program session closed"));
    },
  };
}
