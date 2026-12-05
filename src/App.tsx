import PartnerWorkspace from './components/PartnerWorkspace';
import PartnerTools from './components/PartnerTools';
import type { PartnerCard } from './lib/providerTypes';
import { useCallback, useEffect, useState } from 'react';
import ActivationForm from './components/ActivationForm';
import { ToolsPanel } from './components/ToolsPanel';
import TaskPanel from './components/TaskPanel';
import InventoryPanel from './components/InventoryPanel';
import AccountPreview from './components/AccountPreview';
import ActivationStatus from './components/ActivationStatus';
import RedeemWorkspace from './components/RedeemWorkspace';
import ExchangeWorkspace from './components/ExchangeWorkspace';
import ExchangeTools from './components/ExchangeTools';
import ExchangeOverview from './components/ExchangeOverview';
import Cloud0301Workspace from './components/Cloud0301Workspace';
import Cloud0301Tools from './components/Cloud0301Tools';
import JzGoogleWorkspace from './components/JzGoogleWorkspace';
import JzGoogleTools from './components/JzGoogleTools';
import { Alert, Icon } from './components/ui';
import { RobotMascot } from './components/RobotMascot';
import { api } from './lib/api';
import type { CardCheckResult, PublicConfig, Task } from './lib/types';
import { useTask } from './lib/useTask';
import type { RedeemCard } from './lib/providerTypes';
import type { ExchangeVerification } from './lib/exchangeTypes';
import type { Cloud0301Verification } from './lib/cloud0301Types';
import type { JzGoogleVerification } from './lib/jzGoogleTypes';

type Page = 'activation' | 'tools' | 'preview-account';
interface CheckedCard { key: string; card: CardCheckResult; }

function currentPage(): Page {
  const page = window.location.hash.slice(1);
  return page === 'tools' || page === 'preview-account' ? page : 'activation';
}

