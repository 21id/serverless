// In-memory limits of the single host process.

/** Fixed one-minute windows. Old windows are dropped whole; a flood of new keys never resets counted ones. */
export function rateLimiter(now: () => number, maxKeys = 100_000) {
  let minute = -1;
  let counts = new Map<string, number>();
  return (who: string, limit: number): boolean => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) {
      minute = current;
      counts = new Map();
    }
    const count = counts.get(who);
    if (count === undefined && counts.size >= maxKeys) return false;
    counts.set(who, (count ?? 0) + 1);
    return (count ?? 0) < limit;
  };
}

/** At most `size` holders per key at once. */
export function concurrency() {
  const active = new Map<string, number>();
  /** The release function, or undefined when the key is full. */
  return (key: string, size: number): (() => void) | undefined => {
    const used = active.get(key) ?? 0;
    if (used >= size) return;
    active.set(key, used + 1);
    return () => {
      const left = active.get(key)! - 1;
      if (left) active.set(key, left);
      else active.delete(key);
    };
  };
}

/** Runs at most `size` jobs at once; the rest wait their turn. */
export function gate(size: number) {
  let used = 0;
  const waiting: (() => void)[] = [];
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (used >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    else used++;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else used--;
    }
  };
}

/** The unit a visitor cannot rotate for free: an IPv4 address or an IPv6 /64. */
export function addressKey(address: string): string {
  if (!address.includes(":") || address.includes(".")) return address;
  const [head = "", tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    groups.push(...Array<string>(Math.max(8 - groups.length - last.length, 0)).fill("0"), ...last);
  }
  return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}
