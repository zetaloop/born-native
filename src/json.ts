export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
