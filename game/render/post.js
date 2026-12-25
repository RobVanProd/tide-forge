// From linear radiance to the screen: bloom, exposure, a filmic curve, dithering, and FXAA
// where there is no multisampling. The only place where values are tone mapped.
import { program, texture, framebuffer, bindTexture, drawFullscreen, FULLSCREEN_VS } from './gl.js';

const DOWN_FS = /* glsl */`
in vec2 vUv; out vec4 o; uniform sampler2D uSrc; uniform float uFirst;
vec3 s(vec2 d) { return clamp(textureLod(uSrc, vUv + d / vec2(textureSize(uSrc, 0)), 0.0).rgb, vec3(0.0), vec3(400.0)); }
float w(vec3 c) { return 1.0 / (1.0 + max(c.r, max(c.g, c.b)) * uFirst); }  // tames single bright pixels
void main() { // 13 taps in five overlapping boxes (Jimenez 2014)
  vec3 a = s(vec2(-2, 2)), b = s(vec2(0, 2)), c = s(vec2(2, 2)), d = s(vec2(-2, 0)), e = s(vec2(0)), f = s(vec2(2, 0)), g = s(vec2(-2, -2)), h = s(vec2(0, -2)), i = s(vec2(2, -2));
  vec3 q0 = (s(vec2(-1, 1)) + s(vec2(1, 1)) + s(vec2(-1, -1)) + s(vec2(1, -1))) * 0.25, q1 = (a + b + d + e) * 0.25, q2 = (b + c + e + f) * 0.25, q3 = (d + e + g + h) * 0.25, q4 = (e + f + h + i) * 0.25;
  vec4 r = vec4(q0, 1.0) * w(q0) * 0.5 + (vec4(q1, 1.0) * w(q1) + vec4(q2, 1.0) * w(q2) + vec4(q3, 1.0) * w(q3) + vec4(q4, 1.0) * w(q4)) * 0.125;
  o = vec4(max(r.rgb / r.a, vec3(0.0)), 1.0);
}`;
const UP_FS = /* glsl */`
in vec2 vUv; out vec4 o; uniform sampler2D uSrc; uniform float uGain;
void main() {
  vec2 d = 1.0 / vec2(textureSize(uSrc, 0)); vec3 c = 4.0 * texture(uSrc, vUv).rgb;
  c += 2.0 * (texture(uSrc, vUv + vec2(d.x, 0)).rgb + texture(uSrc, vUv - vec2(d.x, 0)).rgb + texture(uSrc, vUv + vec2(0, d.y)).rgb + texture(uSrc, vUv - vec2(0, d.y)).rgb);
  c += texture(uSrc, vUv + d).rgb + texture(uSrc, vUv - d).rgb + texture(uSrc, vUv + vec2(d.x, -d.y)).rgb + texture(uSrc, vUv + vec2(-d.x, d.y)).rgb;
  o = vec4(c / 16.0 * uGain, 1.0);
}`;
// AgX (T. Sobotka), polynomial fit by B. Wrensch: highlights lose saturation the way film does
// instead of clipping per channel. DESIGN CHOICES: contrast and
// saturation on top, bloom 5%, the slight vignette.
const TONE_FS = /* glsl */`
in vec2 vUv; out vec4 o; uniform sampler2D uScene, uBloom; uniform vec4 uTone; uniform float uBloomGain; uniform vec3 uWhite; // exposure, bloom share, frame seed, luma in alpha
vec3 agx(vec3 v) {
  v = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104) * v;
  v = clamp((log2(max(v, vec3(1e-10))) + 12.47393) / 16.5, 0.0, 1.0);
  vec3 x2 = v * v, x4 = x2 * x2;
  v = 15.5 * x4 * x2 - 40.14 * x4 * v + 31.96 * x4 - 6.868 * x2 * v + 0.4298 * x2 + 0.1191 * v - 0.00232;
  v = pow(max(v, vec3(0.0)), vec3(1.22)); float l = dot(v, vec3(0.2126, 0.7152, 0.0722)); v = max(l + 1.34 * (v - l), vec3(0.0));
  return clamp(mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116) * v, 0.0, 1.0);
}
void main() {
  vec3 c = max(textureLod(uScene, vUv, 0.0).rgb, vec3(0.0));
  if (!(c.r + c.g + c.b < 1e6)) c = vec3(0.0);
  c = mix(c, textureLod(uBloom, vUv, 0.0).rgb * uBloomGain, uTone.y);
  vec2 q = vUv - 0.5; c *= uWhite * uTone.x * (1.0 - 0.28 * dot(q, q));            // the fall-off of a real lens, slight
  vec3 v = agx(c);
  float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy + 5.588238 * uTone.z, vec2(0.06711056, 0.00583715))));
  v += (n - 0.5) / 255.0;
  o = vec4(v, uTone.w > 0.5 ? dot(v, vec3(0.299, 0.587, 0.114)) : 1.0);
}`;
// FXAA 3.11 quality in its short form: edge direction from luma, two pairs of taps along it.
const FXAA_FS = /* glsl */`
in vec2 vUv; out vec4 o; uniform sampler2D uSrc;
void main() {
  vec2 d = 1.0 / vec2(textureSize(uSrc, 0));
  float nw = textureLod(uSrc, vUv + vec2(-1, 1) * d, 0.0).a, ne = textureLod(uSrc, vUv + d, 0.0).a, sw = textureLod(uSrc, vUv - d, 0.0).a, se = textureLod(uSrc, vUv + vec2(1, -1) * d, 0.0).a;
  vec4 m = textureLod(uSrc, vUv, 0.0);
  float lo = min(m.a, min(min(nw, ne), min(sw, se))), hi = max(m.a, max(max(nw, ne), max(sw, se)));
  if (hi - lo < max(0.04, hi * 0.11)) { o = vec4(m.rgb, 1.0); return; }
  vec2 g = vec2(-((nw + ne) - (sw + se)), (ne + se) - (nw + sw)); // along the edge
  float k = max((nw + ne + sw + se) * 0.03125, 0.0078125);
  g = clamp(g / (min(abs(g.x), abs(g.y)) + k), vec2(-8.0), vec2(8.0)) * d;
  vec4 a = 0.5 * (textureLod(uSrc, vUv + g * (1.0 / 3.0 - 0.5), 0.0) + textureLod(uSrc, vUv + g * (2.0 / 3.0 - 0.5), 0.0));
  vec4 b = a * 0.5 + 0.25 * (textureLod(uSrc, vUv - 0.5 * g, 0.0) + textureLod(uSrc, vUv + 0.5 * g, 0.0));
  o = vec4(b.a < lo || b.a > hi ? a.rgb : b.rgb, 1.0);
}`;

