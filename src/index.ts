import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) => registerSources(pi, () => ({}));

export default bornNative;
