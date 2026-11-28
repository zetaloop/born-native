import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getAgentDir,
	ProjectTrustStore,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const cwd = process.cwd(),
	dir = getAgentDir();
const settings = SettingsManager.create(cwd, dir, { projectTrusted: false });
settings.setProjectTrusted(
	new ProjectTrustStore(dir).get(cwd) ??
		settings.getDefaultProjectTrust() === "always",
);
const bashOptions = {
	exposeSessionEnvironment: false,
	commandPrefix: settings.getShellCommandPrefix(),
};
const tools = new Map(
	[
		[
			"edit",
			[
				createReadToolDefinition(cwd, {
					autoResizeImages: settings.getImageAutoResize(),
				}),
				createWriteToolDefinition(cwd),
				createEditToolDefinition(cwd),
			],
		],
		[
			"grep",
			[
				createGrepToolDefinition(cwd),
				createFindToolDefinition(cwd),
				createLsToolDefinition(cwd),
			],
		],
		[
			"shell",
			[
				createBashToolDefinition(cwd, {
					...bashOptions,
					shellPath: settings.getShellPath(),
				}),
				createPowerShellToolDefinition(cwd, {
					exposeSessionEnvironment: false,
				}),
			],
		],
	].flatMap(([category, defs]) =>
		defs.map((t) => [t.name, { category, ...t }]),
	),
);
const shells = new Map(),
	running = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
async function request({ id, method, params }) {
	if (method === "cancel") {
		running.get(params.id)?.abort();
		return;
	}
	const ctl = new AbortController();
	running.set(id, ctl);
	try {
		if (method === "tools/list") {
			send({
				id,
				result: [...tools.values()].map(
					({ name, category, description, parameters, outputSchema }) => ({
						name,
						category,
						description,
						parameters,
						outputSchema,
					}),
				),
			});
			return;
		}
		if (method !== "tools/call") throw new Error(`Unknown method: ${method}`);
		let tool = tools.get(params.name);
		if (!tool) throw new Error(`Unknown Pi tool: ${params.name}`);
		if (tool.name === "bash" && params.shell) {
			if (!shells.has(params.shell)) {
				const shellPath =
					params.shell === "zsh"
						? execFileSync(
								process.platform === "win32" ? "where.exe" : "which",
								["zsh"],
								{ encoding: "utf8", windowsHide: true },
							).split(/\r?\n/)[0]
						: undefined;
				shells.set(
					params.shell,
					createBashToolDefinition(cwd, { ...bashOptions, shellPath }),
				);
			}
			tool = shells.get(params.shell);
		}
		const args = tool.prepareArguments
			? tool.prepareArguments(params.args)
			: params.args;
		const result = await tool.execute(
			params.token,
			args,
			ctl.signal,
			params.observe
				? (r) =>
						send({
							method: "update",
							params: { token: params.token, result: r },
						})
				: undefined,
			{ cwd, model: params.model },
		);
		send({
			id,
			result:
				params.structured === false
					? {
							content: result.content,
							details: result.details,
							isError: result.isError,
						}
					: result,
		});
	} catch (error) {
		send({
			id,
			error: {
				message: error instanceof Error ? error.message : String(error),
			},
		});
	} finally {
		running.delete(id);
	}
}
for await (const line of createInterface({ input: process.stdin }))
	void request(JSON.parse(line));
for (const ctl of running.values()) ctl.abort();
