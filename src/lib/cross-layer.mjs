// Cross-layer contract checks in one report: the routes the code serves, the code's own API calls, the data model against
// the database schema and the types, breaking API changes, and full-stack features. Each part says "not checked" when
// it could not be read; that is never a pass. Used by `devpilot contract`.
import { consumerDrift, consumerText, contractDrift, contractText } from './contract.mjs';
import { modelDrift, modelText } from './model-drift.mjs';
import { breakingStatus, breakingText, proposedChange } from './api-changes.mjs';
import { featureStates, featureText } from './lifecycle.mjs';

export const PARTS = ['routes', 'calls', 'models', 'breaking', 'features'];

/** Run the parts asked for. `state` is the project state when the folder is set up for DevPilot, else null. */
export function crossLayer(root, { files = [], state = null, live = false, against = null, parts = PARTS } = {}) {
  const r = {}; const on = (p) => parts.includes(p);
  if (on('routes')) r.routes = contractDrift(root, { files });
  if (on('calls')) r.calls = consumerDrift(root, { files });
  if (on('models')) r.models = modelDrift(root, { files });
  if (on('breaking')) { const d = state ?? { approvals: {} }; r.breaking = { approved: breakingStatus(root, d), proposed: proposedChange(root, d, { against }) }; }
  if (on('features')) r.features = state ? featureStates(state, { live }) : null;
  return r;
}

/**
 * Drift wins over "not checked": exit 1 when any part found drift, 3 when a part that applies was not checked, else 0. A
 * part that compares with the approved API contract (routes, calls, breaking with --against) applies whenever it is asked
 * for, so without an approved contract it is "not checked" and the exit is 3, whichever of them was asked for.
 */
export function crossLayerExit(r) {
  const b = [r.breaking?.approved, r.breaking?.proposed].filter((x) => x && x.applies !== false);
  const drift = (r.routes?.checked && (r.routes.drift.length || r.routes.missing.length)) || r.calls?.undefined?.length || r.models?.problems?.length || b.some((x) => x.checked && x.open) || r.features?.some((f) => f.missing.length);
  if (drift) return 1;
  return (r.routes && !r.routes.checked) || (r.calls?.applies && !r.calls.checked) || (r.models?.applies && !r.models.checked) || b.some((x) => !x.checked) ? 3 : 0;
}

export function crossLayerText(r, state = null) {
  const out = [];
  if (r.routes) out.push(contractText(r.routes));
  if (r.calls) out.push(consumerText(r.calls));
  if (r.models) out.push(modelText(r.models));
  if (r.breaking) out.push(breakingText(r.breaking.approved, state), ...(r.breaking.proposed ? [breakingText(r.breaking.proposed, state)] : []));
  if (r.features !== undefined) out.push(r.features ? featureText(r.features) : 'Features: not read, this folder is not set up for DevPilot');
  return out.join('\n\n');
}
