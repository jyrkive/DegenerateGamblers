import { DeepSeekClient } from "../deepseek/client.js";
import { OllamaClient } from "../ollama/client.js";
import { OpenRouterClient } from "../openrouter/client.js";
import type { ChatModel } from "../chat/types.js";
import type { AgentConfig } from "./config.js";

// The name the setup messages use for a backend.
export function backendLabel(backend: AgentConfig["backend"]): string {
  switch (backend) {
    case "openrouter":
      return "OpenRouter";
    case "deepseek":
      return "DeepSeek";
    case "ollama":
      return "Ollama";
  }
}

// The chat client the config names. The key goes straight to the client and is never logged or stored. The stub model
// is not part of this switch: only a live agent run offers it.
export function createModel(config: AgentConfig, apiKey: string): ChatModel {
  const options = {
    apiKey,
    requestTimeoutMs: config.requestTimeoutMs,
    httpRetries: config.httpRetries,
  };
  switch (config.backend) {
    case "openrouter":
      return new OpenRouterClient(options);
    case "deepseek":
      return new DeepSeekClient(options);
    case "ollama":
      return new OllamaClient(options);
  }
}
