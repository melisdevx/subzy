import type { SyntheticEvent } from 'react';
import { Icon } from '../components/ui';
import BrandLogo from './BrandLogo';
import type { GuideLink, GuideNotice, GuideSection, GuideStep, TutorialGuide } from './guides';

function Links({ links }: { links?: GuideLink[] }) {
  if (!links?.length) return null;
  return <div className="tutorial-links">{links.map(link => (
    <a key={`${link.href}-${link.label}`} href={link.href} target="_blank" rel="noopener noreferrer">
      <span>{link.label}</span><Icon name="external" size={14} />
    </a>
  ))}</div>;
}

function Notices({ notices }: { notices?: GuideNotice[] }) {
  return notices?.map(notice => <div className={`notice tutorial-notice notice--${notice.tone ?? 'warning'}`} key={notice.title}>
    <Icon name={notice.tone === 'info' ? 'info' : 'warning'} size={18} />
    <div><strong>{notice.title}</strong><p>{notice.body}</p></div>
  </div>);
}

function Steps({ steps }: { steps?: GuideStep[] }) {
  if (!steps?.length) return null;
  return <ol className="tutorial-steps">{steps.map((step, index) => <li key={`${index}-${step.title}`}>
    <span className="tutorial-step-number" aria-hidden="true">{index + 1}</span>
    <div><h3>{step.title}</h3>{step.body ? <p>{step.body}</p> : null}<Links links={step.links} /></div>
  </li>)}</ol>;
}

function Section({ section }: { section: GuideSection }) {
  return <section className="tutorial-guide-section">
    <h3 className="tutorial-section-title">{section.title}</h3>
    {section.paragraphs?.map(paragraph => <p key={paragraph}>{paragraph}</p>)}
    <Notices notices={section.notices} />
    <Steps steps={section.steps} />
    <Links links={section.links} />
  </section>;
}

export default function GuideCard({ guide, open, onToggle }: {
  guide: TutorialGuide; open: boolean; onToggle: (id: string, open: boolean) => void;
}) {
  function toggle(event: SyntheticEvent<HTMLDetailsElement>) {
    onToggle(guide.id, event.currentTarget.open);
  }

  return <details id={guide.id} className="card-panel tutorial-guide" open={open} onToggle={toggle}>
    <summary className="tutorial-guide-heading">
      <BrandLogo brand={guide.brand} />
      <span className="tutorial-guide-name"><h2>{guide.title}</h2><span>{guide.subtitle}</span></span>
      <span className="tutorial-guide-chevron"><Icon name="chevron" size={20} /></span>
    </summary>
    <div className="tutorial-guide-body">
      <p className="tutorial-guide-intro">{guide.intro}</p>
      <Notices notices={guide.notices} />
      <Links links={guide.links} />
      <Steps steps={guide.steps} />
      {guide.sections?.map(section => <Section key={section.title} section={section} />)}
      {guide.support ? <div className="tutorial-guide-support">
        <Icon name="headset" size={20} />
        <div><strong>Нужна помощь с оформлением?</strong><p>{guide.supportMessage ?? 'Если возникла проблема или хотите оформить подписку через менеджера, напишите'} <a href="https://t.me/subzy000" target="_blank" rel="noopener noreferrer">@subzy000<Icon name="external" size={12} /></a>.</p></div>
      </div> : null}
      <a className="tutorial-permalink" href={`#${guide.id}`} aria-label={`Ссылка на инструкцию ${guide.title}`}><Icon name="external" size={13} /> Ссылка на инструкцию</a>
    </div>
  </details>;
}
