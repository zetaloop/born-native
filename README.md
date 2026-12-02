# Born Native

The tools your model was built to use, in the harness you choose.

## Installation

From this checkout, run `pnpm install`, then `pi install .` for Pi or `omp plugin link .` for Oh My Pi. Install the CLI for each source you select (`codex`, `claude`, `dsh` or `omp`). Each source uses its own local configuration and credentials.

For OpenCode, add the checkout's file URL to `plugins` in `opencode.json`. List Born Native before other external plugins to let it identify built-in tools for replacement. Tools changed by another plugin keep their definitions.

For DeepSeek Harness or Codex Code Mode, run `pnpm build` when using a source checkout. This requires `protoc` and access to GitHub. Install into DeepSeek Harness with `dsh plugin --profile web add <absolute-checkout-path>` using the profile you run.

Create `~/.config/born-native/config.json`, or `$XDG_CONFIG_HOME/born-native/config.json` when `XDG_CONFIG_HOME` is set. Use the `pi`, `omp`, `opencode` or `dsh` section for the corresponding host.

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

Each host uses its own model provider IDs. Select a source for a whole category, `source/tool` for a single tool, or an array to combine them. Omitted categories and `builtin` use the host’s existing tools and settings. An empty array disables the category, including its built-in tools.

Use `source/tool:alias` to register an imported tool under a different name, for example `claude/Read:read_file`. An alias also applies when the same selection includes the whole source. Name conflicts leave that category’s original tools in place.

## Sources

| Source   | `edit`                                  | `shell`                                              | `grep`                             | `search`                  |
| -------- | --------------------------------------- | ---------------------------------------------------- | ---------------------------------- | ------------------------- |
| `codex`  | `apply_patch`, `view_image`             | `exec_command`, `write_stdin`                        |                                    | `web.run`                 |
| `claude` | `Read`, `Write`, `Edit`, `NotebookEdit` | `Bash`, `PowerShell`                                 | `Glob`, `Grep`                     | `WebSearch`, `WebFetch`   |
| `dsh`    | `read`, `read_image`, `write`, `edit`   | `bash`, `pwsh`, `job_list`, `job_output`, `job_kill` | `glob`, `grep`                     | `web_search`, `web_fetch` |
| `pi`     | `read`, `write`, `edit`                 | `bash`, `powershell`                                 | `grep`, `find`, `ls`               |                           |
| `omp`    | `read`, `write`, `edit`, `ast_edit`     | `bash`                                               | `glob`, `grep`, `ast_grep`, `find` | `web_search`              |

The top-level `shell` asks the source for `bash`, `pwsh` or `zsh`. Each source chooses the executable. Omit `shell` to use its default. An explicit shell tool or a Codex `shell` argument takes precedence. DSH offers the shells registered by its profile. Claude Code’s `Bash` tool on Windows requires Git Bash.

Select `codex/web.run` for Codex standalone web search. It is exposed as `web_run`. Searches use the Codex provider and its web search settings; page references can be opened in later calls within the same session.

`dsh/read_image` is available to models with image input.

An explicit `pi` selection uses the Pi SDK and its file and shell settings in every host. `builtin` uses the tools already present in the current host.

OMP applies its editing settings, including `edit.modelVariants`, to the model making the call. Its read output uses the line anchors expected by the selected edit format. Optional tools such as `ast_grep` and `find` follow OMP’s settings and available services.

OMP’s `bash` uses its persistent embedded shell. Background commands deliver their output to the calling session and can start a new turn there. DeepSeek Harness respects its `completionDelivery` setting.

For `codemode`, `pi` provides the JavaScript `codemode` tool and `dsh` provides the TypeScript `run_code` tool using its configured runtime. Programs call the tools admitted by the consumer. Pi’s `only` mode exposes ordinary tools inside programs; its default mode also exposes them directly.

`codex` provides `exec` and `wait`. A program that yields a cell ID continues with its original tool bindings; `wait` collects new output or terminates the cell. In OMP, use `"codemode": ["codex", "codex/wait:wait_cell"]` to keep its existing `wait` for background jobs.

In DeepSeek Harness, selections apply to the agent’s direct tools or its PTC bindings, according to the active preset. In a PTC preset, selecting another Code Mode replaces `run_code`; ordinary tools remain available only inside programs. Source processes inherit the same filtered environment as DSH stdio tools. A selected `dsh` source also receives the agent’s sandbox mode.

OpenCode’s built-in `execute` keeps its native catalog. A selected Code Mode uses the current request’s tool snapshot and applies the configured sources to its program bindings. Imported tools run in the session’s location directory and use permission actions named `born_native_<source>_<tool>`.
