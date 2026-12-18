import { once } from "node:events";
import { connect } from "node:net";
import { createInterface } from "node:readline";

export async function serve(open, exit = process.exit.bind(process)) {
  if (!process.env.BORN_NATIVE_PIPE) return;
  try {
    await listen(open);
  } catch (error) {
    console.error(error);
    return exit(1);
  }
  return exit(0);
}

export async function listen(open) {
  const socket = connect(process.env.BORN_NATIVE_PIPE);
  await once(socket, "connect");
  delete process.env.BORN_NATIVE_PIPE;
  const send = (m) => socket.write(`${JSON.stringify(m)}\n`);
  const running = new Map();
  const server = await open(send);
  const input = createInterface({ input: socket });
  async function dispatch({ id, method, params }) {
    if (method === "cancel") {
      running.get(params.id)?.abort();
      return;
    }
    if (server.receive?.({ id, method, params })) return;
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const result = await server.request(method, params, controller.signal);
      if (!socket.destroyed) send({ id, result });
    } catch (e) {
      if (!socket.destroyed)
        send({
          id,
          error: { message: e instanceof Error ? e.message : String(e) },
        });
    } finally {
      running.delete(id);
    }
  }
  try {
    for await (const line of input) void dispatch(JSON.parse(line)).catch((e) => socket.destroy(e));
  } finally {
    for (const c of running.values()) c.abort();
    await server.close();
    socket.end();
  }
}
