/** Simple in-memory fixed-window counters to cap API spending. */
export class WindowCounter {
  private windowStart = 0;
  private count = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  private roll() {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.count = 0;
    }
  }

  /** Would adding `amount` stay within the limit? */
  canAdd(amount = 1): boolean {
    this.roll();
    return this.limit <= 0 || this.count + amount <= this.limit;
  }

  add(amount = 1): void {
    this.roll();
    this.count += amount;
  }

  get used(): number {
    this.roll();
    return this.count;
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface LimitSettings {
  llmRequestsPerSessionPerHour: number;
  llmRequestsPerDay: number;
  ttsCharsPerSessionPerHour: number;
  ttsCharsPerDay: number;
  sttMinutesPerDay: number;
}

/** Process-wide daily budgets, shared by all sessions. */
export class GlobalUsage {
  readonly llm: WindowCounter;
  readonly ttsChars: WindowCounter;
  readonly sttSeconds: WindowCounter;
  constructor(s: LimitSettings, now: () => number = Date.now) {
    this.llm = new WindowCounter(s.llmRequestsPerDay, DAY, now);
    this.ttsChars = new WindowCounter(s.ttsCharsPerDay, DAY, now);
    this.sttSeconds = new WindowCounter(s.sttMinutesPerDay * 60, DAY, now);
  }
}

/** Per-session hourly budgets plus the shared global budget. */
export class SessionUsage {
  private readonly llm: WindowCounter;
  private readonly ttsChars: WindowCounter;

  constructor(
    s: LimitSettings,
    private readonly global: GlobalUsage,
    now: () => number = Date.now,
  ) {
    this.llm = new WindowCounter(s.llmRequestsPerSessionPerHour, HOUR, now);
    this.ttsChars = new WindowCounter(s.ttsCharsPerSessionPerHour, HOUR, now);
  }

  tryLlmRequest(): boolean {
    if (!this.llm.canAdd() || !this.global.llm.canAdd()) return false;
    this.llm.add();
    this.global.llm.add();
    return true;
  }

  tryTts(chars: number): boolean {
    if (!this.ttsChars.canAdd(chars) || !this.global.ttsChars.canAdd(chars)) return false;
    this.ttsChars.add(chars);
    this.global.ttsChars.add(chars);
    return true;
  }

  trySttAudio(seconds: number): boolean {
    if (!this.global.sttSeconds.canAdd(seconds)) return false;
    this.global.sttSeconds.add(seconds);
    return true;
  }
}
