import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CONTEXT = 200000;
export const DEFAULT_OUTPUT = 32000;

// Magpie's plugin config hook can receive provider metadata without the saved
// user contexts. Read only this provider's contexts from its canonical config.
export function withSavedWindows(provider, id = "keyruo") {
  if (provider?.contexts && typeof provider.contexts === "object" && Object.keys(provider.contexts).length) return provider;
  try {
    const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const saved = JSON.parse(readFileSync(join(root, "magpie", "providers.json"), "utf8"))
      .providers?.find(item => item.id === id)?.contexts;
    if (saved && typeof saved === "object") return { ...provider, contexts: saved };
  } catch { /* Use Magpie/plugin defaults when the config is absent or locked. */ }
  return provider;
}

export function resolveContext(provider, model, displayId, limits = {}) {
  const contexts = provider?.contexts && typeof provider.contexts === "object" ? provider.contexts : {};
  for (const key of [displayId, model]) {
    const value = Number(contexts[key]);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  const all = Number(contexts["*"]);
  if (Number.isSafeInteger(all) && all > 0) return all;
  const configured = Number(limits.contextWindow);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_CONTEXT;
}

// Recompute every model's context window from the current provider-wide or
// per-model setting. Magpie keeps the list returned by the config hook and
// hands it back to provider.models; without this refresh, an old 200K window
// survives after the user changes their context setting. The object itself is
// updated in place so Magpie can still recognise a fallback list by identity.
export function applyContexts(provider, models, limits = {}) {
  if (!models || typeof models !== "object") return models;
  for (const [key, model] of Object.entries(models)) {
    if (!model || typeof model !== "object") continue;
    const id = typeof model.id === "string" && model.id ? model.id : key;
    const current = model.limit && typeof model.limit === "object" ? model.limit : {};
    const context = resolveContext(provider, id, key, limits);
    if (current.context === context) continue;
    models[key] = { ...model, limit: { ...current, context } };
  }
  return models;
}
