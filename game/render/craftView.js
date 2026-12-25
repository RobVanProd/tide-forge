// Board, fin, rig, sail and rider as drawn. Reads craft.pose and craft.info, writes nothing back.
// Meshes are the baked native scenes of game/assets/baked; the sail is made every frame by sailMesh.js
// and the rider posed by riderPose.js. Positions are float64 relative to the board's origin until the
// camera is subtracted, so nothing jitters far from the start.
import { clamp, qrot, qrotInv } from '../sim/math.js';
import { program, vertexArray, mat4 } from './gl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';
import { RiderMotion, makeBoomLoop, boneMatrices, deckAt } from './riderPose.js';
import { SailMesh, createSailRenderer, designFor } from './sailMesh.js';

const MODEL_VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor; layout(location=2) in float aMat; layout(location=3) in float aAo;
uniform mat4 uModel, uViewProj; uniform vec4 uStretch; // boom tail: from, to, shift
out vec3 vRel, vNor, vLocal; out float vAo; flat out int vMat;
void main() {
  vec3 p = aPos; p.x += uStretch.z * smoothstep(uStretch.x, uStretch.y, p.x);
  vec4 w = uModel * vec4(p, 1.0);
  vRel = w.xyz; vNor = mat3(uModel) * aNor; vLocal = aPos; vAo = aAo; vMat = int(aMat + 0.5); gl_Position = uViewProj * w;
}`;
// Linear blend skinning, with the twist of a limb spread along the bone instead of wrung at the joint.
const SKIN_VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor; layout(location=2) in float aMat; layout(location=3) in float aAo;
layout(location=4) in vec4 aJoint; layout(location=5) in vec4 aWeight;
uniform mat4 uViewProj; uniform vec4 uBone[51], uHead[17]; uniform vec4 uDir[17]; uniform vec2 uTwist[17];
out vec3 vRel, vNor, vLocal; out float vAo; flat out int vMat;
void main() {
  vec3 P = vec3(0.0), N = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float w = aWeight[i]; if (w <= 0.0) continue;
    int j = int(aJoint[i] + 0.5); vec3 h = uHead[j].xyz, d = uDir[j].xyz, q = aPos - h, n = aNor;
    float a = mix(uTwist[j].x, uTwist[j].y, clamp(dot(q, d) * uHead[j].w, 0.0, 1.0));
    if (a != 0.0) { float c = cos(a), s = sin(a); q = q * c + cross(d, q) * s + d * dot(d, q) * (1.0 - c); n = n * c + cross(d, n) * s + d * dot(d, n) * (1.0 - c); }
    vec4 r = vec4(q + h, 1.0); vec4 A = uBone[3 * j], B = uBone[3 * j + 1], C = uBone[3 * j + 2];
    P += w * vec3(dot(A, r), dot(B, r), dot(C, r)); N += w * vec3(dot(A.xyz, n), dot(B.xyz, n), dot(C.xyz, n));
  }
  vRel = P; vNor = N; vLocal = aPos; vAo = aAo; vMat = int(aMat + 0.5); gl_Position = uViewProj * vec4(P, 1.0);
}`;
const FS = LIGHTING_GLSL + /* glsl */`
in vec3 vRel, vNor, vLocal; in float vAo; flat in int vMat; out vec4 outColor;
uniform vec4 uMat[16]; uniform float uMetal[16]; uniform float uWet; uniform int uClass; uniform int uPad; // class 1 board, 2 rider; uPad: material with grooves
float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
}
void main() {
  vec3 v = normalize(-vRel), n = normalize(vNor);
  if (dot(n, v) < 0.0) n = normalize(n - 1.02 * dot(n, v) * v); // interpolated past the silhouette
  vec4 m = uMat[vMat]; vec3 c = m.rgb; float r = m.a, metal = uMetal[vMat], ao = clamp(vAo, 0.0, 1.0); // at an edge vAo is read outside its triangle
  if (uClass == 1) {
    // Wet gelcoat: a broken film of water over it, duller where it has run off.
    float film = smoothstep(0.35, 0.7, noise(vLocal * vec3(3.0, 9.0, 9.0)) * 0.6 + noise(vLocal * vec3(14.0, 34.0, 34.0)) * 0.4);
    if (vMat == uPad) { vec2 g = abs(fract(vec2(vLocal.x + vLocal.y, vLocal.x - vLocal.y) * 28.0) - 0.5); float k = min(g.x, g.y), w = fwidth(vLocal.x) * 28.0; c *= mix(1.0, 0.45 + 0.75 * smoothstep(0.06, 0.16, k), clamp(1.4 - w, 0.0, 1.0)); r = mix(r, 0.6, uWet * film * 0.5); }
    else { r = mix(r, mix(0.20, 0.07, film), uWet); }
    c *= 1.0 - 0.12 * uWet;
  } else if (uClass == 2) { r = mix(r, r * 0.6, uWet); c *= 1.0 - 0.15 * uWet; }
  float nv = clamp(dot(n, v), 0.02, 1.0), nl = dot(n, uSunDir), pl = max(nl, 0.0);
  float sh = nl > -0.25 ? shadowAt(vRel, n) : 0.0;
  vec3 h = normalize(v + uSunDir); float nh = max(dot(n, h), 0.0), vh = clamp(dot(v, h), 0.0, 1.0), a = max(r * r, 0.004), a2 = a * a;
  float d = a2 / (3.14159265 * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0)), k = a * 0.5, g = 1.0 / ((nv * (1.0 - k) + k) * (pl * (1.0 - k) + k));
  vec3 f0 = mix(vec3(0.04), c, metal), f = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0), kd = c * (1.0 - metal);
  vec3 dif = vec3(pl);
  if (uClass == 2 && vMat == 0) dif = vec3(max((nl + 0.22) / 1.22, 0.0), pl, max((nl + 0.03) / 1.03, 0.0)) * mix(vec3(1.0), vec3(1.0, 0.97, 0.95), 1.0 - pl); // light bleeds red through skin
  vec3 col = uSunColor * sh * (kd * dif + pl * f * d * g * 0.25 * 3.14159265);
  vec3 fe = f0 + (max(vec3(1.0 - r), f0) - f0) * pow(1.0 - nv, 5.0);
  vec3 amb = mix(ambientRadiance(n), 0.5 * (uSkyColor + uWaterColor), 0.4);
  // Skin in the shade is lit by the body, the board and the sail as much as by the green water below.
  if (uClass == 2 && vMat == 0) amb = mix(amb, vec3(1.12, 0.98, 0.90) * dot(amb, vec3(0.25, 0.6, 0.15)) + 0.035 * uSunColor, 0.65);
  col += ao * kd * amb;
  col += clamp(ao * 1.3 - 0.15, 0.0, 1.0) * fe * ambientRadiance(reflect(-v, n)) * (1.0 - 0.5 * r);
  if (uClass == 2 && vMat > 0 && metal < 0.5) col += ao * kd * 0.9 * pow(1.0 - nv, 3.0) * uSkyColor; // neoprene nap
  outColor = vec4(col, 1.0);
}`;
const DEPTH_FS = 'void main() {}';

