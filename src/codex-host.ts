import { spawn } from "node:child_process";
import { type ClientHttp2Stream, connect } from "node:http2";
import { duplexPair } from "node:stream";

import {
  create,
  type DescMessage,
  fromBinary,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";

import { CodeModeHost } from "../dist/codex.code_mode.v1_pb.js";

type Method<I extends DescMessage, O extends DescMessage> = {
  name: string;
  input: I;
  output: O;
};

export class GrpcError extends Error {
  readonly code: string | undefined;
  constructor(code: string | undefined, detail: string) {
    super(
      `Codex gRPC ${code ?? "stream closed"}${detail ? `: ${decodeURIComponent(detail)}` : ""}`,
    );
    this.code = code;
  }
}

async function* messages<T extends DescMessage>(stream: ClientHttp2Stream, schema: T) {
  let status: string | undefined,
    diagnostic = "";
  const headers = (h: Record<string, unknown>) => {
    if (typeof h["grpc-status"] === "string") status = h["grpc-status"];
    if (typeof h["grpc-message"] === "string") diagnostic = h["grpc-message"];
  };
  stream.on("response", headers).on("trailers", headers);
  const header = Buffer.allocUnsafe(5);
  let used = 0,
    remaining = 0;
  let parts: Buffer[] = [];
  for await (const data of stream) {
    let chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    while (chunk.length) {
      if (used < header.length) {
        const size = chunk.copy(header, used, 0, header.length - used);
        used += size;
        chunk = chunk.subarray(size);
        if (used < header.length) continue;
        if (header[0] !== 0) throw new Error("Unexpected compressed Codex gRPC message");
        remaining = header.readUInt32BE(1);
      }
      const size = Math.min(remaining, chunk.length);
      if (size) parts.push(chunk.subarray(0, size));
      remaining -= size;
      chunk = chunk.subarray(size);
      if (!remaining) {
        yield fromBinary(schema, parts.length === 1 && parts[0] ? parts[0] : Buffer.concat(parts));
        parts = [];
        used = 0;
      }
    }
  }
  if (status !== "0") throw new GrpcError(status, diagnostic);
  if (used) throw new Error("Incomplete Codex gRPC message");
}

export function codeHost(executable: string, cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(executable, [], {
    cwd,
    env,
    stdio: "pipe",
    windowsHide: true,
  });
  const [connection, pipe] = duplexPair();
  pipe.pipe(child.stdin);
  child.stdout.pipe(pipe);
  const client = connect("http://localhost", {
    createConnection: () => connection,
  });
  let error: Error | undefined,
    stderr = "";
  const fail = (reason: Error) => {
    error ??= reason;
    client.destroy(reason);
  };
  child.stderr.setEncoding("utf8").on("data", (s: string) => {
    stderr = (stderr + s).slice(-8192);
  });
  child.on("error", fail);
  child.stdin.on("error", fail);
  const closed = new Promise<void>((resolve) =>
    child.once("close", (code, signal) => {
      fail(
        new Error(
          `Codex Code Mode host exited (${signal ?? code})${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
        ),
      );
      resolve();
    }),
  );
  client.on("error", (e) => {
    error ??= e;
  });
  function stream<I extends DescMessage, O extends DescMessage>(
    method: Method<I, O>,
    input: MessageInitShape<I>,
  ) {
    if (error) throw error;
    const bytes = toBinary(method.input, create(method.input, input));
    const header = Buffer.alloc(5);
    header.writeUInt32BE(bytes.length, 1);
    const request = client.request({
      ":method": "POST",
      ":path": `/${CodeModeHost.typeName}/${method.name}`,
      "content-type": "application/grpc",
      te: "trailers",
    });
    const output = messages(request, method.output);
    request.end(Buffer.concat([header, bytes]));
    return output;
  }
  async function unary<I extends DescMessage, O extends DescMessage>(
    method: Method<I, O>,
    input: MessageInitShape<I>,
  ): Promise<MessageShape<O>> {
    let response: MessageShape<O> | undefined;
    for await (const m of stream(method, input)) response = m;
    if (!response) throw new Error(`Missing Codex ${method.name} response`);
    return response;
  }
  return {
    stream,
    unary,
    abort(reason: Error) {
      fail(reason);
      child.stdin.end();
    },
    async close() {
      client.destroy();
      child.stdin.end();
      await closed;
    },
  };
}
