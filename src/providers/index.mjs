// Chooses the pull request provider named in the delivery configuration.
import { fail } from '../lib/util.mjs';
import { createAzureDevOps } from './azure-devops.mjs';
import { createGitHub } from './github.mjs';

export { ProviderError } from './http.mjs';

export async function createProvider(deliveryConfig, options = {}) {
  const config = deliveryConfig ?? {};
  const all = { ...options, env: options.env ?? process.env, fetch: options.fetch ?? globalThis.fetch, now: options.now ?? Date.now, baseUrl: options.baseUrl ?? null };
  switch (config.provider) {
    case 'github': return createGitHub(config, all);
    case 'azure-devops': return createAzureDevOps(config, all);
    case 'simulated': return (await import('./simulated.mjs')).createSimulated(config, all);
    default: return fail('NO_PROVIDER', 'No pull request provider is configured. Set delivery.provider to "github", "azure-devops" or "simulated".');
  }
}
