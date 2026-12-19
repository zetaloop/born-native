/** A queued cancellation returns immediately; the next call still waits for the active one. */
export function serial() {
  let queue: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(run: () => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = queue.then(() => {
      signal?.throwIfAborted();
      return run();
    });
    queue = result.catch(() => {});
    if (!signal) return result;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    return Promise.race([result, cancelled.promise]).finally(() =>
      signal.removeEventListener("abort", abort),
    );
  };
}

/** Calls arriving together share the source's cancellation signal until its last caller leaves. */
export function batch<T, R>(
  execute: (
    items: T[],
    signal: AbortSignal,
    complete: (index: number, value: R) => void,
  ) => Promise<R[]>,
) {
  type Entry = {
    item: T;
    signal?: AbortSignal;
    reply: PromiseWithResolvers<R>;
  };
  let pending: Entry[] = [];
  const keys = new Set<string>();
  async function flush() {
    const entries = pending;
    pending = [];
    keys.clear();
    const live = entries.filter((e) => !e.signal?.aborted);
    for (const e of entries) if (e.signal?.aborted) e.reply.reject(e.signal.reason);
    if (!live.length) return;
    const controller = new AbortController();
    const unfinished = new Set(live);
    const interrupt = () => {
      for (const e of unfinished) if (e.signal?.aborted) e.reply.reject(e.signal.reason);
      if (unfinished.size && [...unfinished].every((e) => e.signal?.aborted)) controller.abort();
    };
    function complete(index: number, value: R) {
      const e = live[index];
      if (!e || !unfinished.delete(e)) return;
      if (e.signal?.aborted) e.reply.reject(e.signal.reason);
      else e.reply.resolve(value);
      interrupt();
    }
    for (const e of live) e.signal?.addEventListener("abort", interrupt, { once: true });
    try {
      const values = await execute(
        live.map((e) => e.item),
        controller.signal,
        complete,
      );
      if (values.length !== live.length) throw new Error("Incomplete tool batch");
      for (const [i, value] of values.entries()) complete(i, value);
    } catch (error) {
      for (const e of unfinished.values())
        e.reply.reject(e.signal?.aborted ? e.signal.reason : error);
    } finally {
      for (const e of live) e.signal?.removeEventListener("abort", interrupt);
    }
  }
  function submit(item: T, signal?: AbortSignal, key?: string) {
    signal?.throwIfAborted();
    const reply = Promise.withResolvers<R>();
    if (key && keys.has(key)) void flush();
    if (!pending.length) {
      const group = pending;
      queueMicrotask(() => {
        if (pending === group) void flush();
      });
    }
    if (key) keys.add(key);
    pending.push({ item, reply, ...(signal && { signal }) });
    return reply.promise;
  }
  return Object.assign(submit, { flush });
}
