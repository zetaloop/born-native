import { record } from "./json.ts";

const key = "born-native/tool";

export interface ToolOrigin {
  source: string;
  nativeName: string;
  category: string;
}

export function toolOrigin(details: unknown): ToolOrigin | undefined {
  const origin = record(details) && details[key];
  if (!record(origin)) return;
  const { source, nativeName, category } = origin;
  if (typeof source === "string" && typeof nativeName === "string" && typeof category === "string")
    return { source, nativeName, category };
}

export function withOrigin({ source, nativeName, category }: ToolOrigin, details: unknown) {
  return {
    ...(record(details) ? details : details === undefined ? {} : { details }),
    [key]: { source, nativeName, category },
  };
}
