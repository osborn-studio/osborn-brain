// Aggregate admission is bounded without retaining attacker-controlled IP/token keys.
// It is process-local overload protection, not an Internet DDoS guarantee.
export function ledgerBindHost(network: string | undefined): string {
  if (network === undefined || network === "loopback") return "127.0.0.1";
  if (network === "container") return "0.0.0.0";
  throw new Error("Invalid ledger network mode");
}

export function ledgerAdmission(
  handler: (request: Request) => Promise<Response>,
  now = () => performance.now(),
) {
  let tokens = 64;
  let updated = now();
  let active = 0;
  return async (request: Request): Promise<Response> => {
    const time = now();
    tokens = Math.min(64, tokens + Math.max(0, time - updated) * 0.016);
    updated = time;
    const status = tokens < 1 ? 429 : active >= 16 ? 503 : 0;
    if (status) {
      void request.body?.cancel().catch(() => {});
      return new Response(null, {
        status,
        headers: { "Cache-Control": "no-store", "Retry-After": "1" },
      });
    }
    tokens--;
    active++;
    try {
      return await handler(request);
    } finally {
      active--;
    }
  };
}
