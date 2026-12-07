import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const categories = ["edit", "shell", "grep", "search", "codemode"] as const;
export type Category = (typeof categories)[number];
export type Shell = "bash" | "pwsh" | "zsh";
export function isShell(value: unknown): value is Shell {
  return value === "bash" || value === "pwsh" || value === "zsh";
}
export interface Choice {
  category: Category;
  source: string;
  name?: string;
  alias?: string;
}
export function shellSelection(
  choices: readonly Choice[],
  preference: Shell | undefined,
  names: Record<Shell, string> = { bash: "bash", zsh: "zsh", pwsh: "pwsh" },
  defaultName?: string,
) {
  const shellChoices = choices.filter((c) => c.category === "shell");
  const whole = shellChoices.some((c) => !c.name);
  const interpreters = Object.values(names);
  const explicit = shellChoices.some((c) => c.name !== undefined && interpreters.includes(c.name));
  const preferred = whole && !explicit ? (preference ? names[preference] : defaultName) : undefined;
  const requested = new Map<string, Shell | undefined>();
  if (preferred) requested.set(preferred, preference);
  for (const { name } of shellChoices) {
    if (name)
      requested.set(
        name,
        (Object.keys(names) as Shell[]).find((s) => names[s] === name),
      );
  }
  return {
    requested,
    select<T extends { name: string; category: Category }>(available: T[]) {
      if (
        preferred &&
        !available.some(
          (t) => t.category === "shell" && requested.has(t.name) && interpreters.includes(t.name),
        )
      )
        throw new Error(`No ${preference ?? preferred} shell in the source tool catalog`);
      return available.filter(
        (t) =>
          t.category !== "shell" ||
          requested.has(t.name) ||
          (whole && (!interpreters.includes(t.name) || (!preferred && !explicit))),
      );
    },
  };
}
export interface Settings {
  shell?: Shell;
  providers?: Record<string, unknown>;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readSettings(
  host: string,
  directory = process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
): Promise<Settings> {
  const path = join(directory, "born-native", "config.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!record(value)) throw new Error(`Expected an object in ${path}`);
  const { shell } = value;
  const providers = value[host];
  if (shell !== undefined && !isShell(shell)) throw new Error(`Unknown shell in ${path}: ${shell}`);
  if (providers !== undefined && !record(providers))
    throw new Error(`Expected a provider table for ${host} in ${path}`);
  return { ...(shell && { shell }), ...(providers && { providers }) };
}

export function selections(
  settings: Settings,
  provider: string | undefined,
): Map<Category, Choice[]> {
  const result = new Map<Category, Choice[]>();
  if (!provider || !settings.providers || !Object.hasOwn(settings.providers, provider))
    return result;
  const entry = settings.providers[provider];
  if (!record(entry)) throw new Error(`Expected tool selections for ${provider}`);
  for (const [key, value] of Object.entries(entry)) {
    const category = categories.find((c) => c === key);
    if (!category) throw new Error(`Unknown tool category: ${key}`);
    result.set(
      category,
      (Array.isArray(value) ? value : [value]).map((item: unknown) => {
        if (typeof item !== "string")
          throw new Error(`Expected a source or source/tool for ${key}`);
        const [, source, name, alias] = /^([^/:]+)(?:\/([^/:]+)(?::([^/:]+))?)?$/u.exec(item) ?? [];
        if (!source || (source === "builtin" && alias))
          throw new Error(`Invalid ${key} selection: ${item}`);
        return {
          category,
          source,
          ...(name && { name }),
          ...(alias && { alias }),
        };
      }),
    );
  }
  return result;
}
