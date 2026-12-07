import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { createSources } from "./catalog.ts";
import { registerSources } from "./pi.ts";

const bornNative: ExtensionFactory = (pi) =>
  registerSources(pi, (settings, deliver) =>
    createSources(settings, {
      permissionMode: process.env.DSH_PERMISSION_MODE ?? "danger-full-access",
      deliver,
    }),
  );

export default bornNative;
