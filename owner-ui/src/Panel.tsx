import { useCallback, useEffect, useState, type FC } from 'react';
import { api, type Status } from './api';

type Rev = { revision: number; summary: string; status: string; created_at: string };
type Outbound = {
  approvals: { approval_guid: string; to_number: string; purpose: string; status: string; denial_reason: string | null; provider_call_id: string | null; created_at: string }[];
  consents: { consent_guid: string; phone: string; purpose: string; recorded_at: string; revoked_at: string | null }[];
  opt_outs: { phone: string; source: string; recorded_at: string }[];
};
type Hist = { events: { logical_seq: number; event_type: string; minimized_payload: any; created_at: string; nats_published: boolean; s3_archived: boolean }[]; bookings: { booking_id: string; start_at: string; contact_name: string; history_seq: number }[] };

const when = (s: string) => new Date(s).toLocaleString();

export const Panel: FC<{ instanceId: string }> = ({ instanceId }) => {
  const [status, setStatus] = useState<Status | null>(null);
  const [revs, setRevs] = useState<Rev[]>([]);
  const [out, setOut] = useState<Outbound | null>(null);
  const [hist, setHist] = useState<Hist | null>(null);
  const [ack, setAck] = useState(false);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean; fees?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'setup' | 'calls' | 'history'>('setup');

  const load = useCallback(async () => {
    const base = `/api/instances/${instanceId}`;
    const [s, r, o, h] = await Promise.all([
      api<Status>(`${base}/status`), api<{ revisions: Rev[] }>(`${base}/revisions`), api<Outbound>(`${base}/outbound`), api<Hist>(`${base}/history?limit=40`),
    ]);
    setStatus(s); setRevs(r.revisions); setOut(o); setHist(h);
  }, [instanceId]);

  useEffect(() => {
    load().catch((e) => setMsg({ text: e.message, bad: true }));
    const on = () => { load().catch(() => {}); };
    window.addEventListener('safi-refresh', on);
    const t = setInterval(on, 20000);
    return () => { window.removeEventListener('safi-refresh', on); clearInterval(t); };
  }, [load]);

  async function run(fn: () => Promise<any>, ok: (r: any) => string) {
    setBusy(true); setMsg(null);
    try { const r = await fn(); setMsg({ text: ok(r), fees: r?.fees }); }
    catch (e: any) { setMsg({ text: e.message, bad: true }); }
    finally { setBusy(false); load().catch(() => {}); }
  }

  if (!status) return <aside className="panel"><p className="muted">Loading…</p>{msg && <p className="bad">{msg.text}</p>}</aside>;
  const ob = status.onboarding;
  const base = `/api/instances/${instanceId}`;

  return (
    <aside className="panel">
      <div className="status-row">
        <span className={`pill pill-${status.status.toLowerCase()}`}>{status.status}</span>
        <span>{status.phone_number}</span>
        <span className="muted">config rev {status.active_revision?.revision ?? '–'}</span>
      </div>

      <nav className="tabs">
        {(['setup', 'calls', 'history'] as const).map((t) => <button key={t} className={tab === t ? 'tab on' : 'tab'} onClick={() => setTab(t)}>{t === 'setup' ? 'Setup' : t === 'calls' ? 'Outbound' : 'History'}</button>)}
      </nav>

      {msg && <div className={msg.bad ? 'notice bad' : 'notice'}>{msg.text}{msg.fees && <pre className="fees">{msg.fees}</pre>}</div>}

      {tab === 'setup' && ob && (
        <section>
          <h3>Onboarding <span className="muted">· {ob.stage}</span></h3>
          <ol className="steps">
            {ob.steps.map((s) => <li key={s.id} className={s.done ? 'done' : s.current ? 'current' : ''} title={s.how}>{s.done ? '✓ ' : ''}{s.title}{s.current && <div className="muted small">{s.how}</div>}</li>)}
          </ol>
          {ob.pending_step === 'fees_and_consent' && (
            <label className="ack"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I have read the fees and will only call people who agreed to be called.</label>
          )}
          {!['READY', 'ACTIVE', 'SUSPENDED'].includes(ob.stage) && (
            <button className="btn" disabled={busy} onClick={() => run(
              () => api(`${base}/onboarding/advance`, { body: { expected_revision: ob.revision, acknowledge: ack } }),
              (r) => r.result === 'STEP_DONE' ? `Done: ${r.note}` : r.result === 'STARTED' ? 'Onboarding started.' : r.reason || r.result,
            )}>Continue onboarding</button>
          )}
          {ob.stage === 'READY' && (
            <button className="btn" disabled={busy} onClick={() => run(() => api(`${base}/activate`, { body: { expected_revision: ob.revision } }), () => 'Receptionist is live.')}>Activate receptionist</button>
          )}
          {status.status === 'ACTIVE' && <button className="btn-quiet" disabled={busy} onClick={() => window.confirm('Suspend? Callers will no longer reach the AI.') && run(() => api(`${base}/suspend`, { body: { reason: 'Owner pressed Suspend' } }), () => 'Suspended.')}>Suspend</button>}
          {status.status === 'SUSPENDED' && <button className="btn" disabled={busy} onClick={() => run(() => api(`${base}/resume`, { body: {} }), () => 'Verified again and resumed.')}>Resume (re-verifies first)</button>}

          <h3>Live configuration</h3>
          {status.business && (
            <dl className="kv">
              <dt>Business</dt><dd>{status.business.name}</dd>
              <dt>Hours</dt><dd>{status.business.hours}</dd>
              <dt>Greeting</dt><dd>{status.business.greeting}</dd>
              <dt>Transfer to</dt><dd>{status.transfer_number}</dd>
              <dt>FAQs</dt><dd>{status.business.faqs?.length ?? 0}</dd>
            </dl>
          )}
          <h3>Revisions</h3>
          <table className="tbl"><tbody>
            {revs.map((r) => <tr key={r.revision}><td>#{r.revision}</td><td><span className={`pill pill-${r.status.toLowerCase()}`}>{r.status}</span></td><td>{r.summary}</td></tr>)}
          </tbody></table>
        </section>
      )}

      {tab === 'calls' && out && (
        <section>
          <p className="muted small">Used {status.outbound.used}/{status.outbound.max_total} test calls · {status.outbound.today}/{status.outbound.max_per_day} in the last 24 h. Ask the assistant to record consent and prepare a call.</p>
          <h3>Approvals</h3>
          <table className="tbl"><tbody>
            {out.approvals.map((a) => (
              <tr key={a.approval_guid}><td>{a.to_number}</td><td><span className={`pill pill-${a.status.toLowerCase()}`}>{a.status}</span></td><td>{a.purpose}{a.denial_reason ? ` — ${a.denial_reason}` : ''}</td>
                <td>{a.status === 'PROPOSED' && <>
                  <button className="btn small" disabled={busy} onClick={() => window.confirm('Dial now?') && run(() => api(`${base}/outbound/${a.approval_guid}/approve`, { body: {} }), (r) => `Dialled (${r.provider_call_id || 'call started'})`)}>Dial</button>
                  <button className="btn-quiet small" disabled={busy} onClick={() => run(() => api(`${base}/outbound/${a.approval_guid}/revoke`, { body: {} }), () => 'Revoked')}>Revoke</button>
                </>}</td></tr>
            ))}
          </tbody></table>
          <h3>Consents</h3>
          <table className="tbl"><tbody>
            {out.consents.map((c) => <tr key={c.consent_guid}><td>{c.phone}</td><td>{c.purpose}</td><td>{c.revoked_at ? 'revoked' : <button className="btn-quiet small" onClick={() => run(() => api(`${base}/consents/${c.consent_guid}`, { method: 'DELETE' }), () => 'Consent revoked')}>Revoke</button>}</td></tr>)}
          </tbody></table>
          <h3>Opted out</h3>
          <ul className="plain">{out.opt_outs.map((o) => <li key={o.phone}>{o.phone} <span className="muted">· {o.source}</span></li>)}</ul>
        </section>
      )}

      {tab === 'history' && hist && (
        <section>
          <h3>Bookings</h3>
          <table className="tbl"><tbody>
            {hist.bookings.map((b) => <tr key={b.booking_id}><td>{when(b.start_at)}</td><td>{b.contact_name}</td><td className="mono">{b.booking_id}</td><td className="muted">#{b.history_seq}</td></tr>)}
          </tbody></table>
          <h3>Events <span className="muted small">(minimized; N = NATS, S3 = archived)</span></h3>
          <table className="tbl"><tbody>
            {hist.events.map((e) => (
              <tr key={e.logical_seq}><td className="muted">#{e.logical_seq}</td><td>{e.event_type}</td><td className="small">{when(e.created_at)}</td><td className="small">{e.nats_published ? 'N' : '·'} {e.s3_archived ? 'S3' : '·'}</td></tr>
            ))}
          </tbody></table>
          {hist.events.filter((e) => e.event_type === 'conversation_evidence').slice(0, 1).map((e) => (
            <div key={e.logical_seq} className="transcript"><h3>Latest redacted conversation</h3>
              {(e.minimized_payload?.lines || []).map((l: any, i: number) => <p key={i}><b>{l.role}:</b> {l.text}</p>)}
            </div>
          ))}
        </section>
      )}
    </aside>
  );
};
