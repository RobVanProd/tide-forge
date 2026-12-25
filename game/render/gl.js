// Minimal WebGL2 helpers shared by every render module. No scene graph.
//
// Rendering is camera-relative: world positions are float64 on the CPU and the
// camera position is subtracted there, so shaders only ever see small float32
// offsets. `frame.view` therefore contains rotation only.

export const VERSION = '#version 300 es\nprecision highp float;\nprecision highp int;\n';

/** Compile and link; throws with the numbered source so failures are readable. */
export function program(gl, vs, fs, name = 'program') {
  const compile = (type, body) => {
    const src = body.startsWith('#version') ? body : VERSION + body;
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      const log = gl.getShaderInfoLog(s);
      const text = src.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n');
      throw new Error(`${name} ${type === gl.VERTEX_SHADER ? 'vertex' : 'fragment'} shader\n${log}\n${text}`);
    }
    return s;
  };
  const p = gl.createProgram();
  const v = compile(gl.VERTEX_SHADER, vs), f = compile(gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v); gl.attachShader(p, f);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`${name} link: ${gl.getProgramInfoLog(p)}`);
  }
  gl.deleteShader(v); gl.deleteShader(f);
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u, name };
}

/** 2D texture. `opts`: internal, format, type, filter, wrap, mips. */
export function texture(gl, w, h, data, opts = {}) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, opts.internal ?? gl.RGBA8, w, h, 0, opts.format ?? gl.RGBA, opts.type ?? gl.UNSIGNED_BYTE, data ?? null);
  const filter = opts.filter ?? gl.LINEAR, wrap = opts.wrap ?? gl.CLAMP_TO_EDGE;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, opts.mips ? gl.LINEAR_MIPMAP_LINEAR : filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  if (opts.mips) gl.generateMipmap(gl.TEXTURE_2D);
  return t;
}

export function bindTexture(gl, unit, tex, location, target = gl.TEXTURE_2D) {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(target, tex);
  if (location) gl.uniform1i(location, unit);
}

/** attrs: { location: { data|buffer, size, type?, normalized?, stride?, offset?, divisor?, dynamic? } } */
export function vertexArray(gl, attrs, indices, dynamicIndices = false) {
  const vao = gl.createVertexArray();
  const buffers = {};
  gl.bindVertexArray(vao);
  for (const [loc, a] of Object.entries(attrs)) {
    const b = a.buffer ?? gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    if (!a.buffer) gl.bufferData(gl.ARRAY_BUFFER, a.data, a.dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
    gl.enableVertexAttribArray(+loc);
    gl.vertexAttribPointer(+loc, a.size, a.type ?? gl.FLOAT, a.normalized ?? false, a.stride ?? 0, a.offset ?? 0);
    if (a.divisor) gl.vertexAttribDivisor(+loc, a.divisor);
    buffers[loc] = b;
  }
  let count = 0, indexType = 0, indexBuffer = null;
  if (indices) {
    indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, dynamicIndices ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
    count = indices.length;
    indexType = indices.BYTES_PER_ELEMENT === 4 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
  }
  gl.bindVertexArray(null);
  return { vao, buffers, indexBuffer, count, indexType };
}

export function updateBuffer(gl, buffer, data) {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
}

/** Framebuffer from existing textures/renderbuffers. */
export function framebuffer(gl, color, depth) {
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  const list = Array.isArray(color) ? color : color ? [color] : [];
  list.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
  if (list.length) gl.drawBuffers(list.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  else { gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE); }
  if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) throw new Error(`framebuffer incomplete 0x${status.toString(16)}`);
  return f;
}

