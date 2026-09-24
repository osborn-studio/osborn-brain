export type LedgerPhase =
  | "connect"
  | "role"
  | "begin"
  | "settings"
  | "session"
  | "state_before"
  | "call"
  | "prepare_commit"
  | "commit"
  | "state_after"
  | "proof";
export type LedgerTiming = {
  // Decision only: an error (including at COMMIT) never proves rollback.
  outcome: "success" | "deadline" | "error" | "invalid_input";
  terminal_phase: LedgerPhase;
  elapsed_ms: number;
  phase_ms: Readonly<Partial<Record<LedgerPhase, number>>>;
};

// Explicitly opt-in, bounded memory only. No callbacks, payloads, identifiers,
// credentials, raw exceptions or database metadata are accepted or exported.
export class ManagedLedgerDiagnostics {
  #samples: LedgerTiming[] = [];
  #evicted = 0;
  #busy = 0;
  get counters() {
    return { evicted: this.#evicted, rejected_busy: this.#busy };
  }
  noteBusy() {
    this.#busy++;
  }
  constructor(private readonly capacity = 64) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256)
      throw new Error("Invalid diagnostics capacity");
  }
  drain(): LedgerTiming[] {
    return this.#samples.splice(0);
  }
  start() {
    const started = performance.now();
    let phase: LedgerPhase = "connect";
    let since = started;
    let done = false;
    const durations: Partial<Record<LedgerPhase, number>> = {};
    const accrue = (now: number) => {
      durations[phase] = (durations[phase] ?? 0) + now - since;
      since = now;
    };
    return {
      move(next: LedgerPhase) {
        if (done) return;
        accrue(performance.now());
        phase = next;
      },
      finish: (outcome: LedgerTiming["outcome"]) => {
        if (done) return;
        const now = performance.now();
        accrue(now);
        done = true;
        if (this.#samples.length >= this.capacity) {
          this.#samples.shift();
          this.#evicted++;
        }
        this.#samples.push(
          Object.freeze({
            outcome,
            terminal_phase: phase,
            elapsed_ms: Math.round(now - started),
            phase_ms: Object.freeze(
              Object.fromEntries(
                Object.entries(durations).map(([key, value]) => [key, Math.round(value)]),
              ),
            ),
          }),
        );
      },
    };
  }
}
