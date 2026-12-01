'use client';

import { CHAT_LIMITS } from '@balitrade/shared';
import type { ChatMessageView } from '@balitrade/shared';
import { ArrowDown, Info, Lock, Send } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { Button } from '@/components/ui/button';
import { FormErrors, inputClasses } from '@/components/ui/field';
import { ApiError, apiFetch, errorKey } from '@/lib/api';
import { subscribeToConversation } from '@/lib/chat-socket';
import { dayKey, daysAgo, viewerTimeZone } from '@/lib/chat-time';

/** Safety net next to the live socket: how often the newest messages are re-read while the tab is visible. */
const POLL_LIVE_MS = 30_000;
/** Without a live socket (connecting, blocked, server restarting) the panel polls this often instead. */
const POLL_FALLBACK_MS = 4000;

/** Adds `incoming` to `current`, drops duplicates and keeps the order by time. */
function merge(current: ChatMessageView[], incoming: ChatMessageView[]): ChatMessageView[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Messages (already in time order) split into the reader's calendar days. */
function groupByDay(messages: ChatMessageView[], timeZone: string): { key: string; date: Date; messages: ChatMessageView[] }[] {
  const days: { key: string; date: Date; messages: ChatMessageView[] }[] = [];
  for (const message of messages) {
    const date = new Date(message.createdAt);
    const key = dayKey(date, timeZone);
    const last = days.at(-1);
    if (last?.key === key) last.messages.push(message);
    else days.push({ key, date, messages: [message] });
  }
  return days;
}

/** How close to the bottom (px) still counts as "reading the newest messages". */
const NEAR_BOTTOM_PX = 80;

/**
 * One conversation: the messages and the composer. Mount it with `key={conversationId}` so switching
 * conversations starts from a clean state. `closed` (a completed order) hides the composer; the API refuses
 * new messages then too, and a refusal received here closes the panel as well.
 */
export function ChatPanel({ conversationId, closed = false }: { conversationId: string; closed?: boolean }) {
  const t = useTranslations('Chat');
  const tErrors = useTranslations('Errors');
  const tCommon = useTranslations('Common');
  const format = useFormatter();
  const { user } = useAuth();
  /** Times are shown in the reader's own time zone (see lib/chat-time.ts). */
  const timeZone = useMemo(() => viewerTimeZone(), []);
  /** Set when the API answers 409 to a message: the order was completed while this panel was open. */
  const [closedByServer, setClosedByServer] = useState(false);
  const isClosed = closed || closedByServer;
  /** False once the reader scrolls up; shows the "go to the latest message" button. */
  const [atBottom, setAtBottom] = useState(true);

  const [messages, setMessages] = useState<ChatMessageView[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  /** Counts reconnects, so the polling effect re-reads right away to catch up on messages missed while offline. */
  const [reconnects, setReconnects] = useState(0);

  const listRef = useRef<HTMLDivElement>(null);
  /** True while the reader is at the bottom, so new messages scroll into view without yanking an older read position. */
  const stickToBottom = useRef(true);
  /** Scroll height before older messages were added, to keep the reading position afterwards. */
  const heightBeforePrepend = useRef<number | null>(null);
  /** Live messages that arrive while the first page is still loading; merged in when it lands. */
  const pending = useRef<ChatMessageView[]>([]);

  const path = `/conversations/${encodeURIComponent(conversationId)}/messages`;

  useEffect(() => {
    let cancelled = false;
    apiFetch<ChatMessageView[]>(path)
      .then((page) => {
        if (cancelled) return;
        setMessages(merge(page, pending.current));
        pending.current = [];
        setHasMore(page.length >= CHAT_LIMITS.pageSize);
      })
      .catch((error: unknown) => {
        console.error('Could not load messages', error);
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [path, attempt]);

  // Reading the conversation settles its notification: on opening, for every new message shown, and when the tab comes back.
  const shown = messages?.length ?? 0;
  useEffect(() => {
    if (shown === 0) return;
    const markRead = () => {
      if (document.hidden) return;
      apiFetch(`/notifications/conversations/${encodeURIComponent(conversationId)}/read`, { method: 'POST' }).catch(() => undefined);
    };
    markRead();
    document.addEventListener('visibilitychange', markRead);
    return () => document.removeEventListener('visibilitychange', markRead);
  }, [shown, conversationId]);

  // Live messages arrive over the socket; the connection state decides how much polling is still needed.
  useEffect(
    () =>
      subscribeToConversation(conversationId, {
        onEvent: (message) => {
          setMessages((current) => {
            if (current === null) {
              pending.current.push(message);
              return current;
            }
            return merge(current, [message]);
          });
        },
        onStatus: (connected) => {
          setLive(connected);
          if (connected) setReconnects((n) => n + 1);
        },
      }),
    [conversationId],
  );

  // Fetch the newest page and merge it in; failures are ignored (the next tick tries again). Nothing is fetched while the
  // tab is hidden; coming back to the tab refreshes right away, and so does every (re)connect of the socket.
  const loaded = messages !== null;
  useEffect(() => {
    if (!loaded) return;
    const refresh = () => {
      if (document.hidden) return;
      apiFetch<ChatMessageView[]>(path)
        .then((page) => setMessages((current) => merge(current ?? [], page)))
        .catch(() => undefined);
    };
    if (reconnects > 0) refresh();
    const timer = setInterval(refresh, live ? POLL_LIVE_MS : POLL_FALLBACK_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loaded, path, live, reconnects]);

  useLayoutEffect(() => {
    const element = listRef.current;
    if (!element) return;
    if (heightBeforePrepend.current !== null) {
      element.scrollTop = element.scrollHeight - heightBeforePrepend.current;
      heightBeforePrepend.current = null;
    } else if (stickToBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages]);

  const loadEarlier = useCallback(async () => {
    const oldest = messages?.[0];
    if (!oldest) return;
    try {
      const page = await apiFetch<ChatMessageView[]>(`${path}?before=${encodeURIComponent(oldest.createdAt)}`);
      heightBeforePrepend.current = listRef.current?.scrollHeight ?? null;
      stickToBottom.current = false;
      setMessages((current) => merge(current ?? [], page));
      setHasMore(page.length >= CHAT_LIMITS.pageSize);
    } catch (error) {
      console.error('Could not load earlier messages', error);
    }
  }, [messages, path]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    setSendError(null);
    try {
      const created = await apiFetch<ChatMessageView>(path, { method: 'POST', body: { body } });
      stickToBottom.current = true;
      setMessages((current) => merge(current ?? [], [created]));
      setDraft('');
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setClosedByServer(true);
      } else {
        setSendError(tErrors(errorKey(error)));
      }
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, Shift+Enter adds a new line.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  function scrollToLatest() {
    const element = listRef.current;
    if (!element) return;
    stickToBottom.current = true;
    setAtBottom(true);
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  }

  const now = new Date();

  /** "Today", "Yesterday", else the date — on the reader's calendar. */
  const dayLabel = (date: Date) => {
    const ago = daysAgo(date, now, timeZone);
    if (ago === 0) return t('today');
    if (ago === 1) return t('yesterday');
    const sameYear = dayKey(date, timeZone).slice(0, 4) === dayKey(now, timeZone).slice(0, 4);
    return format.dateTime(date, { timeZone, weekday: 'long', day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
  };

  /** The time under each message, plus the full date and time zone on hover. */
  const renderTime = (iso: string) => {
    const date = new Date(iso);
    return (
      <time
        dateTime={iso}
        title={format.dateTime(date, { timeZone, dateStyle: 'full', timeStyle: 'long' })}
        className="mt-1 text-[11px] tabular-nums text-muted"
      >
        {format.dateTime(date, { timeZone, hour: '2-digit', minute: '2-digit' })}
      </time>
    );
  };

  const renderMessage = (message: ChatMessageView) => {
    // Event messages ("Order OR-1001 requested…") have no author: a centered note instead of a bubble.
    if (message.sender.role === 'SYSTEM') {
      return (
        <div key={message.id} className="flex flex-col items-center">
          <p className="max-w-[90%] whitespace-pre-wrap break-words rounded-card border border-border bg-card px-3 py-2 text-center text-xs text-muted">
            {message.body}
          </p>
          {renderTime(message.createdAt)}
        </div>
      );
    }
    const own = message.sender.id === user?.id;
    const admin = message.sender.role === 'ADMIN';
    return (
      <div key={message.id} className={`flex flex-col ${own ? 'items-end' : 'items-start'}`}>
        <p className="mb-1 flex items-center gap-1.5 text-xs text-muted">
          <span className="font-semibold text-text">{own ? t('you') : message.sender.name}</span>
          {!own && !admin ? <span>· {t(`roles.${message.sender.role}`)}</span> : null}
          {!own && admin ? (
            <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-px text-[11px] font-medium text-primary">
              {t('adminLabel')}
            </span>
          ) : null}
        </p>
        <p
          className={`max-w-[85%] whitespace-pre-wrap break-words rounded-card px-3.5 py-2 text-sm ${
            own ? 'bg-primary text-white' : admin ? 'border border-primary/20 bg-primary/5 text-text' : 'border border-border bg-card text-text'
          }`}
        >
          {message.body}
        </p>
        {renderTime(message.createdAt)}
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <p className="flex shrink-0 items-start gap-2 border-b border-info/20 bg-info/5 px-4 py-2.5 text-xs text-info">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {t('adminBanner')}
      </p>

      <div className="relative min-h-48 flex-1">
        <div
          ref={listRef}
          onScroll={(event) => {
            const el = event.currentTarget;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
            stickToBottom.current = near;
            setAtBottom(near);
          }}
          className="absolute inset-0 space-y-3 overflow-y-auto overscroll-contain bg-background px-4 py-4"
          role="log"
          aria-live="polite"
          aria-label={t('title')}
          aria-busy={messages === null && !loadFailed}
        >
          {loadFailed ? (
            <div role="alert" className="flex flex-col items-start gap-3">
              <p className="text-error">{t('loadError')}</p>
              <Button
                variant="secondary"
                onClick={() => {
                  setLoadFailed(false);
                  setAttempt((n) => n + 1);
                }}
              >
                {tCommon('retry')}
              </Button>
            </div>
          ) : messages === null ? (
            <p className="text-sm text-muted">{t('loading')}</p>
          ) : (
            <>
              {hasMore ? (
                <div className="text-center">
                  <Button variant="ghost" className="h-9 px-3 text-xs" onClick={() => void loadEarlier()}>
                    {t('loadEarlier')}
                  </Button>
                </div>
              ) : null}
              {messages.length === 0 ? <p className="py-8 text-center text-sm text-muted">{t('empty')}</p> : null}
              {groupByDay(messages, timeZone).map((day) => (
                // One section per day, like a phone messenger. Its label sticks to the top only while that day is on screen,
                // because a sticky element never leaves its own section.
                <section key={day.key} aria-label={dayLabel(day.date)} className="space-y-3">
                  <div className="sticky -top-4 z-10 -mx-4 flex justify-center bg-background px-4 pb-1 pt-2">
                    <span className="rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted">{dayLabel(day.date)}</span>
                  </div>
                  {day.messages.map(renderMessage)}
                </section>
              ))}
            </>
          )}
        </div>

        {!atBottom && messages && messages.length > 0 ? (
          <button
            type="button"
            onClick={scrollToLatest}
            aria-label={t('scrollToLatest')}
            title={t('scrollToLatest')}
            className="absolute bottom-3 right-4 z-20 flex h-10 w-10 items-center justify-center rounded-full border border-border-strong bg-card text-primary shadow-lg shadow-black/5 hover:bg-surface focus-visible:outline-2 focus-visible:outline-primary"
          >
            <ArrowDown className="h-5 w-5" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {isClosed ? (
        <div role="status" className="flex shrink-0 items-start gap-3 border-t border-border bg-surface p-4">
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <div>
            <p className="text-sm font-semibold text-text">{t('closedTitle')}</p>
            <p className="mt-0.5 text-sm text-muted">{t('closedText')}</p>
          </div>
        </div>
      ) : (
        <form onSubmit={(event) => void send(event)} className="shrink-0 space-y-2 border-t border-border bg-card p-3">
          <FormErrors messages={sendError ? [sendError] : []} />
          <label htmlFor={`chat-input-${conversationId}`} className="sr-only">
            {t('messageLabel')}
          </label>
          <div className="flex items-end gap-2">
            <textarea
              id={`chat-input-${conversationId}`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              rows={2}
              maxLength={CHAT_LIMITS.bodyMax}
              placeholder={t('placeholder')}
              className={`${inputClasses} resize-none`}
            />
            <Button type="submit" disabled={sending || draft.trim() === ''} aria-label={t('send')} className="shrink-0 px-4">
              <Send className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">{sending ? t('sending') : t('send')}</span>
            </Button>
          </div>
          <p className="text-xs text-muted">{t('writeHint')}</p>
        </form>
      )}
    </div>
  );
}
