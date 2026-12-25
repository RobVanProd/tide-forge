// Owns the frame: targets, the order of passes, and the state every view starts from.
//
//   wave maps -> foam field -> clouds -> shadow -> shore -> opaque views -> sky -> copy of colour and
//   depth -> ocean -> breaking waves -> transparent views -> resolve -> bloom, tone map, (FXAA)
//
// The sky is drawn after the opaque views (same picture, less overdraw). Views find: depth test on,
// depth writes on, no blending, no culling, the target bound and the viewport set; they may leave any
// of these changed. Everything here is a function of the world's time, never of the wall clock.
import { clamp } from '../sim/math.js';
import { mat4, texture, framebuffer, capabilities, forgetContext } from './gl.js';
import { forgetSea } from './seaGlsl.js';
import { Sky, sunDirection, TIMES_OF_DAY } from './sky.js';
import { Ocean, WaveMaps, GustMap } from './ocean.js';
import { Foam } from './foam.js';
import { Surf } from './surf.js';
import { Shore } from './shore.js';
import { Post } from './post.js';

const NEAR = 0.12, FAR = 40000;
const TIERS = { // MSAA samples, shadow map size
  low: { samples: 0, shadow: 1024 }, medium: { samples: 4, shadow: 1536 }, high: { samples: 4, shadow: 2048 },
};
const SHADOW_RADIUS = 5.6; // m round the craft, covers a 5.2 m mast
// DESIGN CHOICES: cloud cover and haze per place.
const WEATHER = { reef: { cover: 0.42, haze: 1 }, lagoon: { cover: 0.24, haze: 1.1 }, bay: { cover: 0.5, haze: 1.3 } };

export class Renderer {
  static timesOfDay = TIMES_OF_DAY;
  static async create(canvas, opts = {}) {
    const r = new Renderer(canvas, opts);
    r.shore.load(r.base).then(() => { if (r.world && !r.lost) r.shore._props(); }); // the scenery may arrive later
    return r;
  }

