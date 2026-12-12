# Born Native

The tools your model was built to use, in the harness you choose.

## Setup

Install Born Native in your agent:

| Agent                                                               | Install                                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------- |
| [Pi](https://github.com/earendil-works/pi)                          | `pi install npm:@zetaloop/born-native`                   |
| [Oh My Pi](https://github.com/can1357/oh-my-pi)                     | `omp plugin install @zetaloop/born-native`               |
| [OpenCode](https://github.com/anomalyco/opencode)                   | `opencode plugin add @zetaloop/born-native`              |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `dsh plugin --profile desktop add @zetaloop/born-native` |

Install the CLI for each source you select: `codex`, `claude`, `dsh`, `grok` (Grok Build 2.x), `pi`, or `omp`. Each source uses its own local login and settings.

For DeepSeek Harness, pass the profile you run to `--profile`, such as `desktop` or `web`. In OpenCode, list `@zetaloop/born-native` before other external plugins in `opencode.json` so it sees unmodified built-in tools.

From a source checkout, run `pnpm install` and `pnpm build`; building requires `protoc` and GitHub access. Then link the checkout with `pi install .`, `omp plugin link .`, a `file://` URL in `opencode.json`, or `dsh plugin --profile desktop add <checkout-path>`.

## Configuration

Create `~/.config/born-native/config.json`, or `$XDG_CONFIG_HOME/born-native/config.json` when `XDG_CONFIG_HOME` is set. Configure tool selections per model provider ID under `pi`, `omp`, `opencode`, or `dsh`:

```json
{
  "shell": "zsh",
  "pi": {
    "openai": {
      "edit": ["codex", "builtin/read"],
      "shell": "codex",
      "search": ["claude/WebSearch", "dsh/web_search"]
    }
  }
}
```

Select a source name for a whole category, `source/tool` for a single tool, or an array to combine them. Omitted categories, `"builtin"`, and `"builtin/tool"` keep the host's own tools. An empty array `[]` disables the category.

Use `source/tool:alias` to rename an imported tool, either standalone or alongside a whole-source entry such as `["codex", "codex/wait:wait_cell"]`. Name conflicts leave that category's original tools in place.

## Sources

| Source   | `edit`                                                          | `shell`                                              | `grep`                             | `search`                  | `codemode`     |
| -------- | --------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------- | ------------------------- | -------------- |
| `codex`  | `apply_patch`, `view_image`                                     | `exec_command`, `write_stdin`                        |                                    | `web.run`                 | `exec`, `wait` |
| `claude` | `Read`, `Write`, `Edit`, `NotebookEdit`                         | `Bash`, `PowerShell`, `TaskStop`, `Monitor`          | `Glob`, `Grep`                     | `WebSearch`, `WebFetch`   |                |
| `dsh`    | `read`, `read_image`, `write`, `edit`                           | `bash`, `pwsh`, `job_list`, `job_output`, `job_kill` | `glob`, `grep`                     | `web_search`, `web_fetch` | `run_code`     |
| `grok`   | `Read`, `Write`, `StrReplace`, `EditNotebook`, `Delete`         | `Shell`, `Await`                                     | `Grep`, `Glob`                     | `WebSearch`, `WebFetch`   | `Execute`      |
| `pi`     | `read`, `write`, `edit`                                         | `bash`, `powershell`                                 | `grep`, `find`, `ls`               |                           | `codemode`     |
| `omp`    | `read`, `write`, `edit`, `ast_edit`, `lsp`, `resolve`, `reject` | `bash`, `wait`                                       | `glob`, `grep`, `ast_grep`, `find` | `web_search`              | `eval`         |

The top-level `shell` setting requests `bash`, `pwsh`, or `zsh` when selecting a whole `shell` source. Omitting `shell` uses the source's default, and an explicit shell tool or Codex `shell` argument takes precedence. DeepSeek Harness offers the shells registered by its profile, and Claude Code's `Bash` tool on Windows requires Git Bash.

The Claude Code source requires permission to load a [session-local mod](https://code.claude.com/docs/en/plugins/mods/overview). For `claude/Read`, models that accept PDF attachments receive the original document. Other models receive extracted text and, when supported, page images. This conversion uses Poppler's `pdftotext` and `pdftoppm` on `PATH`.

Dots in tool names become underscores when registered, so `codex/web.run` is exposed as `web_run`.

In Oh My Pi, built-in `shell` already defines `wait`; use `"codemode": ["codex", "codex/wait:wait_cell"]` when pairing Codex Code Mode with OMP's own `shell` tools.

`omp/ast_edit` previews a change. With `edit: "omp"`, `resolve` applies the proposal and `reject` discards it, through OMP's Bash commands or as separate tools with another shell.

In Grok `Execute`, `host.read`, `host.write`, `host.list` and `host.run` use Grok's own tools. Use `await host.mcp.listTools("tools")` to discover the calling session's tools and `await host.mcp.call("tools", name, args)` to call one.

In DeepSeek Harness PTC presets, ordinary tool selections apply to the program's tool bindings, and selecting `codemode` replaces `run_code`.

In OpenCode, permission rules address imported tools as `born_native_<source>_<tool>` with dots replaced by underscores, such as `born_native_codex_web_run`. Built-in `execute` uses OpenCode's own tools; external Code Modes use your configured tools.
