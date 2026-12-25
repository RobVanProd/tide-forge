// Racing buoys and the slalom ghost. The body is the native scene assets/scenes/buoy.json, baked; a
// plain cylinder stands in until it has loaded. Buoys ride on the simulated surface (sea.sample at the
// craft's time) and lean with a lightly damped spring; the next one carries a flag that streams downwind.
import { TAU, qaxis, qmul, clamp } from '../sim/math.js';
import { program, vertexArray, mat4 } from './gl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';
import { ghostAt } from '../app/modes.js';

const VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor;
layout(location=2) in float aMat; // material number; 0 where the mesh has none
uniform mat4 uModel, uViewProj; uniform vec2 uWave; // amplitude, phase of the flag
out vec3 vRel, vNor, vLocal; flat out int vMat;
void main() {
  vMat = int(aMat + 0.5);
  vec3 p = aPos;
  p.y += uWave.x * p.x * sin(p.x * 5.0 - uWave.y);
  vec4 w = uModel * vec4(p, 1.0);
  vRel = w.xyz; vNor = mat3(uModel) * aNor; vLocal = aPos;
  gl_Position = uViewProj * w;
}`;
const FS = LIGHTING_GLSL + /* glsl */`
in vec3 vRel, vNor, vLocal; flat in int vMat; out vec4 outColor;
uniform vec3 uColor; uniform float uGlow, uFlag;
void main() {
  vec3 v = normalize(-vRel), n = normalize(vNor);
  if (dot(n, v) < 0.0) n = -n;
  vec3 c = vMat == 1 ? vec3(0.86, 0.85, 0.81) : vMat == 2 ? vec3(0.013, 0.015, 0.018) : uColor; // mark, band, webbing
  if (uFlag < 0.5) c *= mix(0.35, 1.0, smoothstep(-0.05, 0.14, vLocal.z)); // weed and wet at the waterline
  vec3 col = shadeSurface(c, 0.42, 0.0, n, v, vRel);
  outColor = vec4(col + c * uGlow * (uSkyColor + uSunColor * 0.5), 1.0);
}`;
const DEPTH_FS = 'void main() {}';
const GHOST_FS = /* glsl */`
in vec3 vRel, vNor, vLocal; flat in int vMat; out vec4 outColor;
uniform vec4 uTint;
void main() {
  float rim = 1.0 - abs(dot(normalize(vNor), normalize(vRel)));
  outColor = vec4(uTint.rgb, uTint.a * (0.6 + 0.4 * rim));
}`;

/** Body of revolution, height along z. profile = [[radius, z], ...] from bottom to top. */
function lathe(profile, seg = 28) {
  const pos = [], nor = [], idx = [];
  profile.forEach(([r, z], i) => {
    const a = profile[Math.max(0, i - 1)], b = profile[Math.min(profile.length - 1, i + 1)];
    const l = Math.hypot(b[1] - a[1], b[0] - a[0]) || 1, nr = (b[1] - a[1]) / l, nz = -(b[0] - a[0]) / l;
    for (let k = 0; k <= seg; k++) { const t = TAU * k / seg, c = Math.cos(t), s = Math.sin(t); pos.push(r * c, r * s, z); nor.push(nr * c, nr * s, nz); }
  });
  const w = seg + 1;
  for (let i = 0; i + 1 < profile.length; i++) for (let k = 0; k < seg; k++) { const a = i * w + k; idx.push(a, a + 1, a + w, a + 1, a + w + 1, a + w); }
  return { pos, nor, idx };
}
/** Flat fan or strip of points in the x-z plane, normal along y. */
function sheet(points, triangles) {
  return { pos: points.flatMap(([x, z, y = 0]) => [x, y, z]), nor: points.flatMap(() => [0, 1, 0]), idx: triangles.flat() };
}
/** The baked mesh as { vao, lods:[{ first, count }] }. */
function baked(gl, { mesh }, bytes) {
  const data = new Uint8Array(bytes), { attributes: A, stride } = mesh, T = { float32: gl.FLOAT, int16: gl.SHORT, uint8: gl.UNSIGNED_BYTE };
  const vertices = data.subarray(mesh.vertexOffset, mesh.vertexOffset + mesh.vertexCount * stride), buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  const at = (a) => ({ buffer, size: a.size, type: T[a.type], normalized: a.normalized, stride, offset: a.offset });
  const Index = mesh.indexType === 'uint32' ? Uint32Array : Uint16Array;
  const m = vertexArray(gl, { 0: at(A.position), 1: at(A.normal), 2: at(A.material) }, new Index(bytes.slice(mesh.indexOffset, mesh.indexOffset + mesh.indexCount * Index.BYTES_PER_ELEMENT)));
  return { ...m, lods: mesh.lods };
}
const upload = (gl, m) => vertexArray(gl, { 0: { data: new Float32Array(m.pos), size: 3 }, 1: { data: new Float32Array(m.nor), size: 3 } }, new Uint16Array(m.idx));

export function createMarkers(gl, base = './') {
  let lit, flat, depth, body, pole, flag, hull, sail, file = null;
  const build = () => {
    lit = program(gl, VS, FS, 'buoy'); flat = program(gl, VS, GHOST_FS, 'ghost'); depth = program(gl, VS, DEPTH_FS, 'buoy shadow');
    body = upload(gl, lathe([[0.02, -0.45], [0.5, -0.42], [0.61, -0.29], [0.62, -0.2], [0.62, 0.96], [0.61, 1.06], [0.56, 1.18], [0.44, 1.28], [0.2, 1.35], [0, 1.37]]));
    if (file) body = baked(gl, ...file);
    pole = upload(gl, lathe([[0.025, 1.2], [0.025, 3.3], [0, 3.32]], 8));
    const strip = [], tri = [];
    for (let i = 0; i <= 8; i++) { const x = 1.15 * i / 8, h = 0.36 * (1 - i / 8); strip.push([x, 2.9 - h], [x, 2.9 + h]); if (i < 8) tri.push([2 * i, 2 * i + 2, 2 * i + 1], [2 * i + 1, 2 * i + 2, 2 * i + 3]); }
    flag = upload(gl, sheet(strip, tri));
    // Ghost: a board outline on the water and one sail plane.
    const deck = [[2.4, 0], [2.1, 0.24], [1.5, 0.34], [0.8, 0.34], [0, 0.2], [0, -0.2], [0.8, -0.34], [1.5, -0.34], [2.1, -0.24]];
    hull = upload(gl, { pos: deck.flatMap(([x, y]) => [x, y, 0.12]), nor: deck.flatMap(() => [0, 0, 1]), idx: deck.slice(2).flatMap((_, i) => [0, i + 1, i + 2]) });
    sail = upload(gl, sheet([[1.25, 0.2], [1.1, 1.5], [0.7, 3.2], [0.15, 4.5], [-0.3, 4.4], [-0.55, 2.9], [-0.85, 1.35], [0.4, 0.75]], [[0, 1, 7], [1, 2, 7], [7, 2, 6], [2, 5, 6], [2, 3, 5], [3, 4, 5]]));
  };
  build();
  const get = async (name) => { const r = await fetch(`${base}assets/baked/${name}`); if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`); return r; };
  const ready = (async () => {
    try { const info = await (await get('buoy.json')).json(); file = [info, await (await get(info.mesh.file)).arrayBuffer()]; body = baked(gl, ...file); } catch (e) { console.warn('buoys stay plain cylinders:', e.message); }
  })();

  let buoys = [], track = null, time = 0, windDir = 0;
  const S = { z: 0, n: [0, 0, 1], u: [0, 0, 0] }, ghost = { on: false, x: 0, y: 0, z: 0, heading: 0 };
  const q = [1, 0, 0, 0], yaw = [1, 0, 0, 0], both = [1, 0, 0, 0], rel = [0, 0, 0];

  const view = {
    ready, // resolves when the baked mesh is in use or has failed
    ghostTime: 0,
    /** [{ x, y, color:[r,g,b] linear, active }] ; motion is kept for a buoy that did not move. */
    setBuoys(list) {
      buoys = list.map((b) => {
        const old = buoys.find((o) => o.x === b.x && o.y === b.y);
        return { ...b, z: old?.z ?? null, tilt: old?.tilt ?? [0, 0], rate: old?.rate ?? [0, 0] };
      });
    },
    setGhost(t) { track = t?.length ? t : null; ghost.on = false; },
    get buoys() { return buoys; },
    update(world, dt) {
      const t = world.craft.t ?? world.craft.info.t, sea = world.sea;
      time = t; windDir = world.wind?.dirTo ?? 0;
      for (const b of buoys) {
        sea.sample(b.x, b.y, t, S);
        b.z = S.z;
        // Spring toward the surface normal and a little downwind; 0.45 Hz, light damping. DESIGN CHOICE, visual only.
        const gx = S.n[0] * 0.8 + 0.06 * Math.cos(windDir), gy = S.n[1] * 0.8 + 0.06 * Math.sin(windDir), w2 = 8, c = 1.4;
        for (let left = Math.min(dt, 0.1); left > 1e-6; left -= 0.02) {
          const h = Math.min(left, 0.02);
          b.rate[0] += ((gx - b.tilt[0]) * w2 - c * b.rate[0]) * h; b.rate[1] += ((gy - b.tilt[1]) * w2 - c * b.rate[1]) * h;
          b.tilt[0] += b.rate[0] * h; b.tilt[1] += b.rate[1] * h;
        }
      }
      ghost.on = !!(track && ghostAt(track, view.ghostTime, ghost));
      if (ghost.on) ghost.z = sea.elevation(ghost.x, ghost.y, t);
    },
    drawShadow(frame, viewProj) { gl.useProgram(depth.p); draw(frame, viewProj, depth); },
    drawOpaque(frame) { gl.useProgram(lit.p); uploadLighting(gl, lit, frame); draw(frame, frame.viewProj, lit); },
    drawTransparent(frame) {
      if (!ghost.on) return;
      const c = frame.camPos;
      rel[0] = ghost.x - c[0]; rel[1] = ghost.y - c[1]; rel[2] = ghost.z - c[2];
      const near = Math.hypot(rel[0], rel[1]);
      gl.useProgram(flat.p);
      gl.uniformMatrix4fv(flat.u.uViewProj, false, frame.viewProj);
      gl.uniformMatrix4fv(flat.u.uModel, false, mat4.fromQuat(qaxis(q, 0, 0, 1, ghost.heading), rel));
      gl.uniform2f(flat.u.uWave, 0, 0);
      const k = 0.9 / (frame.light.exposure || 1);
      gl.uniform4f(flat.u.uTint, k, k, k, 0.5 * clamp((near - 3) / 6, 0, 1)); // fades out when sailed through
      const blend = gl.isEnabled(gl.BLEND), cull = gl.isEnabled(gl.CULL_FACE);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.disable(gl.CULL_FACE); gl.depthMask(false);
      for (const m of [hull, sail]) { gl.bindVertexArray(m.vao); gl.drawElements(gl.TRIANGLES, m.count, m.indexType, 0); }
      gl.bindVertexArray(null); gl.depthMask(true);
      if (!blend) gl.disable(gl.BLEND); if (cull) gl.enable(gl.CULL_FACE);
    },
    /** After a lost context: the old objects are gone, only the new ones are made. */
    restore: build,
    dispose() { for (const m of [body, pole, flag, hull, sail]) gl.deleteVertexArray(m.vao); for (const p of [lit, flat, depth]) gl.deleteProgram(p.p); },
  };

  function draw(frame, viewProj, prog) {
    const { u } = prog, cam = frame.camPos;
    gl.uniformMatrix4fv(u.uViewProj, false, viewProj);
    const cull = gl.isEnabled(gl.CULL_FACE); gl.disable(gl.CULL_FACE);
    for (const b of buoys) {
      if (b.z === null) continue;
      rel[0] = b.x - cam[0]; rel[1] = b.y - cam[1]; rel[2] = b.z - cam[2];
      if (Math.hypot(rel[0], rel[1]) > 1500) continue;
      const a = Math.hypot(b.tilt[0], b.tilt[1]);
      qaxis(q, a > 1e-6 ? -b.tilt[1] / a : 1, a > 1e-6 ? b.tilt[0] / a : 0, 0, a);
      gl.uniform3fv(u.uColor ?? null, b.color); gl.uniform1f(u.uGlow ?? null, b.active ? 0.35 : 0.04); gl.uniform1f(u.uFlag ?? null, 0);
      gl.uniform2f(u.uWave ?? null, 0, 0);
      gl.uniformMatrix4fv(u.uModel, false, mat4.fromQuat(q, rel));
      const part = body.lods?.[Math.hypot(rel[0], rel[1]) < 45 ? 0 : body.lods.length - 1] ?? { first: 0, count: body.count };
      gl.bindVertexArray(body.vao); gl.drawElements(gl.TRIANGLES, part.count, body.indexType, part.first * (body.indexType === gl.UNSIGNED_INT ? 4 : 2));
      if (!b.active) continue;
      gl.bindVertexArray(pole.vao); gl.drawElements(gl.TRIANGLES, pole.count, pole.indexType, 0);
      qmul(both, q, qaxis(yaw, 0, 0, 1, windDir));
      gl.uniform1f(u.uFlag ?? null, 1); gl.uniform2f(u.uWave ?? null, 0.16, (time * 9) % TAU);
      gl.uniformMatrix4fv(u.uModel, false, mat4.fromQuat(both, rel));
      gl.bindVertexArray(flag.vao); gl.drawElements(gl.TRIANGLES, flag.count, flag.indexType, 0);
    }
    gl.bindVertexArray(null);
    if (cull) gl.enable(gl.CULL_FACE);
  }
  return view;
}
