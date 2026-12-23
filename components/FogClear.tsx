'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FogClearEngine, type Look } from '@/lib/engine';
import { capture } from '@/lib/capture';
import { autoTarget, follow, LOOKS, MODES, SLIDERS, type Mode } from '@/lib/looks';
import Welcome from './Welcome';
import type { LaneState } from '@/lib/lanes';

const SAVE_KEY = 'fogclear:v1';
const ZOOMS = [1, 2, 4];

type Source = 'none' | 'camera' | 'photo';
type FrameVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (h: number) => void;
};

interface Saved { mode: Mode; custom: Look | null; laneAssist?: boolean }

const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* not supported */ } };

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

export default function FogClear() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<FrameVideo>(null);
  const engineRef = useRef<FogClearEngine | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const photoRef = useRef<ImageBitmap | null>(null);
  const frozenRef = useRef(false);
  const modeRef = useRef<Mode>('auto');
  const customRef = useRef<Look | null>(null);
  const liveLook = useRef<Look>({ ...LOOKS.thick });
  const splitRef = useRef(-1);
  const zoomRef = useRef(1);
  const recorderRef = useRef<MediaRecorder | null>(null);

  const [source, setSource] = useState<Source>('none');
  const [mode, setMode] = useState<Mode>('auto');
  const [sceneLabel, setSceneLabel] = useState('');
  const [comparing, setComparing] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [panel, setPanel] = useState<'none' | 'tune' | 'more'>('none');
  const [sliders, setSliders] = useState<Look>({ ...LOOKS.thick });
  const [chromeHidden, setChromeHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [frozen, setFrozen] = useState(false);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [slow, setSlow] = useState(false);
  const [thumb, setThumb] = useState<string | null>(null);
  const [laneWarn, setLaneWarn] = useState<{ level: 1 | 2; side: 'left' | 'right' } | null>(null);
  const [laneAssist, setLaneAssist] = useState(true);
  const laneAssistRef = useRef(true);
  const laneClear = useRef(0);

  const say = useCallback((text: string, bad = false) => {
    setNotice({ text, bad });
    window.setTimeout(() => setNotice((n) => (n?.text === text ? null : n)), bad ? 6000 : 2200);
  }, []);

  // ---------- saved settings ----------
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null') as Saved | null;
      if (saved?.mode) { modeRef.current = saved.mode; setMode(saved.mode); }
      if (saved?.custom) customRef.current = saved.custom;
      if (typeof saved?.laneAssist === 'boolean') { laneAssistRef.current = saved.laneAssist; setLaneAssist(saved.laneAssist); }
    } catch { /* first run */ }
  }, []);

  const persist = useCallback(() => {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify({ mode: modeRef.current, custom: customRef.current, laneAssist: laneAssistRef.current })); } catch { /* private mode */ }
  }, []);

  // ---------- render loop ----------
  useEffect(() => {
    if (source === 'none' || !canvasRef.current) return;
    let engine: FogClearEngine;
    try {
      engine = engineRef.current ?? new FogClearEngine(canvasRef.current);
    } catch (e) {
      say(e instanceof Error ? e.message : String(e), true);
      return;
    }
    engineRef.current = engine;

    engine.laneAssist = laneAssistRef.current && source === 'camera';
    engine.onLane = (st: LaneState) => {
      if (st.level >= 1 && st.side !== null) {
        const warn: { level: 1 | 2; side: 'left' | 'right' } = { level: st.level === 2 ? 2 : 1, side: st.side };
        laneClear.current = 0;
        setLaneWarn((w) => (w && w.level === warn.level && w.side === warn.side ? w : warn));
      } else if (++laneClear.current > 6) setLaneWarn(null);
    };

    let alive = true;
    let raf = 0;
    let vfc = 0;
    let armed = false;
    let lastVfc = 0;
    let frames = 0;
    let since = performance.now();
    let slowSecs = 0, fastSecs = 0;
    let labelAt = 0;

    const draw = () => {
      const video = videoRef.current;
      const src: TexImageSource | null = photoRef.current ?? video;
      if (!src || frozenRef.current) return;
      if (src === video && (!video || video.readyState < 2)) return;

      // pick the look for this frame
      const m = modeRef.current;
      let target: Look;
      if (customRef.current && m !== 'auto') target = customRef.current;
      else if (m === 'auto') {
        const pick = autoTarget(engine.scene);
        target = pick.look;
        const now = performance.now();
        if (now - labelAt > 700) { labelAt = now; setSceneLabel(pick.label); }
      } else target = LOOKS[m];
      liveLook.current = m === 'auto' ? follow(liveLook.current, target) : target;

      try {
        engine.frame(src, liveLook.current, { split: splitRef.current, zoom: zoomRef.current });
        frames++;
      } catch { /* a bad frame should not stop the loop */ }

      const now = performance.now();
      if (now - since >= 1000) {
        const fps = (frames * 1000) / (now - since);
        frames = 0; since = now;
        if (!photoRef.current) {
          if (fps < 20) { slowSecs++; fastSecs = 0; } else if (fps > 27) { fastSecs++; slowSecs = 0; }
          if (slowSecs >= 2 && engine.maxEdge > 960) { engine.maxEdge = 960; slowSecs = 0; }
          if (slowSecs >= 3 && engine.maxEdge === 960) setSlow(true);
          if (fastSecs >= 6 && engine.maxEdge < 1280) { engine.maxEdge = 1280; fastSecs = 0; setSlow(false); }
        }
      }
    };

    const onVideoFrame = () => {
      armed = false;
      if (!alive) return;
      lastVfc = performance.now();
      draw();
      arm();
    };
    const arm = () => {
      const v = videoRef.current;
      if (armed || !v?.requestVideoFrameCallback) return;
      vfc = v.requestVideoFrameCallback(onVideoFrame);
      armed = true;
    };
    const tick = () => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      const v = videoRef.current;
      if (photoRef.current || !v?.requestVideoFrameCallback) { draw(); return; }
      arm();
      if (performance.now() - lastVfc > 300) draw();
    };
    tick();

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      if (armed) videoRef.current?.cancelVideoFrameCallback?.(vfc);
    };
  }, [source, say]);

  useEffect(() => () => { engineRef.current?.dispose(); streamRef.current?.getTracks().forEach((t) => t.stop()); }, []);

  // keep the screen awake while the camera runs
  useEffect(() => {
    if (source !== 'camera') return;
    type Lock = { release: () => Promise<void>; released: boolean };
    const nav = navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<Lock> } };
    let lock: Lock | null = null;
    const take = () => {
      if (document.visibilityState !== 'visible' || !nav.wakeLock || (lock && !lock.released)) return;
      nav.wakeLock.request('screen').then((l) => { lock = l; }).catch(() => {});
    };
    const onVis = () => { if (document.visibilityState === 'visible') { take(); videoRef.current?.play().catch(() => {}); } };
    take();
    document.addEventListener('visibilitychange', onVis);
    return () => { document.removeEventListener('visibilitychange', onVis); lock?.release().catch(() => {}); };
  }, [source]);

  // ---------- sources ----------
  const openCamera = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      say('Camera needs a secure page. Open FogClear from its https link in Chrome or Safari.', true);
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }
      });
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = stream;
      const v = videoRef.current!;
      v.srcObject = stream;
      await v.play().catch(() => {});
      photoRef.current?.close();
      photoRef.current = null;
      frozenRef.current = false; setFrozen(false);
      engineRef.current?.restart();
      setSource('camera');
      return true;
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      say(name === 'NotAllowedError'
        ? 'Camera access is blocked. Allow it in your browser’s site settings, then tap Open camera again.'
        : 'The camera didn’t start. Close other apps using it and try again.', true);
      return false;
    }
  }, [say]);

  const openPhoto = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        recorderRef.current?.stop();
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        if (videoRef.current) videoRef.current.srcObject = null;
        photoRef.current?.close();
        photoRef.current = bmp;
        frozenRef.current = false; setFrozen(false);
        engineRef.current?.restart();
        setSource('photo');
        setPanel('none');
      } catch {
        say('That file couldn’t be opened. Pick a JPG, PNG or HEIC photo.', true);
      }
    };
    input.click();
  }, [say]);

  // ---------- actions ----------
  const pickMode = useCallback((m: Mode) => {
    buzz();
    modeRef.current = m;
    customRef.current = null;
    setMode(m);
    if (m !== 'auto') setSliders({ ...LOOKS[m] });
    persist();
  }, [persist]);

  const nudge = useCallback((key: keyof Look, value: number) => {
    const base = customRef.current ?? { ...liveLook.current };
    const next = { ...base, [key]: value };
    customRef.current = next;
    if (modeRef.current === 'auto') { modeRef.current = 'thick'; setMode('thick'); }
    setSliders(next);
    persist();
  }, [persist]);

  const openTune = useCallback(() => {
    setSliders({ ...(customRef.current ?? liveLook.current) });
    setPanel((p) => (p === 'tune' ? 'none' : 'tune'));
  }, []);

  const toggleCompare = useCallback(() => {
    buzz();
    const on = splitRef.current < 0;
    splitRef.current = on ? 0.5 : -1;
    setComparing(on);
  }, []);

  const cycleZoom = useCallback(() => {
    buzz();
    const next = ZOOMS[(ZOOMS.indexOf(zoomRef.current) + 1) % ZOOMS.length];
    zoomRef.current = next;
    setZoom(next);
  }, []);

  const toggleLaneAssist = useCallback(() => {
    buzz();
    const next = !laneAssistRef.current;
    laneAssistRef.current = next;
    setLaneAssist(next);
    if (!next) { laneClear.current = 0; setLaneWarn(null); }
    const engine = engineRef.current;
    if (engine) engine.laneAssist = next && source === 'camera';
    persist();
  }, [persist, source]);

  // save what the canvas shows; also returns a small preview for the corner
  const saveFrame = useCallback((name: string) => new Promise<void>((resolve) => {
    const c = canvasRef.current;
    if (!c) { resolve(); return; }
    const t = document.createElement('canvas');
    const k = 160 / Math.max(c.width, c.height);
    t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
    t.getContext('2d')!.drawImage(c, 0, 0, t.width, t.height);
    setThumb(t.toDataURL('image/jpeg', 0.8));
    window.setTimeout(() => setThumb(null), 3500);
    c.toBlob((b) => { if (b) download(b, name); resolve(); }, 'image/jpeg', 0.93);
  }), []);

  const backToLive = useCallback(() => {
    frozenRef.current = false;
    setFrozen(false);
    engineRef.current?.restart();
  }, []);

  const takePhoto = useCallback(async () => {
    buzz(15);
    const engine = engineRef.current;
    if (!engine) return;
    if (source === 'photo') { await saveFrame(`fogclear-${stamp()}.jpg`); say('Photo saved'); return; }
    const track = streamRef.current?.getVideoTracks()[0];
    const video = videoRef.current;
    if (!track || !video) return;
    setBusy(true);
    try {
      const { shots } = await capture(track, video);
      frozenRef.current = true; setFrozen(true);
      engine.still(shots, customRef.current ?? liveLook.current);
      shots.forEach((s) => s.close());
      await saveFrame(`fogclear-${stamp()}.jpg`);
      say('Photo saved');
    } catch (e) {
      say(e instanceof Error ? e.message : 'The photo didn’t save. Try again.', true);
    } finally {
      // straight back to the live view; the saved shot shows in the corner
      backToLive();
      setBusy(false);
    }
  }, [source, saveFrame, say, backToLive]);

  const toggleRecord = useCallback(() => {
    buzz(15);
    if (recorderRef.current) { recorderRef.current.stop(); return; }
    const canvas = canvasRef.current as (HTMLCanvasElement & { captureStream?: (fps: number) => MediaStream }) | null;
    if (!canvas?.captureStream || typeof MediaRecorder === 'undefined') {
      say('This browser can’t record video. Try Chrome or Safari 16+.', true);
      return;
    }
    const type = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    const rec = new MediaRecorder(canvas.captureStream(30), type ? { mimeType: type, videoBitsPerSecond: 8_000_000 } : undefined);
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    rec.onstop = () => {
      const mime = rec.mimeType || 'video/webm';
      download(new Blob(parts, { type: mime }), `fogclear-${stamp()}.${mime.includes('mp4') ? 'mp4' : 'webm'}`);
      recorderRef.current = null;
      setRecording(false);
      say('Video saved');
    };
    rec.start(1000);
    recorderRef.current = rec;
    setRecording(true);
  }, [say]);

  const toggleFullscreen = useCallback(async () => {
    setPanel('none');
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
    try {
      if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        await (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.());
        return;
      }
      await (el.requestFullscreen?.() ?? el.webkitRequestFullscreen?.());
      const o = screen.orientation as ScreenOrientation & { lock?: (x: string) => Promise<void> };
      await o.lock?.('landscape').catch(() => {});
    } catch { /* not allowed here */ }
  }, []);

  // ---------- gestures on the picture ----------
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const splitAt = (clientX: number) => {
    const c = canvasRef.current;
    if (!c || !c.width) return splitRef.current;
    const r = c.getBoundingClientRect();
    const k = Math.min(r.width / c.width, r.height / c.height);
    const shown = c.width * k;
    const left = r.left + (r.width - shown) / 2;
    return Math.min(1, Math.max(0, (clientX - left) / shown));
  };
  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    if (splitRef.current >= 0) e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8) d.moved = true;
    if (splitRef.current >= 0 && d.moved) splitRef.current = splitAt(e.clientX);
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.id !== e.pointerId || d.moved) return;
    if (panel !== 'none') { setPanel('none'); return; }
    setChromeHidden((h) => !h);
  };

  // keyboard: space = photo, c = compare, r = record, 1-6 = modes
  useEffect(() => {
    if (source === 'none') return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === ' ') { e.preventDefault(); takePhoto(); }
      else if (e.key === 'c') toggleCompare();
      else if (e.key === 'r') toggleRecord();
      else if (e.key === 'Escape') setPanel('none');
      else if (/^[1-6]$/.test(e.key)) pickMode(MODES[Number(e.key) - 1].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [source, takePhoto, toggleCompare, toggleRecord, pickMode]);

  const status = frozen ? 'Saved photo'
    : recording ? 'Recording'
    : mode === 'auto' ? (sceneLabel ? `Auto: ${sceneLabel.toLowerCase()}` : 'Auto')
    : customRef.current ? 'Custom' : MODES.find((m) => m.id === mode)!.label;

  return (
    <div className={'app' + (chromeHidden ? ' quiet' : '')} data-source={source}>
      <canvas
        ref={canvasRef}
        className="view"
        aria-label="Enhanced camera view"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => { drag.current = null; }}
      />
      <video ref={videoRef} className="feed" playsInline muted autoPlay aria-hidden="true" />

      {source === 'none' && <Welcome onCamera={openCamera} onPhoto={openPhoto} />}

      {source !== 'none' && (
        <>
          <header className="top">
            <p className={'status' + (recording ? ' is-rec' : '')} aria-live="polite">{status}</p>
            <div className="top-actions">
              <button className="round" onClick={cycleZoom} aria-label={`Zoom, now ${zoom} times`}>{zoom}×</button>
              <button className={'round' + (panel === 'tune' ? ' is-on' : '')} onClick={openTune} aria-expanded={panel === 'tune'} aria-label="Adjust">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></svg>
              </button>
              <button className={'round' + (panel === 'more' ? ' is-on' : '')} onClick={() => setPanel((p) => (p === 'more' ? 'none' : 'more'))} aria-expanded={panel === 'more'} aria-label="More">
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
              </button>
            </div>
          </header>

          {slow && !chromeHidden && <p className="hint">Running in power-saving quality to stay smooth.</p>}

          {laneWarn && (
            <div className={'lane-warn lv-' + laneWarn.level} role="alert">
              <svg viewBox="0 0 24 24" aria-hidden="true" className={laneWarn.side === 'right' ? 'flip' : ''}>
                <path d="M14 5l-7 7 7 7" />
              </svg>
              <span>{laneWarn.side === 'left' ? 'Drifting left' : 'Drifting right'}</span>
            </div>
          )}

          {panel === 'more' && (
            <div className="sheet small" role="menu">
              {source === 'camera'
                ? <button role="menuitem" onClick={openPhoto}>Open a photo</button>
                : <button role="menuitem" onClick={() => { setPanel('none'); openCamera(); }}>Back to camera</button>}
              <button role="menuitem" onClick={toggleLaneAssist}>Lane assist: {laneAssist ? 'on' : 'off'}</button>
<button role="menuitem" onClick={toggleFullscreen}>Full screen</button>
              <button role="menuitem" onClick={() => { setPanel('none'); setChromeHidden(true); }}>Hide controls (tap picture to show)</button>
            </div>
          )}

          {panel === 'tune' && (
            <section className="sheet" aria-label="Adjust">
              <div className="sheet-head">
                <h2>Adjust</h2>
                <button className="text-btn" onClick={() => setPanel('none')}>Done</button>
              </div>
              {SLIDERS.map((s) => (
                <label key={s.key} className="slider">
                  <span>{s.label}</span>
                  <output>{sliders[s.key].toFixed(2)}</output>
                  <input type="range" min={s.min} max={s.max} step={s.step} value={sliders[s.key]}
                    onChange={(e) => nudge(s.key, parseFloat(e.target.value))} />
                </label>
              ))}
              <button className="text-btn" onClick={() => { pickMode('auto'); setPanel('none'); }}>Reset to Auto</button>
            </section>
          )}

          <nav className="dock" aria-label="Camera controls">
            <div className="modes" role="radiogroup" aria-label="Mode">
              {MODES.map((m) => (
                <button key={m.id} role="radio" aria-checked={mode === m.id} title={m.hint}
                  className={mode === m.id ? 'is-on' : ''}
                  onClick={(e) => { pickMode(m.id); e.currentTarget.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); }}>{m.label}</button>
              ))}
            </div>
            <div className="controls">
              <button className={'side' + (comparing ? ' is-on' : '')} onClick={toggleCompare} aria-pressed={comparing}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18" /><rect x="3" y="5" width="18" height="14" rx="2" /></svg>
                <span>Compare</span>
              </button>
              {frozen
                ? <button className="shutter is-back" onClick={backToLive} aria-label="Back to live view"><span>Live</span></button>
                : <button className="shutter" onClick={takePhoto} disabled={busy || recording} aria-label={busy ? 'Taking photo…' : 'Take photo'}>
                    <span className={busy ? 'spin' : ''} />
                  </button>}
              <button className={'side' + (recording ? ' is-rec' : '')} onClick={toggleRecord} disabled={frozen} aria-pressed={recording}>
                <svg viewBox="0 0 24 24" aria-hidden="true">{recording ? <rect x="7" y="7" width="10" height="10" rx="1.5" /> : <circle cx="12" cy="12" r="6" />}</svg>
                <span>{recording ? 'Stop' : 'Record'}</span>
              </button>
            </div>
          </nav>
        </>
      )}

      {thumb && source !== 'none' && <img className="thumb" src={thumb} alt="Last saved photo" />}
      {notice && <p className={'notice' + (notice.bad ? ' is-bad' : '')} role={notice.bad ? 'alert' : 'status'}>{notice.text}</p>}
    </div>
  );
}
