import { readFileSync } from 'node:fs';

const schema = JSON.parse(readFileSync(new URL('../schemas/deploy.schema.json', import.meta.url)));

// Only the keywords used by the hub's closed deploy schema.
function matches(value, rule) {
  if ('const' in rule) return value === rule.const;
  if (Array.isArray(rule.type)) return rule.type.some(type => matches(value, { ...rule, type }));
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
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
    case 'string':
      return typeof value === 'string' && new RegExp(rule.pattern).test(value);
    default:
      return false;
  }
}

// The schema checks five numeric fields. Check each list, range and step
// against its own bounds here (Cloudflare weekdays are Sunday=1 to Saturday=7).
const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [1, 7]];
function validCron(cron) {
  return cron.split(' ').every((field, i) => {
    const [min, max] = bounds[i];
    return field.split(',').every(part => {
      const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/([1-9]\d?))?$/.exec(part);
      if (!match) return false;
      const [, start, end, step] = match;
      if (step && Number(step) > max - min + 1) return false;
      if (start === undefined) return field === part;
      return Number(start) >= min && Number(start) <= max &&
        (end === undefined || (Number(start) <= Number(end) && Number(end) <= max));
    });
  });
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
  if (config.triggers && !config.triggers.crons.every(validCron)) throw Error('Invalid deploy cron');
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
