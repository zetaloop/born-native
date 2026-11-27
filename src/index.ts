import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) =>
	registerSources(pi, (settings) => ({
		codex: codex(settings),
		claude: claude(settings),
	}));

export default bornNative;
