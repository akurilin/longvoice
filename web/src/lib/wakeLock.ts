/** Keeps the screen on during an active session where the Screen Wake Lock API is supported. */
export class ScreenWakeLock {
  private sentinel?: WakeLockSentinel;
  private wanted = false;

  constructor() {
    document.addEventListener("visibilitychange", () => {
      // Wake locks are released automatically when the page is hidden.
      if (document.visibilityState === "visible" && this.wanted) void this.acquire();
    });
  }

  get supported(): boolean {
    return "wakeLock" in navigator;
  }

  async enable(): Promise<void> {
    this.wanted = true;
    await this.acquire();
  }

  async disable(): Promise<void> {
    this.wanted = false;
    await this.sentinel?.release().catch(() => {});
    this.sentinel = undefined;
  }

  private async acquire(): Promise<void> {
    if (!this.supported || (this.sentinel && !this.sentinel.released)) return;
    try {
      this.sentinel = await navigator.wakeLock.request("screen");
    } catch {
      /* denied (e.g. low battery mode); not fatal */
    }
  }
}
