import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import spawn from "cross-spawn";
import { record } from "./settings.ts";

type Message = Record<string, unknown>;

export class Stdio {
	readonly child: ChildProcessWithoutNullStreams;
	readonly closed: Promise<void>;
	private id = 0;
	private pending = new Map<number, PromiseWithResolvers<unknown>>();
	private failure?: Error;

	constructor(
		command: string,
		args: string[],
		options: { cwd: string; env?: NodeJS.ProcessEnv },
		receive?: (message: Message) => void,
		onClose?: (error: Error) => void,
	) {
		this.child = spawn(command, args, {
			...options,
			stdio: "pipe",
			windowsHide: true,
		}) as ChildProcessWithoutNullStreams;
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
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			try {
				const message: unknown = JSON.parse(line);
				if (!record(message)) throw new Error(`Invalid ${command} message`);
				const request =
					typeof message.id === "number" && !message.method
						? this.pending.get(message.id)
						: undefined;
				if (request) {
					this.pending.delete(Number(message.id));
					if (record(message.error))
						request.reject(new Error(String(message.error.message)));
					else request.resolve(message.result);
				} else receive?.(message);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
				this.child.stdin.end();
			}
		});
	}
	send(message: Message) {
		if (this.failure) throw this.failure;
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}
	async request(
		method: string,
		params: Message,
		signal?: AbortSignal,
	): Promise<unknown> {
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
			const result = await pending.promise;
			signal?.throwIfAborted();
			return result;
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}
	async close() {
		this.child.stdin.end();
		await this.closed;
	}
}
