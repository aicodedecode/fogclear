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
  const [isPhoto, setIsPhoto] = useState(false);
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

  // render loop. With a live camera it renders once per *new* camera frame
  // (requestVideoFrameCallback), so a 120 Hz screen does not process every
  // 30 fps camera frame four times. Falls back to rAF elsewhere. Resolution
  // adapts: drop to 960 px if we cannot hold ~24 fps, climb back when there
  // is headroom.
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
    let alive = true;
    let slow = 0, fast = 0;
    type RVFC = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number; cancelVideoFrameCallback?: (h: number) => void };
    let vfcHandle = 0;
    const draw = () => {
      const src = photoRef.current || videoRef.current;
      if (!src || stillRef.current) return;
      if (src instanceof HTMLVideoElement && src.readyState < 2) return;
      try {
        engine.renderFrame(src, paramsRef.current, { compare: compareRef.current, split: splitRef.current });
        frames++;
      } catch { /* keep the loop alive on a bad frame */ }
      const now = performance.now();
      if (now - t0 >= 1000) {
        const f = Math.round(frames * 1000 / (now - t0));
        setFps(f + ' fps · ' + engine.maxLive + 'p');
        if (!photoRef.current) {
          if (f < 22) { slow++; fast = 0; } else if (f >= 28) { fast++; slow = 0; } else { slow = fast = 0; }
          if (slow >= 2 && engine.maxLive > 960) { engine.maxLive = 960; slow = 0; }
          if (fast >= 5 && engine.maxLive < 1280) { engine.maxLive = 1280; fast = 0; }
        }
        frames = 0; t0 = now;
      }
    };
    // rVFC drives rendering when available; rAF is a watchdog that re-arms it
    // after the camera source changes and covers photos and older browsers.
    let vfcArmed = false;
    let lastVfc = 0;
    const vfcLoop = () => {
      vfcArmed = false;
      if (!alive) return;
      lastVfc = performance.now();
      draw();
      arm();
    };
    const arm = () => {
      const v = videoRef.current as RVFC | null;
      if (!v?.requestVideoFrameCallback || vfcArmed) return;
      vfcHandle = v.requestVideoFrameCallback(vfcLoop);
      vfcArmed = true;
    };
    const rafLoop = () => {
      if (!alive) return;
      rafRef.current = requestAnimationFrame(rafLoop);
      const v = videoRef.current as RVFC | null;
      if (photoRef.current || !v?.requestVideoFrameCallback) { draw(); return; }
      arm();
      if (performance.now() - lastVfc > 300) draw(); // vfc stalled: keep going
    };
    rafLoop();
    return () => {
      alive = false;
      cancelAnimationFrame(rafRef.current);
      const v = videoRef.current as RVFC | null;
      if (vfcHandle && v?.cancelVideoFrameCallback) v.cancelVideoFrameCallback(vfcHandle);
      engine.dispose();
      engineRef.current = null;
    };
  }, [started]);

  // record the enhanced view to a video file (canvas.captureStream + MediaRecorder)
  const recRef = useRef<MediaRecorder | null>(null);
  const [recording, setRecording] = useState(false);
  const toggleRecord = useCallback(() => {
    if (recRef.current) { recRef.current.stop(); return; }
    const cv = canvasRef.current as (HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }) | null;
    if (!cv?.captureStream || typeof MediaRecorder === 'undefined') {
      setErr('Recording is not supported in this browser.');
      return;
    }
    const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
    const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const rec = new MediaRecorder(cv.captureStream(30), mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const type = rec.mimeType || 'video/webm';
      const blob = new Blob(chunks, { type });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'fogsight-' + Date.now() + (type.includes('mp4') ? '.mp4' : '.webm');
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      recRef.current = null;
      setRecording(false);
    };
    rec.start(1000);
    recRef.current = rec;
    setRecording(true);
  }, []);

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
      setIsPhoto(false);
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
        setIsPhoto(true);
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
      void x0;
      {
        ptr.current.drag = true;
        splitRef.current = splitFromEvent(e.clientX);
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
    <button className={preset === k ? 'on' : ''} aria-pressed={preset === k} onClick={() => applyPreset(k)}>{label}</button>
  );

  return (
    <>
      <canvas ref={canvasRef} id="cv" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { ptr.current = null; }} />
      <video ref={videoRef} playsInline muted autoPlay style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />

      {!started && (
        <main className="start">
          <div className="mark"><i />FogSight</div>
          <h1>See the road<br /><span>through the fog.</span></h1>
          <p>Live fog and low-light enhancement for your phone&apos;s rear camera. It runs on the phone&apos;s GPU, so nothing leaves your device.</p>
          <div className="actions">
            <button className="big" onClick={startCamera}>Start camera</button>
            <button className="ghost" onClick={pickPhoto}>Try a photo</button>
          </div>
          {err && <div className="err" role="alert">{err}</div>}
          <div className="safety">For passengers or a mounted phone. Drivers should never hold or watch the screen. It sharpens what the camera already sees; it doesn&apos;t replace fog lights or slower speed.</div>
          <div className="credit">
            Built by Abhit Tomar ·{' '}
            <a href="https://instagram.com/imtomar09" target="_blank" rel="noopener noreferrer">@imtomar09</a>
          </div>
        </main>
      )}

      {started && (
        <>
          <div className={'bar' + (uiVisible ? '' : ' hidden')}>
            <div className="group" role="group" aria-label="Preset">
              {presetBtn('light', 'Light fog')}
              {presetBtn('dense', 'Dense fog')}
              {presetBtn('lane', 'Lanes')}
              {presetBtn('night', 'Night')}
              {presetBtn('off', 'Off')}
            </div>
            <span className="spacer" />
            <div className="group" role="group" aria-label="Tools">
              <button className={compare ? 'on' : ''} aria-pressed={compare} onClick={toggleCompare}>Compare</button>
              <button className={tuneOpen ? 'on' : ''} aria-pressed={tuneOpen} onClick={() => setTuneOpen(!tuneOpen)}>Tune</button>
            </div>
            <div className="group" role="group" aria-label="Capture">
              <button className={recording ? 'rec on' : ''} onClick={toggleRecord} disabled={showStill}>{recording ? 'Stop' : 'Record'}</button>
              <button disabled={hdrBusy || isPhoto || recording} onClick={shootHDR}>{hdrBusy ? 'Capturing' : 'HDR photo'}</button>
              {!isPhoto
                ? <button onClick={pickPhoto} disabled={recording}>Open photo</button>
                : <button onClick={startCamera}>Live camera</button>}
              <button onClick={toggleFull} aria-label="Fullscreen">Full</button>
            </div>
          </div>

          <div className={'status' + (uiVisible ? '' : ' hidden')} aria-live="polite">
            <span className={'dot' + (recording ? ' rec' : '')} />
            <span>{recording ? 'REC · ' : ''}{isPhoto ? 'photo' : fps}</span>
          </div>

          <div className={'tune' + (tuneOpen && uiVisible ? ' open' : '')}>
            <div className="head"><span>Tune</span><button onClick={() => setTuneOpen(false)}>Done</button></div>
            {PARAM_DEFS.map((d) => (
              <label key={d.k}>
                <span>{d.name}</span>
                <span className="v">{params[d.k].toFixed(2)}</span>
                <input type="range" min={d.min} max={d.max} step={d.step} value={params[d.k]}
                  onChange={(e) => setParam(d.k, parseFloat(e.target.value))} />
              </label>
            ))}
            <div className="note">Changes save on this device. In Compare, drag anywhere on the picture to move the split.</div>
            <button className="reset" onClick={() => applyPreset('dense')}>Reset to Dense fog</button>
          </div>

          {showStill && (
            <div className="stillbar">
              <button className="primary" onClick={saveStill}>Save photo</button>
              <button onClick={() => { stillRef.current = false; setShowStill(false); engineRef.current?.resetTemporal(); }}>Back to live</button>
            </div>
          )}

          {err && <div className="toast" role="alert" onClick={() => setErr('')}>{err}</div>}
        </>
      )}
    </>
  );
}
