// Express validates the JSON syntax first. Keep the source lexemes so session objects
// retain numeric precision, property order and escapes when relayed to the supplier.
function objectFields(tokens: string[]): Map<string, string[]> {
  if (tokens[0] !== '{' || tokens.at(-1) !== '}') throw new Error('Expected a JSON object');
  const fields = new Map<string, string[]>();
  let index = 1;
  while (index < tokens.length - 1) {
    const key: string = JSON.parse(tokens[index]!);
    if (fields.has(key)) throw new Error('Duplicate request field');
    index += 2;
    const start = index;
    let depth = 0;
    while (index < tokens.length) {
      const token = tokens[index]!;
      if (depth === 0 && (token === ',' || token === '}')) break;
      if (token === '{' || token === '[') depth++;
      if (token === '}' || token === ']') depth--;
      index++;
    }
    fields.set(key, tokens.slice(start, index));
    index++;
  }
  return fields;
}

export function requestFields(raw: string): Map<string, string[]> {
  const tokens = raw.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g) ?? [];
  return objectFields(tokens);
}

export function sourceSession(raw: string): string | undefined {
  const credential = requestFields(raw).get('credential');
  if (!credential) return;
  const session = objectFields(credential).get('session');
  if (session?.[0] === '{') return session.join('');
}
