import { useEffect, useState, type FC, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { Chat } from './Chat';
import { Panel } from './Panel';

type Me = { owner: { owner_guid: string; email: string }; instances: { instance_guid: string; provider_assistant_id: string; assigned_number: string; status: string }[] };

const Login: FC<{ onDone: () => void }> = ({ onDone }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr('');
    try { await api('/api/auth/login', { body: { email, password } }); onDone(); }
    catch (x: any) { setErr(x.status === 401 ? 'Email or password is wrong.' : x.message); }
  }
  return (
    <form className="login" onSubmit={submit}>
      <h1>SAFI Office</h1>
      <p className="muted">Sign in as the Owner.</p>
      <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
      <input type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
      <button className="btn" type="submit">Sign in</button>
      {err && <p className="bad">{err}</p>}
    </form>
  );
};

export const App: FC = () => {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<'loading' | 'out' | 'in'>('loading');
  const [inst, setInst] = useState<string>('');

  async function load() {
    try {
      const m = await api<Me>('/api/me');
      setMe(m); setState('in');
      setInst((cur) => cur || m.instances.find((i) => i.status === 'ACTIVE')?.instance_guid || m.instances[0]?.instance_guid || '');
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setState('out'); else setState('out');
    }
  }
  useEffect(() => {
    load();
    const on = () => { api<Me>('/api/me').then(setMe).catch(() => {}); };
    window.addEventListener('safi-refresh', on);
    return () => window.removeEventListener('safi-refresh', on);
  }, []);

  if (state === 'loading') return <div className="center muted">Loading…</div>;
  if (state === 'out' || !me) return <Login onDone={load} />;

  return (
    <div className="app">
      <header className="top">
        <strong>SAFI Office</strong>
        {me.instances.length > 1 && (
          <select value={inst} onChange={(e) => setInst(e.target.value)}>
            {me.instances.map((i) => <option key={i.instance_guid} value={i.instance_guid}>{i.assigned_number} · {i.provider_assistant_id.slice(0, 18)}… · {i.status}</option>)}
          </select>
        )}
        <span className="grow" />
        <span className="muted">{me.owner.email}</span>
        <button className="btn-quiet small" onClick={async () => { await api('/api/auth/logout', { body: {} }).catch(() => {}); setMe(null); setState('out'); }}>Sign out</button>
      </header>
      {inst ? (
        <main className="main" key={inst}>
          <Chat instanceId={inst} />
          <Panel instanceId={inst} />
        </main>
      ) : <div className="center">No receptionist is registered for this Owner yet. Run <code>node scripts/bootstrap.js</code> on the server.</div>}
    </div>
  );
};
