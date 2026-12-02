/** Janela fixa por conta, mantida no processo que atende a PoC. */
export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, { readonly start: number; readonly count: number }>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  take(key: string, amount = 1, now = Date.now()): boolean {
    const current = this.windows.get(key);
    if (!current || now - current.start >= this.windowMs) {
      if (this.windows.size > 10_000) {
        for (const [account, window] of this.windows) {
          if (now - window.start >= this.windowMs) this.windows.delete(account);
        }
      }
      this.windows.set(key, { start: now, count: amount });
      return amount <= this.limit;
    }
    if (current.count > this.limit) return false;
    const next = { ...current, count: current.count + amount };
    this.windows.set(key, next);
    return next.count <= this.limit;
  }
}