  constructor(canvas, { quality = 'medium', base = './' } = {}) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('This browser or graphics driver does not offer WebGL 2.');
    this.canvas = canvas; this.gl = gl; this.base = base; this.quality = TIERS[quality] ? quality : 'medium';
    this.views = []; this.world = null; this.lost = false; this.glare = 1;
    this.width = this.height = 0;
    this.stats = { ms: 0, width: 0, height: 0, patches: 0, waterTriangles: 0, samples: 0 };
    this.frame = {
      gl, view: null, proj: null, viewProj: null, invViewProj: null, camPos: [0, 0, 0], time: 0, dt: 0, width: 0, height: 0,
      light: null, shadow: { mat: null, center: [0, 0, 0], radius: SHADOW_RADIUS }, shadowTexture: null, opaqueColor: null, opaqueDepth: null,
      quality: this.quality, world: null, table: null,
    };
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => this._restore());
    this._build();
    if (canvas.clientWidth) this.resize(canvas.clientWidth, canvas.clientHeight, globalThis.devicePixelRatio || 1);
  }

  _build() {
    const gl = this.gl, caps = this.caps = capabilities(gl);
    // Slopes, foam and radiance all live in half-float targets; bytes cannot hold them, so say it instead of drawing nonsense.
    if (!caps.half) throw new Error('This graphics driver cannot draw into floating-point textures, which the sea needs.');
    this.sky = new Sky(gl, caps, this.quality); this.maps = new WaveMaps(gl, caps); this.gusts = new GustMap(gl, caps); this.foam = new Foam(gl, caps, this.quality);
    this.ocean = new Ocean(gl, caps, this.quality); this.surf = new Surf(gl, caps, this.quality); this.shore = new Shore(gl, caps, this.shore?.files); this.post = new Post(gl, caps);
    // The foam runs the maps through its history; the light net drawn for this frame stays valid, or the first picture would lack it.
    this.foam.prime = (t) => { const { lit } = this.maps; this.maps.update(t); this.maps.lit = lit; };
    this._shadowMap();
  }
  /** After a lost context every GL object is gone. Views that offer restore(gl) are rebuilt; the others are dropped. */
  _restore() {
    forgetSea(this.gl); forgetContext(this.gl);
    this.targets = null; this.shadowTexture = null; this.lost = false;
    this._build();
    this.views = this.views.filter((v) => { if (!v.restore) { console.warn('a view cannot be restored after a lost context'); return false; } v.restore(this.gl); return true; });
    if (this.width) this._targets();
    if (this.world) this.setWorld(this.world);
    this.onrestored?.();
  }

  _shadowMap() {
    const gl = this.gl, size = TIERS[this.quality].shadow;
    if (this.shadowTexture) { gl.deleteTexture(this.shadowTexture); gl.deleteFramebuffer(this.shadowFb); }
    this.shadowSize = size;
    this.shadowTexture = texture(gl, size, size, null, { internal: gl.DEPTH_COMPONENT24, format: gl.DEPTH_COMPONENT, type: gl.UNSIGNED_INT });
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    this.shadowFb = framebuffer(gl, null, this.shadowTexture);
    this.frame.shadowTexture = this.shadowTexture;
  }
  _targets() {
    const { gl, width: w, height: h, caps } = this, T = this.targets;
    if (T) { for (const t of T.textures) gl.deleteTexture(t); for (const f of T.fbs) gl.deleteFramebuffer(f); for (const r of T.buffers) gl.deleteRenderbuffer(r); }
    const samples = Math.min(TIERS[this.quality].samples, caps.maxSamples), depth = () => texture(gl, w, h, null, { internal: gl.DEPTH_COMPONENT24, format: gl.DEPTH_COMPONENT, type: gl.UNSIGNED_INT, filter: gl.NEAREST });
    const scene = texture(gl, w, h, null, { ...caps.hdr, filter: gl.LINEAR }), copy = texture(gl, w, h, null, { ...caps.hdr, filter: gl.LINEAR }), copyDepth = depth();
    const textures = [scene, copy, copyDepth], buffers = [], fbs = [], copyFb = framebuffer(gl, copy, copyDepth);
    let mainFb, sceneFb;
    if (samples > 1) {
      const rb = (format) => { const r = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, r); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, w, h); buffers.push(r); return r; };
      const c = rb(caps.hdr.internal), d = rb(gl.DEPTH_COMPONENT24);
      mainFb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, mainFb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, c); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
      sceneFb = framebuffer(gl, scene); fbs.push(sceneFb);
    } else { const d = depth(); textures.push(d); mainFb = framebuffer(gl, scene, d); sceneFb = null; }
    fbs.push(mainFb, copyFb);
    this.targets = { textures, buffers, fbs, scene, copy, copyDepth, mainFb, sceneFb, copyFb };
    this.stats.samples = samples; this.stats.width = w; this.stats.height = h;
    this.post.resize(w, h, this.quality, samples < 2);
  }

  get timesOfDay() { return TIMES_OF_DAY; }
  setQuality(q) {
    if (!TIERS[q] || q === this.quality) return;
    this.quality = q; this.frame.quality = q;
    this.sky.setQuality(q); this.foam.setQuality(q); this.ocean.setQuality(q); this.surf.setQuality(q);
    this._shadowMap(); if (this.width) this._targets();
  }
  resize(cssW, cssH, dpr = 1) {
    const max = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) || 4096;
    const w = clamp(Math.round(cssW * dpr), 1, max), h = clamp(Math.round(cssH * dpr), 1, max);
    if (w === this.width && h === this.height && this.targets) return;
    this.canvas.width = w; this.canvas.height = h; this.width = w; this.height = h;
    this._targets();
  }
  add(view) { this.views.push(view); return view; }
  remove(view) { this.views = this.views.filter((v) => v !== view); }

  /** New sea, wind and place. Time of day: world.timeOfDay, one of `timesOfDay`, an hour, or {elevation, azimuth}. */
  setWorld(world) {
    if (!world.sea.gpu) throw new Error('This world has no waves to draw: FlatSea is for tank tests only.');
    this.world = world; this.frame.world = world;
    const { sea, wind } = world, v = sea.venue, w = WEATHER[v.id] ?? WEATHER.reef, t = timeOf(world);
    this.table = boardOf(world);
    this.maps.setSea(sea);
    this.sky.setScene({ sunDir: sunDirection(world.timeOfDay ?? 'afternoon', v.id), cover: world.cloudCover ?? w.cover, haze: w.haze, wind, time: t });
    this.gusts.setWind(wind);
    this.ocean.setWorld(sea, wind, this.maps, this.gusts, this.sky.light);
    this.foam.setWorld(sea, wind, this.maps);
    this.surf.setWorld(sea, wind, this.ocean);
    this.shore.setWorld(sea, wind);
    this.frame.light = { ...this.sky.light }; this.baseExposure = this.sky.light.exposure; this.glare = 1;
  }

  _camera(camera, dt) {
    const F = this.frame, d = [0, 1, 2].map((i) => camera.target[i] - camera.pos[i]);
    F.camPos[0] = camera.pos[0]; F.camPos[1] = camera.pos[1]; F.camPos[2] = camera.pos[2];
    F.view = mat4.look(d, camera.up ?? [0, 0, 1]);
    F.proj = mat4.perspective(camera.fov, this.width / this.height, NEAR, FAR);
    F.viewProj = mat4.mul(F.proj, F.view); F.invViewProj = invert(F.view, F.proj);
    F.width = this.width; F.height = this.height;
    // A camera pointed at a low sun stops down a little, over about half a second. DESIGN CHOICE.
    const s = F.light.sunDir, l = Math.hypot(...d) || 1, toward = Math.max(0, (d[0] * s[0] + d[1] * s[1] + d[2] * s[2]) / l), want = 1 / (1 + 0.55 * toward ** 6);
    this.glare += (want - this.glare) * (dt > 0 ? 1 - Math.exp(-dt / 0.5) : 1);
    F.light.exposure = this.baseExposure * this.glare;
  }
  _shadow() {
    const F = this.frame, p = F.world.craft?.pose?.board?.p, S = F.shadow, s = F.light.sunDir, R = SHADOW_RADIUS;
    if (!p) { S.mat = mat4.ortho(-1, 1, -1, 1, 0, 1); S.center = [1e6, 0, 0]; return false; }
    S.center = [p[0] - F.camPos[0], p[1] - F.camPos[1], p[2] - F.camPos[2] + 2.2];
    const look = mat4.look([-s[0], -s[1], -s[2]], Math.abs(s[2]) > 0.98 ? [1, 0, 0] : [0, 0, 1]), c = S.center;
    // The box moves with the board, so the texels do too and its edges do not crawl; deep enough to reach the water behind a low sun.
    const along = (i) => look[i] * c[0] + look[4 + i] * c[1] + look[8 + i] * c[2], x = along(0), y = along(1), z = along(2);
    S.mat = mat4.mul(mat4.ortho(x - R, x + R, y - R, y + R, -z - R, -z + Math.min(R + 7 / Math.max(s[2], 0.08), 60)), look);
    return true;
  }
  _defaults() { const gl = this.gl; gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.disable(gl.SCISSOR_TEST); }
  _pass(name, ...args) { for (const v of this.views) if (v[name]) { this._defaults(); v[name](...args); } }

  render(camera, dt = 0) {
    if (this.lost || this.gl.isContextLost() || !this.world || !this.width) return;
    const begin = performance.now(), { gl, frame: F, targets: T, world } = this, t = timeOf(world), W = this.width, H = this.height;
    F.time = t; F.dt = dt; F.table = this.table ??= boardOf(world);
    this._camera(camera, dt);
    for (const v of this.views) v.update?.(world, dt);

    this._defaults(); gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
    const depth = world.sea.venue.depth(F.camPos[0], F.camPos[1]);
    const caustics = this.quality !== 'low' && depth > 0 && depth < 9;
    this.maps.update(t, caustics ? 0.254 * clamp(depth, 0.5, 3) : 0);
    this.gusts.update(F.camPos, t); this.foam.update(F); this.sky.update(t);

    if (this._shadow()) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFb); gl.viewport(0, 0, this.shadowSize, this.shadowSize);
      this._defaults(); gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1.5, 2);
      this._pass('drawShadow', F, F.shadow.mat);
      gl.disable(gl.POLYGON_OFFSET_FILL);
    }
    const main = () => { gl.bindFramebuffer(gl.FRAMEBUFFER, T.mainFb); gl.viewport(0, 0, W, H); this._defaults(); };
    main();
    const h = F.light.horizonColor; gl.clearColor(h[0], h[1], h[2], 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    F.opaqueColor = F.opaqueDepth = null;
    this.shore.draw(F, this.sky, this.foam);
    this._pass('drawOpaque', F);
    main(); gl.depthMask(false); this.sky.draw(F); gl.depthMask(true);
    // Colour and depth of everything solid, for refraction, reflection and soft particles.
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.mainFb); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, T.copyFb);
    gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    F.opaqueColor = T.copy; F.opaqueDepth = T.copyDepth;
    main();
    const patches = this.ocean.draw(F, this.foam, this.sky, this.shore);
    this._defaults(); this.surf.draw(F, this.foam, this.sky);
    this._pass('drawTransparent', F);
    if (T.sceneFb) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.mainFb); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, T.sceneFb);
      gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.invalidateFramebuffer?.(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);
    }
    this.post.run(T.scene, F.light.exposure, F.light.white);
    gl.bindVertexArray(null); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const S = this.stats; S.ms = performance.now() - begin; S.patches = patches; S.waterTriangles = patches * 512; S.surfTriangles = this.surf.stats.triangles; S.puffs = this.surf.stats.puffs;
  }

  /** Drawn area fraction of whitecaps in water deeper than `depth` near the camera. For tests: it stalls the
   *  GPU. `foam.foamCoverage(frame, depth)` also gives the field behind the picture and the published law. */
  foamCoverage(depth = 4) { return this.foam.foamCoverage(this.frame, depth).drawn; }
  dispose() { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}

const timeOf = (w) => w.craft?.t ?? w.craft?.info?.t ?? w.t ?? w.sea.t;
/** Station table of the board in use, wherever the craft keeps its kit. */
function boardOf(w) {
  const k = w.craft?.kit ?? w.kit, b = k?.board, table = b?.stations ? b : b?.table ?? k?.table ?? null;
  if (!table?.stations?.length) return null;
  // Width of the tail where the water leaves it: 0.3 m ahead of the tip, for the outline is almost closed at the tip itself.
  return { stations: table.stations, tail: 2 * ((table.stations.find((s) => s.x >= 0.3) ?? table.stations.at(-1)).halfBeam || 0.2) };
}
/** Inverse of proj * view for a rotation-only view, in closed form: the general inverse loses the far
 *  plane to rounding at this depth range. */
function invert(v, p) {
  const o = new Float32Array(16), a = 1 / p[0], b = 1 / p[5], d = 1 / p[14], c = p[10] * d;
  for (let i = 0; i < 3; i++) { o[i] = v[4 * i] * a; o[4 + i] = v[4 * i + 1] * b; o[8 + i] = 0; o[12 + i] = -v[4 * i + 2]; }
  o[11] = d; o[15] = c;
  return o;
}
