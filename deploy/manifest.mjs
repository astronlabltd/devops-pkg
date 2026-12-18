import { readFileSync } from 'node:fs';

const schema = JSON.parse(readFileSync(new URL('../schemas/deploy.schema.json', import.meta.url)));

// Only the keywords used by the hub's closed deploy schema.
function matches(value, rule) {
  if ('const' in rule) return value === rule.const;
  switch (rule.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        rule.required.every(key => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, item]) => Object.hasOwn(rule.properties, key) &&
          matches(item, rule.properties[key]) &&
          (rule.dependentRequired?.[key] ?? []).every(k => Object.hasOwn(value, k)));
    case 'array':
      return Array.isArray(value) && value.length >= (rule.minItems ?? 0) &&
        (!rule.uniqueItems || new Set(value).size === value.length) &&
        value.every(item => matches(item, rule.items));
    case 'integer':
      return Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
    case 'string':
      return typeof value === 'string' && new RegExp(rule.pattern).test(value);
    default:
      return false;
  }
}

export function parseManifest(text) {
  let config;
  try {
    if (Buffer.byteLength(text) > 4096) throw Error();
    // Every colon outside strings must survive parsing as one distinct key.
    let count = 0;
    config = JSON.parse(text, (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) count += Object.keys(value).length;
      return value;
    });
    if (text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1 !== count) throw Error();
  } catch {
    throw Error('Invalid deploy JSON');
  }
  if (schema.oneOf.filter(rule => matches(config, rule)).length !== 1) throw Error('Invalid deploy configuration');
  const date = config.compatibility_date;
  if (date && new Date(date).toISOString().slice(0, 10) !== date) throw Error('Invalid deploy date');
  // Wrangler resolves a database by name OR binding. Never allow ambiguous lookups.
  const names = new Set();
  for (const { binding, database_name } of config.d1 ?? []) {
    if (names.has(binding) || names.has(database_name)) throw Error('Invalid deploy D1 names');
    names.add(binding);
    names.add(database_name);
  }
  return config;
}
