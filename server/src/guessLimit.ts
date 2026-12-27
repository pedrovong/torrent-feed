/** Limits wrong API token guesses, per address and overall. Passkey sessions never get here. */
const WINDOW_MS = 60_000;
const MAX_PER_ADDRESS = 10;
/** Backstop for guesses spread over many addresses. */
const MAX_OVERALL = 100;
const MAX_TRACKED = 5_000;

interface Count {
  count: number;
  resetAt: number;
}

export function createGuessLimiter(now: () => number = Date.now) {
  const failures = new Map<string, Count>();
  // Addresses that have used the right token, so a flood of guesses can't lock the owner out.
  const known = new Set<string>();
  let overall: Count = { count: 0, resetAt: 0 };

  const live = (c: Count | undefined) => (c && c.resetAt > now() ? c : undefined);

  return {
    blocked(ip: string): boolean {
      if ((live(failures.get(ip))?.count ?? 0) >= MAX_PER_ADDRESS) return true;
      return !known.has(ip) && (live(overall)?.count ?? 0) >= MAX_OVERALL;
    },
    failed(ip: string) {
      if (failures.size >= MAX_TRACKED) for (const [k, c] of failures) if (!live(c)) failures.delete(k);
      const mine = live(failures.get(ip)) ?? { count: 0, resetAt: now() + WINDOW_MS };
      mine.count++;
      failures.set(ip, mine);
      overall = live(overall) ?? { count: 0, resetAt: now() + WINDOW_MS };
      overall.count++;
    },
    succeeded(ip: string) {
      if (known.size < MAX_TRACKED) known.add(ip);
    },
  };
}
