import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { EDIT_MODES } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { serve } from "./worker.mjs";

const categories = new Map(
	Object.entries({
		read: "edit",
		write: "edit",
		edit: "edit",
		ast_edit: "edit",
		glob: "grep",
		grep: "grep",
		ast_grep: "grep",
		find: "grep",
		web_search: "search",
		bash: "shell",
	}),
);
const form = (t) => ({
	parameters: toolWireSchema(t),
	...(t.customFormat?.syntax === "lark" && {
		grammar: t.customFormat.definition,
	}),
});

async function open(sdk, send) {
	const cwd = process.cwd();
	const { session, setToolUIContext } = await sdk.createAgentSession({
		cwd,
		sessionManager: sdk.SessionManager.inMemory(cwd),
		toolNames: [...categories.keys()],
		disableExtensionDiscovery: true,
		enableMCP: false,
		cacheWarming: "off",
	});
	const scope = new AsyncLocalStorage();
	session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
	const unsubscribe = session.subscribe((event) => {
		const m = event.message;
		if (
			event.type === "message_end" &&
			m?.role === "custom" &&
			["async-result", "async-notify", "launch-completion"].includes(
				m.customType,
			)
		)
			send({
				method: "notice",
				params: { kind: m.customType, content: m.content, details: m.details },
			});
	});
	const base = session
		.getAllToolNames()
		.map((n) => session.getToolByName(n)?.session)
		.find((t) => t?.toolRegistry instanceof Map);
	if (!base) throw new Error("OMP did not expose its tool session");
	const sourceModel = base.getActiveModel,
		sourceName = base.getActiveModelString;
	base.getActiveModelString = () => {
		const m = scope.getStore()?.model;
		return m ? (m.provider ? `${m.provider}/${m.id}` : m.id) : sourceName?.();
	};
	base.getActiveModel = () => {
		const current = scope.getStore();
		return current?.model && (current.list || current.name === "read")
			? current.model
			: sourceModel?.();
	};
	const approvals = new Map();
	const runner = session.extensionRunner;
	if (!runner)
		throw new Error("OMP did not provide its tool permission runner");
	const ui = Object.create(runner.getUIContext());
	ui.approve = async (prompt) => {
		const call = scope.getStore();
		if (!call?.confirm) return "deny";
		const id = randomUUID(),
			response = Promise.withResolvers();
		approvals.set(id, response);
		const cancel = () => response.resolve(false);
		call.signal.addEventListener("abort", cancel, { once: true });
		try {
			call.signal.throwIfAborted();
			send({
				method: "approval",
				id,
				params: { token: call.token, text: prompt.full },
			});
			return (await response.promise) ? "once" : "deny";
		} finally {
			approvals.delete(id);
			call.signal.removeEventListener("abort", cancel);
		}
	};
	setToolUIContext(ui, true);
	await initializeExtensions(session, {
		uiContext: ui,
		mode: "rpc",
		reportSendError: (_, e) => console.error(e),
		reportRuntimeError: (e) => console.error(e),
	});
	function native(name) {
		return categories.has(name) && session.hasBuiltInTool(name)
			? session.getToolForEvalBridge(name)
			: undefined;
	}
	return {
		receive(m) {
			if (m.method !== "decision") return false;
			approvals.get(m.id)?.resolve(m.params.approved);
			return true;
		},
		request(method, p, signal) {
			const m = p.model;
			const known = m?.provider
				? session.modelRegistry.find(m.provider, m.id)
				: undefined;
			const model = m && {
				...known,
				...m,
				identity:
					known?.identity ??
					classifyModel(m.provider ?? "", m.id, { lenient: true }),
			};
			return scope.run(
				{ ...p, model, signal, list: method === "tools/list" },
				async () => {
					if (method === "tools/list")
						return session.getEnabledToolNames().flatMap((name) => {
							const t = native(name);
							if (!t) return [];
							return [
								{
									name,
									category: categories.get(name),
									description: t.description,
									...form(t),
									...(!model &&
										name === "edit" && {
											forms: EDIT_MODES.map((mode) =>
												form(new sdk.EditTool(base, mode)),
											),
										}),
									...(t.promptGuidelines && {
										promptGuidelines: t.promptGuidelines,
									}),
								},
							];
						});
					const t = native(p.name);
					if (method !== "tools/call" || !t)
						throw new Error(`Unknown OMP tool: ${p.name}`);
					const args = validateAgentToolArguments(
						t,
						{ type: "toolCall", id: p.token, name: p.name, arguments: p.args },
						"payload",
					);
					const result = await t.execute(
						p.token,
						args,
						signal,
						p.observe
							? (r) =>
									send({
										method: "output",
										params: { token: p.token, result: r },
									})
							: undefined,
						base.getToolContext?.(),
					);
					if (
						p.name === "web_search" &&
						!p.structured &&
						result.details?.response
					) {
						const { response, ...details } = result.details;
						return {
							...result,
							details: {
								...details,
								provider: response.provider,
								sourceCount: response.sources.length,
							},
						};
					}
					const display = result.details?.displayContent;
					if (
						display &&
						result.content.length === 1 &&
						result.content[0].type === "text" &&
						display.text === result.content[0].text
					) {
						const { text: _, ...rows } = display;
						return {
							...result,
							details: { ...result.details, displayContent: rows },
							sharedDisplayText: true,
						};
					}
					return result;
				},
			);
		},
		async close() {
			unsubscribe();
			for (const p of approvals.values()) p.resolve(false);
			await session.dispose();
		},
	};
}

export default async function (api) {
	if (!process.env.BORN_NATIVE_PIPE) return;
	try {
		await serve((send) => open(api.pi, send));
		process.exit(0);
	} catch (error) {
		console.error(error);
		process.exit(1);
	}
}
