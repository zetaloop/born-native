import type { ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import { spawn } from "cross-spawn";

import { record } from "./settings.ts";

type Message = Record<string, unknown>;
type Initialize = (request: (method: string, params: Message) => Promise<unknown>) => Promise<void>;

export class Stdio {
  readonly child: ChildProcessByStdio<Writable, Readable | null, Readable>;
  readonly closed: Promise<void>;
  private id = 0;
  private pending = new Map<number, PromiseWithResolvers<unknown>>();
  private failure?: Error;
  private output: Writable;
  private connected?: Promise<void>;

  get disconnected() {
    return (
      !!this.failure ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null ||
      this.output.destroyed
    );
  }

  constructor(
    command: string,
    args: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv },
    receive?: (message: Message) => void,
    onClose?: (error: Error) => void,
    peer?: Promise<Socket>,
    initialize?: Initialize,
  ) {
    const opts = { ...options, windowsHide: true };
    // A worker's descendants can outlive it and keep an inherited stdout pipe open.
    this.child =
      peer && !initialize
        ? spawn(command, args, { ...opts, stdio: ["pipe", "ignore", "pipe"] })
        : spawn(command, args, opts);
    this.output = this.child.stdin;
    let stderr = "";
    this.child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-8192);
    });
    const fail = (error: Error) => {
      if (this.failure) return;
      this.failure = error;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      onClose?.(error);
    };
    this.child.on("error", fail);
    this.child.once("exit", (code, signal) =>
      fail(
        new Error(
          `${command} exited (${signal ?? code})${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
        ),
      ),
    );
    this.child.stdin.on("error", fail);
    this.closed = new Promise((resolve) =>
      this.child.once("close", (code, signal) => {
        fail(
          new Error(
            `${command} exited (${signal ?? code})${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
          ),
        );
        resolve();
      }),
    );
    const listen = (input: Readable) =>
      // A launcher can survive its worker. EOF already ends the reply channel.
      createInterface({ input })
        .on("line", (line) => {
          try {
            const message: unknown = JSON.parse(line);
            if (!record(message)) throw new Error(`Invalid ${command} message`);
            const request =
              typeof message.id === "number" && !message.method
                ? this.pending.get(message.id)
                : undefined;
            if (request) {
              this.pending.delete(Number(message.id));
              if (record(message.error)) request.reject(new Error(String(message.error.message)));
              else request.resolve(message.result);
            } else receive?.(message);
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            this.output.end();
          }
        })
        .once("close", () =>
          fail(
            new Error(
              `${command} closed its tool connection${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
            ),
          ),
        );
    if (this.child.stdout) listen(this.child.stdout);
    if (peer) {
      this.connected = Promise.race([
        Promise.all([peer, initialize?.((method, params) => this.exchange(method, params))]),
        this.closed.then(() => {
          throw this.failure;
        }),
      ]).then(([socket]) => {
        this.output = socket;
        socket
          .on("error", fail)
          .once("close", () => fail(new Error(`${command} closed its tool connection`)));
        listen(socket);
      });
      void this.connected.catch((error) => {
        fail(error);
        this.child.stdin.end();
      });
    }
  }
  send(message: Message) {
    if (this.failure) throw this.failure;
    this.output.write(`${JSON.stringify(message)}\n`);
  }
  async request(method: string, params: Message, signal?: AbortSignal): Promise<unknown> {
    if (this.connected) await this.connected;
    return this.exchange(method, params, signal);
  }
  private async exchange(method: string, params: Message, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.id,
      pending = Promise.withResolvers<unknown>();
    this.pending.set(id, pending);
    this.send({ id, method, params });
    const cancel = () => {
      if (!this.failure) this.send({ method: "cancel", params: { id } });
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await pending.promise;
    } finally {
      signal?.removeEventListener("abort", cancel);
      signal?.throwIfAborted();
    }
  }
  async close() {
    if (this.connected) {
      await this.connected.catch(() => {});
      if (this.output !== this.child.stdin) this.output.end();
    }
    this.child.stdin.end();
    await this.closed;
  }
}

/** A paired plugin speaks over a private pipe; the CLI keeps its own stdin and stdout. */
export async function paired(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  receive?: (message: Message) => void,
  initialize?: Initialize,
) {
  const name = `born-native-${randomUUID()}`;
  const path = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name);
  const peer = Promise.withResolvers<Socket>();
  const server = createServer((socket) => {
    server.close();
    peer.resolve(socket);
  });
  server.listen(path);
  await once(server, "listening");
  const rpc = new Stdio(
    command,
    args,
    { cwd, env: { ...env, BORN_NATIVE_PIPE: path } },
    receive,
    undefined,
    peer.promise,
    initialize,
  );
  void rpc.closed.then(() => {
    if (server.listening) server.close();
  });
  return rpc;
}