export default function App() {
  const [page, setPage] = useState<Page>(currentPage);
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [configError, setConfigError] = useState('');
  const [configVersion, setConfigVersion] = useState(0);
  const [checkedCard, setCheckedCard] = useState<CheckedCard | null>(null);
  const [checkedRedeem, setCheckedRedeem] = useState<{ key: string; card: RedeemCard } | null>(null);
  const [checkedExchange, setCheckedExchange] = useState<{ key: string; card: ExchangeVerification } | null>(null);
  const [checkedCloud0301, setCheckedCloud0301] = useState<{ key: string; card: Cloud0301Verification } | null>(null);
  const [checkedJzGoogle, setCheckedJzGoogle] = useState<{ key: string; card: JzGoogleVerification } | null>(null);
  const [checkedPartner, setCheckedPartner] = useState<{ key: string; card: PartnerCard } | null>(null);
  const [toolsProvider, setToolsProvider] = useState<'rainbow' | 'exchange' | 'cloud0301' | 'jzgoogle' | 'partner'>('rainbow');
  const [activationVersion, setActivationVersion] = useState(0);
  const [cardKey, setCardKey] = useState('');
  const { task, taskId, restoring, acceptTask, restoreTask, resetTask, pollingError, pollingPaused, refreshing, refresh } = useTask();
  const configured = config?.configured === true;
  const preview = page === 'preview-account';
  const workspaceOpen = checkedCard !== null || taskId !== null || checkedRedeem !== null || checkedExchange !== null || checkedCloud0301 !== null || checkedJzGoogle !== null || checkedPartner !== null;
  const newClaude = checkedRedeem?.card.app === 'claude' || checkedRedeem?.card.app === 'claude_s';
  const providerPage = page === 'activation' && checkedRedeem !== null && !newClaude;
  const workspaceVisible = preview || (page === 'activation' && workspaceOpen && !checkedExchange && !checkedCloud0301 && !checkedJzGoogle && !checkedPartner && (!checkedRedeem || newClaude));
  const claudeMascotVisible = workspaceVisible;
  const keyEntry = page === 'activation' && !workspaceOpen;
  const rainbowConfigured = config?.providers?.rainbow.configured ?? configured;
  const exchangeConfigured = config?.providers?.exchange?.configured === true;
  const cloud0301Configured = config?.providers?.cloud0301?.configured === true;
  const exchangeSurface = (page === 'activation' && checkedExchange !== null) || (page === 'tools' && toolsProvider === 'exchange');
  const jzActivationSurface = page === 'activation' && checkedJzGoogle !== null;
  const partnerConfigured = config?.providers?.partner?.configured === true;

  useEffect(() => {
    const change = () => setPage(currentPage());
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  useEffect(() => {
    let cancelled = false;
    setConfigError('');
    api.config().then(next => { if (!cancelled) setConfig(next); }).catch(err => { if (!cancelled) setConfigError(err instanceof Error ? err.message : 'Не удалось подключиться к сервису.'); });
    return () => { cancelled = true; };
  }, [configVersion]);

  const handleCardChecked = useCallback((card: CardCheckResult | null, key: string) => {
    setCheckedRedeem(null);
    setCheckedExchange(null);
    setCheckedCloud0301(null); setCheckedJzGoogle(null); setCheckedPartner(null);
    setCheckedCard(card ? { key, card } : null);
    setCardKey(card ? key : '');
    if (card?.task_id) void restoreTask(card.task_id);
    else resetTask();
  }, [restoreTask, resetTask]);

  const handleRedeemCardChecked = useCallback((card: RedeemCard, key: string) => {
    resetTask(); setCheckedCard(null); setCheckedExchange(null); setCheckedCloud0301(null); setCheckedJzGoogle(null); setCheckedPartner(null); setCardKey(key); setCheckedRedeem({ key, card });
  }, [resetTask]);

  const handleExchangeCardChecked = useCallback((card: ExchangeVerification, key: string) => {
    resetTask(); setCheckedCard(null); setCheckedRedeem(null); setCheckedCloud0301(null); setCheckedJzGoogle(null); setCheckedPartner(null); setCardKey(key); setCheckedExchange({ key, card });
  }, [resetTask]);

  const handleCloud0301CardChecked = useCallback((card: Cloud0301Verification, key: string) => {
    resetTask(); setCheckedCard(null); setCheckedRedeem(null); setCheckedExchange(null); setCardKey(key); setCheckedJzGoogle(null); setCheckedPartner(null); setCheckedCloud0301({ key, card });
  }, [resetTask]);

  const handleJzGoogleCardChecked = useCallback((card: JzGoogleVerification, key: string) => {
    resetTask(); setCheckedCard(null); setCheckedRedeem(null); setCheckedExchange(null); setCheckedCloud0301(null); setCardKey(key); setCheckedPartner(null); setCheckedJzGoogle({ key, card });
  }, [resetTask]);

  const handlePartnerCardChecked = useCallback((card: PartnerCard, key: string) => {
    resetTask(); setCheckedCard(null); setCheckedRedeem(null); setCheckedExchange(null);
    setCheckedCloud0301(null); setCheckedJzGoogle(null); setCardKey(key); setCheckedPartner({ key, card });
  }, [resetTask]);

  const showTask = useCallback((next: Task, key: string) => {
    setCardKey(key);
    setCheckedCard(previous => previous?.key === key ? { key, card: { ...previous.card, task_id: next.id } } : previous);
    acceptTask(next);
    window.location.hash = 'activation';
  }, [acceptTask]);

  const resetActivation = useCallback(() => {
    resetTask();
    setCheckedCard(null);
    setCheckedRedeem(null);
    setCheckedExchange(null);
    setCheckedCloud0301(null); setCheckedJzGoogle(null); setCheckedPartner(null);
    setCardKey('');
    setActivationVersion(version => version + 1);
    window.location.hash = 'activation';
  }, [resetTask]);

  return (
    <div className={`layout ${workspaceVisible ? 'layout--claude' : 'layout--entry'}${providerPage ? ` provider-page provider-page--${checkedRedeem?.card.app}` : ''}${exchangeSurface ? ' layout--exchange' : ''}${jzActivationSurface ? ' layout--jz-activation' : ''}`}>
      <div className="page-head">
        <h1>Активация AI-подписок <span className="page-head__byline">от <span className="page-head__brand">Subzy</span></span></h1>
        <p>Введите ключ, укажите аккаунт и активируйте подписку.</p>
        <a className="batch-link" href={page === 'tools' ? '#activation' : '#tools'}>{page === 'tools' ? 'Вернуться к активации' : 'Проверка ключей и другие инструменты'}</a>
        <a className="page-head__tutorial-link" href="https://tutorial.subzy.store/" target="_blank" rel="noopener noreferrer">Инструкции по подпискам <Icon name="external" size={13} /></a>
      </div>
      <main className={`main ${workspaceVisible ? 'main--claude' : ''}`}>
        <div className={`page-content${claudeMascotVisible ? ' page-content--claude-mascot' : ''}`}>
          <div className={`content-stack ${page === 'tools' || exchangeSurface || checkedCloud0301 !== null || checkedJzGoogle !== null || checkedPartner !== null ? 'content-stack--wide' : ''} ${keyEntry ? 'content-stack--mascot' : ''}`}>
            <div hidden={!exchangeSurface}><ExchangeOverview configured={exchangeConfigured} active={exchangeSurface} /></div>
            <div className={`panel-group ${workspaceVisible ? 'workspace-panels card-panel' : ''}`}>
              {/* Keep mutation forms mounted: navigation must not reset pending or uncertain operations. */}
              <div className="panel-slot" id="activation-content" tabIndex={-1} hidden={page !== 'activation' || taskId !== null || checkedRedeem !== null || checkedExchange !== null || checkedCloud0301 !== null || checkedJzGoogle !== null || checkedPartner !== null}>
                <ActivationForm key={activationVersion} configured={configured} onTask={showTask} onCardChecked={handleCardChecked} onRedeemCardChecked={handleRedeemCardChecked} onExchangeCardChecked={handleExchangeCardChecked} onCloud0301CardChecked={handleCloud0301CardChecked} onJzGoogleCardChecked={handleJzGoogleCardChecked} onPartnerCardChecked={handlePartnerCardChecked} partnerConfigured={partnerConfigured} />
              </div>
              {checkedRedeem ? <div className="panel-slot" hidden={page !== 'activation'}>
                <RedeemWorkspace key={checkedRedeem.key} card={checkedRedeem.card} cardKey={checkedRedeem.key} onReset={resetActivation} />
              </div> : null}
              {checkedExchange ? <div className="panel-slot" hidden={page !== 'activation'}>
                <ExchangeWorkspace key={checkedExchange.key} card={checkedExchange.card} cardKey={checkedExchange.key} onReset={resetActivation} active={page === 'activation'} />
              </div> : null}
              {checkedCloud0301 ? <div className="panel-slot" hidden={page !== 'activation'}>
                <Cloud0301Workspace key={checkedCloud0301.key} card={checkedCloud0301.card} cardKey={checkedCloud0301.key} onReset={resetActivation} active={page === 'activation'} />
              </div> : null}
              {checkedPartner ? <div className="panel-slot" hidden={page !== 'activation'}>
                <PartnerWorkspace key={checkedPartner.key} card={checkedPartner.card} cardKey={checkedPartner.key} onReset={resetActivation} active={page === 'activation'} />
              </div> : null}
              {checkedJzGoogle ? <div className="panel-slot" hidden={page !== 'activation'}>
                <JzGoogleWorkspace key={checkedJzGoogle.key} card={checkedJzGoogle.card} cardKey={checkedJzGoogle.key} onReset={resetActivation} active={page === 'activation'} />
              </div> : null}
              <div className="panel-slot" hidden={page !== 'tools'}>
                <section className="card-panel tools-card">
                  <h2>Инструменты активации</h2>
                  <p className="muted">Проверка, поиск и управление ключами.</p>
                  <label className="field" htmlFor="tools-provider"><span>Поставщик</span><select id="tools-provider" className="input" value={toolsProvider} onChange={event => setToolsProvider(event.target.value as 'rainbow' | 'exchange' | 'cloud0301' | 'jzgoogle' | 'partner')}><option value="rainbow">Rainbow — прежние инструменты</option><option value="exchange">Exchange Station — задачи и пакетная активация</option><option value="cloud0301">ChatGPT — заказы и доступность тарифов</option><option value="jzgoogle">JZ Google — ключи ChatGPT Plus</option><option value="partner">ChatGPT Partner — активации и тарифы</option></select></label>
                  <div hidden={toolsProvider !== 'rainbow'}><ToolsPanel configured={rainbowConfigured} /></div>
                  <div hidden={toolsProvider !== 'exchange'}><ExchangeTools configured={exchangeConfigured} batchConfigured={config?.providers?.exchange?.batchConfigured === true} /></div>
                  <div hidden={toolsProvider !== 'jzgoogle'}><JzGoogleTools configured={config?.providers?.jzgoogle?.configured === true} active={page === 'tools' && toolsProvider === 'jzgoogle'} /></div>
                  <div hidden={toolsProvider !== 'partner'}><PartnerTools configured={partnerConfigured} active={page === 'tools' && toolsProvider === 'partner'} /></div>
                  <div hidden={toolsProvider !== 'cloud0301'}><Cloud0301Tools configured={cloud0301Configured} active={page === 'tools' && toolsProvider === 'cloud0301'} /></div>
                </section>
              </div>
              {preview ? <div className="panel-slot" id="activation-preview" tabIndex={-1}><AccountPreview /></div> : null}
              <div className="panel-slot" id="activation-status" tabIndex={-1} hidden={!workspaceVisible || ((checkedRedeem !== null || checkedExchange !== null || checkedCloud0301 !== null || checkedJzGoogle !== null || checkedPartner !== null) && !preview)}>
                {task ? <div hidden={preview}>
                  <TaskPanel key={task.id} task={task} cardKey={cardKey} pollingError={pollingError} pollingPaused={pollingPaused} refresh={() => void refresh()} refreshing={refreshing} onReset={resetActivation} />
                </div> : null}
                {workspaceVisible && (preview || !task) ? <ActivationStatus taskId={preview ? null : taskId} busy={restoring || refreshing} error={preview ? '' : pollingError} paused={pollingPaused} preview={preview} onRefresh={() => void refresh()} onReset={resetActivation} /> : null}
              </div>
              {(workspaceOpen && !checkedRedeem && !checkedExchange && !checkedCloud0301 && !checkedJzGoogle && !checkedPartner) || preview ? <div className="panel-slot" id="activation-inventory" tabIndex={-1} hidden={!workspaceVisible}>
                <InventoryPanel configured={rainbowConfigured} vendor="claude" plan={checkedCard?.card.plan ?? task?.plan} active={workspaceVisible} preview={preview} presentation="embedded" />
              </div> : null}
            </div>
            {configError ? <div className="connection-state">
              <Alert tone="error">{configError}</Alert>
              <button className="text-button" onClick={() => setConfigVersion(version => version + 1)}>Повторить подключение</button>
            </div> : config && !configured ? <p className="connection-state"><Icon name="info" size={14} /> Сервис ещё не подключён. Активация будет доступна после подключения API.</p> : !config ? <p className="connection-state" role="status">Подключение к сервису…</p> : null}
          </div>
          {claudeMascotVisible ? <RobotMascot variant="claude" /> : null}
        </div>
      </main>
    </div>
  );
}
