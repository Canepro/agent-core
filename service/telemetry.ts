// @mastra/core reports feature usage to its vendor's PostHog project unless
// MASTRA_TELEMETRY_DISABLED is set (1.82.0, dist/feature-telemetry: a
// "mastra_feature_usage" event with counts of agents and tools, the Node and
// OS versions, and hashes of the host name, the working directory and the git
// remote). This service promises that nothing leaves it except what a tool or
// the model route sends, so the report is switched off before an engine exists,
// whatever the environment says.

//
// MASTRA_OFFLINE (1.87.0, dist/llm/model/provider-registry: isOfflineMode) stops the provider registry fetching
// provider data from models.dev, which MASTRA_AUTO_REFRESH_PROVIDERS or MASTRA_DEV would otherwise start at module
// load and every hour. The engine reads no provider data from there (model-destinations.ts fixes every address), so it
// is set for the same promise, and the offline profile (offline.ts) cannot be undone by an engine variable.

export function disableEngineTelemetry(env: NodeJS.ProcessEnv = process.env): void {
  env["MASTRA_TELEMETRY_DISABLED"] = "1";
  env["MASTRA_OFFLINE"] = "1";
}

// Importing this module is enough: each entry point (service/main.ts, token-agent/main.ts, token-agent/self-check.ts)
// imports it before anything from the engine.
disableEngineTelemetry();
