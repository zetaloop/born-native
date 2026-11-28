import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createSources } from "./catalog.ts";
import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) =>
	registerSources(pi, (settings) =>
		createSources(
			settings,
			process.env.DSH_PERMISSION_MODE ?? "danger-full-access",
		),
	);

export default bornNative;
