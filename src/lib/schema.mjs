// A small JSON Schema subset: type, enum, const, pattern, minimum, maximum, minLength, maxLength, minItems, maxItems, uniqueItems, properties,
// required, additionalProperties, items. It covers the files in schemas/ and avoids a runtime dependency.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, clone, readJson } from './util.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas');
const cache = new Map();
export const loadSchema = (name) => {
  if (!cache.has(name)) cache.set(name, readJson(path.join(DIR, `${name}.schema.json`)));
  return cache.get(name);
};

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

/** Returns a list of problems. An empty list means the value is valid. */
export function validate(schema, value, at = '') {
  const where = at || '(root)';
  const errors = [];
  const types = schema.type ? [].concat(schema.type) : null;
  const t = typeOf(value);
  if (types && !types.includes(t) && !(t === 'integer' && types.includes('number'))) return [`${where}: expected ${types.join(' or ')}, found ${t}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: must be one of ${schema.enum.map((x) => JSON.stringify(x)).join(', ')}`);
  if ('const' in schema && value !== schema.const) errors.push(`${where}: must be ${JSON.stringify(schema.const)}`);
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${where}: has an invalid format`);
    if (schema.minLength && value.trim().length < schema.minLength) errors.push(`${where}: must not be empty`);
    if (schema.maxLength && value.length > schema.maxLength) errors.push(`${where}: is longer than ${schema.maxLength} characters`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${where}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${where}: must be at most ${schema.maximum}`);
  }
  if (t === 'array') {
    if (schema.minItems && value.length < schema.minItems) errors.push(`${where}: needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${where}: has more than ${schema.maxItems} item(s)`);
    if (schema.uniqueItems === true) { const seen = new Set(); const twice = new Set(); for (const v of value) { const k = canonical(v); if (seen.has(k)) twice.add(k); seen.add(k); } if (twice.size) errors.push(`${where}: has duplicate items (${[...twice].slice(0, 3).join(', ')})`); }
    if (schema.items) value.forEach((v, i) => errors.push(...validate(schema.items, v, `${at}[${i}]`)));
  }
  if (t === 'object') {
    const props = schema.properties ?? {};
    for (const r of schema.required ?? []) if (!Object.hasOwn(value, r)) errors.push(`${where}: "${r}" is required`);
    for (const [k, v] of Object.entries(value)) {
      const p = at ? `${at}.${k}` : k;
      if (Object.hasOwn(props, k)) errors.push(...validate(props[k], v, p));
      else if (schema.additionalProperties === false) errors.push(`${p}: unknown setting`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') errors.push(...validate(schema.additionalProperties, v, p));
    }
  }
  return errors;
}

/** Fill in defaults from the schema without changing values that are present. */
export function withDefaults(schema, value) {
  let v = value;
  if (v === undefined) {
    if ('default' in schema) v = clone(schema.default);
    else if (schema.type === 'object' && schema.properties) v = {};
    else return undefined;
  }
  if (v && typeof v === 'object' && !Array.isArray(v) && schema.properties) {
    const out = { ...v };
    for (const [k, s] of Object.entries(schema.properties)) {
      const filled = withDefaults(s, out[k]);
      if (filled !== undefined) out[k] = filled;
    }
    return out;
  }
  if (Array.isArray(v) && schema.items?.properties) return v.map((x) => withDefaults(schema.items, x));
  return v;
}
