import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { dsh } from "./dsh.ts";
import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) =>
	registerSources(pi, (settings) => ({
		codex: codex(settings),
		claude: claude(settings),
		dsh: dsh(settings, process.env.DSH_PERMISSION_MODE ?? "danger-full-access"),
	}));

export default bornNative;
