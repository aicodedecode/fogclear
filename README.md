# FogSight

Real-time fog and low-light enhancement for the phone's rear camera, built as a
Next.js app that runs entirely on the device. Nothing is uploaded, no backend,
no API keys. Pipeline based on [Fog Vision](https://github.com/nsisodiya/fog-vision)
by Narendra Sisodiya (MIT), reworked for higher output clarity.

## Safety

For a passenger or a dashboard-mounted phone. The driver should not hold or
watch the screen. The app only enhances what the camera can already see; it does
not replace fog lights, low speed, or a safe following distance.

## Stack

- **Next.js 15** (App Router) + **React 19** + **TypeScript**, exported as a
  fully static site (`output: 'export'`). No server code, so it deploys anywhere.
- **WebGL2** with `EXT_color_buffer_float` (RGBA16F intermediates). Falls back
  to RGBA8 automatically on devices without the extension.
- **Plain CSS** (no Tailwind) to keep the dependency surface minimal.
- Camera via `getUserMedia`; HDR via the `ImageCapture` API where available.

## What is improved over the original

1. **HDR still capture.** The HDR button takes a bracketed burst
   (underexposed, normal, overexposed) via ImageCapture `exposureCompensation`,
   then fuses it on the GPU with exposure fusion weights (well-exposedness ×
   saturation). More photons in means far more night clarity than any filter.
2. **Float-precision statistics.** The original packed local statistics into
   8-bit textures and had to scale deviations ×4 to survive quantisation. All
   intermediate buffers are RGBA16F, so the local mean, dark channel and
   deviation are computed at full precision.
3. **Joint-bilateral transmission refinement.** The coarse 1/8-resolution
   transmission map is upsampled per pixel with a 3x3 joint-bilateral filter
   guided by the image itself, instead of plain bilinear. This removes blocky
   transmission edges and the halos around bright objects.
4. **Motion-adaptive temporal denoise.** The temporal accumulation shader pulls
   the blend factor toward 1 where the frame changed a lot, so moving objects
   and panning do not smear the way a plain exponential average does.
5. **Airlight guard.** The atmospheric-light estimate is floored at 0.22 and
   capped at 0.95 so a streetlight or headlight in frame cannot hijack the
   dehaze and crush the whole image's contrast.
6. **Highlight rolloff.** A soft knee above 0.85 keeps headlights and street
   lamps from blocking up to pure white after the exposure and contrast stages.

Cartoon mode from the original was left out to keep the pipeline lean; it can
be added back the same way the original does it (a half-resolution second
pipeline off the dehazed buffer).

## v0.2 fixes

1. **HDR bracketing never ran in v1.** `exposureCompensation` was read from
   `getPhotoCapabilities()`, where it does not exist. It is a track capability
   (`track.getCapabilities()`), so v1 always fell back to one plain photo.
2. **Preview stayed overexposed after HDR.** The bracket left the camera at
   +2 EV. v2 restores the original exposure in a `finally` block.
3. **Frame stacking fallback.** Where exposure control is missing (iOS Safari,
   most desktops), HDR now averages 8 consecutive frames, cutting noise about
   2.8x instead of grabbing one noisy frame.
4. **Airlight was pinned to its floor on the RGBA8 fallback.** `readPixels`
   always asked for FLOAT, which is invalid on RGBA8 targets. v2 reads with the
   matching type and checks `getError`.
5. **Airlight estimate follows the dark-channel prior** (mean luminance of the
   top 1% dark-channel blocks) instead of the 99.5th luminance percentile, so a
   street lamp no longer sets the fog colour. It is also computed before the
   transmission map, so the first frame never uses an undefined value.
6. **Preset save bug.** A stale closure saved the previous preset name.
7. **Type checking is on again** (`ignoreBuildErrors` removed); the project
   passes `tsc --noEmit` and `next build`.

## Run it

    npm install
    npm run dev      # http://localhost:3000

Production static build:

    npm run build    # writes the static site to out/

Deploy the `out/` folder to any static host (Vercel, Netlify, GitHub Pages).
The camera requires HTTPS (or localhost).

## Project layout

    app/layout.tsx, app/page.tsx     Next.js shell and metadata
    app/globals.css                  dark UI theme
    components/CameraApp.tsx         all UI and the render loop
    lib/engine.ts                    WebGL2 pipeline (shaders + frame orchestration)
    lib/hdr.ts                       bracketed burst capture with fallbacks
    lib/presets.ts                   presets and tunable parameters

## Roadmap (v2)

- **Neural enhancement pass:** ship a small int8 low-light model as an ONNX
  file, load it with onnxruntime-web (WebGPU execution provider, WASM
  fallback), and run it at half resolution as an extra stage between
  dehaze and tone mapping. The engine's stage list makes this a one-function
  insert: add a pass that takes `B.accA` and renders into `B.enh`, then point
  the final shader's `uAcc` at it.
- **Temporal accumulation with motion compensation** for sharper night video.
- **Manual exposure/ISO** via advanced getUserMedia constraints where the
  browser exposes them.

## Credits

Derived from Fog Vision by Narendra Sisodiya (MIT License). FogSight is also
released under the MIT License; keep his copyright notice when redistributing.
