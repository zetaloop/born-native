import { mock } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

// BUN_OPTIONS is inherited by commands the Bash tool launches.
const inherited = process.env.BUN_OPTIONS.split(" ").slice(0, -1).join(" ");
if (inherited) process.env.BUN_OPTIONS = inherited;
else delete process.env.BUN_OPTIONS;

// The public CLI starts the same stdio server with its raw result format.
const root = posix.dirname(Bun.main.replaceAll("\\", "/"));
const entry = readdirSync(root)
	.filter((name) => name.endsWith(".js"))
	.map((name) => posix.join(root, name))
	.find((file) =>
		/export\s*\{[^}]*\bstartMCPServer\b/.test(readFileSync(file, "utf8")),
	);
if (!entry) throw new Error("Claude Code's native MCP renderer is unavailable");
const exports = { ...(await import(entry)) };
mock.module(entry, () => ({
	...exports,
	startMCPServer(cwd, debug, verbose, storage, _format, ...rest) {
		process.stderr.write("born-native: Claude renderer ready\n");
		return exports.startMCPServer(
			cwd,
			debug,
			verbose,
			storage,
			"rendered",
			...rest,
		);
	},
}));
