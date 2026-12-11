import type { SelectedTool } from "./catalog.ts";

const reads = new Set([
  "read",
  "Read",
  "read_image",
  "view_image",
  "job_list",
  "job_output",
  "Await",
]);
const lspReads = new Set([
  "diagnostics",
  "definition",
  "type_definition",
  "implementation",
  "references",
  "hover",
  "symbols",
  "status",
  "capabilities",
]);

export function approval(tool: SelectedTool, args: Record<string, unknown>) {
  if (tool.nativeName === "lsp")
    return lspReads.has(String(args.action).toLowerCase()) ? "read" : "write";
  if (tool.category === "grep" || tool.category === "search" || reads.has(tool.nativeName))
    return "read";
  return tool.category === "edit" ? "write" : "exec";
}
