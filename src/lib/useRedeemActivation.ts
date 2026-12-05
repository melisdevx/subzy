import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import { getRedeemOperationRevision, isUncertainRedeemActivation, providerMessage, RedeemApiError, redeemApi } from './providerApi';
import { isData, needsPolling, redeemStatus, type RedeemActivationInput, type RedeemCard, type RedeemServiceLevel } from './providerTypes';

export function useRedeemActivation(cardKey: string, initialCard: RedeemCard) {
  const [card, setCard] = useState(initialCard);
  const cardRef = useRef(initialCard);
  const [checking, setChecking] = useState(false);
  const [activating, setActivating] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [requestId, setRequestId] = useState<string>();
  const [serviceLevel, setServiceLevel] = useState<RedeemServiceLevel>('unknown');
  const [now, setNow] = useState(Date.now());
  const cooldownEnds = useRef(Date.now() + (initialCard.cooldown_remaining ?? 0) * 1000);
  const mounted = useRef(true);
  const checkingRef = useRef(false);
  const activatingRef = useRef(false);
  const retryDeadline = useRef(0);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; controller.current?.abort(); };
  }, []);

  const accept = useCallback((next: RedeemCard) => {
    cardRef.current = next;
    cooldownEnds.current = Date.now() + (next.cooldown_remaining ?? 0) * 1000;
    setCard(next); setNow(Date.now());
  }, []);

  const refresh = useCallback(async () => {
    if (checkingRef.current || activatingRef.current || Date.now() < retryDeadline.current) return;
    checkingRef.current = true; setChecking(true);
    const activeController = new AbortController();
    const revision = getRedeemOperationRevision(cardKey);
    controller.current = activeController;
    try {
      const response = await redeemApi.check(cardKey, activeController.signal);
      if (!mounted.current || activeController.signal.aborted || !isData(response.data)) return;
      if (revision !== getRedeemOperationRevision(cardKey)) { setUncertain(true); return; }
      accept({ ...response.data, status_code: response.data.status_code || response.code });
      setUncertain(false); setError('');
      if (response.requestId) setRequestId(response.requestId);
    } catch (cause) {
      if (!mounted.current || activeController.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : 'Не удалось проверить состояние ключа.');
      if (cause instanceof ApiError && cause.retryAfter !== null) retryDeadline.current = Date.now() + cause.retryAfter * 1000;
      if (cause instanceof RedeemApiError && cause.requestId) setRequestId(cause.requestId);
    } finally {
      checkingRef.current = false;
      if (mounted.current) setChecking(false);
    }
  }, [cardKey, accept]);

  const activate = useCallback(async (input: RedeemActivationInput) => {
    if (checkingRef.current || activatingRef.current || uncertain) return;
    if (Date.now() < retryDeadline.current) {
      setError(`Повторный запрос будет доступен через ${Math.ceil((retryDeadline.current - Date.now()) / 1000)} сек.`);
      return;
    }
    activatingRef.current = true; setActivating(true); setError('');
    try {
      const response = await redeemApi.activate(cardKey, input);
      if (!mounted.current) return;
      if (response.requestId) setRequestId(response.requestId);
      const code = response.code || (isData(response.data) ? response.data.status_code : undefined);
      const data = isData(response.data) ? response.data : {};
      const next = { ...cardRef.current, ...data, status_code: code ?? (data.use_status !== undefined ? undefined : cardRef.current.status_code) };
      if (code === 'activation.processing') next.use_status = -1;
      if (code === 'activation.completed' || code === 'activation.verify_failed') next.use_status = 1;
      if (code === 'activation.cooldown') next.in_cooldown = true;
      // Only redemption state codes belong to the card; account validation errors leave it available.
      if (response.success || typeof data.use_status === 'number' || (code && /^(activation\.|cdk\.|stock\.|provider\.|gift\.)/.test(code))) accept(next);
      if (!response.success && isUncertainRedeemActivation(response) && data.use_status === undefined
        && code !== 'activation.processing' && code !== 'activation.completed' && code !== 'activation.verify_failed') setUncertain(true);
      if (!response.success && code !== 'activation.processing') {
        setError(providerMessage(code, response.msg) + (data.eligible_at ? ` Повторите после: ${data.eligible_at}.` : ''));
      }
      if (response.success && next.use_status !== 1 && next.use_status !== -1) setUncertain(true);
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof Error ? cause.message : 'Не удалось отправить активацию.');
      setUncertain(!(cause instanceof ApiError) || cause.uncertain);
      if (cause instanceof ApiError && cause.retryAfter !== null) retryDeadline.current = Date.now() + cause.retryAfter * 1000;
      if (cause instanceof RedeemApiError && cause.requestId) setRequestId(cause.requestId);
    } finally {
      activatingRef.current = false;
      if (mounted.current) setActivating(false);
    }
  }, [cardKey, uncertain, accept]);

  useEffect(() => {
    if (!card.service_product) return;
    const signal = new AbortController();
    const load = () => {
      if (document.hidden) return;
      void redeemApi.serviceStatus(card.service_product!, signal.signal).then(response => {
        if (!signal.signal.aborted && response.success && isData(response.data)) setServiceLevel(response.data.level);
      }).catch(() => { /* Optional service banner never blocks activation. */ });
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => { signal.abort(); clearInterval(timer); };
  }, [card.service_product]);

  useEffect(() => {
    if (!needsPolling(card) && !uncertain) return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    const visible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', visible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [card, uncertain, refresh]);

  useEffect(() => {
    if (redeemStatus(card) !== 'activation.cooldown' || !(card.cooldown_remaining && card.cooldown_remaining > 0)) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [card]);

  const cooldownRemaining = redeemStatus(card) === 'activation.cooldown'
    ? (card.cooldown_remaining && card.cooldown_remaining > 0 ? Math.max(0, Math.ceil((cooldownEnds.current - now) / 1000)) : null)
    : undefined;
  return { card, checking, activating, busy: checking || activating, uncertain, error, requestId, serviceLevel, cooldownRemaining, refresh, activate };
}
