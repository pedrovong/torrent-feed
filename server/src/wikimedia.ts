/**
 * Wikipedia allows about 10 requests a minute from apps that don't give contact details,
 * and refuses everything for a while once that is exceeded. All our requests go through here.
 */

export class RateLimited extends Error {}

const BURST = 3;
const REFILL_MS = 8_500; // with the burst, at most 10 in any minute
const MAX_URGENT_WAIT_MS = 20_000;

export class Pacer {
  private tokens = BURST;
  private at: number;
  private blockedUntil = 0;
  private waiting: Array<{ urgent: boolean; go: () => void }> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.at = Date.now();
  }

  /** Resolves when a request may be made. `urgent` is for a page someone is looking at: it goes first, or fails if that would take long. */
  turn(urgent = false): Promise<void> {
    if (urgent && this.blockedUntil - Date.now() > MAX_URGENT_WAIT_MS) return Promise.reject(new RateLimited('Wikipedia is limiting requests'));
    return new Promise((go) => {
      this.waiting.push({ urgent, go });
      this.run();
    });
  }

  /** Call when a request was refused. */
  block(seconds: number) {
    this.tokens = 0;
    this.blockedUntil = Date.now() + Math.min(Math.max(seconds, 5), 900) * 1000;
    this.at = this.blockedUntil;
  }

  private run() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const now = Date.now();
    if (now > this.at) {
      const gained = Math.floor((now - this.at) / REFILL_MS);
      this.tokens = Math.min(BURST, this.tokens + gained);
      this.at = this.tokens === BURST ? now : this.at + gained * REFILL_MS;
    }
    while (this.waiting.length && now >= this.blockedUntil) {
      const i = this.waiting.findIndex((w) => w.urgent);
      // Background work leaves one request spare for whatever is opened next.
      if (this.tokens < (i >= 0 ? 1 : 2)) break;
      this.tokens--;
      this.waiting.splice(Math.max(i, 0), 1)[0].go();
    }
    if (this.waiting.length) {
      this.timer = setTimeout(() => this.run(), Math.max(this.at + REFILL_MS - now, 50));
      this.timer.unref();
    }
  }
}

export const wikipedia = new Pacer();
