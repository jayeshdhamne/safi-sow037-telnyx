import { useMemo, useState, type FC } from 'react';
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ChatModelAdapter,
  type TextMessagePartComponent,
  type ToolCallMessagePartComponent,
} from '@assistant-ui/react';
import { api, refreshPanels, type Card } from './api';

// ─── Model adapter: every turn goes to the Office backend, never to a model directly ───
function officeAdapter(instanceId: string): ChatModelAdapter {
  return {
    async run({ messages, abortSignal }) {
      const plain = messages.map((m) => ({
        role: m.role,
        content: m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n'),
      })).filter((m) => m.content);
      const r = await api<{ reply: string; cards: Card[]; security_blocked?: boolean }>(
        `/api/instances/${instanceId}/chat`, { body: { messages: plain }, signal: abortSignal },
      );
      refreshPanels();
      return {
        content: [
          { type: 'text' as const, text: r.reply },
          ...r.cards.map((card) => ({
            type: 'tool-call' as const,
            toolCallId: card.id,
            toolName: 'office_card',
            args: card as any,
            argsText: JSON.stringify(card),
            result: { shown: true },
          })),
        ],
      };
    },
  };
}

// Minimal **bold** + line-break rendering for assistant text (no HTML injection).
const RichText: TextMessagePartComponent = ({ text }) => (
  <p className="msg-text">
    {text.split(/(\*\*[^*]+\*\*)/g).map((seg, i) =>
      seg.startsWith('**') && seg.endsWith('**') ? <strong key={i}>{seg.slice(2, -2)}</strong> : <span key={i}>{seg}</span>,
    )}
  </p>
);

const ACTION_LABEL: Record<string, string> = {
  activate: 'Activate', reject: 'Reject', dial: 'Approve & dial', revoke: 'Revoke', confirm: 'Confirm', dismiss: 'Dismiss',
};

// ─── Approval card (rendered as an assistant-ui tool-call part) ────────────────
const OfficeCard: ToolCallMessagePartComponent<Card> = ({ args }) => {
  const card = args;
  const [state, setState] = useState<{ busy?: boolean; done?: string; error?: string }>({});
  const instanceId = (window as any).__safiInstance as string;

  async function act(action: string) {
    if (action === 'dial' && !window.confirm('Dial this number now? The person must have agreed to this call.')) return;
    setState({ busy: true });
    try {
      const r = await api(`/api/instances/${instanceId}/cards/act`, {
        body: { card_id: card.id, kind: card.kind, action, revision: card.revision, approval_guid: card.approval_guid },
      });
      setState({ done: `${ACTION_LABEL[action] || action}: ${r?.status || 'done'}` });
      refreshPanels();
    } catch (e: any) {
      setState({ error: e.message });
    }
  }

  const checks: { check: string; passed: boolean; detail: string }[] | undefined = card.details?.verification;
  return (
    <div className={`card card-${card.kind}`}>
      <div className="card-title">{card.title}</div>
      {card.details?.changes && <ul className="card-list">{card.details.changes.map((c: string) => <li key={c}>{c}</li>)}</ul>}
      {card.details?.purpose && <div className="card-row">Purpose: {card.details.purpose}</div>}
      {card.details?.reason && <div className="card-row warn">Reason: {card.details.reason}</div>}
      {card.details?.evidence && <div className="card-row">Consent evidence: {card.details.evidence}</div>}
      {checks && (
        <ul className="checks">
          {checks.map((c) => (
            <li key={c.check} className={c.passed ? 'ok' : 'bad'} title={c.detail}>{c.passed ? '✓' : '✗'} {c.check.replace('answers:', 'answers “') + (c.check.startsWith('answers:') ? '”' : '')}</li>
          ))}
        </ul>
      )}
      {state.done ? <div className="card-done">{state.done}</div> : (
        <div className="card-actions">
          {card.actions.map((a) => (
            <button key={a} disabled={state.busy} className={a === 'reject' || a === 'revoke' || a === 'dismiss' ? 'btn-quiet' : 'btn'} onClick={() => act(a)}>
              {ACTION_LABEL[a] || a}
            </button>
          ))}
        </div>
      )}
      {state.error && <div className="card-error">{state.error}</div>}
    </div>
  );
};

const UserMessage: FC = () => (
  <MessagePrimitive.Root className="msg msg-user">
    <MessagePrimitive.Parts components={{ Text: RichText }} />
  </MessagePrimitive.Root>
);

const AssistantMessage: FC = () => (
  <MessagePrimitive.Root className="msg msg-assistant">
    <MessagePrimitive.Parts components={{ Text: RichText, tools: { by_name: { office_card: OfficeCard } } }} />
    <MessagePrimitive.Error>
      <div className="card-error">The Office could not answer. Check the connection and try again.</div>
    </MessagePrimitive.Error>
  </MessagePrimitive.Root>
);

export const Chat: FC<{ instanceId: string }> = ({ instanceId }) => {
  (window as any).__safiInstance = instanceId;
  const adapter = useMemo(() => officeAdapter(instanceId), [instanceId]);
  const runtime = useLocalRuntime(adapter);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="thread">
        <ThreadPrimitive.Viewport className="viewport">
          <ThreadPrimitive.Empty>
            <div className="empty">
              <h2>Your office assistant</h2>
              <p>Ask in plain words, for example:</p>
              <ul>
                <li>“What does this cost me each month?”</li>
                <li>“Add an FAQ: do you have parking? Yes, free parking behind the building.”</li>
                <li>“Change the transfer number to +1 346 …”</li>
                <li>“Record consent for +1 346 … to confirm their appointment, they agreed on today's call.”</li>
              </ul>
              <p className="muted">Never type passwords or API keys here.</p>
            </div>
          </ThreadPrimitive.Empty>
          <ThreadPrimitive.Messages>
            {({ message }) => (message.role === 'user' ? <UserMessage /> : <AssistantMessage />)}
          </ThreadPrimitive.Messages>
        </ThreadPrimitive.Viewport>
        <ComposerPrimitive.Root className="composer">
          <ComposerPrimitive.Input className="composer-input" placeholder="Message your office assistant…" autoFocus />
          <ComposerPrimitive.Send className="btn">Send</ComposerPrimitive.Send>
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
};
