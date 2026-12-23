// FogSight engine by Abhit Tomar (@imtomar09).
// WebGL2 real-time fog / low-light enhancement: float textures, dark-channel
// dehaze, motion-adaptive temporal denoise, joint-bilateral transmission
// refinement, HDR still fusion, async GPU readback and adaptive resolution.

import { Params } from './presets';

export interface RenderOpts {
  compare: boolean;
  split: number;
}

const MAX_LIVE_DEFAULT = 1280;
const MAX_STILL = 2048;

const VS = `#version 300 es
in vec2 p; out vec2 v;
void main(){ v = p*0.5+0.5; gl_Position = vec4(p,0.0,1.0); }`;

// Final pass only: flips Y on output. Sources are uploaded without
// UNPACK_FLIP_Y because browsers ignore that flag for ImageBitmap (photos and
// HDR stills came out upside down in v1); flipping once here is correct for
// video, bitmaps and canvases alike.
const VS_FLIP = `#version 300 es
in vec2 p; out vec2 v;
void main(){ v = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(p,0.0,1.0); }`;

const HEAD = `#version 300 es
precision highp float;
in vec2 v; out vec4 frag;
float lum(vec3 c){ return dot(c, vec3(0.299,0.587,0.114)); }
`;

// Temporal accumulation with motion rejection: fast changes pull k toward 1
// so moving objects do not smear like a plain exponential average.
const FS_ACC = HEAD +
`uniform sampler2D uFrame, uPrev; uniform float uK;
void main(){
  vec3 f = texture(uFrame, v).rgb;
  vec3 a = texture(uPrev, v).rgb;
  float k = mix(uK, 1.0, smoothstep(0.06, 0.28, length(f - a)));
  frag = vec4(mix(a, f, k), 1.0);
}`;

// 16 bilinear taps cover an 8x8 block at full resolution. Output packed as
// (dark channel, mean luminance, mean luminance^2, block luminance).
const FS_DOWN = HEAD +
`uniform sampler2D uSrc; uniform vec2 uTs;
void main(){
  float d = 0.0, l = 0.0, l2 = 0.0;
  vec3 g = texture(uSrc, v).rgb;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++){
    vec2 o = (vec2(float(i), float(j)) - 1.5) * 2.0;
    vec3 c = texture(uSrc, v + o*uTs).rgb;
    d += min(c.r, min(c.g, c.b));
    float L = lum(c); l += L; l2 += L*L;
  }
  frag = vec4(d/16.0, l/16.0, l2/16.0, lum(g));
}`;

const FS_BLUR = HEAD +
`uniform sampler2D uSrc; uniform vec2 uDir;
void main(){
  vec4 c = texture(uSrc, v) * 0.2270270;
  c += texture(uSrc, v + uDir*1.3846154) * 0.3162162;
  c += texture(uSrc, v - uDir*1.3846154) * 0.3162162;
  c += texture(uSrc, v + uDir*3.2307692) * 0.0702703;
  c += texture(uSrc, v - uDir*3.2307692) * 0.0702703;
  frag = c;
}`;

// Local mean absolute deviation of luminance. uDevScale is 1 in float mode,
// 4 in the RGBA8 fallback so small values survive quantisation.
const FS_DEV = HEAD +
`uniform sampler2D uSrc, uStats; uniform vec2 uTs; uniform float uDevScale;
void main(){
  float s = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++){
    vec2 uv = v + (vec2(float(i), float(j)) - 1.5) * 2.0 * uTs;
    s += abs(lum(texture(uSrc, uv).rgb) - texture(uStats, uv).g);
  }
  frag = vec4(clamp(s/16.0, 0.0, 1.0) * uDevScale, 0.0, 0.0, 1.0);
}`;

