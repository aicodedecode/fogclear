'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FogEngine } from '@/lib/engine';
import { captureHDRBurst } from '@/lib/hdr';
import { PARAM_DEFS, Params, PresetKey, PRESETS } from '@/lib/presets';

const STORE = 'fogsight.v1';

interface Saved {
  preset: PresetKey | 'custom';
  p: Params;
  split: number;
}

export default function CameraApp() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const engineRef = useRef<FogEngine | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const photoRef = useRef<ImageBitmap | null>(null);
  const stillRef = useRef(false);
  const paramsRef = useRef<Params>({ ...PRESETS.dense });
  const compareRef = useRef(false);
  const splitRef = useRef(0.5);
  const rafRef = useRef(0);

  const [started, setStarted] = useState(false);
  const [preset, setPreset] = useState<PresetKey | 'custom'>('dense');
  const [params, setParams] = useState<Params>({ ...PRESETS.dense });
  const [compare, setCompare] = useState(false);
  const [tuneOpen, setTuneOpen] = useState(false);
  const [uiVisible, setUiVisible] = useState(true);
  const [fps, setFps] = useState('-- fps');
  const [err, setErr] = useState('');
  const [hdrBusy, setHdrBusy] = useState(false);
  const [showStill, setShowStill] = useState(false);
  const [wakeLock, setWakeLock] = useState<WakeLockSentinel | null>(null);

  // restore saved settings
  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORE);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<Saved>;
      if (saved.p) {
        const p = { ...paramsRef.current };
        PARAM_DEFS.forEach((d) => {
          const v = saved.p![d.k];
          if (typeof v === 'number') p[d.k] = v;
        });
        paramsRef.current = p;
        setParams({ ...p });
        setPreset(saved.preset || 'custom');
        presetRef.current = saved.preset || 'custom';
      }
      if (typeof saved.split === 'number') splitRef.current = saved.split;
    } catch { /* ignore */ }
  }, []);

  // v1 captured `preset` in a stale closure, so a preset tap saved the
  // *previous* preset name. Keep it in a ref and pass the new one explicitly.
  const presetRef = useRef<PresetKey | 'custom'>('dense');
  const save = useCallback((pr?: PresetKey | 'custom') => {
    if (pr) presetRef.current = pr;
    try {
      localStorage.setItem(STORE, JSON.stringify({
        preset: presetRef.current, p: paramsRef.current, split: splitRef.current
      }));
    } catch { /* ignore */ }
  }, []);

  const showUI = useCallback((on: boolean) => {
    setUiVisible(on);
  }, []);

  // render loop
  useEffect(() => {
    if (!started || !canvasRef.current) return;
    let engine: FogEngine;
    try {
      engine = new FogEngine(canvasRef.current);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      return;
    }
    engineRef.current = engine;
    let frames = 0;
    let t0 = performance.now();
    const loop = () => {
      rafRef.current = requestAnimationFrame(loop);
      const src = photoRef.current || videoRef.current;
      if (!src) return;
      if (stillRef.current) return;
      if (src instanceof HTMLVideoElement && src.readyState < 2) return;
      try {
        engine.renderFrame(src, paramsRef.current, { compare: compareRef.current, split: splitRef.current });
        frames++;
      } catch { /* keep the loop alive on a bad frame */ }
      const now = performance.now();
      if (now - t0 >= 1000) {
        setFps(Math.round(frames * 1000 / (now - t0)) + ' fps');
        frames = 0; t0 = now;
      }
    };
    loop();
    return () => {
      cancelAnimationFrame(rafRef.current);
      engine.dispose();
      engineRef.current = null;
    };
  }, [started]);

  // wake lock while running
  useEffect(() => {
    if (!started) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (t: 'screen') => Promise<WakeLockSentinel> };
    };
    const grab = () => {
      if (!nav.wakeLock || document.visibilityState !== 'visible') return;
      if (wakeLock && !wakeLock.released) return;
      nav.wakeLock.request('screen').then(setWakeLock).catch(() => {});
    };
    grab();
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        grab();
        const v = videoRef.current;
        if (v && streamRef.current) v.play().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started]);

  const startCamera = useCallback(async () => {
    setErr('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setErr('Camera API not available. Open this page over HTTPS in Safari or Chrome.');
      return;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
        audio: false
      });
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = s;
      const v = videoRef.current!;
      v.srcObject = s;
      v.play().catch(() => {});
      photoRef.current = null;
      stillRef.current = false;
      setShowStill(false);
      engineRef.current?.resetTemporal();
      setStarted(true);
    } catch (e) {
      setErr('Could not start the camera: ' + (e instanceof Error ? e.message : String(e)));
    }
  }, []);

  const pickPhoto = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      try {
        const bmp = await createImageBitmap(f);
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        photoRef.current = bmp;
        engineRef.current?.resetTemporal();
        stillRef.current = false;
        setShowStill(false);
        setStarted(true);
      } catch (e) {
        setErr('Could not read that image. ' + (e instanceof Error ? e.message : ''));
      }
    };
    input.click();
  }, []);

  const shootHDR = useCallback(async () => {
    const engine = engineRef.current;
    const track = streamRef.current?.getVideoTracks()[0];
    const video = videoRef.current;
    if (!engine || !track || !video) return;
    setErr('');
    setHdrBusy(true);
    try {
      const { shots } = await captureHDRBurst(track, video);
      engine.renderHDRStill(shots, paramsRef.current);
      shots.forEach((b) => b.close());
      stillRef.current = true;
      setShowStill(true);
    } catch (e) {
      setErr('HDR capture failed: ' + (e instanceof Error ? e.message : String(e)));
    }
    setHdrBusy(false);
  }, []);

  const saveStill = useCallback(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    cv.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'fogsight-hdr.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }, 'image/png');
  }, []);

  const applyPreset = useCallback((k: PresetKey) => {
    const p = { ...PRESETS[k] };
    paramsRef.current = p;
    setParams(p);
    setPreset(k);
    save(k);
  }, [save]);

  const setParam = useCallback((k: keyof Params, v: number) => {
    const p = { ...paramsRef.current, [k]: v };
    paramsRef.current = p;
    setParams(p);
    setPreset('custom');
    save('custom');
  }, [save]);

  const toggleCompare = useCallback(() => {
    compareRef.current = !compareRef.current;
    setCompare(compareRef.current);
  }, []);

  const toggleFull = useCallback(() => {
    const d = document;
    const el = d.documentElement;
    const isFs = d.fullscreenElement || (d as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement;
    if (isFs) {
      (d.exitFullscreen || (d as Document & { webkitExitFullscreen?: () => void }).webkitExitFullscreen)!.call(d);
      return;
    }
    const req = el.requestFullscreen || (el as HTMLElement & { webkitRequestFullscreen?: () => void }).webkitRequestFullscreen;
    const lock = () => {
      const so = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
      try { so?.lock?.('landscape').catch(() => {}); } catch { /* not supported */ }
    };
    if (req) {
      try {
        const r = req.call(el);
        if (r && typeof (r as Promise<void>).then === 'function') (r as Promise<void>).then(lock, () => {});
        else lock();
      } catch { /* ignore */ }
    } else lock();
  }, []);

  // pointer: tap toggles UI, drag moves the compare split
  const ptr = useRef<{ x: number; y: number; id: number; drag: boolean } | null>(null);
  const splitFromEvent = (clientX: number) => {
    const cv = canvasRef.current;
    const engine = engineRef.current;
    if (!cv) return splitRef.current;
    const r = cv.getBoundingClientRect();
    const [w, h] = [cv.width, cv.height];
    if (!w || !engine) return splitRef.current;
    const s = Math.min(r.width / w, r.height / h);
    const dw = w * s;
    const x0 = r.left + (r.width - dw) / 2;
    return Math.min(1, Math.max(0, (clientX - x0) / dw));
  };
  const onPointerDown = (e: React.PointerEvent) => {
    ptr.current = { x: e.clientX, y: e.clientY, id: e.pointerId, drag: false };
    if (compareRef.current) {
      const cv = canvasRef.current;
      if (!cv) return;
      const r = cv.getBoundingClientRect();
      const s = Math.min(r.width / cv.width, r.height / cv.height);
      const dw = cv.width * s;
      const x0 = r.left + (r.width - dw) / 2;
      if (Math.abs(e.clientX - (x0 + splitRef.current * dw)) < 44) {
        ptr.current.drag = true;
        try { cv.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = ptr.current;
    if (!p || p.id !== e.pointerId) return;
    if (p.drag) splitRef.current = splitFromEvent(e.clientX);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const p = ptr.current;
    if (!p || p.id !== e.pointerId) return;
    const moved = Math.hypot(e.clientX - p.x, e.clientY - p.y);
    if (p.drag) save();
    else if (moved < 10) showUI(!uiVisible);
    ptr.current = null;
  };

  const presetBtn = (k: PresetKey, label: string) => (
    <button className={preset === k ? 'on' : ''} onClick={() => applyPreset(k)}>{label}</button>
  );

  return (
    <>
      <canvas ref={canvasRef} id="cv" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { ptr.current = null; }} />
      <video ref={videoRef} playsInline muted autoPlay style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />

      {!started && (
        <div className="start">
          <h1>FogSight</h1>
          <p>Real-time fog and low-light enhancement on your phone&apos;s rear camera. Everything runs on your device. Nothing is uploaded.</p>
          <div className="safety"><b>Safety:</b> For a passenger or a dashboard-mounted phone. The driver should not hold or watch the screen.</div>
          <button className="big" onClick={startCamera}>Start camera</button>
          <button className="link" onClick={pickPhoto}>or test with a photo</button>
          <div className="err">{err}</div>
          <small>This only enhances what the camera can already see. It does not replace fog lights, low speed or a safe following distance.</small>
          <div className="credit">
            Pipeline based on Fog Vision by Narendra Sisodiya (MIT).{' '}
            <a href="https://github.com/nsisodiya/fog-vision" target="_blank" rel="noopener noreferrer">Original repo</a>
          </div>
        </div>
      )}

      {started && (
        <>
          <div className={'bar' + (uiVisible ? '' : ' hidden')}>
            {presetBtn('light', 'Light fog')}
            {presetBtn('dense', 'Dense fog')}
            {presetBtn('lane', 'Lane assist')}
            {presetBtn('night', 'Night boost')}
            {presetBtn('off', 'Off')}
            <span className="sep" />
            <button className={compare ? 'on' : ''} onClick={toggleCompare}>Compare</button>
            <button className={tuneOpen ? 'on' : ''} onClick={() => setTuneOpen(!tuneOpen)}>Tune</button>
            <button disabled={hdrBusy || !streamRef.current} onClick={shootHDR}>{hdrBusy ? 'Capturing…' : 'HDR'}</button>
            <button onClick={toggleFull}>Fullscreen</button>
            <button onClick={pickPhoto}>Photo</button>
            <span className="fps">{fps}</span>
          </div>

          <div className={'tune' + (tuneOpen && uiVisible ? ' open' : '')}>
            {PARAM_DEFS.map((d) => (
              <label key={d.k}>
                <span>{d.name}</span>
                <span className="v">{params[d.k].toFixed(2)}</span>
                <input type="range" min={d.min} max={d.max} step={d.step} value={params[d.k]}
                  onChange={(e) => setParam(d.k, parseFloat(e.target.value))} />
              </label>
            ))}
            <div className="note">Settings save automatically. HDR captures a bracketed still when the browser supports it, then fuses and enhances it.</div>
          </div>

          {showStill && (
            <div className="stillbar">
              <button onClick={saveStill}>Save PNG</button>
              <button onClick={() => { stillRef.current = false; setShowStill(false); engineRef.current?.resetTemporal(); }}>Back to camera</button>
            </div>
          )}
        </>
      )}
    </>
  );
}
