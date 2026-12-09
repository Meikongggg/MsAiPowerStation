function parsePart(part: string, min: number, max: number): ((value: number) => boolean) | null {
  const [base = '', stepRaw, extra] = part.split('/');
  if (extra !== undefined) return null;
  const step = stepRaw === undefined ? 1 : Number(stepRaw);
  if (!Number.isInteger(step) || step < 1) return null;
  if (base === '*') return (value) => (value - min) % step === 0;
  const range = /^(\d+)-(\d+)$/.exec(base);
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (from < min || to > max || from > to) return null;
    return (value) => from <= value && value <= to && (value - from) % step === 0;
  }
  const exact = Number(base);
  if (!/^\d+$/.test(base) || !Number.isInteger(exact) || exact < min || exact > max || stepRaw !== undefined) return null;
  return (value) => value === exact;
}

function fieldMatcher(field: string, min: number, max: number): ((value: number) => boolean) | null {
  const parts = field.split(',').map((part) => parsePart(part, min, max));
  if (parts.some((part) => part === null)) return null;
  return (value) => parts.some((part) => part!(value));
}

export function parseCron(expr: string): Array<(value: number) => boolean> | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const bounds: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  const matchers = fields.map((field, index) => fieldMatcher(field, ...bounds[index]!));
  return matchers.some((match) => match === null) ? null : matchers as Array<(value: number) => boolean>;
}

export function matchesCron(expr: string, at: Date): boolean {
  const matchers = parseCron(expr);
  if (!matchers) return false;
  const values = [at.getMinutes(), at.getHours(), at.getDate(), at.getMonth() + 1, at.getDay()];
  return matchers.every((matcher, index) => matcher(values[index]!));
}