// Transmission from the dark-channel prior: t0 = 1 - omega * dark / A.
const FS_T = HEAD +
`uniform sampler2D uStats; uniform float uA, uOmega, uMinT;
void main(){
  float dark = texture(uStats, v).r;
  frag = vec4(clamp(1.0 - uOmega*dark/max(uA, 1e-3), uMinT, 1.0), 0.0, 0.0, 1.0);
}`;

// Final composite. Transmission from the 1/8 map is refined per full-res pixel
// with a 3x3 joint-bilateral upsample guided by the image itself, which keeps
// edges sharp without the halos a plain bilinear upsample causes.
const FS_FINAL = HEAD +
`uniform sampler2D uAcc, uRaw, uStats, uDev, uT0;
uniform vec2 uTs, uSs;
uniform float uA, uDevScale;
uniform float p_omega, p_cgain, p_flat, p_expo, p_gam, p_dn, p_edge, p_mono;
uniform float uCompare, uSplit, uLineW;
float L(vec2 o){ return lum(texture(uAcc, v + o*uTs).rgb); }
void main(){
  if (uCompare > 0.5){
    if (abs(v.x - uSplit) < uLineW){ frag = vec4(1.0); return; }
    if (v.x < uSplit){ frag = vec4(texture(uRaw, v).rgb, 1.0); return; }
  }
  vec3 c = texture(uAcc, v).rgb;
  vec3 I = c;
  if (p_dn > 0.001){
    vec3 n = texture(uAcc, v + vec2( 2.0, 0.0)*uTs).rgb + texture(uAcc, v + vec2(-2.0, 0.0)*uTs).rgb
           + texture(uAcc, v + vec2( 0.0, 2.0)*uTs).rgb + texture(uAcc, v + vec2( 0.0,-2.0)*uTs).rgb
           + texture(uAcc, v + vec2( 1.0, 1.0)*uTs).rgb + texture(uAcc, v + vec2(-1.0, 1.0)*uTs).rgb
           + texture(uAcc, v + vec2( 1.0,-1.0)*uTs).rgb + texture(uAcc, v + vec2(-1.0,-1.0)*uTs).rgb;
    I = mix(c, n/8.0, p_dn*0.7);
  }
  float Y = lum(I);
  vec3 chroma0 = clamp(I/max(Y, 1e-3), 0.0, 2.0);
  vec4 m = texture(uStats, v);
  float mean = m.g;
  float dev = texture(uDev, v).r;
  float tAcc = 0.0, wSum = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++){
    vec2 uv = v + vec2(float(i), float(j)) * uSs;
    vec3 cn = texture(uAcc, uv).rgb;
    float tn = texture(uT0, uv).r;
    float w = exp(-dot(cn - I, cn - I) * 40.0);
    tAcc += tn*w; wSum += w;
  }
  float t = tAcc / max(wSum, 1e-4);
  // v0.2: colour from the per-channel dehazed pixel, not the hazy one, so the
  // recovered picture keeps its colour instead of inheriting the fog's grey.
  // Faded out in near-black areas where the ratio would blow up noise.
  vec3 Jc = max((I - vec3(uA))/t + vec3(uA), 0.0);
  vec3 chroma = mix(vec3(1.0), clamp(Jc/max(lum(Jc), 1e-3), 0.0, 2.0), smoothstep(0.03, 0.15, Y));
  chroma = mix(chroma0, chroma, step(0.001, p_omega));
  float J = (Y - uA)/t + uA;
  float mJ = (mean - uA)/t + uA;
  float dJ = dev / (t * uDevScale);
  float lit = smoothstep(0.02, 0.10, mean);
  float g = mix(1.0, clamp(0.075/(dJ + 0.004), 1.0, p_cgain), lit);
  float mOut = mix(mJ, 0.42, p_flat*lit);
  float Yo = mOut + (J - mJ)*g;
  vec3 K = Yo * mix(vec3(1.0), chroma, mix(1.0, 0.85, step(0.001, p_omega))*(1.0 - p_mono));
  // soft highlight rolloff so headlights and streetlights stop blocking up
  K = K / (1.0 + max(K - 0.85, 0.0) * 1.4);
  K = pow(clamp(K*p_expo, 0.0, 1.0), vec3(p_gam));
  if (p_edge > 0.001){
    float s = 1.5;
    float tl = L(vec2(-s, s)), tc = L(vec2(0.0, s)), tr = L(vec2(s, s));
    float ml = L(vec2(-s, 0.0)), mr = L(vec2(s, 0.0));
    float bl = L(vec2(-s,-s)), bc = L(vec2(0.0,-s)), br = L(vec2(s,-s));
    float gx = (tr + 2.0*mr + br) - (tl + 2.0*ml + bl);
    float gy = (tl + 2.0*tc + tr) - (bl + 2.0*bc + br);
    float mag = length(vec2(gx, gy)) * g;
    float e = smoothstep(0.16, 0.45, mag) * lit;
    K = mix(K, vec3(1.0, 0.82, 0.15), e*p_edge);
  }
  frag = vec4(K, 1.0);
}`;

