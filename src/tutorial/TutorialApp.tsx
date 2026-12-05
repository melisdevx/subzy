import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../components/ui';
import { RobotMascot } from '../components/RobotMascot';
import { TelegramLinks } from '../components/TelegramLinks';
import GuideCard from './GuideCard';
import { tutorialGuides, type TutorialGuide } from './guides';

type Category = TutorialGuide['category'] | 'all';
const categories: { id: Category; label: string; icon: string }[] = [
  { id: 'all', label: 'Все инструкции', icon: 'globe' },
  { id: 'activation', label: 'Активация подписок', icon: 'key' },
  { id: 'account', label: 'Готовые аккаунты', icon: 'lock' },
  { id: 'gift', label: 'Подарочные карты', icon: 'shopping-bag' },
];

function normalize(value: string) { return value.toLocaleLowerCase('ru').replaceAll('ё', 'е').trim(); }
const searchIndex = new Map(tutorialGuides.map(guide => [guide.id, normalize(JSON.stringify(guide))]));

function hashGuide() {
  const id = window.location.hash.slice(1);
  return tutorialGuides.some(guide => guide.id === id) ? id : null;
}

export default function TutorialApp() {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category>('all');
  const [expanded, setExpanded] = useState(() => {
    const id = hashGuide();
    return new Set(id ? [id] : []);
  });
  const [scrollTarget, setScrollTarget] = useState<string | null>(hashGuide);
  const [indexOpen, setIndexOpen] = useState(() => window.matchMedia('(min-width: 981px)').matches);
  const normalizedQuery = normalize(query);
  const words = normalizedQuery.split(/\s+/).filter(Boolean);
  const visibleGuides = tutorialGuides.filter(guide => (category === 'all' || guide.category === category)
    && words.every(word => searchIndex.get(guide.id)!.includes(word)));

  const revealGuide = useCallback((id: string) => {
    setQuery('');
    setCategory('all');
    setExpanded(previous => new Set(previous).add(id));
    setScrollTarget(id);
  }, []);

  useEffect(() => {
    function changeHash() { const id = hashGuide(); if (id) revealGuide(id); }
    window.addEventListener('hashchange', changeHash);
    return () => window.removeEventListener('hashchange', changeHash);
  }, [revealGuide]);

  useEffect(() => {
    if (!scrollTarget) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(scrollTarget)?.scrollIntoView({ block: 'start' });
      setScrollTarget(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [scrollTarget]);

  const toggleGuide = useCallback((id: string, open: boolean) => {
    setExpanded(previous => {
      if (previous.has(id) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(id); else next.delete(id);
      return next;
    });
  }, []);

  function resetSearch() { setQuery(''); setCategory('all'); }

  return <div className="layout layout--entry tutorial-layout">
    <a className="tutorial-skip" href="#tutorial-instructions">Перейти к инструкциям</a>
    <header className="tutorial-hero">
      <div className="page-head tutorial-page-head">
        <h1>Инструкции по подпискам <span className="page-head__byline">от <span className="page-head__brand">Subzy</span></span></h1>
        <p>Активация, вход в аккаунт и первые шаги — всё в одном месте.</p>
        <div className="tutorial-header-links">
          <a className="batch-link" href="https://activate.subzy.store/" target="_blank" rel="noopener noreferrer">Перейти к активации<Icon name="arrow" size={15} /></a>
          <a className="tutorial-contact" href="https://t.me/subzy000" target="_blank" rel="noopener noreferrer"><Icon name="telegram" size={16} /> Помощь менеджера</a>
        </div>
      </div>
      <RobotMascot />
    </header>
    <main className="tutorial-main">
      <aside className="tutorial-sidebar" aria-label="Навигация по инструкциям">
        <div className="card-panel tutorial-navigation">
          <h2>Ваша подписка</h2>
          <p className="muted">Найдите сервис и следуйте шагам.</p>
          <div className="tutorial-search">
            <Icon name="search" size={18} />
            <input id="tutorial-search" type="search" aria-label="Найти инструкцию" placeholder="Название сервиса или подписки" value={query} onChange={event => setQuery(event.target.value)} autoComplete="off" />
            {query ? <button type="button" aria-label="Очистить поиск" onClick={() => setQuery('')}><Icon name="close" size={16} /></button> : null}
          </div>
          <div className="tutorial-filters" role="group" aria-label="Тип инструкции">
            {categories.map(item => <button type="button" key={item.id} aria-pressed={category === item.id} onClick={() => setCategory(item.id)}><Icon name={item.icon} size={16} />{item.label}</button>)}
          </div>
          <details className="tutorial-index" open={indexOpen} onToggle={event => setIndexOpen(event.currentTarget.open)}>
            <summary>Выбрать сервис<Icon name="chevron" size={16} /></summary>
            <nav aria-label="Сервисы">{tutorialGuides.map(guide => <a key={guide.id} href={`#${guide.id}`} onClick={() => revealGuide(guide.id)}>{guide.title}<Icon name="arrow" size={13} /></a>)}</nav>
          </details>
        </div>
        <a className="tutorial-sidebar-help" href="https://t.me/subzy000" target="_blank" rel="noopener noreferrer"><span><Icon name="headset" size={21} /></span><div><strong>Поможем разобраться</strong><p>Напишите @subzy000</p></div><Icon name="external" size={15} /></a>
      </aside>
      <section id="tutorial-instructions" className="tutorial-results" aria-label="Инструкции по сервисам" tabIndex={-1}>
        <div className="tutorial-results-heading"><p>Выберите свою инструкцию</p><span aria-live="polite" aria-atomic="true">Найдено: {visibleGuides.length}</span></div>
        {visibleGuides.length ? visibleGuides.map(guide => <GuideCard key={guide.id} guide={guide} open={expanded.has(guide.id)} onToggle={toggleGuide} />)
          : <div className="card-panel tutorial-empty"><Icon name="search" size={30} /><h2>Инструкция не найдена</h2><p>Попробуйте другое название сервиса или сбросьте поиск.</p><button type="button" className="button button--primary" onClick={resetSearch}>Сбросить поиск</button><a href="https://t.me/subzy000" target="_blank" rel="noopener noreferrer">Уточнить у менеджера<Icon name="external" size={14} /></a></div>}
      </section>
    </main>
    <footer className="tutorial-footer"><TelegramLinks /><p>Subzy · Инструкции по активации и входу</p></footer>
  </div>;
}
