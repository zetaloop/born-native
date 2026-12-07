/** Codex can allocate the same process or cell ID again after a restart. */
export class CodexHandles {
  private used = new Set<string>();
  private next = 100_000;
  session() {
    const ids = new Map<string, string>();
    const visible = new Map<string, string>();
    return {
      publish: (id: string) => {
        const existing = visible.get(id);
        if (existing) return existing;
        let external = id;
        while (this.used.has(external)) external = String(this.next++);
        this.used.add(external);
        visible.set(id, external);
        ids.set(external, id);
        return external;
      },
      resolve: (id: string) => {
        const native = ids.get(id);
        if (native) return native;
        if (this.used.has(id))
          throw new Error(`Codex handle ${id} belonged to a process that exited`);
        return id;
      },
    };
  }
}