// HDR exposure-fusion blend of up to three shots, weighted by how close each
// pixel sits to mid-grey and by local saturation. No alignment compensation:
// the burst is shot from a mounted phone, so frames are near-identical.
const FS_FUSE = HEAD +
`uniform sampler2D uA0, uA1, uA2; uniform float uCount;
float weight(vec3 c){
  float L = lum(c);
  return exp(-(L - 0.5)*(L - 0.5)/(2.0*0.2*0.2)) * (0.25 + length(c - vec3(L)));
}
void main(){
  vec3 c0 = texture(uA0, v).rgb;
  float w0 = weight(c0);
  vec3 c1 = texture(uA1, v).rgb;
  float w1 = uCount > 1.5 ? weight(c1) : 0.0;
  vec3 c2 = texture(uA2, v).rgb;
  float w2 = uCount > 2.5 ? weight(c2) : 0.0;
  float den = w0 + w1 + w2;
  frag = vec4((c0*w0 + c1*w1 + c2*w2)/max(den, 1e-4), 1.0);
}`;

interface Prog {
  pr: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

interface Target {
  t: WebGLTexture;
  f: WebGLFramebuffer;
  w: number;
  h: number;
}

export class FogEngine {
  gl: WebGL2RenderingContext | null;
  floatOK = false;
  private P: Record<string, Prog> = {};
  private B: Record<string, Target | null> = {};
  private frameTex: WebGLTexture | null = null;
  private stillTex: WebGLTexture[] = [];
  private W = 0;
  private H = 0;
  private pix: Float32Array | Uint8Array | null = null;
  private airA = -1;
  private frameNo = 0;
  private resetAcc = true;
  private frameW = 0;
  private frameH = 0;
  // async airlight readback: pixel-pack buffer + fence, so the CPU never
  // blocks waiting for the GPU (v1 used a synchronous readPixels stall)
  private pbo: WebGLBuffer | null = null;
  private fence: WebGLSync | null = null;
  private pboBytes = 0;
  maxLive = MAX_LIVE_DEFAULT;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: true, powerPreference: 'high-performance'
    });
    if (!gl) throw new Error('WebGL2 is not available on this device or browser.');
    this.gl = gl;
    this.floatOK = !!gl.getExtension('EXT_color_buffer_float');
    for (const [name, fs] of Object.entries({
      acc: FS_ACC, down: FS_DOWN, blur: FS_BLUR, dev: FS_DEV,
      t: FS_T, fin: FS_FINAL, fuse: FS_FUSE
    })) {
      this.P[name] = this.program(fs, name === 'fin' ? VS_FLIP : VS);
    }
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.frameTex = this.newTex(0, 0);
  }

  private program(fs: string, vs: string = VS): Prog {
    const gl = this.gl!;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader: ' + gl.getShaderInfoLog(s));
      return s;
    };
    const pr = gl.createProgram()!;
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(pr, 0, 'p');
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error('Link: ' + gl.getProgramInfoLog(pr));
    const u: Record<string, WebGLUniformLocation | null> = {};
    const n = gl.getProgramParameter(pr, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveUniform(pr, i)!;
      u[a.name] = gl.getUniformLocation(pr, a.name);
    }
    return { pr, u };
  }

  private newTex(w: number, h: number, float = false): WebGLTexture {
    const gl = this.gl!;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (w) {
      if (float && this.floatOK) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
    }
    return t;
  }

  private newTarget(w: number, h: number, float = false): Target {
    const gl = this.gl!;
    const t = this.newTex(w, h, float);
    const f = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, f, w, h };
  }

  private freeTarget(r: Target | null) {
    if (r && this.gl) { this.gl.deleteTexture(r.t); this.gl.deleteFramebuffer(r.f); }
  }

  private alloc(w: number, h: number) {
    Object.values(this.B).forEach((r) => this.freeTarget(r));
    this.B = {};
    const gl = this.gl!;
    const S = (n: number) => Math.max(1, Math.ceil(n / 8));
    this.W = w; this.H = h;
    const F = this.floatOK;
    this.B.accA = this.newTarget(w, h, F);
    this.B.accB = this.newTarget(w, h, F);
    this.B.statsA = this.newTarget(S(w), S(h), F);
    this.B.statsB = this.newTarget(S(w), S(h), F);
    this.B.devA = this.newTarget(S(w), S(h), F);
    this.B.devB = this.newTarget(S(w), S(h), F);
    this.B.t0 = this.newTarget(S(w), S(h), F);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    // readback buffer must match the render target format: FLOAT for RGBA16F,
    // UNSIGNED_BYTE for the RGBA8 fallback (v1 always read FLOAT, which is an
    // invalid op on RGBA8 and silently pinned the airlight at its floor)
    this.pix = F ? new Float32Array(S(w) * S(h) * 4) : new Uint8Array(S(w) * S(h) * 4);
    this.resetAcc = true;
    this.airA = -1;
    if (this.fence) { gl.deleteSync(this.fence); this.fence = null; }
  }

  resetTemporal() { this.resetAcc = true; this.airA = -1; }

  private bindTex(unit: number, tex: WebGLTexture, loc: WebGLUniformLocation | null) {
    const gl = this.gl!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc, unit);
  }

  private target(r: Target | null) {
    const gl = this.gl!;
    if (r) { gl.bindFramebuffer(gl.FRAMEBUFFER, r.f); gl.viewport(0, 0, r.w, r.h); }
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.W, this.H); }
  }

  private draw() { this.gl!.drawArrays(this.gl!.TRIANGLE_STRIP, 0, 4); }

  private blur2(a: Target, tmp: Target, passes = 2) {
    const gl = this.gl!;
    const p = this.P.blur;
    gl.useProgram(p.pr);
    for (let pass = 0; pass < passes; pass++) {
      this.target(tmp); this.bindTex(0, a.t, p.u.uSrc); gl.uniform2f(p.u.uDir, 1 / a.w, 0); this.draw();
      this.target(a); this.bindTex(0, tmp.t, p.u.uSrc); gl.uniform2f(p.u.uDir, 0, 1 / a.h); this.draw();
    }
  }

  private staticDims(src: TexImageSource, cap: number): [number, number] {
    const w = (src as HTMLVideoElement).videoWidth || (src as HTMLImageElement).naturalWidth || (src as ImageBitmap).width;
    const h = (src as HTMLVideoElement).videoHeight || (src as HTMLImageElement).naturalHeight || (src as ImageBitmap).height;
    if (!w || !h) return [0, 0];
    const s = Math.min(1, cap / Math.max(w, h));
    return [Math.max(8, Math.round(w * s)), Math.max(8, Math.round(h * s))];
  }

  private upload(tex: WebGLTexture, src: TexImageSource) {
    const gl = this.gl!;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  }

  // Live frames: reallocate the texture only when the camera size changes,
  // then update in place with texSubImage2D (cheaper on mobile drivers).
  private uploadFrame(src: TexImageSource) {
    const gl = this.gl!;
    const v = src as HTMLVideoElement;
    const fw = v.videoWidth || (src as ImageBitmap).width;
    const fh = v.videoHeight || (src as ImageBitmap).height;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex);
    if (fw !== this.frameW || fh !== this.frameH) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      this.frameW = fw; this.frameH = fh;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
    }
  }

  // Airlight A, following He et al.: take the blocks whose dark channel is in
  // the top 1% (the haziest, most opaque regions) and average their luminance.
  // A bright lamp has a low dark channel only if it is coloured, and a white
  // one is a single block, so it cannot dominate the mean. Clamped and
  // smoothed over time so the picture does not pump.
  private estimateAirlight(sync = false) {
    const gl = this.gl!;
    const s = this.B.statsA!;
    const px = this.pix!;
    const isF = px instanceof Float32Array;
    const type = isF ? gl.FLOAT : gl.UNSIGNED_BYTE;
    this.target(s);
    while (gl.getError() !== gl.NO_ERROR) { /* clear stale errors */ }
    if (sync) {
      gl.readPixels(0, 0, s.w, s.h, gl.RGBA, type, px);
      if (gl.getError() === gl.NO_ERROR) this.airFromPix();
      return;
    }
    // finish a readback started on an earlier frame, if the GPU is done
    if (this.fence) {
      const st = gl.clientWaitSync(this.fence, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) return; // still busy: try next time
      gl.deleteSync(this.fence); this.fence = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.airFromPix();
    }
    // kick off the next one
    if (!this.pbo || this.pboBytes !== px.byteLength) {
      if (this.pbo) gl.deleteBuffer(this.pbo);
      this.pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, px.byteLength, gl.STREAM_READ);
      this.pboBytes = px.byteLength;
    } else {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
    }
    gl.readPixels(0, 0, s.w, s.h, gl.RGBA, type, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    if (gl.getError() !== gl.NO_ERROR) return;
    this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
  }

  // Airlight A, following He et al.: take the blocks whose dark channel is in
  // the top 1% (the haziest, most opaque regions) and average their luminance.
  // Clamped and smoothed over time so the picture does not pump.
  private airFromPix() {
    const px = this.pix!;
    const k = px instanceof Float32Array ? 1 : 1 / 255;
    const n = px.length / 4;
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[Math.min(255, Math.max(0, Math.round(px[i * 4] * k * 255)))]++;
    const want = n * 0.99;
    let acc = 0, thr = 255;
    for (let b = 0; b < 256; b++) { acc += hist[b]; if (acc >= want) { thr = b; break; } }
    let sum = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      if (px[i * 4] * k * 255 >= thr) { sum += px[i * 4 + 1] * k; cnt++; }
    }
    if (!cnt) return;
    const est = Math.min(0.95, Math.max(0.22, sum / cnt));
    this.airA = this.airA < 0 ? est : 0.85 * this.airA + 0.15 * est;
  }

  // downsample + blur the per-block statistics (needed by the airlight estimate
  // *before* the transmission map is built, so A is never one frame stale or
  // undefined on the first frame)
  private statsOnly(acc: Target) {
    const gl = this.gl!;
    const down = this.P.down;
    gl.useProgram(down.pr);
    this.target(this.B.statsA!);
    this.bindTex(0, acc.t, down.u.uSrc);
    gl.uniform2f(down.u.uTs, 1 / this.W, 1 / this.H);
    this.draw();
    this.blur2(this.B.statsA!, this.B.statsB!);
  }

  private statsAndT(acc: Target, p: Params, haveStats = false) {
    const gl = this.gl!;
    if (!haveStats) this.statsOnly(acc);
    // deviation
    const dev = this.P.dev;
    gl.useProgram(dev.pr);
    this.target(this.B.devA!);
    this.bindTex(0, acc.t, dev.u.uSrc);
    this.bindTex(1, this.B.statsA!.t, dev.u.uStats);
    gl.uniform2f(dev.u.uTs, 1 / this.W, 1 / this.H);
    gl.uniform1f(dev.u.uDevScale, this.floatOK ? 1 : 4);
    this.draw();
    this.blur2(this.B.devA!, this.B.devB!);
    // transmission
    const tp = this.P.t;
    gl.useProgram(tp.pr);
    this.target(this.B.t0!);
    this.bindTex(0, this.B.statsA!.t, tp.u.uStats);
    gl.uniform1f(tp.u.uA, this.airA > 0 ? this.airA : 0.7);
    gl.uniform1f(tp.u.uOmega, p.omega);
    gl.uniform1f(tp.u.uMinT, 0.1);
    this.draw();
  }

  renderFrame(src: TexImageSource, p: Params, opts: RenderOpts): boolean {
    const gl = this.gl;
    if (!gl) return false;
    const [w, h] = this.staticDims(src, this.maxLive);
    if (!w) return false;
    if (!this.B.accA || w !== this.W || h !== this.H) this.alloc(w, h);
    canvasSize(gl, w, h);

    this.uploadFrame(src);

    // 1. temporal accumulation (ping-pong, motion-adaptive)
    const acc = this.P.acc;
    gl.useProgram(acc.pr);
    this.target(this.B.accB!);
    this.bindTex(0, this.frameTex!, acc.u.uFrame);
    this.bindTex(1, this.B.accA!.t, acc.u.uPrev);
    gl.uniform1f(acc.u.uK, this.resetAcc ? 1 : 1 - p.nr);
    this.draw();
    const tmp = this.B.accA; this.B.accA = this.B.accB; this.B.accB = tmp;
    this.resetAcc = false;

    let have = false;
    if (this.airA < 0 || this.frameNo % 4 === 0) {
      this.statsOnly(this.B.accA!);
      this.estimateAirlight(this.airA < 0);
      have = true;
    }
    this.statsAndT(this.B.accA!, p, have);
    this.frameNo++;

    // 2. final composite to screen
    const fin = this.P.fin;
    gl.useProgram(fin.pr);
    this.target(null);
    this.bindTex(0, this.B.accA!.t, fin.u.uAcc);
    this.bindTex(1, this.frameTex!, fin.u.uRaw);
    this.bindTex(2, this.B.statsA!.t, fin.u.uStats);
    this.bindTex(3, this.B.devA!.t, fin.u.uDev);
    this.bindTex(4, this.B.t0!.t, fin.u.uT0);
    gl.uniform2f(fin.u.uTs, 1 / this.W, 1 / this.H);
    gl.uniform2f(fin.u.uSs, 1 / Math.max(1, Math.ceil(this.W / 8)), 1 / Math.max(1, Math.ceil(this.H / 8)));
    gl.uniform1f(fin.u.uA, this.airA > 0 ? this.airA : 0.7);
    gl.uniform1f(fin.u.uDevScale, this.floatOK ? 1 : 4);
    const set = (k: string, v: number) => { const l = fin.u['p_' + k]; if (l) gl.uniform1f(l, v); };
    set('omega', p.omega); set('cgain', p.cgain); set('flat', p.flat);
    set('expo', p.expo); set('gam', p.gam); set('dn', p.dn);
    set('edge', p.edge); set('mono', p.mono);
    gl.uniform1f(fin.u.uCompare, opts.compare ? 1 : 0);
    gl.uniform1f(fin.u.uSplit, opts.split);
    gl.uniform1f(fin.u.uLineW, this.lineW(w));
    this.draw();
    return true;
  }

  renderHDRStill(bitmaps: ImageBitmap[], p: Params): boolean {
    // one averaged stack or a 2-3 shot exposure bracket
    const gl = this.gl;
    if (!gl || bitmaps.length === 0) return false;
    const [w, h] = this.staticDims(bitmaps[0], MAX_STILL);
    if (!w) return false;
    if (!this.B.accA || w !== this.W || h !== this.H) this.alloc(w, h);
    canvasSize(gl, w, h);

    // upload up to three shots and fuse
    while (this.stillTex.length < 3) this.stillTex.push(this.newTex(0, 0));
    for (let i = 0; i < 3; i++) {
      if (bitmaps[i]) this.upload(this.stillTex[i], bitmaps[i]);
    }
    const fuse = this.P.fuse;
    gl.useProgram(fuse.pr);
    const fused = this.B.accB!;
    this.target(fused);
    this.bindTex(0, this.stillTex[0], fuse.u.uA0);
    this.bindTex(1, this.stillTex[1] || this.stillTex[0], fuse.u.uA1);
    this.bindTex(2, this.stillTex[2] || this.stillTex[0], fuse.u.uA2);
    gl.uniform1f(fuse.u.uCount, Math.min(3, bitmaps.length));
    this.draw();

    this.airA = -1;
    this.statsOnly(fused);
    this.estimateAirlight(true);
    this.statsAndT(fused, p, true);

    const fin = this.P.fin;
    gl.useProgram(fin.pr);
    this.target(null);
    this.bindTex(0, fused.t, fin.u.uAcc);
    this.bindTex(1, this.stillTex[0], fin.u.uRaw);
    this.bindTex(2, this.B.statsA!.t, fin.u.uStats);
    this.bindTex(3, this.B.devA!.t, fin.u.uDev);
    this.bindTex(4, this.B.t0!.t, fin.u.uT0);
    gl.uniform2f(fin.u.uTs, 1 / this.W, 1 / this.H);
    gl.uniform2f(fin.u.uSs, 1 / Math.max(1, Math.ceil(this.W / 8)), 1 / Math.max(1, Math.ceil(this.H / 8)));
    gl.uniform1f(fin.u.uA, this.airA > 0 ? this.airA : 0.7);
    gl.uniform1f(fin.u.uDevScale, this.floatOK ? 1 : 4);
    const set = (k: string, v: number) => { const l = fin.u['p_' + k]; if (l) gl.uniform1f(l, v); };
    set('omega', p.omega); set('cgain', p.cgain); set('flat', p.flat);
    set('expo', p.expo); set('gam', p.gam); set('dn', p.dn);
    set('edge', p.edge); set('mono', p.mono);
    gl.uniform1f(fin.u.uCompare, 0);
    gl.uniform1f(fin.u.uSplit, 0.5);
    gl.uniform1f(fin.u.uLineW, 0);
    this.draw();
    return true;
  }

  private lineW(w: number): number {
    // 1.5 CSS pixels, scaled by how the canvas is stretched into its box
    const el = this.gl!.canvas as HTMLCanvasElement;
    const r = el.getBoundingClientRect();
    const disp = Math.min((r.width || w) / w, (r.height || this.H) / this.H) || 1;
    return Math.max(1 / w, 1.5 / disp / w);
  }

  dispose() {
    Object.values(this.B).forEach((r) => this.freeTarget(r));
    this.B = {};
    this.stillTex.forEach((t) => t && this.gl!.deleteTexture(t));
    this.stillTex = [];
    if (this.fence) this.gl!.deleteSync(this.fence);
    if (this.pbo) this.gl!.deleteBuffer(this.pbo);
    this.fence = null; this.pbo = null;
    if (this.frameTex) this.gl!.deleteTexture(this.frameTex);
    this.frameTex = null;
    this.gl = null;
  }
}

function canvasSize(gl: WebGL2RenderingContext, w?: number, h?: number) {
  const cv = gl.canvas as HTMLCanvasElement;
  if (w !== undefined && h !== undefined && (cv.width !== w || cv.height !== h)) {
    cv.width = w; cv.height = h;
  }
}
