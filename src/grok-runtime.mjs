import { readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

export function hookBundle(bundle, transform) {
  const entry = pathToFileURL(realpathSync(bundle)).href;
  const hook = registerHooks({
    load(url, context, next) {
      if (url !== entry) return next(url, context);
      hook.deregister();
      const source = readFileSync(new URL(url), "utf8");
      const start = source.lastIndexOf("void runGrokAgentHostProcess(process.argv.slice(2)");
      if (start < 0) throw new Error("Unrecognized Grok agent-host entry point");
      return {
        format: "commonjs",
        shortCircuit: true,
        source: transform(source.slice(0, start), source.slice(start)),
      };
    },
  });
}
