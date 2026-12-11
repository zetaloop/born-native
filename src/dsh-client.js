window.__ModuleLoader__.load({
  id: "@zetaloop/born-native",
  factory(require) {
    const { createElement: h, Fragment, useMemo } = require("react");
    const ui = require("@deepseek-ai/dsh-client-ui-primitives");
    const groups = {
      bash: [
        "exec_command",
        "write_stdin",
        "Bash",
        "PowerShell",
        "TaskStop",
        "Shell",
        "Await",
        "wait",
      ],
      read: ["Read", "view_image"],
      edit: ["Edit", "Write", "NotebookEdit", "StrReplace", "EditNotebook", "Delete", "lsp"],
      search: ["Glob", "Grep", "WebFetch", "WebSearch", "web_run"],
    };
    const icons = {
      bash: ui.IconApiOutlineRegular,
      read: ui.IconBrowseOutlineRegular,
      edit: ui.IconEditOutlineRegular,
      search: ui.IconSearchOutlineRegular,
    };
    function labels(t, kind) {
      return {
        copy: t("copy"),
        copied: t("copied"),
        collapse: t("collapse"),
        collapseAria: t(`${kind}.collapseAria`),
        expand: (n) => t(`${kind}.expandRest`, { count: n, n }),
        expandAria: (n) => t(`${kind}.expandAria`, { count: n, n }),
        codeLabel: t("codeBlock.title"),
        wrapLabel: t("codeBlock.wrap"),
        unwrapLabel: t("codeBlock.unwrap"),
      };
    }
    function Row({
      toolName,
      block,
      phase,
      useDisclosure,
      t,
      loadImage,
      renderFactorySlot,
      inspect,
      openFile,
      home,
      group,
    }) {
      const { expanded, toggle } = useDisclosure();
      const view = block.meta?.bornNative;
      const raw = phase === "result" ? block.call?.argsRaw : block.argsRaw;
      const args = block.args;
      const target =
        view?.summary ??
        (args.text("cmd") ||
          args.text("command") ||
          args.text("task_id") ||
          args.text("file_path") ||
          args.text("notebook_path") ||
          args.text("target_notebook") ||
          args.text("path") ||
          args.text("query") ||
          args.text("pattern") ||
          args.text("glob_pattern") ||
          args.text("url") ||
          args.text("description") ||
          "");
      const output =
        phase === "result"
          ? block.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n")
          : "";
      const error = block.isError;
      const exit = view?.terminal?.exitCode;
      const diffs = useMemo(() => {
        if (view && Object.hasOwn(view, "oldText")) {
          const newText =
            (view.title ?? toolName) === "Write"
              ? (args.text("content") ?? args.text("contents"))
              : args.text("edit_mode") === "delete"
                ? ""
                : args.text("new_source");
          if (newText !== undefined)
            return [{ path: view.filePath, oldText: view.oldText, newText }];
        }
        return block.meta?.diffs;
      }, [view, args, toolName, block.meta]);
      const totals = useMemo(() => (diffs?.length ? ui.diffTotals(diffs) : undefined), [diffs]);
      const note =
        exit !== undefined && exit !== 0
          ? t("terminal.exitCode", { code: exit })
          : error
            ? output.split("\n", 1)[0]
            : [view?.summarySuffix, totals && `+${totals.added} −${totals.removed}`]
                .filter(Boolean)
                .join("  ");
      const summary = h(
        "span",
        {
          style: {
            marginInlineStart: 8,
            color: error ? "var(--dsw-alias-state-error-primary)" : undefined,
          },
        },
        [target, note].filter(Boolean).join("  "),
      );
      let body;
      if (expanded) {
        const codeLabels = {
          copyLabel: t("copy"),
          copiedLabel: t("copied"),
          toolbarLabels: {
            codeLabel: t("codeBlock.title"),
            wrapLabel: t("codeBlock.wrap"),
            unwrapLabel: t("codeBlock.unwrap"),
          },
        };
        if (view?.terminal) {
          const prefix = view.outputPrefix;
          const body =
            prefix && output.startsWith(prefix)
              ? output.slice(prefix.length)
              : prefix && output.startsWith(`Error: ${prefix}`)
                ? output.slice(prefix.length + 7)
                : output;
          const l = {
            ...labels(t, "terminal"),
            commandLine: (n) => t("terminal.commandLine", { n }),
            signal: (signal) => t("terminal.signal", { signal }),
            exitCode: (code) => t("terminal.exitCode", { code }),
            noExitCode: t("terminal.noExitCode"),
            running: t("terminal.running"),
            failed: t("terminal.failed"),
            done: t("terminal.done"),
            noOutput: t("terminal.noOutput"),
          };
          const terminal = h(ui.TerminalBlock, {
            ...view.terminal,
            home,
            output: body,
            labels: l,
          });
          return row(terminal);
        }
        const images =
          phase === "result"
            ? block.content
                .filter((b) => b.type === "image")
                .map((b) => ({ attachment: b.attachment }))
            : [];
        if (images.length)
          body = renderFactorySlot("conversation.images.content", {
            images,
            loadImage,
            align: "start",
          });
        else if (!error && diffs?.length)
          body = h(ui.DiffBlock, {
            diffs,
            labels: labels(t, "diff"),
          });
        else if (view?.read && !error) {
          const lines = output.split(/\r?\n/).map((l) => /^(\d+)\t(.*)$/.exec(l));
          if (lines.every(Boolean))
            body = h(ui.ReadBlock, {
              label: view.filePath,
              lines: lines.map((m) => ({ number: Number(m[1]), text: m[2] })),
              totalLines: view.read.totalLines,
              labels: {
                ...labels(t, "read"),
                window: (shown, total) => t("read.window", { shown, total }),
              },
            });
        }
        if (
          !body &&
          output &&
          (toolName === "web_run" || toolName === "WebSearch" || toolName === "WebFetch") &&
          !error
        )
          body = h(ui.MarkdownText, {
            text: output,
            labels: { code: codeLabels, footnotes: t("markdown.footnotes") },
          });
        if (!body && (output || raw))
          body = h(ui.CodeBlock, { code: output || raw, ...codeLabels });
        if (images.length && output)
          body = h(Fragment, null, body, h(ui.CodeBlock, { code: output, ...codeLabels }));
      }
      return row(body);
      function row(content) {
        return h(
          ui.DisclosureRow,
          {
            icon: h(icons[group], { size: 14 }),
            title: view?.title ?? toolName,
            running: phase !== "result",
            open: expanded,
            expandable: phase !== "preparing",
            onToggle: toggle,
            expandOnRowClick: true,
            keepContentWhenOpen: true,
            collapsedContent: summary,
          },
          content,
          expanded &&
            view?.filePath &&
            h(
              "button",
              {
                type: "button",
                onClick: () => openFile(view.filePath, { line: view.read?.offset }),
              },
              view.filePath,
            ),
          expanded &&
            inspect &&
            h("button", { type: "button", onClick: inspect }, t("row.inspect")),
        );
      }
    }
    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("tool.call.toolview", function* () {
          for (const [group, names] of Object.entries(groups))
            for (const key of names)
              yield ctx.slots.register(
                {
                  name: "tool.call.toolview",
                  key,
                  priority: 1,
                  locale: "conversation",
                },
                (props) => h(Row, { ...props, group }),
              );
        });
      },
    };
  },
});