const LEVELS = { low: 4, medium: 5, high: 6 };

export class Post {
  constructor(gl, caps) {
    this.gl = gl; this.caps = caps; this.levels = [];
    this.down = program(gl, FULLSCREEN_VS, DOWN_FS, 'bloom down'); this.up = program(gl, FULLSCREEN_VS, UP_FS, 'bloom up');
    this.tone = program(gl, FULLSCREEN_VS, TONE_FS, 'tone'); this.fxaa = program(gl, FULLSCREEN_VS, FXAA_FS, 'fxaa');
    this.seed = 0;
  }
  resize(w, h, quality, fxaa) {
    const gl = this.gl;
    for (const l of this.levels) { gl.deleteTexture(l.tex); gl.deleteFramebuffer(l.fb); }
    if (this.ldr) { gl.deleteTexture(this.ldr); gl.deleteFramebuffer(this.ldrFb); this.ldr = null; }
    this.w = w; this.h = h; this.levels = [];
    for (let i = 0, a = w, b = h; i < (LEVELS[quality] ?? 5); i++) {
      a = Math.max(1, a >> 1); b = Math.max(1, b >> 1);
      const tex = texture(gl, a, b, null, this.caps.hdr);
      this.levels.push({ tex, fb: framebuffer(gl, tex), w: a, h: b });
    }
    if (fxaa) { this.ldr = texture(gl, w, h, null); this.ldrFb = framebuffer(gl, this.ldr); }
  }
  run(scene, exposure, white, bloom = 0.05) {
    const { gl, levels: L } = this;
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.depthMask(false);
    let { p, u } = this.down; gl.useProgram(p);
    L.forEach((l, i) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, l.fb); gl.viewport(0, 0, l.w, l.h);
      bindTexture(gl, 0, i ? L[i - 1].tex : scene, u.uSrc); gl.uniform1f(u.uFirst, i ? 0 : exposure * 0.5);
      drawFullscreen(gl);
    });
    ({ p, u } = this.up); gl.useProgram(p); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = L.length - 1; i > 0; i--) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, L[i - 1].fb); gl.viewport(0, 0, L[i - 1].w, L[i - 1].h);
      bindTexture(gl, 0, L[i].tex, u.uSrc); gl.uniform1f(u.uGain, 0.9);
      drawFullscreen(gl);
    }
    gl.disable(gl.BLEND);
    ({ p, u } = this.tone); gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.ldr ? this.ldrFb : null); gl.viewport(0, 0, this.w, this.h);
    bindTexture(gl, 0, scene, u.uScene); bindTexture(gl, 1, L[0].tex, u.uBloom);
    // The pyramid adds up n blurred copies of the picture; divide by their total weight.
    let sum = 1; for (let i = 1; i < L.length; i++) sum = 1 + 0.9 * sum;
    this.seed = (this.seed + 1) % 64;
    gl.uniform4f(u.uTone, exposure, bloom, this.seed, this.ldr ? 1 : 0);
    gl.uniform1f(u.uBloomGain, 1 / sum); gl.uniform3fv(u.uWhite, white);
    drawFullscreen(gl);
    if (this.ldr) {
      ({ p, u } = this.fxaa); gl.useProgram(p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); bindTexture(gl, 0, this.ldr, u.uSrc); drawFullscreen(gl);
    }
    gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
  }
}
