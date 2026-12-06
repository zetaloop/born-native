import { toLlmContent } from "@earendil-works/pi-mcp";
import { type Category, type Choice, record } from "./settings.ts";

export type Json =
	| string
	| number
	| boolean
	| null
	| Json[]
	| { [key: string]: Json };
export type Content =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "audio"; data: string; mimeType: string };
export interface Result {
	content: Content[];
	isError?: boolean;
	structuredContent?: Json;
	details?: unknown;
}
export function inlineResult(result: Result) {
	if (result.content.every((b) => b.type !== "audio"))
		return { ...result, content: result.content };
	return {
		...result,
		content: toLlmContent(result),
		details: {
			...(record(result.details) ? result.details : {}),
			audio: result.content.filter((b) => b.type === "audio"),
		},
	};
}
export type Update = (result: {
	content: Content[];
	details?: unknown;
}) => void;
export type Confirm = (title: string, message: string) => Promise<boolean>;
export interface Notice {
	kind: string;
	content: string | Exclude<Content, { type: "audio" }>[];
	details?: unknown;
}
export type Deliver = (notice: Notice) => void | Promise<void>;
export interface ConversationText {
	role: "user" | "assistant";
	text: string;
}
export interface ToolSpec {
	name: string;
	description: string;
	parameters: object;
	grammar?: string;
	outputSchema?: object;
	promptSnippet?: string;
	promptGuidelines?: readonly string[];
	namespace?: {
		name: string;
		aliases?: readonly string[];
		description?: string;
		instructions?: string;
	};
}
export interface ProgramTool extends ToolSpec {
	exposure?: string;
}
export interface NativeTool extends ToolSpec {
	disconnected?(): boolean;
	category: Category;
	bindings?: "snapshot" | "live";
	describe?(
		tools: readonly ProgramTool[],
		direct: readonly string[],
	): Promise<Record<string, string>>;
	project?(
		args: Record<string, unknown>,
		value: Json,
		signal: AbortSignal,
	): Promise<Result>;
	call(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		context?: {
			display?: "summary" | "rows";
			structured?: boolean;
			programValue?: boolean;
			confirm?: Confirm;
			userText?: () => string | undefined;
			searchHistory?: () => ConversationText[];
			update?: Update;
			program?: Program;
		},
	): Promise<Result>;
}

/** Bindings belong to the consumer's current invocation, including its permission checks. */
export interface Program {
	/** Native file blocks collected by the consumer while the program is running. */
	files?: { type: "file"; uri: string; mime: string; name?: string }[];
	ready?(signal: AbortSignal): Promise<void>;
	notify?(text: string): void | Promise<void>;
	store?: {
		read(): Record<string, unknown> | Promise<Record<string, unknown>>;
		write(changes: unknown): void;
	};
	tools: readonly ProgramTool[];
	call(name: string, args: unknown, signal: AbortSignal): Promise<Result>;
}
export interface Source {
	tools(
		cwd: string,
		choices: readonly Choice[],
		model?: ModelLookup,
	): Promise<NativeTool[]>;
	close?(): Promise<void>;
}

export interface ConsumerModel {
	id: string;
	provider?: string;
	input: readonly string[];
}
export type ModelLookup = () =>
	| ConsumerModel
	| undefined
	| Promise<ConsumerModel | undefined>;
