// HDR / low-noise still capture.
//
// 1. If the camera track exposes exposureCompensation (Chrome on most Android
//    phones), shoot a bracketed burst (-EV, 0, +EV) and let the engine fuse it.
//    NOTE: exposureCompensation is a *track* capability (track.getCapabilities),
//    not a PhotoCapabilities field. v1 read it from the wrong place, so the
//    bracket never ran. v2 also restores the original exposure afterwards so
//    the live preview is not left overexposed.
// 2. Otherwise (iOS Safari, desktop, locked cameras) stack several consecutive
//    video frames into one averaged frame. Averaging N frames cuts sensor noise
//    by roughly sqrt(N), which is the single biggest win at night.

type ECRange = { min: number; max: number; step: number };
type ICtor = new (t: MediaStreamTrack) => {
  takePhoto(): Promise<Blob>;
};

export interface Burst {
  shots: ImageBitmap[];
  bracketed: boolean;
}

const STACK_FRAMES = 8;

export async function captureHDRBurst(track: MediaStreamTrack, video: HTMLVideoElement): Promise<Burst> {
  const caps = (track.getCapabilities?.() ?? {}) as { exposureCompensation?: ECRange };
  const ec = caps.exposureCompensation;
  const IC = (window as unknown as { ImageCapture?: ICtor }).ImageCapture;

  if (ec && ec.max > ec.min && IC) {
    const settings = track.getSettings() as { exposureCompensation?: number };
    const original = settings.exposureCompensation ?? 0;
    const ic = new IC(track);
    const clampEV = (x: number) => Math.min(ec.max, Math.max(ec.min, x));
    const stops = [clampEV(-1.5), clampEV(0), clampEV(2)];
    const shots: ImageBitmap[] = [];
    try {
      for (const ev of stops) {
        try {
          await track.applyConstraints({ advanced: [{ exposureCompensation: ev }] } as unknown as MediaTrackConstraints);
          await sleep(180); // let auto-exposure settle on the new bias
          const blob = await ic.takePhoto();
          shots.push(await createImageBitmap(blob));
        } catch {
          /* skip a failed stop */
        }
      }
    } finally {
      try {
        await track.applyConstraints({ advanced: [{ exposureCompensation: original }] } as unknown as MediaTrackConstraints);
      } catch { /* ignore */ }
    }
    if (shots.length >= 2) return { shots, bracketed: true };
    shots.forEach((s) => s.close());
  }

  return { shots: [await stackFrames(video, STACK_FRAMES)], bracketed: false };
}

// Running average of N video frames on a 2D canvas.
async function stackFrames(video: HTMLVideoElement, n: number): Promise<ImageBitmap> {
  if (!video.videoWidth) throw new Error('No camera frame available.');
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  const ctx = c.getContext('2d')!;
  for (let i = 0; i < n; i++) {
    await nextFrame(video);
    ctx.globalAlpha = 1 / (i + 1); // incremental mean
    ctx.drawImage(video, 0, 0);
  }
  ctx.globalAlpha = 1;
  return createImageBitmap(c);
}

function nextFrame(video: HTMLVideoElement): Promise<void> {
  const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
  if (v.requestVideoFrameCallback) return new Promise((r) => v.requestVideoFrameCallback!(() => r()));
  return sleep(34);
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}