// Column-major 4x4 matrices, as WebGL expects.
export const mat4 = {
  perspective(fovY, aspect, near, far) {
    const f = 1 / Math.tan(fovY / 2), r = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (near + far) * r, -1, 0, 0, 2 * near * far * r, 0]);
  },
  ortho(l, r, b, t, n, f) {
    return new Float32Array([2 / (r - l), 0, 0, 0, 0, 2 / (t - b), 0, 0, 0, 0, -2 / (f - n), 0, -(r + l) / (r - l), -(t + b) / (t - b), -(f + n) / (f - n), 1]);
  },
  /** Rotation-only view matrix from a forward vector and an up hint (z up). */
  look(forward, up = [0, 0, 1]) {
    const fl = Math.hypot(...forward), f = forward.map((c) => c / fl);
    let s = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]];
    const sl = Math.hypot(...s) || 1; s = s.map((c) => c / sl);
    const u = [s[1] * f[2] - s[2] * f[1], s[2] * f[0] - s[0] * f[2], s[0] * f[1] - s[1] * f[0]];
    return new Float32Array([s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, 0, 0, 0, 1]);
  },
  mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
    return o;
  },
  invert(m) {
    const inv = new Float64Array(16), a = m;
    const b00 = a[0] * a[5] - a[1] * a[4], b01 = a[0] * a[6] - a[2] * a[4], b02 = a[0] * a[7] - a[3] * a[4];
    const b03 = a[1] * a[6] - a[2] * a[5], b04 = a[1] * a[7] - a[3] * a[5], b05 = a[2] * a[7] - a[3] * a[6];
    const b06 = a[8] * a[13] - a[9] * a[12], b07 = a[8] * a[14] - a[10] * a[12], b08 = a[8] * a[15] - a[11] * a[12];
    const b09 = a[9] * a[14] - a[10] * a[13], b10 = a[9] * a[15] - a[11] * a[13], b11 = a[10] * a[15] - a[11] * a[14];
    const d = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
    inv[0] = (a[5] * b11 - a[6] * b10 + a[7] * b09) * d; inv[1] = (a[2] * b10 - a[1] * b11 - a[3] * b09) * d;
    inv[2] = (a[13] * b05 - a[14] * b04 + a[15] * b03) * d; inv[3] = (a[10] * b04 - a[9] * b05 - a[11] * b03) * d;
    inv[4] = (a[6] * b08 - a[4] * b11 - a[7] * b07) * d; inv[5] = (a[0] * b11 - a[2] * b08 + a[3] * b07) * d;
    inv[6] = (a[14] * b02 - a[12] * b05 - a[15] * b01) * d; inv[7] = (a[8] * b05 - a[10] * b02 + a[11] * b01) * d;
    inv[8] = (a[4] * b10 - a[5] * b08 + a[7] * b06) * d; inv[9] = (a[1] * b08 - a[0] * b10 - a[3] * b06) * d;
    inv[10] = (a[12] * b04 - a[13] * b02 + a[15] * b00) * d; inv[11] = (a[9] * b02 - a[8] * b04 - a[11] * b00) * d;
    inv[12] = (a[5] * b07 - a[4] * b09 - a[6] * b06) * d; inv[13] = (a[0] * b09 - a[1] * b07 + a[2] * b06) * d;
    inv[14] = (a[13] * b01 - a[12] * b03 - a[14] * b00) * d; inv[15] = (a[8] * b03 - a[9] * b01 + a[10] * b00) * d;
    return new Float32Array(inv);
  },
  /** Model matrix from quaternion [w,x,y,z] and a camera-relative translation. */
  fromQuat(q, p = [0, 0, 0], s = 1) {
    const [w, x, y, z] = q;
    return new Float32Array([
      s * (1 - 2 * (y * y + z * z)), s * 2 * (x * y + w * z), s * 2 * (x * z - w * y), 0,
      s * 2 * (x * y - w * z), s * (1 - 2 * (x * x + z * z)), s * 2 * (y * z + w * x), 0,
      s * 2 * (x * z + w * y), s * 2 * (y * z - w * x), s * (1 - 2 * (x * x + y * y)), 0,
      p[0], p[1], p[2], 1]);
  },
};

/** What this device can render to and filter. Half floats are enough everywhere: RGBA16F is
 *  filterable in core WebGL2 and renderable with either colour-buffer extension. Without both,
 *  HDR targets fall back to RGBA8 and highlights clip. */
export function capabilities(gl) {
  const full = !!gl.getExtension('EXT_color_buffer_float'), half = full || !!gl.getExtension('EXT_color_buffer_half_float');
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  const hdr = half ? { internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT } : { internal: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE };
  const samples = gl.getInternalformatParameter(gl.RENDERBUFFER, hdr.internal, gl.SAMPLES);
  return {
    hdr, half, full, maxSamples: samples?.length ? Math.max(...samples) : 0,
    aniso: aniso ? { ext: aniso, max: gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) } : null,
  };
}
export function anisotropy(gl, caps, amount, target = gl.TEXTURE_2D) {
  if (caps.aniso) gl.texParameterf(target, caps.aniso.ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(amount, caps.aniso.max));
}

/** One triangle that covers the target; `vUv` runs 0..1. No attributes, but WebGL needs a bound VAO. */
export const FULLSCREEN_VS = /* glsl */`
out vec2 vUv;
void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 1.0, 1.0); }`;
const blanks = new WeakMap();
/** Triangles made from gl_VertexID alone. */
export function drawArrays(gl, count) {
  if (!blanks.has(gl)) blanks.set(gl, gl.createVertexArray());
  gl.bindVertexArray(blanks.get(gl));
  gl.drawArrays(gl.TRIANGLES, 0, count);
}
export const drawFullscreen = (gl) => drawArrays(gl, 3);
/** Forget per-context objects after the context was lost. */
export function forgetContext(gl) { blanks.delete(gl); }

/** Array texture with a full or no mip chain. */
export function textureArray(gl, size, layers, opts) {
  const t = gl.createTexture(), T = gl.TEXTURE_2D_ARRAY;
  gl.bindTexture(T, t);
  gl.texStorage3D(T, opts.mips ? Math.floor(Math.log2(size)) + 1 : 1, opts.internal, size, size, layers);
  gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, opts.mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(T, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(T, gl.TEXTURE_WRAP_S, gl.REPEAT); gl.texParameteri(T, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return t;
}
/** Framebuffer on one or more layers of array textures: list of [texture, layer]. */
export function layerFramebuffer(gl, list) {
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  list.forEach(([t, layer], i) => gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, t, 0, layer));
  gl.drawBuffers(list.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) throw new Error(`layer framebuffer incomplete 0x${status.toString(16)}`);
  return f;
}
