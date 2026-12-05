import { useEffect, useId, useState } from 'react';
import { api } from '../lib/api';
import type { InventoryItem, Vendor } from '../lib/types';
import { Alert, Button, Icon } from './ui';
import './InventoryPanel.css';

interface InventoryPanelProps {
  configured: boolean;
  vendor?: Vendor;
  plan?: string;
  active?: boolean;
  preview?: boolean;
  presentation?: 'card' | 'embedded';
}

interface InventoryState {
  vendor: Vendor;
  items: InventoryItem[] | null;
  busy: boolean;
  error: string;
  updatedAt: number | null;
}

const vendorNames: Record<Vendor, string> = { claude: 'Claude', chatgpt: 'ChatGPT', grok: 'Grok' };

function normalizePlanName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function matchingPlanIndex(items: InventoryItem[] | null, plan?: string): number | null {
  if (!items || !plan) return null;
  const normalizedPlan = normalizePlanName(plan);
  if (!normalizedPlan) return null;
  let matched: number | null = null;
  for (let index = 0; index < items.length; index += 1) {
    if (normalizePlanName(items[index].name) !== normalizedPlan) continue;
    // Duplicate names cannot identify one inventory entry confidently.
    if (matched !== null) return null;
    matched = index;
  }
  return matched;
}

