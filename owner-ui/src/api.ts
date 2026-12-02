// Thin client for the Office API. The session lives in an HttpOnly cookie set at sign-in.

export class ApiError extends Error {
  status: number;
  code: string;
  data: unknown;
  constructor(status: number, code: string, message: string, data: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    credentials: 'same-origin',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new ApiError(res.status, data?.error || 'ERROR', data?.message || data?.error || `Request failed (${res.status})`, data);
  return data as T;
}

export const refreshPanels = () => window.dispatchEvent(new Event('safi-refresh'));

export type Card = {
  id: string;
  kind: 'revision' | 'outbound' | 'consent' | 'status_change';
  title: string;
  details: Record<string, any>;
  actions: string[];
  revision?: number;
  approval_guid?: string;
};

export type Step = { id: string; title: string; how: string; done: boolean; current: boolean };
export type Status = {
  instance_guid: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'INACTIVE';
  phone_number: string;
  assistant_id: string;
  active_revision: { revision: number; status: string; summary: string } | null;
  business: { name: string; hours: string; services: string; greeting: string; faqs: { q: string; a: string }[] } | null;
  transfer_number: string | null;
  onboarding: { stage: string; revision: number; pending_step: string | null; steps: Step[] } | null;
  outbound: { used: number; today: number; max_total: number; max_per_day: number };
};
