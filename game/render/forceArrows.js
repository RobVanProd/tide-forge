// Force overlay: one arrow per entry of craft.info.forces, drawn over everything. The HUD
// writes the names at `items[i].tip`.
import { TAU } from '../sim/math.js';
import { program, vertexArray } from './gl.js';

export const NEWTON = 0.0016;   // metres per newton: a 950 N rider and board give a 1.5 m arrow (DESIGN CHOICE, display only)
const MIN = 15;                 // N, smaller arrows would only be a dot
const COLORS = { hull: [0.05, 0.55, 1], fin: [1, 0.62, 0.02], sail: [1, 0.1, 0.03], weight: [0.9, 0.9, 0.9], gravity: [0.9, 0.9, 0.9] };
const OTHER = [0.62, 0.25, 1];

const VS = /* glsl */`
layout(location=0) in vec4 aPos;  // unit circle xy, 0 = shaft or 1 = head radius, station 0..2
layout(location=1) in vec3 aNor;
uniform mat4 uViewProj; uniform vec3 uOrigin, uDir, uSide, uUp; uniform vec4 uSize; // length, shaft r, head r, head length
uniform float uGrow; out vec3 vNor;
void main() {
  float headAt = max(uSize.x - uSize.w, 0.0);
  float along = aPos.w < 0.5 ? -uGrow : aPos.w < 1.5 ? headAt - uGrow * aPos.z : uSize.x + 2.0 * uGrow;
  float r = aPos.w > 1.5 ? 0.0 : mix(uSize.y, uSize.z, aPos.z) + uGrow;
  vNor = uSide * aNor.x + uUp * aNor.y + uDir * aNor.z;
  gl_Position = uViewProj * vec4(uOrigin + uDir * along + (uSide * aPos.x + uUp * aPos.y) * r, 1.0);
}`;
const FS = /* glsl */`
in vec3 vNor; out vec4 outColor; uniform vec3 uColor;
void main() { outColor = vec4(uColor * (0.75 + 0.25 * normalize(vNor).z), 1.0); }`;

export function createForceArrows(gl) {
  const pos = [], nor = [], idx = [], SEG = 14;
  const ring = (big, station, n) => { const at = pos.length / 4; for (let k = 0; k <= SEG; k++) { const t = TAU * k / SEG, c = Math.cos(t), s = Math.sin(t); pos.push(c, s, big, station); nor.push(...n(c, s)); } return at; };
  const join = (a, b) => { for (let k = 0; k < SEG; k++) idx.push(a + k, a + k + 1, b + k, a + k + 1, b + k + 1, b + k); };
  const out = (c, s) => [c, s, 0], back = () => [0, 0, -1], cone = (c, s) => [c * 0.9, s * 0.9, 0.44];
  join(ring(0, 0, out), ring(0, 1, out)); join(ring(1, 1, back), ring(0, 1, back)); join(ring(1, 1, cone), ring(1, 2, cone));
  let prog, mesh;
  const build = () => {
    prog = program(gl, VS, FS, 'force arrows');
    mesh = vertexArray(gl, { 0: { data: new Float32Array(pos), size: 4 }, 1: { data: new Float32Array(nor), size: 3 } }, new Uint16Array(idx));
  };
  build();
  const items = [];

  const view = {
    enabled: false,
    /** [{ name, at, F, N, tip, shown }] in world coordinates, smoothed over 0.12 s so they can be read. */
    items,
    update(world, dt) {
      if (!view.enabled) { items.length = 0; return; }
      const list = world.craft.info.forces ?? [], a = 1 - Math.exp(-Math.max(dt, 1e-4) / 0.12);
      if (items.length > list.length) items.length = list.length;
      list.forEach((f, i) => {
        let it = items[i];
        if (!it || it.name !== f.name) it = items[i] = { name: f.name, at: [0, 0, 0], F: [f.F[0], f.F[1], f.F[2]], tip: [0, 0, 0], N: 0, shown: false };
        for (let k = 0; k < 3; k++) { it.F[k] += (f.F[k] - it.F[k]) * a; it.at[k] = f.at[k]; it.tip[k] = f.at[k] + it.F[k] * NEWTON; }
        it.N = Math.hypot(it.F[0], it.F[1], it.F[2]); it.shown = it.N > MIN;
      });
    },
    drawTransparent(frame) {
      if (!view.enabled || !items.length) return;
      const { u } = prog, cam = frame.camPos, gain = 1 / (frame.light?.exposure || 1);
      const cull = gl.isEnabled(gl.CULL_FACE), depth = gl.isEnabled(gl.DEPTH_TEST), blend = gl.isEnabled(gl.BLEND);
      gl.useProgram(prog.p); gl.bindVertexArray(mesh.vao);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
      gl.uniformMatrix4fv(u.uViewProj, false, frame.viewProj);
      for (const it of items) {
        if (!it.shown) continue;
        const d = [it.F[0] / it.N, it.F[1] / it.N, it.F[2] / it.N], L = it.N * NEWTON;
        const h = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]; // any vector not along the arrow
        let s = [h[1] * d[2] - h[2] * d[1], h[2] * d[0] - h[0] * d[2], h[0] * d[1] - h[1] * d[0]];
        const l = Math.hypot(...s); s = s.map((c) => c / l);
        const o = [it.at[0] - cam[0], it.at[1] - cam[1], it.at[2] - cam[2]], k = Math.max(1, Math.hypot(...o) / 8); // same width on screen past 8 m
        const head = Math.min(0.24 * k, L * 0.6);
        gl.uniform3fv(u.uOrigin, o); gl.uniform3fv(u.uDir, d); gl.uniform3fv(u.uSide, s);
        gl.uniform3f(u.uUp, d[1] * s[2] - d[2] * s[1], d[2] * s[0] - d[0] * s[2], d[0] * s[1] - d[1] * s[0]);
        gl.uniform4f(u.uSize, L, 0.03 * k, 0.085 * k, head);
        gl.uniform1f(u.uGrow, 0.018 * k); gl.uniform3f(u.uColor, 0, 0.01, 0.015); // dark edge, then the arrow
        gl.drawElements(gl.TRIANGLES, mesh.count, mesh.indexType, 0);
        const c = COLORS[it.name] ?? OTHER;
        gl.uniform1f(u.uGrow, 0); gl.uniform3f(u.uColor, c[0] * gain, c[1] * gain, c[2] * gain);
        gl.drawElements(gl.TRIANGLES, mesh.count, mesh.indexType, 0);
      }
      gl.bindVertexArray(null);
      if (!cull) gl.disable(gl.CULL_FACE); if (depth) gl.enable(gl.DEPTH_TEST); if (blend) gl.enable(gl.BLEND);
    },
    restore: build, // after a lost context
    dispose() { gl.deleteVertexArray(mesh.vao); gl.deleteProgram(prog.p); },
  };
  return view;
}