export default function InventoryPanel({ configured, vendor: fixedVendor, plan, active = true, preview = false, presentation = 'card' }: InventoryPanelProps) {
  const [selectedVendor, setSelectedVendor] = useState<Vendor>('claude');
  const vendor = fixedVendor ?? selectedVendor;
  const [state, setState] = useState<InventoryState>(() => ({ vendor, items: null, busy: false, error: '', updatedAt: null }));
  const [version, setVersion] = useState(0);
  const headingId = useId();
  const vendorSelectId = useId();

  useEffect(() => {
    if (!configured || !active || preview) {
      setState(previous => ({
        vendor,
        items: configured && !preview && previous.vendor === vendor ? previous.items : null,
        updatedAt: configured && !preview && previous.vendor === vendor ? previous.updatedAt : null,
        busy: false,
        error: '',
      }));
      return;
    }

    let alive = true;
    let timer: number | null = null;
    let controller: AbortController | null = null;

    function clearTimer() {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    }

    function scheduleRefresh() {
      clearTimer();
      if (!alive || document.visibilityState !== 'visible') return;
      timer = window.setTimeout(() => { timer = null; void refresh(); }, 60_000);
    }

    async function refresh() {
      if (!alive || controller || document.visibilityState !== 'visible') return;
      const requestController = new AbortController();
      controller = requestController;
      setState(previous => ({
        vendor,
        items: previous.vendor === vendor ? previous.items : null,
        updatedAt: previous.vendor === vendor ? previous.updatedAt : null,
        busy: true,
        error: '',
      }));

      try {
        const items = await api.inventory(vendor, requestController.signal);
        if (!alive || requestController.signal.aborted) return;
        if (!Array.isArray(items)) throw new Error('Сервис вернул неполные данные о наличии. Попробуйте обновить их.');
        setState({ vendor, items, busy: false, error: '', updatedAt: Date.now() });
      } catch (cause) {
        if (!alive || requestController.signal.aborted) return;
        setState(previous => ({
          vendor,
          items: previous.vendor === vendor ? previous.items : null,
          updatedAt: previous.vendor === vendor ? previous.updatedAt : null,
          busy: false,
          error: cause instanceof Error ? cause.message : 'Не удалось загрузить наличие тарифов.',
        }));
      } finally {
        if (controller === requestController) controller = null;
        if (alive && !requestController.signal.aborted) scheduleRefresh();
      }
    }

    function visibilityChanged() {
      clearTimer();
      if (document.visibilityState !== 'visible') {
        controller?.abort();
        controller = null;
        setState(previous => previous.vendor === vendor ? { ...previous, busy: false } : previous);
        return;
      }
      void refresh();
    }

    // Avoid showing the previous platform while the new request starts.
    setState(previous => previous.vendor === vendor ? previous : { vendor, items: null, busy: false, error: '', updatedAt: null });
    document.addEventListener('visibilitychange', visibilityChanged);
    void refresh();

    return () => {
      alive = false;
      clearTimer();
      controller?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [configured, active, preview, vendor, version]);

  // Tagging data with its platform also prevents an old response flashing for one render.
  const current = state.vendor === vendor ? state : null;
  const items = current?.items ?? null;
  const busy = current?.busy ?? false;
  const error = current?.error ?? '';
  const updatedAt = current?.updatedAt ?? null;
  const matchingIndex = matchingPlanIndex(items, plan);
  const canRefresh = configured && active && !preview;
  const updateTime = updatedAt === null ? null : new Date(updatedAt);

  return (
    <section className={presentation === 'embedded' ? 'inventory-panel inventory-panel--embedded' : 'card-panel inventory-panel'} aria-labelledby={headingId} aria-busy={busy || undefined}>
      <div className="inventory-panel__header">
        <h2 id={headingId}>Наличие тарифов{fixedVendor ? ` ${vendorNames[vendor]}` : ''}</h2>
        {!preview ? (
          <Button type="button" variant="ghost" className="inventory-panel__refresh" loading={busy} disabled={!canRefresh || busy} onClick={() => setVersion(previous => previous + 1)} aria-label="Обновить наличие тарифов" title="Обновить наличие">
            {!busy ? <Icon name="refresh" size={15} /> : null}
          </Button>
        ) : null}
      </div>

      {!fixedVendor ? (
        <div className="inventory-panel__selector field">
          <label htmlFor={vendorSelectId}>Платформа</label>
          <select id={vendorSelectId} className="input" value={selectedVendor} onChange={event => setSelectedVendor(event.target.value as Vendor)}>
            <option value="claude">Claude</option>
            <option value="chatgpt">ChatGPT</option>
            <option value="grok">Grok</option>
          </select>
        </div>
      ) : null}

      {preview ? (
        <p className="inventory-panel__message">Наличие появится после проверки ключа.</p>
      ) : !configured ? (
        <p className="inventory-panel__message">Сервис ещё не подключён. Наличие появится после подключения.</p>
      ) : (
        <>
          <p className="inventory-panel__intro">Запасы ключей по данным сервиса. Проверенный ключ можно активировать независимо от текущих запасов.</p>
          {error ? (
            <div className="inventory-panel__error">
              <Alert tone="warning">{error}{items ? ' Показаны последние полученные данные.' : ''}</Alert>
              <Button type="button" variant="secondary" className="inventory-panel__retry" disabled={!canRefresh || busy} onClick={() => setVersion(previous => previous + 1)}>Повторить загрузку</Button>
            </div>
          ) : null}

          {items === null ? (
            <p className="inventory-panel__message" role="status">{busy ? 'Загружаем наличие тарифов…' : error ? 'Актуальные данные пока недоступны.' : 'Данные загрузятся при открытой странице.'}</p>
          ) : items.length === 0 ? (
            <p className="inventory-panel__message" role="status">Сервис пока не вернул тарифы для {vendorNames[vendor]}.</p>
          ) : (
            <>
              {plan ? <p className="inventory-panel__plan-note">{matchingIndex !== null ? 'Тариф вашего ключа выделен в таблице.' : `Название «${plan}» не удалось однозначно сопоставить с запасами. Показаны все тарифы ${vendorNames[vendor]}.`}</p> : null}
              <div className="table-wrap inventory-panel__table-wrap">
                <table className="results-table inventory-panel__table">
                  <caption className="inventory-panel__sr-only">Запасы ключей {vendorNames[vendor]} по данным сервиса</caption>
                  <thead><tr><th scope="col">Тариф</th><th scope="col">Наличие</th><th scope="col">Ключей</th></tr></thead>
                  <tbody>{items.map((item, index) => (
                    <tr key={`${item.name}-${index}`} className={matchingIndex === index ? 'inventory-panel__matching-plan' : undefined}>
                      <td>{item.name}{matchingIndex === index ? <span className="inventory-panel__plan-badge">Ваш тариф</span> : null}</td>
                      <td><span className={`availability availability--${item.level} inventory-panel__availability inventory-panel__availability--${item.level}`}><span />{item.level === 'high' ? 'В наличии' : item.level === 'low' ? 'Заканчивается' : 'Нет в наличии'}</span></td>
                      <td>{item.count}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </>
          )}

          {updateTime ? <p className="inventory-panel__updated">{busy ? 'Обновляем данные… ' : error ? 'Последнее обновление: ' : 'Обновлено: '}<time dateTime={updateTime.toISOString()}>{updateTime.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</time></p> : null}
        </>
      )}
    </section>
  );
}
