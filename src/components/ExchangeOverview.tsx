import { useEffect, useRef, useState } from 'react';
import { exchangeApi, ExchangeApiError } from '../lib/exchangeApi';
import type { ExchangeQueueStatus } from '../lib/exchangeTypes';
import { Alert, Button, Icon } from './ui';
import './ExchangeTools.css';

interface Props { configured: boolean; active?: boolean; }
type Health = Awaited<ReturnType<typeof exchangeApi.health>>;
type Announcement = Awaited<ReturnType<typeof exchangeApi.announcement>>;

function message(error: unknown) { return error instanceof Error ? error.message : 'Не удалось получить данные сервиса.'; }
function retrySeconds(error: unknown, fallback: number) {
  return error instanceof ExchangeApiError && typeof error.retryAfter === 'number' ? Math.max(1, error.retryAfter) : fallback;
}
function validQueue(value: unknown): value is ExchangeQueueStatus {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return data.status === 'ok' && Number.isInteger(data.pending_count) && (data.pending_count as number) >= 0 && typeof data.at === 'string';
}

export default function ExchangeOverview({ configured, active = true }: Props) {
  const [health, setHealth] = useState<Health | null>(null);
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  const [metadataError, setMetadataError] = useState('');
  const [metadataBusy, setMetadataBusy] = useState(false);
  const [metadataVersion, setMetadataVersion] = useState(0);
  const [queue, setQueue] = useState<ExchangeQueueStatus | null>(null);
  const [queueError, setQueueError] = useState('');
  const [queueMode, setQueueMode] = useState<'connecting' | 'live' | 'polling'>('connecting');
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const refreshQueue = useRef<(() => void) | null>(null);
  const metadataRetryAt = useRef(0);
  const queueRetryAt = useRef(0);

  useEffect(() => {
    if (!configured || !active) return;
    const controller = new AbortController();
    setMetadataBusy(true);
    void Promise.allSettled([exchangeApi.health(controller.signal), exchangeApi.announcement(controller.signal)]).then(results => {
      if (controller.signal.aborted) return;
      const errors: string[] = [];
      const connection = results[0];
      const notice = results[1];
      if (connection.status === 'fulfilled') setHealth(connection.value);
      else { setHealth(null); errors.push(message(connection.reason)); metadataRetryAt.current = Math.max(metadataRetryAt.current, Date.now() + retrySeconds(connection.reason, 0) * 1000); }
      if (notice.status === 'fulfilled') setAnnouncement(notice.value);
      else { errors.push(message(notice.reason)); metadataRetryAt.current = Math.max(metadataRetryAt.current, Date.now() + retrySeconds(notice.reason, 0) * 1000); }
      if (errors.length) { setRetryAt(previous => Math.max(previous, metadataRetryAt.current)); setNow(Date.now()); }
      setMetadataError([...new Set(errors)].join(' '));
      setMetadataBusy(false);
    });
    return () => controller.abort();
  }, [configured, active, metadataVersion]);

  useEffect(() => {
    if (!configured || !active) return;
    let alive = true;
    let source: EventSource | null = null;
    let request: AbortController | null = null;
    let pollingTimer: number | null = null;
    let polling = false;
    let eventVersion = 0;
    let lastEventAt = Date.now();
    let blockedUntil = queueRetryAt.current;

    const clearTimer = () => { if (pollingTimer !== null) window.clearTimeout(pollingTimer); pollingTimer = null; };
    const closeStream = () => { source?.close(); source = null; };
    const schedulePoll = (delay: number) => {
      clearTimer();
      if (!alive || !polling || document.hidden) return;
      pollingTimer = window.setTimeout(() => { pollingTimer = null; void query(); }, delay);
    };

    async function query() {
      if (!alive || request || document.hidden || Date.now() < blockedUntil) return;
      const controller = new AbortController();
      const version = eventVersion;
      request = controller;
      let delay = 15_000;
      try {
        const response = await exchangeApi.queueStatus(controller.signal);
        if (!alive || controller.signal.aborted) return;
        if (!validQueue(response)) throw new Error('Сервис вернул неполный статус очереди.');
        if (version === eventVersion) setQueue(response);
        blockedUntil = 0; queueRetryAt.current = 0;
        setQueueError(''); setRetryAt(metadataRetryAt.current > Date.now() ? metadataRetryAt.current : 0);
      } catch (error) {
        if (!alive || controller.signal.aborted) return;
        delay = retrySeconds(error, 15) * 1000;
        blockedUntil = Date.now() + delay;
        queueRetryAt.current = blockedUntil;
        setRetryAt(Math.max(blockedUntil, metadataRetryAt.current)); setNow(Date.now()); setQueueError(message(error));
        polling = true; closeStream(); setQueueMode('polling');
      } finally {
        if (request === controller) request = null;
        if (alive && !controller.signal.aborted) schedulePoll(delay);
      }
    }

    function fallback() {
      if (!alive) return;
      closeStream(); polling = true; setQueueMode('polling');
      if (!request) {
        if (Date.now() < blockedUntil) schedulePoll(blockedUntil - Date.now());
        else void query();
      }
    }

    function connect() {
      if (!alive || document.hidden) return;
      clearTimer(); closeStream(); polling = false; setQueueMode('connecting');
      lastEventAt = Date.now();
      if (Date.now() < blockedUntil) { polling = true; setQueueMode('polling'); schedulePoll(blockedUntil - Date.now()); return; }
      if (typeof EventSource === 'undefined') { fallback(); return; }
      const currentSource = new EventSource(exchangeApi.queueEventsUrl);
      source = currentSource;
      currentSource.addEventListener('open', () => { if (alive && source === currentSource) { lastEventAt = Date.now(); setQueueMode('live'); } });
      currentSource.addEventListener('queue_status', event => {
        if (!alive || source !== currentSource) return;
        try {
          const value: unknown = JSON.parse((event as MessageEvent<string>).data);
          if (!validQueue(value)) throw new Error('Invalid queue event');
          eventVersion += 1; lastEventAt = Date.now();
          setQueue(value); setQueueError(''); setQueueMode('live');
        } catch { fallback(); }
      });
      currentSource.addEventListener('ping', () => { if (source === currentSource) lastEventAt = Date.now(); });
      currentSource.addEventListener('error', () => { if (source === currentSource) fallback(); });
      void query();
    }

    function visibilityChanged() {
      clearTimer();
      if (document.hidden) { closeStream(); request?.abort(); request = null; }
      else connect();
    }

    refreshQueue.current = () => { if (Date.now() >= blockedUntil) void query(); };
    document.addEventListener('visibilitychange', visibilityChanged);
    const watchdog = window.setInterval(() => { if (!document.hidden && source && Date.now() - lastEventAt > 40_000) fallback(); }, 5000);
    connect();
    return () => {
      alive = false; clearTimer(); closeStream(); request?.abort();
      window.clearInterval(watchdog); document.removeEventListener('visibilitychange', visibilityChanged);
      refreshQueue.current = null;
    };
  }, [configured, active]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  if (!configured) return null;
  const retryRemaining = Math.max(0, Math.ceil((retryAt - now) / 1000));
  return <section className="exchange-overview" aria-label="Состояние Exchange Station">
    <div className="exchange-overview__row">
      <span className={`exchange-overview__connection${health?.status === 'ok' ? ' is-connected' : ''}`}><span aria-hidden="true" />{metadataBusy && !health ? 'Проверяем подключение…' : health?.status === 'ok' ? 'Exchange Station подключён' : 'Подключение ещё не подтверждено'}</span>
      {active ? <span className="exchange-overview__queue" role="status"><Icon name="clock" size={14} />{queue ? `В очереди: ${queue.pending_count}` : 'Загружаем очередь…'}<span className="exchange-overview__mode">{queueMode === 'live' ? 'Онлайн' : queueMode === 'polling' ? 'Обновление каждые 15 сек.' : 'Подключаем обновления'}</span></span> : null}
      <Button type="button" variant="ghost" loading={metadataBusy} disabled={metadataBusy || retryRemaining > 0} aria-label="Обновить состояние Exchange Station" onClick={() => {
        if (Date.now() >= metadataRetryAt.current) setMetadataVersion(version => version + 1);
        refreshQueue.current?.();
      }}><Icon name="refresh" size={15} /></Button>
    </div>
    {announcement?.enabled && announcement.content.trim() ? <div className="exchange-overview__announcement"><Alert tone="info"><span className="exchange-overview__announcement-text">{announcement.content}</span>{announcement.updated_at ? <span className="exchange-overview__notice-date">Объявление поставщика: {announcement.updated_at}</span> : null}</Alert></div> : null}
    {metadataError ? <Alert tone="warning">{metadataError}{retryRemaining > 0 ? ` Следующая проверка через ${retryRemaining} сек.` : ''}</Alert> : null}
    {active && queueError ? <Alert tone="warning">{queueError}{queue ? ' Показаны последние полученные данные очереди.' : ''}{retryRemaining > 0 ? ` Следующая проверка через ${retryRemaining} сек.` : ''}</Alert> : null}
    {active && queue?.at ? <p className="field-hint exchange-overview__updated">Время обновления у поставщика: <time dateTime={queue.at}>{queue.at}</time></p> : null}
  </section>;
}
