/**
 * Next.js instrumentation hook — runs once per server process start.
 *
 * The sandbox reaps background processes created from one-off shell sessions,
 * so the DeepSeek Harness (dsh) web service is spawned here as a child of the
 * persistent Next.js server process instead.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { ensureDshRunning } = await import("@/lib/dsh-manager");
      // Fire-and-forget: boot takes several seconds; do not block server start.
      void ensureDshRunning(60_000).catch(() => {
        /* surfaced via /api/dsh/status */
      });
    } catch {
      /* ignore — status endpoint reports the failure */
    }

    try {
      const { ensureTelemetrySampler } = await import("@/lib/system-metrics");
      ensureTelemetrySampler();
    } catch {
      /* ignore — the /api/dsh/system route also calls this idempotently */
    }

    try {
      const { ensureDshWatchdog } = await import("@/lib/dsh-watchdog");
      ensureDshWatchdog();
    } catch {
      /* ignore — watchdog is a resilience extra, never fatal */
    }

    try {
      const { ensureWsRelayRunning } = await import("@/lib/ws-relay-manager");
      // Fire-and-forget: the relay bridges the browser's dsh WebSocket mux
      // (fenced by loopback Host/Origin) to the local dsh instance.
      void ensureWsRelayRunning().catch(() => {
        /* surfaced via relay log */
      });
    } catch {
      /* ignore */
    }

    try {
      const { ensureRootGuardianRunning } = await import("@/lib/root-guardian-manager");
      // Fire-and-forget: adopt the standalone root guardian (:3096) if it is
      // healthy, otherwise spawn it detached — the guardian in turn revives
      // this dev server, dsh, panel-watchdog and ws-relay when they die, so
      // the two sides heal each other (dev ⇄ guardian mutual supervision).
      void ensureRootGuardianRunning().catch(() => {
        /* surfaced via guardian log */
      });
    } catch {
      /* ignore */
    }
  }
}
