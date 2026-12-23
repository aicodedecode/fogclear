# FogClear

See the road through fog with your phone camera. Point it at a foggy road and
lane lines, cars and signs come back, live. Runs entirely in the browser on the
phone's graphics chip: no app store, no server, nothing uploaded.

Made by Abhit Tomar, [@imtomar09](https://instagram.com/imtomar09)

## Use it safely

Mount the phone or hand it to a passenger. Never look at the screen while
driving. FogClear sharpens what the camera can already see; in very thick fog,
light from far objects never reaches the lens, so slow down and use fog lamps.

## What you can do

- **Auto** reads how foggy and how dark the scene is, several times a second,
  and adjusts itself. The top-left label tells you what it sees.
- **Haze, Fog, Lanes, Night, Off** if you want to pick yourself. Lanes turns
  the picture black and white and lights up lane edges.
- **Compare** splits the screen into plain camera and FogClear; drag anywhere.
- **Zoom** 1×, 2×, 4× for signs far ahead.
- **Photo** (big round button) takes a cleaner still: three exposures blended
  on phones that allow it, otherwise eight frames stacked to cut noise. Saved
  to your downloads as JPG.
- **Record** saves what you see as a video.
- **Adjust** gives you every setting on a slider. Changes are remembered.
- **Open a photo** from the gallery to clean up a picture you already took.
- Tap the picture to hide the controls. Add it to your home screen and it opens
  full screen like an app.
- Keyboard: Space photo, C compare, R record, 1 to 6 modes.

## How it works

Hand-written WebGL2 shaders, no AI model and no network calls.

1. Frames are blended over time where nothing moves, to cut noise without
   smearing moving cars.
2. A quarter-size copy of the frame finds how much fog sits over each area
   (the darkest colour channel, spread with a min filter).
3. The fog colour itself is measured from the haziest areas and read back to
   the CPU without stalling the GPU. This also feeds Auto.
4. A fast guided filter turns the rough fog map into a sharp one that follows
   real edges, and its local statistics drive the detail boost.
5. The final pass removes the fog per colour channel, lifts local contrast,
   evens out brightness, rolls off headlights and applies zoom and compare.

It renders once per new camera frame, drops to a lighter resolution when the
phone is struggling and climbs back when it can.

## Run it

    npm install
    npm run dev        # http://localhost:3000
    npm run build      # static site in out/

The camera only works on https (or localhost).

## Put it on GitHub Pages

1. Create a GitHub repo (for example `fogclear`) and push this folder to `main`.
2. In the repo: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Every push to `main` publishes to `https://<your-username>.github.io/<repo>/`.

The workflow picks the right path from the repo name, including a
`<your-username>.github.io` repo served from the root.

## More from Abhit Tomar

More projects live on my portfolio: [aicodedecode.github.io/portfolio](https://aicodedecode.github.io/portfolio/) - ProfitAI ([profitai.in](https://profitai.in)), MuseaiCodes ([museaicodes.com](https://museaicodes.com)), the Dayfolio app and the free ATom Tools suite. FogClear's source is here on GitHub; forks and PRs welcome.

© 2026 Abhit Tomar
