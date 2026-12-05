import type { CSSProperties } from 'react';

const brandLogos = {
  chatgpt: '/brand-logos/chatgpt.svg',
  claude: '/brand-logos/claude.svg',
  perplexity: '/brand-logos/perplexity.svg',
  gemini: '/brand-logos/gemini.svg',
  canva: '/brand-logos/canva.svg',
  higgsfield: '/brand-logos/higgsfield.svg',
  capcut: '/brand-logos/capcut.svg',
  duolingo: '/brand-logos/duolingo.svg',
  gamma: '/brand-logos/gamma.svg',
  spotify: '/brand-logos/spotify.svg',
  apple: '/brand-logos/apple.svg',
  faceapp: '/brand-logos/faceapp.svg',
  google: '/brand-logos/google.svg',
} as const;

export type TutorialBrand = keyof typeof brandLogos;

export default function BrandLogo({ brand }: { brand: TutorialBrand }) {
  const style = { '--tutorial-logo': `url("${brandLogos[brand]}")` } as CSSProperties;
  return <span className="tutorial-guide-icon" aria-hidden="true">
    <span className={`tutorial-guide-logo tutorial-guide-logo--${brand}`} style={style} />
  </span>;
}
