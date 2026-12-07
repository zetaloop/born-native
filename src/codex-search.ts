import * as http from "node:http";
import * as https from "node:https";
import { text } from "node:stream/consumers";

import { record } from "./settings.ts";
import type { Stdio } from "./stdio.ts";

export async function searchRoute(
  rpc: Stdio,
  cwd: string,
  localUrl: string,
  env: NodeJS.ProcessEnv,
) {
  const configResult = await rpc.request("config/read", { cwd });
  if (!record(configResult) || !record(configResult.config))
    throw new Error("Missing Codex configuration");
  const config = configResult.config;
  const provider = typeof config.model_provider === "string" ? config.model_provider : "openai";
  const source = record(config.model_providers) ? config.model_providers[provider] : undefined;
  const base = provider === "openai" ? config.openai_base_url : record(source) && source.base_url;
  const localProvider = provider === "openai" ? "born_native" : provider;
  const threadConfig =
    provider === "openai"
      ? {
          "model_providers.born_native": {
            name: "Born Native",
            wire_api: "responses",
            base_url: localUrl,
            requires_openai_auth: true,
            supports_standalone_web_search: true,
          },
        }
      : {
          [`model_providers.${provider}.base_url`]: localUrl,
          [`model_providers.${provider}.supports_websockets`]: false,
        };
  const options = { keepAlive: true, proxyEnv: env };
  const agents = {
    http: new http.Agent(options),
    https: new https.Agent(options),
  };
  return {
    model: typeof config.model === "string" ? config.model : undefined,
    provider: localProvider,
    threadConfig,
    close() {
      agents.http.destroy();
      agents.https.destroy();
    },
    async forward(
      path: string,
      body: object,
      incoming: http.IncomingHttpHeaders,
      signal: AbortSignal,
    ) {
      const headers = { ...incoming };
      for (const key of ["host", "connection", "content-length", "accept-encoding"])
        delete headers[key];
      let url = typeof base === "string" ? new URL(base) : undefined;
      if (provider === "openai") {
        const account = await rpc.request("account/read", {});
        if (!record(account)) throw new Error("Missing Codex account response");
        const chatgpt = record(account.account) && account.account.type !== "apiKey";
        url ??= new URL(
          chatgpt ? "https://chatgpt.com/backend-api/codex" : "https://api.openai.com/v1",
        );
        const route = account.workspaceRouting;
        if (
          chatgpt &&
          record(route) &&
          url.pathname.replace(/\/$/, "").endsWith("/backend-api/codex")
        ) {
          if (route.chatgptAccountId !== headers["chatgpt-account-id"])
            throw new Error("Codex search account changed during routing");
          const origin = new URL(String(route.backendOrigin));
          if (origin.protocol !== "https:") throw new Error("Invalid Codex workspace origin");
          url = new URL(url.pathname, origin.origin);
          if (route.accountRoutingOverride !== "NO_CONSTRAINT")
            headers["x-openai-account-routing-override"] = String(route.accountRoutingOverride);
        }
      }
      if (!url) throw new Error(`Missing search endpoint for Codex provider ${provider}`);
      url.pathname = `${url.pathname.replace(/\/$/, "")}/alpha/search`;
      url.search = new URL(path, "http://localhost").search;
      const transport = url.protocol === "https:" ? https : http;
      return new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
        const request = transport.request(
          url,
          {
            method: "POST",
            headers,
            signal,
            agent: transport === https ? agents.https : agents.http,
          },
          (response) => {
            void text(response).then(
              (body) =>
                resolve({
                  status: response.statusCode ?? 502,
                  type: response.headers["content-type"] ?? "application/json",
                  body,
                }),
              reject,
            );
          },
        );
        request.on("error", reject);
        request.end(JSON.stringify(body));
      });
    },
  };
}
