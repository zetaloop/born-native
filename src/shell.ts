import { accessSync, constants } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import spawn from "cross-spawn";
import type { Shell } from "./settings.ts";

/** Git's bin launcher initializes the Windows Bash environment for its child processes. */
export function shellPath(shell: Shell, configuredGitBash?: string) {
	if (process.platform === "win32" && shell === "bash") {
		if (configuredGitBash) {
			accessSync(configuredGitBash, constants.X_OK);
			return configuredGitBash;
		}
		const git = spawn.sync("git", ["var", "GIT_SHELL_PATH"], {
			encoding: "utf8",
			windowsHide: true,
		});
		if (
			!git.error &&
			git.status === 0 &&
			/[/\\]usr[/\\]bin[/\\]sh\.exe$/i.test(git.stdout.trim())
		) {
			const path = resolve(dirname(git.stdout.trim()), "../../bin/bash.exe");
			accessSync(path, constants.X_OK);
			return path;
		}
	}
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const path = join(
			dir,
			process.platform === "win32" ? `${shell}.exe` : shell,
		);
		try {
			accessSync(path, constants.X_OK);
			return path;
		} catch (error) {
			if (
				(error as NodeJS.ErrnoException).code !== "ENOENT" &&
				(error as NodeJS.ErrnoException).code !== "ENOTDIR"
			)
				throw error;
		}
	}
	throw new Error(`${shell} is not on PATH`);
}
