import { toLlmContent } from "@earendil-works/pi-mcp";

import { type Json, record } from "./json.ts";
import type { Category, Choice } from "./settings.ts";

export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "file"; uri: string; mimeType: string; name?: string };
export interface Result {
  content: Content[];
  isError?: boolean;
  structuredContent?: Json;
  details?: unknown;
}
/** OMP's native eval bridge reads structured tool values from result.details. */
export function ompResult(result: Result) {
  if (result.structuredContent === undefined) return result;
  const details = record(result.details)
    ? result.details
    : result.details === undefined
      ? {}
      : { details: result.details };
  return {
    ...result,
    details: { ...details, structuredContent: result.structuredContent },
  };
}
export function mcpContent(content: Content[]) {
  return content.map((b) => {
    if (b.type !== "file") return b;
    const prefix = `data:${b.mimeType};base64,`;
    if (b.uri.startsWith(prefix))
      return {
        type: "resource" as const,
        resource: {
          uri: b.name ?? b.mimeType,
          mimeType: b.mimeType,
          blob: b.uri.slice(prefix.length),
        },
      };
    return {
      type: "resource_link" as const,
      uri: b.uri,
      name: b.name ?? b.uri,
      mimeType: b.mimeType,
    };
  });
}
export function inlineFiles(result: Result) {
  if (result.content.every((b) => b.type !== "file")) return { ...result, content: result.content };
  const files = result.content.filter((b) => b.type === "file");
  return {
    ...result,
    content: result.content.map((b) =>
      b.type === "file"
        ? {
            type: "text" as const,
            text: `[File: ${b.name ?? b.mimeType} (${b.mimeType})]`,
          }
        : b,
    ),
    details: { ...(record(result.details) ? result.details : {}), files },
  };
}
export function inlineResult(result: Result) {
  if (result.content.every((b) => b.type === "text" || b.type === "image"))
    return { ...result, content: result.content };
  const { content, details } = inlineFiles(result);
  const audio = content.filter((b) => b.type === "audio");
  return {
    ...result,
    content: toLlmContent({ content }),
    details: audio.length ? { ...(record(details) ? details : {}), audio } : details,
  };
}
export type Update = (result: { content: Content[]; details?: unknown }) => void;
export type ShellEnv = Record<string, string>;
export type Confirm = (title: string, message: string) => Promise<boolean>;
export interface Notice {
  kind: string;
  content: string | Exclude<Content, { type: "audio" | "file" }>[];
  details?: unknown;
}
export type Deliver = (notice: Notice) => boolean | Promise<boolean>;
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
  also?: Category[];
  bindings?: "snapshot";
  describe?(
    tools: readonly ProgramTool[],
    direct: readonly string[],
  ): Promise<Record<string, string>>;
  project?(args: Record<string, unknown>, value: Json, signal: AbortSignal): Promise<Result>;
  call(
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: {
      model?: ModelLookup;
      media?: { sessionId: string; artifactsDir: string | null; supportsVideoRead: boolean };
      shellEnv?: ShellEnv;
      display?: "summary" | "rows";
      structured?: boolean;
      programValue?: boolean;
      stage?(
        finish: (decision: { action: "apply" | "discard"; reason: string }) => Promise<Result>,
      ): void;
      confirm?: Confirm;
      approved?: boolean;
      permissionMode?: string;
      userText?: () => string | undefined;
      searchHistory?: () => ConversationText[];
      update?: Update;
      program?: Program;
    },
  ): Promise<Result>;
}

/** Bindings belong to the consumer's current invocation, including its permission checks. */
export interface Program {
  sessionId?: string;
  ready?(signal: AbortSignal): Promise<void>;
  notify?(text: string, hidden?: boolean): void | Promise<void>;
  store?: {
    read(): Record<string, unknown> | Promise<Record<string, unknown>>;
    write(changes: unknown): void;
  };
  tools: readonly ProgramTool[];
  call(name: string, args: unknown, signal: AbortSignal): Promise<Result>;
}
export interface Source {
  endTurn?(): Promise<void>;
  channel?(category: Category): string;
  shells?(choices: readonly Choice[]): ReturnType<typeof import("./settings.ts").shellSelection>;
  tools(
    cwd: string,
    choices: readonly Choice[],
    model?: ModelLookup,
    shellEnv?: ShellEnv,
  ): Promise<NativeTool[]>;
  close(): Promise<void>;
}

export interface ConsumerModel {
  id: string;
  provider?: string;
  input: readonly string[];
}
export type ModelLookup = () => ConsumerModel | undefined | Promise<ConsumerModel | undefined>;
