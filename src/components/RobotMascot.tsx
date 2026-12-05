import { useCallback, useEffect, useRef, type PointerEvent } from 'react';
import './RobotMascot.css';

export function RobotMascot({ variant = 'default' }: { variant?: 'default' | 'claude' }) {
  const isClaude = variant === 'claude';
  const hostRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  const tiltRef = useRef({ x: 0, y: 0 });
  const pointerEnabledRef = useRef(false);

  const resetTilt = useCallback(() => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    tiltRef.current = { x: 0, y: 0 };
    hostRef.current?.style.setProperty('--robot-rotate-x', '0deg');
    hostRef.current?.style.setProperty('--robot-rotate-y', '0deg');
  }, []);

  useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');

    function updatePointerPreference() {
      pointerEnabledRef.current = finePointer.matches && !reducedMotion.matches;
      if (!pointerEnabledRef.current) resetTilt();
    }

    updatePointerPreference();
    reducedMotion.addEventListener('change', updatePointerPreference);
    finePointer.addEventListener('change', updatePointerPreference);

    return () => {
      reducedMotion.removeEventListener('change', updatePointerPreference);
      finePointer.removeEventListener('change', updatePointerPreference);
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [resetTilt]);

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    if (!pointerEnabledRef.current || event.pointerType === 'touch') return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const horizontal = Math.max(-1, Math.min(1, (event.clientX - bounds.left) / bounds.width * 2 - 1));
    const vertical = Math.max(-1, Math.min(1, (event.clientY - bounds.top) / bounds.height * 2 - 1));
    tiltRef.current = { x: -vertical * 4, y: horizontal * 6 };
    if (frameRef.current !== null) return;

    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      hostRef.current?.style.setProperty('--robot-rotate-x', `${tiltRef.current.x}deg`);
      hostRef.current?.style.setProperty('--robot-rotate-y', `${tiltRef.current.y}deg`);
    });
  }

  return (
    <div ref={hostRef} className={isClaude ? 'robot-mascot robot-mascot--claude' : 'robot-mascot'} aria-hidden="true" onPointerMove={movePointer} onPointerLeave={resetTilt} onPointerCancel={resetTilt}>
      <div className="robot-mascot__shadow" />
      <div className="robot-mascot__tilt">
        <img className="robot-mascot__image" src={isClaude ? '/robot-claude.png' : '/robot-cutout.png'} width={isClaude ? 1254 : 1024} height={isClaude ? 1254 : 1024} alt="" aria-hidden="true" draggable={false} />
      </div>
    </div>
  );
}