const COMMON = ['rider', 'helmet', 'mast_base', 'mast_foot'];

export async function createCraftView(gl, base = './') {
  const files = new Map(), meshes = new Map(); // bytes are kept for a lost context
  const load = (id) => {
    if (!files.has(id)) files.set(id, (async () => {
      const get = async (n) => { const r = await fetch(`${base}assets/baked/${n}`); if (!r.ok) throw new Error(`${n}: HTTP ${r.status}`); return r; };
      const info = await (await get(`${id}.json`)).json();
      return { info, bytes: await (await get(info.mesh.file)).arrayBuffer() };
    })().catch((e) => { files.delete(id); throw e; }));
    return files.get(id);
  };
  const ready = {}; // id -> { info, bytes } once there
  const need = async (id) => { ready[id] ??= await load(id); return ready[id]; };

  let model, skin, modelDepth, skinDepth, sailGL;
  const build = () => {
    meshes.clear();
    model = program(gl, MODEL_VS, FS, 'craft'); skin = program(gl, SKIN_VS, FS, 'rider');
    modelDepth = program(gl, MODEL_VS, DEPTH_FS, 'craft shadow'); skinDepth = program(gl, SKIN_VS, DEPTH_FS, 'rider shadow');
    sailGL = createSailRenderer(gl);
    if (state.sail) sailGL.setMesh(state.sail, designFor(state.kit));
  };
  /** GL objects of a baked mesh, made on first use. */
  const mesh = (id) => {
    const hit = meshes.get(id); if (hit) return hit;
    const file = ready[id]; if (!file) return null;
    const { info, bytes } = file, M = info.mesh, A = M.attributes, T = { float32: gl.FLOAT, int16: gl.SHORT, uint8: gl.UNSIGNED_BYTE }, buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(bytes, M.vertexOffset, M.vertexCount * M.stride), gl.STATIC_DRAW);
    const at = (a) => ({ buffer, size: a.size, type: T[a.type], normalized: a.normalized, stride: M.stride, offset: a.offset });
    const attrs = { 0: at(A.position), 1: at(A.normal), 2: at(A.material), 3: at(A.ao) };
    if (A.joints) { attrs[4] = at(A.joints); attrs[5] = at(A.weights); }
    const Index = M.indexType === 'uint32' ? Uint32Array : Uint16Array;
    const o = vertexArray(gl, attrs, new Index(bytes.slice(M.indexOffset, M.indexOffset + M.indexCount * Index.BYTES_PER_ELEMENT)));
    const colors = new Float32Array(64), metal = new Float32Array(16);
    M.materials.forEach((m, i) => { colors.set(m.color, 4 * i); colors[4 * i + 3] = m.roughness; metal[i] = m.metalness; });
    const out = { ...o, size: Index.BYTES_PER_ELEMENT, lods: M.lods, colors, metal, pad: M.materials.findIndex((m) => m.name === 'Grip pad'), info };
    meshes.set(id, out);
    return out;
  };

  const state = { kit: null, sail: null, motion: null, world: null, body: null, far: 0, headless: false, wet: 0.6 };
  // Drawn frames relative to the board origin (world axes): quaternion and offset.
  const D = { p: [0, 0, 0], q: [1, 0, 0, 0], rigQ: [1, 0, 0, 0], joint: [0, 0, 0], base: [0, 0, 0], boom: [0, 0, 0], fin: [0, 0, 0] };
  const bones = new Float32Array(204), twist = new Float32Array(34), heads = new Float32Array(68), dirs = new Float32Array(68), rel = [0, 0, 0], tmp = [0, 0, 0];
  let helmet = false;

  const boomId = (length) => ['150', '190', '230'].reduce((a, b) => (Math.abs(b / 100 - length) < Math.abs(a / 100 - length) ? b : a));

  const view = {
    /** Boards load on first use; resolves when the kit is on screen. Until then the old one is drawn. */
    async setKit(kit) {
      const table = kit.table ?? kit.board, id = table.id, sail = kit.sail, boom = `boom_${boomId(sail.boom)}`, fin = table.fin?.id ?? 'fin_freeride';
      state.wanted = kit;
      await Promise.all([need(id), need(boom), need(fin), ...COMMON.map(need)]);
      if (state.wanted !== kit) return;
      const B = ready[boom].info, S = new SailMesh(sail), F = ready[fin].info, clew = S.chordAt(S.clew);
      const shift = clew + 0.015 - B.length, from = B.gripEndX - 0.05, to = B.gripEndX + 0.25;
      // The same stretch as in the shader, so hands meet the tube that is drawn.
      const arm = B.armCentreline.map(([x, y]) => { const u = clamp((x - from) / (to - from), 0, 1); return [x + shift * u * u * (3 - 2 * u), y]; });
      Object.assign(state, {
        kit, table, sail: S, parts: { board: id, boom, fin }, loop: makeBoomLoop(arm, 0.95 * sail.boom), stretch: [from, to, shift, 0],
        finScale: [kit.fin.chord / F.meanChord || 1, 1, kit.fin.span / F.span || 1], jointZ: ready.mast_base.info.jointZ,
        deck: deckAt(table, kit.mast.x, 0, {}), motion: new RiderMotion(ready.rider.info.skeleton, kit), attach: 0.31 * sail.boom,
      });
      const sk = state.motion.sk;
      sk.bones.forEach((b, i) => { heads.set(b.head, 4 * i); heads[4 * i + 3] = 1 / b.length; dirs.set(b.dir, 4 * i); });
      sailGL.setMesh(S, designFor(kit));
      state.fresh = true;
    },
    get helmet() { return helmet; }, set helmet(on) { helmet = !!on; },
    /** For tests and overlays: the posture drawn last, relative to the board origin, world axes. */
    get body() { return state.body; }, get motion() { return state.motion; }, get rig() { return D; }, get sail() { return state.sail; },

    update(world, dt) {
      const { craft } = world; state.world = world;
      const own = craft.kit ?? world.kit;
      if (own?.table && own !== state.kit && own !== state.wanted) view.setKit(own).catch((e) => console.warn('kit not drawn:', e.message));
      if (!state.kit) return;
      const { pose, info } = craft, { kit, sail, table } = state, b = pose.board;
      for (let i = 0; i < 3; i++) D.p[i] = b.p[i];
      for (let i = 0; i < 4; i++) { D.q[i] = b.q[i]; D.rigQ[i] = pose.rig.q[i]; }
      // The simulation puts the mast foot on the deck; the drawn joint stands on its base plate.
      qrot(D.base, D.q, [kit.mast.x, 0, state.deck.z]); qrot(D.joint, D.q, [kit.mast.x, 0, state.deck.z + state.jointZ]);
      qrot(D.fin, D.q, [table.finX, 0, table.finZ ?? 0]);
      sail.update({ camber: pose.sail.camber, twist: pose.sail.twist, luffing: pose.sail.luffing, aws: info.aws ?? 8, dt: state.fresh ? 0 : dt });
      sail.mastAt(sail.sail.boomHeight, D.boom);
      const water = world.sea?.elevation ? world.sea.elevation(pose.rider.hip[0], pose.rider.hip[1], craft.t ?? info.t) - D.p[2] : null;
      if (state.fresh) { state.motion.reset(); state.fresh = false; }
      const body = state.body = state.motion.update(craft, { foot: D.joint, q: D.rigQ, boom: D.boom, loop: state.loop, sail }, dt, water);
      twist.set(body.twist);
      const want = state.motion.swim > 0.3 || info.airborne ? 1 : 0.35 + 0.05 * Math.min(info.speed ?? 0, 9);
      state.wet += (want - state.wet) * (1 - Math.exp(-dt / (want > state.wet ? 0.4 : 12)));
      sailGL.upload(sail.fill(lines(body, side(pose))));
    },
    drawShadow(frame, viewProj) {
      if (!state.body) return;
      sailGL.drawShadow(rigModel(frame), viewProj);
      solids(frame, viewProj, modelDepth); person(frame, viewProj, skinDepth);
    },
    drawOpaque(frame) {
      if (!state.body) return;
      const c = frame.camPos, h = state.body.eye;
      state.far = Math.hypot(D.p[0] - c[0], D.p[1] - c[1], D.p[2] - c[2]);
      state.headless = Math.hypot(D.p[0] + h[0] - c[0], D.p[1] + h[1] - c[1], D.p[2] + h[2] - c[2]) < 0.45; // a camera in his eyes does not see his face
      solids(frame, frame.viewProj, model); person(frame, frame.viewProj, skin);
      sailGL.drawOpaque(frame, rigModel(frame));
    },
    drawTransparent(frame) { if (state.body) sailGL.drawTransparent(frame, rigModel(frame)); },
    /** After a lost context: every GL object is made again from the bytes kept. */
    restore() { build(); },
    dispose() { for (const m of meshes.values()) gl.deleteVertexArray(m.vao); for (const p of [model, skin, modelDepth, skinDepth]) gl.deleteProgram(p.p); },
  };
  const side = (pose) => (pose.sail.side < 0 ? -1 : 1);

  /** Harness lines and uphaul in the rig frame. The one on the rider's side runs to his hook when he hangs in it. */
  const L = [0, 1, 2].map(() => Array.from({ length: 15 }, () => [0, 0, 0]));
  function lines(body, s) {
    const { loop, sail, motion, attach } = state, g = qrotInv(tmp, D.rigQ, [0, 0, -1]), a = [0, 0, 0], b = [0, 0, 0], d = [0, 0, 0], hook = [0, 0, 0];
    const G = [g[0], g[1], g[2]];
    qrotInv(hook, D.rigQ, [body.hook[0] - D.joint[0], body.hook[1] - D.joint[1], body.hook[2] - D.joint[2]]);
    for (let n = 0; n < 2; n++) {
      const arm = n ? -1 : 1; loop.point(arm * loop.sAt(attach - 0.105), a, d); loop.point(arm * loop.sAt(attach + 0.105), b, d);
      for (let i = 0; i < 3; i++) { a[i] += D.boom[i]; b[i] += D.boom[i]; }
      const near = Math.hypot(hook[0] - (a[0] + b[0]) / 2, hook[1] - (a[1] + b[1]) / 2, hook[2] - (a[2] + b[2]) / 2);
      const w = arm === s ? motion.hook * clamp((0.75 - near) / 0.15, 0, 1) : 0;
      for (let j = 0; j < 15; j++) {
        const t = j / 14, k = 0.25 * 4 * t * (1 - t), o = L[n][j], e = t < 0.5 ? 2 * t : 2 - 2 * t, end = t < 0.5 ? a : b;
        // A rope over a hook: two straight parts and a small bend.
        const f = e > 0.9 ? 0.9 + (e - 0.9) * 0.9 : e;
        for (let i = 0; i < 3; i++) { const free = a[i] + (b[i] - a[i]) * t + G[i] * k + (i === 1 ? arm * 0.02 * k * 4 : 0); o[i] = free + (end[i] + (hook[i] - end[i]) * f - free) * w; }
      }
    }
    const z1 = D.boom[2] - 0.07, z0 = 0.14;
    for (let j = 0; j < 15; j++) { const t = j / 14, o = L[2][j], z = z1 + (z0 - z1) * t; sail.mastAt(z, d); o[0] = d[0] - 0.045 - 0.03 * Math.sin(Math.PI * t) + G[0] * 0.05 * Math.sin(Math.PI * t); o[1] = d[1] + (0.02 * Math.sin(9 * t) + G[1] * 0.10) * Math.sin(Math.PI * t); o[2] = z; }
    return L;
  }
  const relative = (frame, o) => { const c = frame.camPos; rel[0] = D.p[0] - c[0] + o[0]; rel[1] = D.p[1] - c[1] + o[1]; rel[2] = D.p[2] - c[2] + o[2]; return rel; };
  const rigModel = (frame) => mat4.fromQuat(D.rigQ, relative(frame, D.joint));

  function draw(prog, id, matrix, skip) {
    const m = mesh(id); if (!m) return;
    const { u } = prog, lod = m.lods[state.far > 26 && m.lods.length > 1 ? 1 : 0];
    if (matrix) gl.uniformMatrix4fv(u.uModel, false, matrix);
    gl.uniform4fv(u.uMat ?? null, m.colors); gl.uniform1fv(u.uMetal ?? null, m.metal); gl.uniform1i(u.uPad ?? null, m.pad);
    gl.bindVertexArray(m.vao);
    if (!skip) gl.drawElements(gl.TRIANGLES, lod.count, m.indexType, lod.first * m.size);
    else for (const g of lod.groups) if (!skip.includes(g.name)) gl.drawElements(gl.TRIANGLES, g.count, m.indexType, g.first * m.size);
  }
  function solids(frame, viewProj, prog) {
    const { u } = prog, { parts } = state, X = [0, 0, 0];
    gl.useProgram(prog.p); if (prog === model) uploadLighting(gl, prog, frame);
    gl.uniformMatrix4fv(u.uViewProj, false, viewProj); gl.uniform4f(u.uStretch, 1e3, 1e4, 0, 0);
    gl.uniform1f(u.uWet ?? null, state.wet); gl.uniform1i(u.uClass ?? null, 1);
    draw(prog, parts.board, mat4.fromQuat(D.q, relative(frame, X)));
    const f = mat4.fromQuat(D.q, relative(frame, D.fin)), s = state.finScale;
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) f[4 * c + r] *= s[c];
    draw(prog, parts.fin, f);
    gl.uniform1i(u.uClass ?? null, 0);
    draw(prog, 'mast_base', mat4.fromQuat(D.q, relative(frame, D.base)));
    draw(prog, 'mast_foot', rigModel(frame));
    qrot(tmp, D.rigQ, D.boom); for (let i = 0; i < 3; i++) X[i] = D.joint[i] + tmp[i];
    gl.uniform4fv(u.uStretch, state.stretch);
    draw(prog, parts.boom, mat4.fromQuat(D.rigQ, relative(frame, X)), ['line_port', 'line_starboard']);
    gl.uniform4f(u.uStretch, 1e3, 1e4, 0, 0);
    if (helmet && !(state.headless && prog === model)) { // drawn with the head bone, bind pose coordinates
      const b = 12 * state.motion.sk.index.head, r = relative(frame, [0, 0, 0]); boneMatrices(state.motion.sk, state.body, bones, r[0], r[1], r[2]);
      const B = bones; draw(prog, 'helmet', new Float32Array([B[b], B[b + 4], B[b + 8], 0, B[b + 1], B[b + 5], B[b + 9], 0, B[b + 2], B[b + 6], B[b + 10], 0, B[b + 3], B[b + 7], B[b + 11], 1]));
    }
    gl.bindVertexArray(null);
  }
  function person(frame, viewProj, prog) {
    const { u } = prog, r = relative(frame, [0, 0, 0]);
    gl.useProgram(prog.p); if (prog === skin) uploadLighting(gl, prog, frame);
    boneMatrices(state.motion.sk, state.body, bones, r[0], r[1], r[2]);
    gl.uniformMatrix4fv(u.uViewProj, false, viewProj);
    gl.uniform4fv(u.uBone, bones); gl.uniform4fv(u.uHead, heads); gl.uniform4fv(u.uDir, dirs); gl.uniform2fv(u.uTwist, twist);
    gl.uniform1f(u.uWet ?? null, state.wet); gl.uniform1i(u.uClass ?? null, 2);
    draw(prog, 'rider', null, state.headless && prog === skin ? ['head', 'hair'] : helmet ? ['hair'] : null);
    gl.bindVertexArray(null);
  }

  await Promise.all(COMMON.map(need));
  build();
  return view;
}
