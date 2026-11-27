import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { codex } from "./codex.ts";
import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) =>
	registerSources(pi, (settings) => ({ codex: codex(settings) }));

export default bornNative;
