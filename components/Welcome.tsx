'use client';

import { useEffect, useRef, useState } from 'react';

const base = process.env.NEXT_PUBLIC_BASE_PATH || '';

interface Props {
  onCamera: () => Promise<boolean> | void;
  onPhoto: () => void;
}

// Opening screen: the product proves itself. A real FogClear result on a
// foggy road, with a divider you can drag. It glides once on load, then
// stays wherever the person leaves it.
export default function Welcome({ onCamera, onPhoto }: Props) {
  const [pos, setPos] = useState(0.5);
  const [starting, setStarting] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const touched = useRef(false);

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0;
    const t0 = performance.now();
    const run = (t: number) => {
      if (touched.current) return;
      const k = Math.min(1, (t - t0) / 2600);
      const ease = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      setPos(0.88 - ease * 0.58);
      if (k < 1) raf = requestAnimationFrame(run);
    };
    raf = requestAnimationFrame(run);
    return () => cancelAnimationFrame(raf);
  }, []);

  const moveTo = (clientX: number) => {
    const r = frame.current?.getBoundingClientRect();
    if (!r) return;
    touched.current = true;
    setPos(Math.min(0.98, Math.max(0.02, (clientX - r.left) / r.width)));
  };

  const start = async () => {
    setStarting(true);
    await onCamera();
    setStarting(false);
  };

  return (
    <main className="welcome">
      <div
        ref={frame}
        className="sample"
        style={{ '--pos': pos } as React.CSSProperties}
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); moveTo(e.clientX); }}
        onPointerMove={(e) => { if (e.buttons || e.pointerType === 'touch') moveTo(e.clientX); }}
      >
        <img src={`${base}/sample-clear.jpg`} alt="The same road after FogClear: lane lines, cars and signs visible" width={1600} height={900} fetchPriority="high" />
        <img className="before" src={`${base}/sample-fog.jpg`} alt="A foggy highway seen by a normal phone camera" width={1600} height={900} fetchPriority="high" />
        <div className="divider" aria-hidden="true"><span /></div>
        <input
          className="sr-only"
          type="range" min={2} max={98} value={Math.round(pos * 100)}
          aria-label="Move the before and after divider"
          onChange={(e) => { touched.current = true; setPos(Number(e.target.value) / 100); }}
        />
        <p className="tag tag-before" aria-hidden="true">Phone camera</p>
        <p className="tag tag-after" aria-hidden="true">FogClear</p>
      </div>

      <section className="intro">
        <h1 translate="no">FogClear</h1>
        <p className="lede">Point your phone at a foggy road and see lane lines, cars and signs come back. Works right in the browser, nothing is uploaded.</p>
        <div className="cta">
          <button className="primary" onClick={start} disabled={starting}>{starting ? 'Opening camera…' : 'Open camera'}</button>
          <button className="secondary" onClick={onPhoto}>Try your own photo</button>
        </div>
        <p className="care">Mount the phone or hand it to a passenger. Never look at the screen while driving.</p>
        <p className="maker">Made by Abhit Tomar, <a href="https://instagram.com/imtomar09" target="_blank" rel="noopener noreferrer">@imtomar09</a> on Instagram</p>
      </section>
    </main>
  );
}
