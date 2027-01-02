// Deliberately narrow YAML for the hub. Two-space block mappings, sequences of
// step mappings, single-line scalars and literal scripts. Reject unsupported
// constructs instead of silently interpreting them differently from Actions.
export function parseWorkflow(text) {
  if (/[\t\r\u0085\u2028\u2029]/.test(text.replaceAll('\r\n', '\n')))
    throw Error('Unsupported YAML whitespace');
  const lines = text.split(/\r?\n/);
  const fields = [];
  let index = 0;
  let sharedSteps;

  function fail(number) {
    throw Error('Unsupported YAML at line ' + number);
  }

  function next() {
    while (index < lines.length && /^ *(#|$)/.test(lines[index])) index++;
    return lines[index];
  }

  function scalar(raw, token, key, number) {
    if (/^['"]/.test(raw)) {
      const quoted = /^(?:'((?:[^']|'')*)'|"([^"\\]*)")(?: +#.*)?$/.exec(raw);
      if (!quoted) fail(number);
      return quoted[1]?.replaceAll("''", "'") ?? quoted[2];
    }
    if (['on', 'needs', 'runner'].includes(key) && /^\[[\w.-]+(?:, *[\w.-]+)*\]$/.test(token)) return token;
    if (/^[{[&*!>|%@\x60]|: +|:$/.test(token)) fail(number);
    return token;
  }

  function mapping(indent, step = false) {
    const object = Object.create(null);
    const keys = new Set();
    while (next() !== undefined) {
      let line = lines[index];
      const number = index + 1;
      // Align the first key after '- ' with the rest of its step.
      if (step && !keys.size) line = line.replace(/^( *)- /, '$1  ');
      if (line.search(/\S/) < indent) break;
      const match = /^( *)(['"]?)([\w-]+)\2:(?: +(.*))?$/.exec(line);
      if (!match || match[1].length !== indent) fail(number);
      index++;
      const key = match[3];
      if (keys.has(key.toLowerCase())) throw Error('Duplicate key at line ' + number);
      keys.add(key.toLowerCase());
      const raw = (match[4] ?? '').trimEnd();
      const token = raw.replace(/(?:^| +)#.*$/, '').trimEnd();
      let value;
      if (key === 'steps') {
        if (token === '*release_steps' && sharedSteps) {
          value = sharedSteps;
        } else {
          if (token && (token !== '&release_steps' || sharedSteps)) fail(number);
          value = [];
          while (next()?.startsWith(' '.repeat(indent + 2) + '- '))
            value.push(mapping(indent + 4, true));
          if (!value.length) fail(number);
          if (token) sharedSteps = value;
        }
      } else if (!token) {
        value = mapping(indent + 2);
      } else if (/^\|-?$/.test(token) || (key === 'if' && token === '>-')) {
        if (!['run', 'path', 'if'].includes(key)) fail(number);
        const body = [];
        while (index < lines.length) {
          const part = lines[index];
          if (part.trim() && part.search(/\S/) <= indent) break;
          if (part.trim() && !part.startsWith(' '.repeat(indent + 2))) fail(index + 1);
          body.push(part.slice(indent + 2));
          index++;
        }
        if (!body.length || /^ /.test(body.find(s => s.trim()) ?? '')) fail(number);
        value = body.join(token === '>-' ? ' ' : '\n').trimEnd();
      } else {
        value = scalar(raw, token, key, number);
      }
      object[key] = value;
      fields.push({ parent: object, key, value, raw, number });
    }
    if (!keys.size) fail(index + 1);
    return object;
  }

  const root = mapping(0);
  if (typeof root.jobs !== 'object' && root.runs?.using !== 'composite')
    throw Error('Expected a jobs mapping or composite action');
  return { root, fields };
}
