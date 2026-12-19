# Born Native

The tools your model was built to use, in the harness you choose.

## Setup

| Agent                                                               | Install                                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------- |
| [Pi](https://github.com/earendil-works/pi)                          | `pi install npm:@zetaloop/born-native`                   |
| [Oh My Pi](https://github.com/can1357/oh-my-pi)                     | `omp plugin install @zetaloop/born-native`               |
| [OpenCode](https://github.com/anomalyco/opencode)                   | `opencode plugin add @zetaloop/born-native`              |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `dsh plugin --profile desktop add @zetaloop/born-native` |

Install the CLI for each source you select (`codex`, `claude`, `dsh`, `grok`, `pi`, or `omp`). Each CLI uses its own login and settings. The `grok` source requires Grok Build 2.x.

For DeepSeek Harness, use `--profile web` if you run the web app.

In OpenCode, list `@zetaloop/born-native` first among external plugins in `opencode.json` so it can identify built-in tools before other plugins modify them.

## Configuration

Create `~/.config/born-native/config.json`, or `$XDG_CONFIG_HOME/born-native/config.json` if `XDG_CONFIG_HOME` is set.

Each agent (`pi`, `omp`, `opencode`, or `dsh`) has its own section. Use the provider IDs from that agent, since different agents may use different IDs for the same provider.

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

Use a source name for a whole category, `source/tool` for a single tool, or an array to combine them.

Leave a category out or use `"builtin"` to keep the agent's current tools. Use `"builtin/read"` to select just its built-in `read` tool, or `[]` to disable the entire category.

Rename a tool with `source/tool:alias`. For example, Oh My Pi already has a `wait` tool, so you can use `"codemode": ["codex", "codex/wait:wait_cell"]` to keep both. If names conflict, the agent keeps its original tools for that category.

## Sources

| Source   | `edit`                                                          | `shell`                                              | `grep`                             | `search`                  | `codemode`     | `browser`                                                                |
| -------- | --------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------- | ------------------------- | -------------- | ------------------------------------------------------------------------ |
| `codex`  | `apply_patch`, `view_image`                                     | `exec_command`, `write_stdin`                        |                                    | `web.run`                 | `exec`, `wait` | `node_repl.js`, `node_repl.js_reset`, `node_repl.js_add_node_module_dir` |
| `claude` | `Read`, `Write`, `Edit`, `NotebookEdit`                         | `Bash`, `PowerShell`, `TaskStop`, `Monitor`          | `Glob`, `Grep`                     | `WebSearch`, `WebFetch`   |                |                                                                          |
| `dsh`    | `read`, `read_image`, `write`, `edit`                           | `bash`, `pwsh`, `job_list`, `job_output`, `job_kill` | `glob`, `grep`                     | `web_search`, `web_fetch` | `run_code`     |                                                                          |
| `grok`   | `Read`, `Write`, `StrReplace`, `EditNotebook`, `Delete`         | `Shell`, `Await`                                     | `Grep`, `Glob`                     | `WebSearch`, `WebFetch`   | `Execute`      |                                                                          |
| `pi`     | `read`, `write`, `edit`                                         | `bash`, `powershell`                                 | `grep`, `find`, `ls`               |                           | `codemode`     |                                                                          |
| `omp`    | `read`, `write`, `edit`, `ast_edit`, `lsp`, `resolve`, `reject` | `bash`, `wait`                                       | `glob`, `grep`, `ast_grep`, `find` | `web_search`              | `eval`         | `eval`                                                                   |

Set `shell` at the top level to choose a preferred shell (`bash`, `pwsh`, or `zsh`). Otherwise, each source uses its own default. Selecting a specific shell tool or passing the `shell` argument to Codex overrides this preference.

The shells available in DeepSeek Harness depend on the profile. Claude Code's `Bash` tool on Windows requires Git Bash.

The Claude Code source requires permission to load a [session-local mod](https://code.claude.com/docs/en/plugins/mods/overview). For `claude/Read`, models that accept PDF attachments receive the original document. Other models receive extracted text and, when supported, page images. This conversion uses Poppler's `pdftotext` and `pdftoppm` on `PATH`.

Use `codex/web.run` in your configuration. The model sees `web_run` because Born Native replaces dots in tool names with underscores.

Set `"browser": "codex"` to work with open tabs in your usual browser. [Set up the ChatGPT browser extension](https://learn.chatgpt.com/docs/chrome-extension) in the profile you use. The Node REPL works independently of `codemode` and can also run general JavaScript. Its default timeout is 120 seconds.

Oh My Pi provides browser controls through `eval`. Use `"browser": "omp"` to add `eval` alongside another Code Mode, or just `"codemode": "omp"` to get both. To work with existing tabs, install the [OMP browser extension](https://github.com/can1357/oh-my-pi/tree/main/packages/browser-relay) and ask the model to use the relay.

`omp/ast_edit` previews a change. With `edit: "omp"`, `resolve` applies the proposal and `reject` discards it, through OMP's Bash commands or as separate tools with another shell.

In Grok `Execute`, `host.read`, `host.write`, `host.list` and `host.run` use Grok's own tools. Use `await host.mcp.listTools("tools")` to discover the calling session's tools and `await host.mcp.call("tools", name, args)` to call one.

With DeepSeek Harness PTC, the model calls your selected tools from inside a program. To keep `run_code` alongside another Code Mode, include `"builtin"` in the `codemode` array.

In OpenCode permission rules, use `born_native_<source>_<tool>` with dots replaced by underscores, such as `born_native_codex_web_run`. OpenCode's built-in `execute` uses its own tools. External Code Modes use the tools you selected.

## Building from source

The build requires `protoc`, `tsrs`, and GitHub access. Run `pnpm install` and `pnpm build`, then link the checkout with `pi install .`, `omp plugin link .`, a `file://` URL in `opencode.json`, or `dsh plugin --profile desktop add <checkout-path>`.
