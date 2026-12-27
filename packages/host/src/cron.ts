const RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

export interface Cron {
  matches(date: Date): boolean;
}

/** Five-field cron in UTC: `*`, lists, ranges and steps. The finest interval is a minute. */
export function parseCron(expression: string): Cron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("cron needs five fields");
  const sets = fields.map((field, i) => {
    const [min, max] = RANGES[i]!;
    const values = new Set<number>();
    for (const part of field.split(",")) {
      const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
      if (!match) throw new Error(`invalid cron field ${field}`);
      const [, range, first, last, step] = match;
      const from = range === "*" ? min : Number(first);
      const to = range === "*" ? max : last !== undefined ? Number(last) : step ? max : from;
      const by = Number(step ?? 1);
      if (from < min || to > max || from > to || by < 1) throw new Error(`cron value out of range: ${field}`);
      for (let value = from; value <= to; value += by) values.add(value);
    }
    return values;
  });
  if (sets[4]!.has(7)) sets[4]!.add(0);
  const [minutes, hours, days, months, weekdays] = sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const anyDay = fields[2] === "*";
  const anyWeekday = fields[4] === "*";
  return {
    matches(date) {
      const day = days.has(date.getUTCDate());
      const weekday = weekdays.has(date.getUTCDay());
      return (
        minutes.has(date.getUTCMinutes()) &&
        hours.has(date.getUTCHours()) &&
        months.has(date.getUTCMonth() + 1) &&
        (anyDay || anyWeekday ? day && weekday : day || weekday)
      );
    },
  };
}
