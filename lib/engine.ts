// FogClear rendering core.
//
// Pipeline (per camera frame):
//   frame ─► settle (temporal blend, motion aware) ─► quarter-res pack
//        ─► dark map (min filter, separable) ─► haze map t = 1 - k·dark/A
//        ─► fast guided filter at quarter res (guide = luminance)
//        ─► output: per-channel scene recovery + local contrast + tone
//
// The guided filter's box statistics double as local mean / variance for the
// contrast stage, so one set of blurs serves both jobs. Airlight is coloured
// (RGB) and read back asynchronously from a tiny probe texture, which also
// feeds the Auto mode scene analysis.

import { LANE_H, LANE_W, analyseLanes, type LaneState } from './lanes';

export interface Look {
  haze: number;      // how much fog to remove, 0..1
  contrast: number;  // max local contrast gain, 1..8
  level: number;     // pull local brightness toward mid grey, 0..1
  exposure: number;  // 0.5..3
  gamma: number;     // 0.4..1.6
  settle: number;    // temporal smoothing, 0..0.95
  smooth: number;    // edge-preserving spatial smoothing, 0..1
  edges: number;     // lane/edge highlight, 0..1
  mono: number;      // drop colour, 0..1
}

export interface Scene {
  density: number;   // 0 clear .. 1 thick fog
  brightness: number;// mean luminance 0..1
  air: [number, number, number];
}

export interface FrameOpts {
  split: number;     // <0 off, else 0..1 position of the before/after divider
  zoom: number;      // digital zoom, 1..4
}

const LIVE_EDGE = 1280;
const STILL_EDGE = 2048;
const PROBE_W = 64;
const PROBE_H = 36;

