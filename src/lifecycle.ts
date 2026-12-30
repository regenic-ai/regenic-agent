import type { PersonalAgent } from "./agent";

export type AgentPhase = "starting" | "ready" | "failed";

/**
 * Owns opening, recovery and the poll timer, so the HTTP server can listen
 * before any of them finish. The host treats `/health` as liveness; a slow
 * recovery must not look like a dead process.
 */
export class AgentLifecycle {
  private current: PersonalAgent | null = null;
  private state: AgentPhase = "starting";
  private failure: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private attempts = 0;

  constructor(
    private readonly open: () => PersonalAgent | Promise<PersonalAgent>,
    private readonly options: {
      pollMs?: number;
      retryMs?: (attempt: number) => number;
      log?: (message: string) => void;
    } = {},
  ) {}

  /** For an agent the caller already started. */
  static ready(agent: PersonalAgent, options: { pollMs?: number } = {}): AgentLifecycle {
    const lifecycle = new AgentLifecycle(() => agent, options);
    lifecycle.current = agent;
    lifecycle.state = "ready";
    lifecycle.schedulePoll();
    return lifecycle;
  }

  get phase(): AgentPhase {
    return this.state;
  }

  get error(): string | null {
    return this.failure;
  }

  /** The agent, only once `start()` has finished. */
  get agent(): PersonalAgent | null {
    return this.state === "ready" ? this.current : null;
  }

  begin(): void {
    if (this.closed || this.state === "ready" || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.attempt();
    }, 0);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.poller) clearInterval(this.poller);
    this.timer = null;
    this.poller = null;
    this.current?.close();
    this.current = null;
  }

  /** Stops polling without closing an agent the caller still owns. */
  stopPolling(): void {
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
  }

  private async attempt(): Promise<void> {
    const began = Date.now();
    let agent: PersonalAgent | null = null;
    try {
      agent = await this.open();
      if (this.closed) {
        agent.close();
        return;
      }
      this.current = agent;
      this.log(`agent opened in ${Date.now() - began} ms`);
      await agent.start();
      if (this.closed) return;
      this.state = "ready";
      this.failure = null;
      this.attempts = 0;
      this.log(`agent ready in ${Date.now() - began} ms`);
      this.schedulePoll();
    } catch (error) {
      if (this.closed) return;
      console.error("agent start failed", error);
      // A half-started agent may hold in-memory state from the failed attempt; reopen as a restart would.
      if (agent && this.current === agent) {
        this.current = null;
        try { agent.close(); } catch { /* already closed */ }
      }
      this.state = "failed";
      this.failure = error instanceof Error ? error.message : String(error);
      this.attempts += 1;
      const wait = this.options.retryMs?.(this.attempts) ?? Math.min(30_000, 1000 * 2 ** (this.attempts - 1));
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.attempt();
      }, wait);
      this.timer.unref?.();
    }
  }

  private schedulePoll(): void {
    if (this.closed || this.poller) return;
    this.poller = setInterval(() => {
      void this.agent?.poll().catch((error) => {
        console.error("agent poll failed", error);
      });
    }, this.options.pollMs ?? 2_000);
    this.poller.unref?.();
  }

  private log(message: string): void {
    (this.options.log ?? console.log)(message);
  }
}
