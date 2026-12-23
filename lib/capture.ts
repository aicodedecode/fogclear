// Still capture for FogClear.
//
// Phones that let the page bias exposure (Chrome on most Android) get three
// shots at different exposures, fused on the GPU. Everything else (iPhone,
// desktop) gets a stack: several consecutive frames averaged into one, which
// cuts sensor noise roughly by the square root of the frame count.

type Range = { min: number; max: number; step: number };
type Grabber = new (t: MediaStreamTrack) => { takePhoto(): Promise<Blob> };
type FrameVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };

export interface Capture { shots: ImageBitmap[]; kind: 'bracket' | 'stack' }

const STACK = 6;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nextFrame = (v: FrameVideo) =>
  v.requestVideoFrameCallback ? new Promise<void>((r) => v.requestVideoFrameCallback!(() => r())) : wait(33);

async function setBias(track: MediaStreamTrack, ev: number) {
  await track.applyConstraints({ advanced: [{ exposureCompensation: ev }] } as unknown as MediaTrackConstraints);
}

async function bracket(track: MediaStreamTrack, range: Range): Promise<ImageBitmap[]> {
  const Grab = (window as unknown as { ImageCapture?: Grabber }).ImageCapture;
  if (!Grab) return [];
  const grab = new Grab(track);
  const start = (track.getSettings() as { exposureCompensation?: number }).exposureCompensation ?? 0;
  const clamp = (x: number) => Math.min(range.max, Math.max(range.min, x));
  const out: ImageBitmap[] = [];
  try {
    for (const ev of [clamp(-1.5), clamp(0), clamp(2)]) {
      try {
        await setBias(track, ev);
        await wait(200);
        out.push(await createImageBitmap(await grab.takePhoto()));
      } catch { /* this exposure failed, keep the others */ }
    }
  } finally {
    try { await setBias(track, start); } catch { /* ignore */ }
  }
  return out;
}

// Average frames, but only those that line up with the first one. A hand
// that moves mid-stack would otherwise leave a ghosted double image, so any
// frame that differs too much from the first is skipped.
async function stack(video: FrameVideo, frames: number): Promise<ImageBitmap> {
  if (!video.videoWidth) throw new Error('The camera has no picture yet. Wait a second and try again.');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d')!;
  const probe = document.createElement('canvas');
  probe.width = 48; probe.height = 27;
  const pctx = probe.getContext('2d', { willReadFrequently: true })!;
  const sample = () => { pctx.drawImage(video, 0, 0, 48, 27); return pctx.getImageData(0, 0, 48, 27).data; };

  await nextFrame(video);
  ctx.drawImage(video, 0, 0);
  const ref = sample();
  let used = 1;
  for (let i = 1; i < frames * 2 && used < frames; i++) {
    await nextFrame(video);
    const cur = sample();
    let diff = 0;
    for (let j = 0; j < cur.length; j += 4) diff += Math.abs(cur[j + 1] - ref[j + 1]);
    if (diff / (cur.length / 4) > 6) continue; // moved: skip this frame
    used++;
    ctx.globalAlpha = 1 / used;
    ctx.drawImage(video, 0, 0);
  }
  ctx.globalAlpha = 1;
  return createImageBitmap(canvas);
}

export async function capture(track: MediaStreamTrack, video: HTMLVideoElement): Promise<Capture> {
  const range = (track.getCapabilities?.() as { exposureCompensation?: Range } | undefined)?.exposureCompensation;
  if (range && range.max > range.min) {
    const shots = await bracket(track, range);
    if (shots.length >= 2) return { shots, kind: 'bracket' };
    shots.forEach((s) => s.close());
  }
  return { shots: [await stack(video, STACK)], kind: 'stack' };
}
