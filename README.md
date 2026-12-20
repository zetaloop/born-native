# Born Native

The tools your model was built to use, in the harness you choose.

## Setup

| Agent                                                               | Install                                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------- |
| [Pi](https://github.com/earendil-works/pi)                          | `pi install npm:@zetaloop/born-native`                   |
| [Oh My Pi](https://github.com/can1357/oh-my-pi)                     | `omp plugin install @zetaloop/born-native`               |
| [OpenCode](https://github.com/anomalyco/opencode)                   | `opencode plugin add @zetaloop/born-native`              |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `dsh plugin --profile desktop add @zetaloop/born-native` |

Install the CLI for each [source](#sources) you select. Born Native uses each CLI's existing login and settings. The `grok` source requires Grok Build 2.x, and `claude` needs permission to load a [session-local mod](https://code.claude.com/docs/en/plugins/mods/overview).

For DeepSeek Harness, use `--profile web` if you run the web app.

In `opencode.json`, list `@zetaloop/born-native` first among external plugins so it can replace built-in tools.

## Configuration

Create `~/.config/born-native/config.json`, or `$XDG_CONFIG_HOME/born-native/config.json` if `XDG_CONFIG_HOME` is set.

Under `pi`, `omp`, `opencode`, or `dsh`, use the exact provider ID from that agent.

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

Use a source name for a whole category, `source/tool` for a single tool, or an array to combine them. Your selection replaces the built-in tools in that category.

Leave a category out or use `"builtin"` to keep the agent's current tools. Use `"builtin/read"` for just its built-in `read` tool, or `[]` to disable the category.

Under a provider, `shell` selects the tool source. The top-level `shell` sets the preferred interpreter (`bash`, `pwsh`, or `zsh`) for imported tools. An explicit choice like `claude/Bash` or the `shell` argument to `exec_command` takes precedence.

If tool names conflict, the agent keeps its original tools for that category. Rename an imported tool with `source/tool:alias`. For example, `"codemode": ["codex", "codex/wait:wait_cell"]` lets Oh My Pi keep `wait` and call Codex's version as `wait_cell`.

## Sources

| Source   | `edit`                                                          | `shell`                                              | `grep`                             | `search`                  | `codemode`     | `browser`                                                                |
| -------- | --------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------- | ------------------------- | -------------- | ------------------------------------------------------------------------ |
| `codex`  | `apply_patch`, `view_image`                                     | `exec_command`, `write_stdin`                        |                                    | `web.run`                 | `exec`, `wait` | `node_repl.js`, `node_repl.js_reset`, `node_repl.js_add_node_module_dir` |
| `claude` | `Read`, `Write`, `Edit`, `NotebookEdit`                         | `Bash`, `PowerShell`, `TaskStop`, `Monitor`          | `Glob`, `Grep`                     | `WebSearch`, `WebFetch`   |                |                                                                          |
| `dsh`    | `read`, `read_image`, `write`, `edit`                           | `bash`, `pwsh`, `job_list`, `job_output`, `job_kill` | `glob`, `grep`                     | `web_search`, `web_fetch` | `run_code`     |                                                                          |
| `grok`   | `Read`, `Write`, `StrReplace`, `EditNotebook`, `Delete`         | `Shell`, `Await`                                     | `Grep`, `Glob`                     | `WebSearch`, `WebFetch`   | `Execute`      |                                                                          |
| `pi`     | `read`, `write`, `edit`                                         | `bash`, `powershell`                                 | `grep`, `find`, `ls`               |                           | `codemode`     |                                                                          |
| `omp`    | `read`, `write`, `edit`, `ast_edit`, `lsp`, `resolve`, `reject` | `bash`, `wait`                                       | `glob`, `grep`, `ast_grep`, `find` | `web_search`              | `eval`         | `eval`                                                                   |

Keep dots in tool names in the configuration (`codex/web.run`). The model sees `web_run`. OpenCode permissions use `born_native_<source>_<tool>` with underscores in place of dots, so `born_native_codex_web_run` still applies if you set an alias.

### Browser

For `"browser": "codex"`, enable the Chrome plugin in the ChatGPT desktop app and install the [ChatGPT browser extension](https://learn.chatgpt.com/docs/chrome-extension) in the profile you use. The Node REPL can run JavaScript even with `"codemode": []`. Its default timeout is 120 seconds.

`"codemode": "omp"` already includes browser controls. To use them alongside another Code Mode, set `"browser": "omp"`. For access to existing tabs, install [OMP Browser Relay](https://github.com/can1357/oh-my-pi/tree/main/packages/browser-relay) and ask the model to use the relay.

### File tools

If the model can't accept PDFs, `claude/Read` needs Poppler's `pdftotext` on `PATH`. For models that accept images, it also uses `pdftoppm` to render the pages.

`omp/ast_edit` only previews changes. Select `"edit": "omp"` to include `resolve` and `reject` as OMP Bash commands or as separate tools when using another shell.

### Code Mode

In Grok `Execute`, `host.read`, `host.write`, `host.list` and `host.run` use Grok's own tools. To call the tools you selected, use `await host.mcp.listTools("tools")` and `await host.mcp.call("tools", name, args)`.

OpenCode's built-in `execute` uses its own tools. External Code Modes use the tools you selected.

In DeepSeek Harness PTC, include `"builtin"` in the `codemode` array to keep `run_code` alongside another Code Mode.

## Building from source

The build requires `protoc`, `tsrs`, and GitHub access. Run `pnpm install` and `pnpm build`, then link the checkout with `pi install .`, `omp plugin link .`, a `file://` URL in `opencode.json`, or `dsh plugin --profile desktop add <checkout-path>`.
