// Windmill script  f/safi/qualify_office  (language: bun)
// SOW 037 A01: runs INSIDE the Office's Windmill worker and checks every platform
// component from there. Containers are reached by their Docker-network names; the
// telephony service (host process) is checked through its public HTTPS /health,
// which also reports Supabase, NATS, LiteLLM, n8n, Calnode and S3 delivery.

type Check = { name: string; ok: boolean; detail: string };

async function probe(name: string, url: string, accept = (s: number) => s >= 200 && s < 300): Promise<Check> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    return { name, ok: accept(r.status), detail: `HTTP ${r.status}` };
  } catch (e) {
    return { name, ok: false, detail: String((e as Error).message || e) };
  }
}

export async function main(public_health_url: string = "https://16.178.36.74.sslip.io/health") {
  const checks: Check[] = await Promise.all([
    probe("Calnode", "http://calnode:3000/healthz"),
    probe("n8n", "http://n8n:5678/healthz"),
    probe("NATS JetStream", "http://nats:8222/healthz?js-enabled-only=true"),
    probe("LiteLLM (ProxyAI equivalent)", "http://litellm:4000/health/liveliness"),
    probe("Mailpit", "http://mailpit:8025/livez"),
  ]);

  // Telephony + the services it depends on, as seen through Caddy (HTTPS)
  try {
    const r = await fetch(public_health_url, { signal: AbortSignal.timeout(10000) });
    const body = (await r.json()) as { status?: string; deps?: Record<string, unknown> };
    checks.push({ name: "Telephony service via HTTPS", ok: r.status === 200 && body.status === "OK", detail: `HTTP ${r.status} ${body.status ?? ""}` });
    for (const [k, v] of Object.entries(body.deps ?? {})) {
      const ok = v === true || (typeof v === "string" && (/archived/.test(v) && !/^0\//.test(v) || v === "no events today"));
      checks.push({ name: `seen by telephony: ${k}`, ok, detail: String(v) });
    }
  } catch (e) {
    checks.push({ name: "Telephony service via HTTPS", ok: false, detail: String((e as Error).message || e) });
  }

  const ready = checks.every((c) => c.ok);
  return { ready, checked_at: new Date().toISOString(), checks };
}
