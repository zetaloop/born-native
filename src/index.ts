import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { createSources } from "./catalog.ts";
import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) =>
  registerSources(pi, (settings, deliver, shellEnv) =>
    createSources(settings, {
      deliver,
      shellEnv,
    }),
  );

export default bornNative;