const QUAD_VS = `#version 300 es
layout(location=0) in vec2 aPos;
out vec2 uv;
void main(){ uv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

// screen pass flips once, so every source can be uploaded unflipped
const SCREEN_VS = `#version 300 es
layout(location=0) in vec2 aPos;
out vec2 uv;
void main(){ uv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`;

const PRE = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
`;

const SETTLE_FS = PRE + `
uniform sampler2D frame, history;
uniform float keep;
void main(){
  vec3 now = texture(frame, uv).rgb;
  vec3 old = texture(history, uv).rgb;
  float change = distance(now, old);
  float k = keep * (1.0 - smoothstep(0.05, 0.25, change));
  outColor = vec4(mix(now, old, k), 1.0);
}`;

// quarter-res: rgb = mean colour of a 4x4 block, a = darkest channel seen
const PACK_FS = PRE + `
uniform sampler2D src;
uniform vec2 texel;
void main(){
  vec3 sum = vec3(0.0);
  float darkest = 1.0;
  for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++){
    vec3 c = texture(src, uv + (vec2(x, y) - 0.5) * 2.0 * texel).rgb;
    sum += c;
    darkest = min(darkest, min(c.r, min(c.g, c.b)));
  }
  outColor = vec4(sum * 0.25, darkest);
}`;

// separable min filter on the alpha channel (the dark map)
const ERODE_FS = PRE + `
uniform sampler2D src;
uniform vec2 step1;
void main(){
  vec4 c = texture(src, uv);
  float m = c.a;
  for (int i = 1; i <= 3; i++){
    m = min(m, texture(src, uv + step1 * float(i)).a);
    m = min(m, texture(src, uv - step1 * float(i)).a);
  }
  outColor = vec4(c.rgb, m);
}`;

// guided-filter inputs: (I, p, I*p, I*I) with I = luminance, p = raw haze map
const GUIDE_IN_FS = PRE + `
uniform sampler2D packed;
uniform vec3 air;
uniform float strength, floorT;
void main(){
  vec4 c = texture(packed, uv);
  float I = dot(c.rgb, LUMA);
  float a = max(max(air.r, air.g), air.b);
  float p = clamp(1.0 - strength * c.a / max(a, 0.05), floorT, 1.0);
  outColor = vec4(I, p, I * p, I * I);
}`;

// 9-tap separable box blur
const BOX_FS = PRE + `
uniform sampler2D src;
uniform vec2 step1;
void main(){
  vec4 s = vec4(0.0);
  for (int i = -4; i <= 4; i++) s += texture(src, uv + step1 * float(i));
  outColor = s / 9.0;
}`;

// guided-filter coefficients: (a, b, meanI, varI)
const GUIDE_AB_FS = PRE + `
uniform sampler2D moments;
void main(){
  vec4 m = texture(moments, uv);
  float varI = max(m.w - m.x * m.x, 0.0);
  float covIp = m.z - m.x * m.y;
  float a = covIp / (varI + 0.0008);
  float b = m.y - a * m.x;
  outColor = vec4(a, b, m.x, varI);
}`;

// tiny probe for airlight + scene stats: rgb = colour, a = dark map
const PROBE_FS = PRE + `
uniform sampler2D src;
void main(){ outColor = texture(src, uv); }`;

// lane strip: signed horizontal gradient + edge strength over the road band
const LANE_FS = PRE + `
uniform sampler2D src;
uniform vec2 texel;
void main(){
  vec2 base = vec2(uv.x, mix(0.32, 0.98, uv.y));
  float dx = texel.x * 2.0;
  float dy = texel.y * 2.0;
  float l0 = dot(texture(src, base).rgb, LUMA);
  float lp = dot(texture(src, base + vec2(dx, 0.0)).rgb, LUMA);
  float lm = dot(texture(src, base - vec2(dx, 0.0)).rgb, LUMA);
  float up = dot(texture(src, base + vec2(0.0, dy)).rgb, LUMA);
  float dn = dot(texture(src, base - vec2(0.0, dy)).rgb, LUMA);
  float gx = (lp - lm) * 0.5;
  float gy = (up - dn) * 0.5;
  float e = length(vec2(gx, gy));
  outColor = vec4(gx * 0.5 + 0.5, min(e, 1.0), l0, 1.0);
}`;

const SCREEN_FS = PRE + `
uniform sampler2D settled, raw, coef;
uniform vec2 texel;
uniform vec3 air;
uniform float floorT, split, lineW, zoom;
uniform float haze, contrast, level, exposure, gamma, smooth1, edges, mono;

vec3 recover(vec3 c, float t){ return (c - air) / t + air; }
float knee(float x){ return x > 0.82 ? 0.82 + (x - 0.82) / (1.0 + (x - 0.82) * 4.0) : x; }

void main(){
  vec2 p = (uv - 0.5) / zoom + 0.5;

  if (split >= 0.0){
    if (abs(uv.x - split) < lineW){ outColor = vec4(0.95, 0.96, 0.97, 1.0); return; }
    if (uv.x < split){ outColor = vec4(texture(raw, p).rgb, 1.0); return; }
  }

  vec3 c = texture(settled, p).rgb;
  vec4 k = texture(coef, p);                    // a, b, local mean, local variance
  float rawMean = k.z;

  // sensor noise grows as the scene gets darker; everything below scales to it
  float bright = smoothstep(0.03, 0.4, rawMean);
  float sigma = mix(0.05, 0.01, bright);

  // edge-preserving smoothing over two rings; forced up in the dark
  float sm = max(smooth1, (1.0 - bright) * 0.7);
  if (sm > 0.001){
    float y0 = dot(c, LUMA);
    float inv = 1.0 / (2.0 * (2.5 * sigma) * (2.5 * sigma));
    vec3 acc = c; float wsum = 1.0;
    vec2 offs[8] = vec2[8](vec2(1,0),vec2(-1,0),vec2(0,1),vec2(0,-1),vec2(0.7,0.7),vec2(-0.7,0.7),vec2(0.7,-0.7),vec2(-0.7,-0.7));
    for (int ring = 0; ring < 2; ring++){
      float r = ring == 0 ? 1.5 : 3.5;
      for (int i = 0; i < 8; i++){
        vec3 n = texture(settled, p + offs[i] * texel * r).rgb;
        float d = dot(n, LUMA) - y0;
        float w = exp(-d * d * inv) * sm;
        acc += n * w; wsum += w;
      }
    }
    c = acc / wsum;
  }

  // removing "fog" from black shadows only magnifies grain, so ease off there
  float tFloor = mix(0.45, floorT, smoothstep(0.04, 0.3, rawMean));
  float lumaFull = dot(c, LUMA);
  float t = haze > 0.001 ? clamp(k.x * lumaFull + k.y, tFloor, 1.0) : 1.0;

  vec3 scene = max(recover(c, t), 0.0);
  float y = dot(scene, LUMA);
  float airY = dot(air, LUMA);
  float localMean = (k.z - airY) / t + airY;
  float localDev = sqrt(k.w) / t;

  // detail boost: only for structure clearly above the noise floor
  float lit = smoothstep(0.015, 0.09, k.z);
  float cap = mix(1.0 + (contrast - 1.0) * 0.45, contrast, bright);
  float gain = mix(1.0, clamp(0.09 / (localDev + 0.006), 1.0, cap), lit);
  float detail = y - localMean;
  float noiseHere = sigma / t;
  float keep = smoothstep(noiseHere, noiseHere * 3.0, abs(detail));
  float target = mix(localMean, 0.45, level * lit);
  float yOut = max(target + detail * mix(1.0, gain, keep), 0.0);

  vec3 hue = scene / max(y, 1e-3);
  hue = mix(vec3(1.0), hue, smoothstep(0.02, 0.12, y) * (1.0 - mono));
  vec3 col = yOut * clamp(hue, 0.0, 2.2);
  col = vec3(knee(col.r), knee(col.g), knee(col.b));
  col = pow(clamp(col * exposure, 0.0, 1.0), vec3(gamma));
  col = clamp((col - 0.025) / 0.975, 0.0, 1.0);   // keep blacks black

  if (edges > 0.001){
    float tl = dot(texture(settled, p + texel * vec2(-1.5, 1.5)).rgb, LUMA);
    float tc = dot(texture(settled, p + texel * vec2(0.0, 1.5)).rgb, LUMA);
    float tr = dot(texture(settled, p + texel * vec2(1.5, 1.5)).rgb, LUMA);
    float ml = dot(texture(settled, p + texel * vec2(-1.5, 0.0)).rgb, LUMA);
    float mr = dot(texture(settled, p + texel * vec2(1.5, 0.0)).rgb, LUMA);
    float bl = dot(texture(settled, p + texel * vec2(-1.5, -1.5)).rgb, LUMA);
    float bc = dot(texture(settled, p + texel * vec2(0.0, -1.5)).rgb, LUMA);
    float br = dot(texture(settled, p + texel * vec2(1.5, -1.5)).rgb, LUMA);
    vec2 g = vec2(tr + 2.0 * mr + br - tl - 2.0 * ml - bl, tl + 2.0 * tc + tr - bl - 2.0 * bc - br);
    float e = smoothstep(0.12, 0.4, length(g) * gain / t) * lit;
    col = mix(col, vec3(1.0, 0.86, 0.3), e * edges);
  }

  outColor = vec4(col, 1.0);
}`;

const FUSE_FS = PRE + `
uniform sampler2D s0, s1, s2;
uniform float count;
float weight(vec3 c){
  float y = dot(c, LUMA);
  float exposed = exp(-12.5 * (y - 0.5) * (y - 0.5));
  float sat = length(c - y);
  return exposed * (0.2 + sat) + 1e-4;
}
void main(){
  vec3 a = texture(s0, uv).rgb, b = texture(s1, uv).rgb, c = texture(s2, uv).rgb;
  float wa = weight(a), wb = count > 1.5 ? weight(b) : 0.0, wc = count > 2.5 ? weight(c) : 0.0;
  outColor = vec4((a * wa + b * wb + c * wc) / (wa + wb + wc), 1.0);
}`;

type Uniforms = Record<string, WebGLUniformLocation | null>;
interface Pass { prog: WebGLProgram; u: Uniforms }
interface Surface { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number }

export class FogClearEngine {
  private gl: WebGL2RenderingContext;
  private half: boolean;
  private passes: Record<string, Pass> = {};
  private s: Record<string, Surface> = {};
  private frameTex: WebGLTexture;
  private stillTex: WebGLTexture[] = [];
  private frameSize = [0, 0];
  private W = 0;
  private H = 0;
  private fresh = true;
  private frameCount = 0;
  private pbo: WebGLBuffer | null = null;
  private fence: WebGLSync | null = null;
  private lanePbo: WebGLBuffer | null = null;
  private laneFence: WebGLSync | null = null;
  private laneBuf = new Uint8Array(LANE_W * LANE_H * 4);
  private laneKnown = false;
  laneAssist = false;
  lane: LaneState = { quality: 0, offset: 0, angle: 0, level: 0, side: null };
  onLane: ((state: LaneState) => void) | null = null;
  private probeBuf: Float32Array | Uint8Array;
  air: [number, number, number] = [0.75, 0.76, 0.78];
  private airKnown = false;
  scene: Scene = { density: 0, brightness: 0.5, air: [0.75, 0.76, 0.78] };
  maxEdge = LIVE_EDGE;
  lost = false;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: true, powerPreference: 'high-performance', desynchronized: true
    });
    if (!gl) throw new Error('This browser has no WebGL2. Open FogClear in Chrome or Safari 15+.');
    this.gl = gl;
    this.half = !!gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    this.probeBuf = this.half ? new Float32Array(PROBE_W * PROBE_H * 4) : new Uint8Array(PROBE_W * PROBE_H * 4);

    const progs: Record<string, [string, string]> = {
      settle: [QUAD_VS, SETTLE_FS], pack: [QUAD_VS, PACK_FS], erode: [QUAD_VS, ERODE_FS],
      guideIn: [QUAD_VS, GUIDE_IN_FS], box: [QUAD_VS, BOX_FS], guideAB: [QUAD_VS, GUIDE_AB_FS],
      probe: [QUAD_VS, PROBE_FS], lane: [QUAD_VS, LANE_FS],
      screen: [SCREEN_VS, SCREEN_FS], fuse: [QUAD_VS, FUSE_FS]
    };
    for (const [k, [vs, fs]] of Object.entries(progs)) this.passes[k] = this.link(vs, fs);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.frameTex = this.texture();

    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
  }

  // ---------- setup helpers ----------

  private link(vs: string, fs: string): Pass {
    const gl = this.gl;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('Shader error: ' + gl.getShaderInfoLog(sh));
      return sh;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Link error: ' + gl.getProgramInfoLog(prog));
    const u: Uniforms = {};
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(prog, i)!.name.replace(/\[0\]$/, '');
      u[name] = gl.getUniformLocation(prog, name);
    }
    return { prog, u };
  }

  private texture(w = 0, h = 0, precise = false): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (w) {
      if (precise && this.half) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    return t;
  }

  private surface(w: number, h: number, precise = true): Surface {
    const gl = this.gl;
    const tex = this.texture(w, h, precise);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  }

  private resize(w: number, h: number) {
    const gl = this.gl;
    for (const x of Object.values(this.s)) { gl.deleteTexture(x.tex); gl.deleteFramebuffer(x.fbo); }
    const qw = Math.max(4, Math.ceil(w / 4));
    const qh = Math.max(4, Math.ceil(h / 4));
    this.s = {
      histA: this.surface(w, h), histB: this.surface(w, h),
      packA: this.surface(qw, qh), packB: this.surface(qw, qh),
      momA: this.surface(qw, qh), momB: this.surface(qw, qh),
      coefA: this.surface(qw, qh), coefB: this.surface(qw, qh),
      probe: this.surface(PROBE_W, PROBE_H),
      lane: this.surface(LANE_W, LANE_H, false)
    };
    this.W = w; this.H = h;
    this.fresh = true;
    if (this.fence) { gl.deleteSync(this.fence); this.fence = null; }
    if (this.laneFence) { gl.deleteSync(this.laneFence); this.laneFence = null; }
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  private fit(src: TexImageSource, edge: number): [number, number, number, number] {
    const v = src as HTMLVideoElement;
    const sw = v.videoWidth || (src as ImageBitmap).width || 0;
    const sh = v.videoHeight || (src as ImageBitmap).height || 0;
    if (!sw || !sh) return [0, 0, 0, 0];
    const k = Math.min(1, edge / Math.max(sw, sh));
    return [Math.round(sw * k), Math.round(sh * k), sw, sh];
  }

  // ---------- draw helpers ----------

  private use(name: string): Pass {
    const p = this.passes[name];
    this.gl.useProgram(p.prog);
    return p;
  }

  private into(target: Surface | null) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.w : this.W, target ? target.h : this.H);
  }

  private bind(p: Pass, name: string, tex: WebGLTexture, unit: number) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(p.u[name], unit);
  }

  private draw() { this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4); }

  private swap(a: string, b: string) { const t = this.s[a]; this.s[a] = this.s[b]; this.s[b] = t; }

  private uploadFrame(src: TexImageSource, sw: number, sh: number) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex);
    if (sw !== this.frameSize[0] || sh !== this.frameSize[1]) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      this.frameSize = [sw, sh];
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
    }
  }

  // ---------- stages ----------

  private analyse(source: Surface, look: Look) {
    const gl = this.gl;
    const { packA, packB, momA, momB, coefA, coefB } = this.s;
    const qt = [1 / packA.w, 1 / packA.h];

    let p = this.use('pack');
    this.into(packA);
    this.bind(p, 'src', source.tex, 0);
    gl.uniform2f(p.u.texel, 1 / this.W, 1 / this.H);
    this.draw();

    p = this.use('erode');
    this.into(packB); this.bind(p, 'src', packA.tex, 0); gl.uniform2f(p.u.step1, qt[0], 0); this.draw();
    this.into(packA); this.bind(p, 'src', packB.tex, 0); gl.uniform2f(p.u.step1, 0, qt[1]); this.draw();

    // probe: downsample the packed map for the CPU
    p = this.use('probe');
    this.into(this.s.probe); this.bind(p, 'src', packA.tex, 0); this.draw();

    p = this.use('guideIn');
    this.into(momA);
    this.bind(p, 'packed', packA.tex, 0);
    gl.uniform3fv(p.u.air, this.air);
    gl.uniform1f(p.u.strength, look.haze);
    gl.uniform1f(p.u.floorT, 0.12);
    this.draw();

    p = this.use('box');
    this.into(momB); this.bind(p, 'src', momA.tex, 0); gl.uniform2f(p.u.step1, qt[0], 0); this.draw();
    this.into(momA); this.bind(p, 'src', momB.tex, 0); gl.uniform2f(p.u.step1, 0, qt[1]); this.draw();

    p = this.use('guideAB');
    this.into(coefA); this.bind(p, 'moments', momA.tex, 0); this.draw();

    // smooth a, b (keep mean/var columns smoothed too, which is what we want)
    p = this.use('box');
    this.into(coefB); this.bind(p, 'src', coefA.tex, 0); gl.uniform2f(p.u.step1, qt[0], 0); this.draw();
    this.into(coefA); this.bind(p, 'src', coefB.tex, 0); gl.uniform2f(p.u.step1, 0, qt[1]); this.draw();
  }

  private readProbe(waitForIt: boolean) {
    const gl = this.gl;
    const buf = this.probeBuf;
    const type = buf instanceof Float32Array ? gl.FLOAT : gl.UNSIGNED_BYTE;
    this.into(this.s.probe);
    while (gl.getError() !== gl.NO_ERROR) { /* drain */ }
    if (waitForIt) {
      gl.readPixels(0, 0, PROBE_W, PROBE_H, gl.RGBA, type, buf);
      if (gl.getError() === gl.NO_ERROR) this.digest();
      return;
    }
    if (this.fence) {
      if (gl.clientWaitSync(this.fence, 0, 0) === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(this.fence); this.fence = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, buf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.digest();
    }
    if (!this.pbo) {
      this.pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, buf.byteLength, gl.STREAM_READ);
    } else gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
    gl.readPixels(0, 0, PROBE_W, PROBE_H, gl.RGBA, type, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    if (gl.getError() === gl.NO_ERROR) { this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); }
  }

  private readLane(waitForIt: boolean) {
    const gl = this.gl;
    const buf = this.laneBuf;
    this.into(this.s.lane);
    while (gl.getError() !== gl.NO_ERROR) { /* drain */ }
    if (waitForIt) {
      gl.readPixels(0, 0, LANE_W, LANE_H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      if (gl.getError() === gl.NO_ERROR) this.digestLanes();
      return;
    }
    if (this.laneFence) {
      if (gl.clientWaitSync(this.laneFence, 0, 0) === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(this.laneFence); this.laneFence = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.lanePbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, buf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.digestLanes();
    }
    if (!this.lanePbo) {
      this.lanePbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.lanePbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, buf.byteLength, gl.STREAM_READ);
    } else gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.lanePbo);
    gl.readPixels(0, 0, LANE_W, LANE_H, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    if (gl.getError() === gl.NO_ERROR) { this.laneFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); }
  }

  private digestLanes() {
    const b = this.laneBuf;
    const gx = new Float32Array(LANE_W * LANE_H);
    const ed = new Float32Array(LANE_W * LANE_H);
    for (let i = 0; i < LANE_W * LANE_H; i++) {
      gx[i] = (b[i * 4] / 255) * 2 - 1;
      ed[i] = b[i * 4 + 1] / 255;
    }
    const next = analyseLanes(gx, ed);
    const k = this.laneKnown ? 0.3 : 1;
    const mixN = (o: number, v: number) => o + (v - o) * k;
    this.lane = {
      quality: mixN(this.lane.quality, next.quality),
      offset: mixN(this.lane.offset, next.offset),
      angle: mixN(this.lane.angle, next.angle),
      level: next.level,
      side: next.side
    };
    this.laneKnown = true;
    if (this.onLane) this.onLane(this.lane);
  }

  // airlight = mean colour of the haziest ~1% of the probe; scene stats for Auto
  private digest() {
    const b = this.probeBuf;
    const scale = b instanceof Float32Array ? 1 : 1 / 255;
    const n = PROBE_W * PROBE_H;
    const darks = new Float32Array(n);
    let lumSum = 0, darkSum = 0;
    for (let i = 0; i < n; i++) {
      const r = b[i * 4] * scale, g = b[i * 4 + 1] * scale, bl = b[i * 4 + 2] * scale;
      darks[i] = b[i * 4 + 3] * scale;
      lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      darkSum += darks[i];
    }
    const sorted = Float32Array.from(darks).sort();
    const cut = sorted[Math.floor(n * 0.99)];
    let r = 0, g = 0, bl = 0, c = 0;
    for (let i = 0; i < n; i++) {
      if (darks[i] >= cut) { r += b[i * 4] * scale; g += b[i * 4 + 1] * scale; bl += b[i * 4 + 2] * scale; c++; }
    }
    if (c) {
      const clampA = (x: number) => Math.min(0.96, Math.max(0.2, x));
      const raw = [r / c, g / c, bl / c];
      // keep only a little of the fog's tint: a warm streetlight in frame
      // would otherwise push everything else toward teal
      const grey = 0.2126 * raw[0] + 0.7152 * raw[1] + 0.0722 * raw[2];
      const est = raw.map((v) => clampA(grey + (v - grey) * 0.35)) as [number, number, number];
      const k = this.airKnown ? 0.12 : 1;
      this.air = this.air.map((v, i) => v + (est[i] - v) * k) as [number, number, number];
      this.airKnown = true;
    }
    const brightness = lumSum / n;
    const meanDark = darkSum / n;
    const airMax = Math.max(...this.air);
    // fog lifts the dark channel toward the airlight everywhere
    const density = Math.min(1, Math.max(0, (meanDark / Math.max(airMax, 0.05) - 0.12) / 0.6));
    this.scene = { density, brightness, air: [...this.air] as [number, number, number] };
  }

  private present(sourceTex: WebGLTexture, rawTex: WebGLTexture, look: Look, opts: FrameOpts) {
    const gl = this.gl;
    const p = this.use('screen');
    this.into(null);
    this.bind(p, 'settled', sourceTex, 0);
    this.bind(p, 'raw', rawTex, 1);
    this.bind(p, 'coef', this.s.coefA.tex, 2);
    gl.uniform2f(p.u.texel, 1 / this.W, 1 / this.H);
    gl.uniform3fv(p.u.air, this.air);
    gl.uniform1f(p.u.floorT, 0.12);
    gl.uniform1f(p.u.split, opts.split);
    gl.uniform1f(p.u.lineW, 1.5 / Math.max(1, this.canvas.clientWidth || this.W));
    gl.uniform1f(p.u.zoom, Math.max(1, opts.zoom));
    gl.uniform1f(p.u.haze, look.haze);
    gl.uniform1f(p.u.contrast, look.contrast);
    gl.uniform1f(p.u.level, look.level);
    gl.uniform1f(p.u.exposure, look.exposure);
    gl.uniform1f(p.u.gamma, look.gamma);
    gl.uniform1f(p.u.smooth1, look.smooth);
    gl.uniform1f(p.u.edges, look.edges);
    gl.uniform1f(p.u.mono, look.mono);
    this.draw();
  }

  // ---------- public ----------

  restart() {
    this.fresh = true;
    this.airKnown = false;
    this.laneKnown = false;
    this.lane = { quality: 0, offset: 0, angle: 0, level: 0, side: null };
  }

  frame(src: TexImageSource, look: Look, opts: FrameOpts): boolean {
    if (this.lost) return false;
    const gl = this.gl;
    const isPhoto = typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap;
    const [w, h, sw, sh] = this.fit(src, isPhoto ? STILL_EDGE : this.maxEdge);
    if (!w) return false;
    if (w !== this.W || h !== this.H) this.resize(w, h);
    this.uploadFrame(src, sw, sh);

    const p = this.use('settle');
    this.into(this.s.histB);
    this.bind(p, 'frame', this.frameTex, 0);
    this.bind(p, 'history', this.s.histA.tex, 1);
    gl.uniform1f(p.u.keep, this.fresh ? 0 : look.settle);
    this.draw();
    this.swap('histA', 'histB');

    this.analyse(this.s.histA, look);
    if (!this.airKnown) this.readProbe(true);
    else if (this.frameCount % 3 === 0) this.readProbe(false);
    if (this.fresh) { this.analyse(this.s.histA, look); this.fresh = false; }
    this.frameCount++;

    if (this.laneAssist && this.frameCount % 2 === 0) {
      const lp = this.use('lane');
      this.into(this.s.lane);
      this.bind(lp, 'src', this.s.histA.tex, 0);
      gl.uniform2f(lp.u.texel, 1 / this.W, 1 / this.H);
      this.draw();
      if (!this.laneKnown) this.readLane(true);
      else this.readLane(false);
    }

    this.present(this.s.histA.tex, this.frameTex, look, opts);
    return true;
  }

  still(shots: ImageBitmap[], look: Look): boolean {
    if (this.lost || !shots.length) return false;
    const gl = this.gl;
    const [w, h] = this.fit(shots[0], STILL_EDGE);
    if (!w) return false;
    this.resize(w, h);
    while (this.stillTex.length < 3) this.stillTex.push(this.texture());
    shots.slice(0, 3).forEach((bmp, i) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.stillTex[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    });
    const p = this.use('fuse');
    this.into(this.s.histA);
    this.bind(p, 's0', this.stillTex[0], 0);
    this.bind(p, 's1', this.stillTex[shots.length > 1 ? 1 : 0], 1);
    this.bind(p, 's2', this.stillTex[shots.length > 2 ? 2 : 0], 2);
    gl.uniform1f(p.u.count, Math.min(3, shots.length));
    this.draw();

    this.airKnown = false;
    this.analyse(this.s.histA, look);
    this.readProbe(true);
    this.analyse(this.s.histA, look);
    this.present(this.s.histA.tex, this.stillTex[0], look, { split: -1, zoom: 1 });
    this.frameSize = [0, 0];
    this.fresh = true;
    return true;
  }

  dispose() {
    const gl = this.gl;
    for (const x of Object.values(this.s)) { gl.deleteTexture(x.tex); gl.deleteFramebuffer(x.fbo); }
    this.stillTex.forEach((t) => gl.deleteTexture(t));
    gl.deleteTexture(this.frameTex);
    if (this.fence) gl.deleteSync(this.fence);
    if (this.pbo) gl.deleteBuffer(this.pbo);
    if (this.laneFence) gl.deleteSync(this.laneFence);
    if (this.lanePbo) gl.deleteBuffer(this.lanePbo);
    this.s = {};
  }
}
