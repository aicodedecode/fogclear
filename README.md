# FogSight

Real-time fog and low-light enhancement for a phone's rear camera. It runs
entirely in the browser on the phone's GPU: no server, no uploads, no API keys.

Built by **Abhit Tomar** · Instagram [@imtomar09](https://instagram.com/imtomar09)

## Safety

For passengers or a dashboard-mounted phone. The driver should not hold or
watch the screen. FogSight sharpens what the camera can already see; it does
not replace fog lights, slower speed or a safe following distance.

## What it can and cannot do

- Recovers contrast, edges and colour the camera caught faintly: lane lines,
  vehicles, signs and poles in light to moderate fog, plus dim night scenes.
- In very dense fog, light from distant objects never reaches the sensor, so no
  software can bring it back. Seeing through that needs thermal or radar.

## Features

- **Presets:** Light fog, Dense fog, Lanes (high-contrast monochrome with edge
  highlight), Night, Off.
- **Compare:** split view of raw camera vs FogSight; drag anywhere to move it.
- **Tune:** every pipeline parameter on a slider, saved on the device.
- **Record:** saves the enhanced view as MP4 (or WebM where MP4 isn't offered).
- **HDR photo:** exposure-bracketed burst on phones that expose exposure
  control (most Android/Chrome), otherwise an 8-frame stack that cuts noise
  about 2.8x. Saved as PNG.
- **Open photo:** run the pipeline on any image from the gallery.
- Installable to the home screen (web manifest), keeps the screen awake while
  running, landscape fullscreen.

## How it works

Classic computer vision in hand-written WebGL2 shaders. No ML model.

1. Motion-adaptive temporal denoise (moving objects do not smear).
2. Per 8x8-block statistics at float precision: dark channel, mean, deviation.
3. Airlight from the dark-channel prior (mean of the haziest 1% of blocks),
   read back asynchronously with a pixel buffer + fence so the CPU never stalls.
4. Transmission map, refined per pixel with a joint-bilateral filter.
5. Scene recovery with local contrast gain, brightness flattening, colour taken
   from the per-channel dehazed pixel, highlight roll-off, exposure and gamma.

### Performance

- Renders once per new camera frame (`requestVideoFrameCallback`), so 90/120 Hz
  screens don't process the same frame several times.
- Adaptive resolution: drops from 1280p to 960p processing when it can't hold
  ~24 fps and climbs back when there is headroom.
- Camera texture updated in place with `texSubImage2D`.
- RGBA16F buffers where supported, automatic RGBA8 fallback.

## Run it

    npm install
    npm run dev      # http://localhost:3000

Static build:

    npm run build    # writes the site to out/

The camera needs HTTPS (or localhost).

## Deploy to GitHub Pages

1. Create a repo named `fogsight` and push this folder to `main`.
2. Repo **Settings → Pages → Source: GitHub Actions**.
3. The included workflow builds and publishes to
   `https://<username>.github.io/fogsight/`.

Using another repo name? Change `NEXT_PUBLIC_BASE_PATH` in
`.github/workflows/deploy.yml` to `/<repo-name>`. For a `<username>.github.io`
repo, set it to an empty string.

## Project layout

    app/layout.tsx, app/page.tsx     shell and metadata
    app/globals.css                  interface styles
    components/CameraApp.tsx         UI, render loop, recording
    lib/engine.ts                    WebGL2 pipeline
    lib/hdr.ts                       bracketed burst / frame stacking
    lib/presets.ts                   presets and parameters
    public/                          icon and web manifest

## License

MIT. See LICENSE.
