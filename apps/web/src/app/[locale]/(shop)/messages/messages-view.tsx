'use client';

import type { AuthUser, ConversationView } from '@balitrade/shared';
import { isAdmin } from '@balitrade/shared';
import { ArrowLeft, ImageOff } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { LoginGate } from '@/components/auth/login-gate';
import { ChatPanel } from '@/components/chat/chat-panel';
import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { apiFetch } from '@/lib/api';
import { subscribeToInbox } from '@/lib/chat-socket';
import { daysAgo, viewerTimeZone } from '@/lib/chat-time';

/** Re-read interval with a live socket (safety net) and without one. */
const REFRESH_LIVE_MS = 60_000;
const REFRESH_FALLBACK_MS = 8000;

export function MessagesView() {
  return <LoginGate>{(user) => <Inbox user={user} />}</LoginGate>;
}

function Inbox({ user }: { user: AuthUser }) {
  const t = useTranslations('Chat');
  const tCommon = useTranslations('Common');
  const format = useFormatter();
  const selectedId = useSearchParams().get('c');
  const [conversations, setConversations] = useState<ConversationView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [live, setLive] = useState(false);
  /** Bumped by every `conversation:updated` signal (and reconnect), which re-reads the list right away. */
  const [signal, setSignal] = useState(0);

  useEffect(
    () =>
      subscribeToInbox({
        onEvent: () => setSignal((n) => n + 1),
        onStatus: (connected) => {
          setLive(connected);
          if (connected) setSignal((n) => n + 1);
        },
      }),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      apiFetch<ConversationView[]>('/conversations')
        .then((list) => {
          if (!cancelled) setConversations(list);
        })
        .catch((error: unknown) => {
          console.error('Could not load conversations', error);
          if (!cancelled) setFailed(true);
        });
    void load();
    // Keep the list (previews, order) fresh while the tab is visible, and refresh as soon as the tab is shown again.
    const refresh = () => {
      if (!document.hidden) void load();
    };
    const timer = setInterval(refresh, live ? REFRESH_LIVE_MS : REFRESH_FALLBACK_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [attempt, live, signal]);

  const admin = isAdmin(user.roles);
  const selected = conversations?.find((conversation) => conversation.id === selectedId) ?? null;

  /** Who the viewer is talking with; admins see both sides. */
  const counterpart = (conversation: ConversationView): string => {
    if (admin) return t('adminLine', { buyer: conversation.buyer.name, seller: conversation.seller.displayName });
    return conversation.buyer.id === user.id ? conversation.seller.displayName : conversation.buyer.name;
  };

  /** What the conversation is about: the product asked about, or the order. */
  const subject = (conversation: ConversationView): string =>
    conversation.product?.title ?? (conversation.order ? t('orderTitle', { code: conversation.order.code }) : t('conversation'));

  /** Like the chat itself: the time today, "Yesterday", else the date — in the reader's own time zone. */
  const timeZone = useMemo(() => viewerTimeZone(), []);
  const formatWhen = (iso: string) => {
    const date = new Date(iso);
    const ago = daysAgo(date, new Date(), timeZone);
    if (ago === 0) return format.dateTime(date, { timeZone, hour: '2-digit', minute: '2-digit' });
    if (ago === 1) return t('yesterday');
    return format.dateTime(date, { timeZone, dateStyle: 'medium' });
  };

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:py-10">
      <h1 className="text-2xl font-semibold tracking-tight text-text">{t('title')}</h1>

      {failed ? (
        <div role="alert" className="mt-6 flex flex-col items-start gap-3">
          <p className="text-error">{t('loadError')}</p>
          <Button
            variant="secondary"
            onClick={() => {
              setFailed(false);
              setConversations(null);
              setAttempt((n) => n + 1);
            }}
          >
            {tCommon('retry')}
          </Button>
        </div>
      ) : conversations === null ? (
        <p className="mt-6 text-muted" aria-busy="true">
          {t('loading')}
        </p>
      ) : conversations.length === 0 ? (
        <p className="mt-6 rounded-card border border-border bg-card px-5 py-10 text-center text-muted">{t('inboxEmpty')}</p>
      ) : (
        // The inbox has a fixed height on every screen, so a long chat scrolls inside its panel instead of stretching the page
        // (on phones it used to grow with the conversation, leaving only its first messages in view).
        <div className="mt-6 grid h-[calc(100dvh-15rem)] min-h-[24rem] grid-rows-[minmax(0,1fr)] gap-4 md:h-[calc(100dvh-14rem)] md:min-h-[28rem] md:grid-cols-[320px_1fr]">
          <ul className={`${selected ? 'hidden md:block' : ''} min-h-0 space-y-2 overflow-y-auto`} aria-label={t('title')}>
            {conversations.map((conversation) => {
              const active = conversation.id === selectedId;
              return (
                <li key={conversation.id}>
                  <Link
                    href={`/messages?c=${conversation.id}`}
                    aria-current={active ? 'true' : undefined}
                    className={`flex gap-3 rounded-card border p-3 transition hover:border-primary focus-visible:outline-2 focus-visible:outline-primary ${
                      active ? 'border-primary bg-primary/5' : 'border-border bg-card'
                    }`}
                  >
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-background text-muted">
                      {conversation.product?.coverUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element -- remote R2 image, sized by CSS
                        <img src={conversation.product.coverUrl} alt="" className="h-full w-full object-cover" />
                      ) : (
                        <ImageOff className="h-5 w-5" aria-hidden="true" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-text">{counterpart(conversation)}</span>
                        {conversation.lastMessageAt ? (
                          <span className="shrink-0 text-[11px] text-muted">{formatWhen(conversation.lastMessageAt)}</span>
                        ) : null}
                      </span>
                      <span className="block truncate text-xs text-muted">{subject(conversation)}</span>
                      <span className="block truncate text-sm text-text">
                        {conversation.lastMessage ? conversation.lastMessage.body : <span className="text-muted">{t('noMessagesYet')}</span>}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>

          <section
            className={`${selected ? 'flex' : 'hidden md:flex'} min-h-0 flex-col overflow-hidden rounded-card border border-border bg-card`}
            aria-label={selected ? counterpart(selected) : t('pickOne')}
          >
            {selected ? (
              <>
                <header className="flex items-center gap-3 border-b border-border px-4 py-3">
                  <Link href="/messages" className="rounded-button p-1.5 text-muted hover:bg-background hover:text-text md:hidden" aria-label={t('backToList')}>
                    <ArrowLeft className="h-5 w-5" aria-hidden="true" />
                  </Link>
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate text-base font-semibold text-text">{counterpart(selected)}</h2>
                    <p className="truncate text-xs text-muted">{subject(selected)}</p>
                  </div>
                  {selected.order ? (
                    <Link href={`/orders/${selected.order.id}`} className="shrink-0 text-sm font-semibold text-primary hover:underline">
                      {t('viewOrder')}
                    </Link>
                  ) : selected.product ? (
                    <Link href={`/products/${selected.product.id}`} className="shrink-0 text-sm font-semibold text-primary hover:underline">
                      {t('viewProduct')}
                    </Link>
                  ) : null}
                </header>
                <div className="min-h-0 flex-1">
                  <ChatPanel key={selected.id} conversationId={selected.id} closed={selected.closed} />
                </div>
              </>
            ) : (
              <p className="m-auto px-6 text-center text-muted">{t('pickOne')}</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
