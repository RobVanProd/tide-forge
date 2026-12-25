// Lighting shared by every opaque and transparent object, so board, rider, sail
// and shore sit in the same light as the water. Linear HDR radiance in, linear
// HDR radiance out; tone mapping happens once, in post.js.
import { bindTexture } from './gl.js';

export const SHADOW_UNIT = 15;

export const LIGHTING_GLSL = /* glsl */`
uniform vec3 uSunDir;        // unit, toward the sun
uniform vec3 uSunColor;      // direct irradiance / pi
uniform vec3 uSkyColor;      // mean radiance of the upper sky
uniform vec3 uHorizonColor;  // mean radiance near the horizon
uniform vec3 uWaterColor;    // mean radiance coming up from the sea
uniform mat4 uShadowMat;     // camera-relative position -> shadow clip space
uniform highp sampler2DShadow uShadowMap;
uniform float uShadowOn;

float shadowAt(vec3 rel, vec3 n) {
  if (uShadowOn < 0.5) return 1.0;
  vec4 c = uShadowMat * vec4(rel + n * 0.02, 1.0);
  vec3 q = c.xyz / c.w * 0.5 + 0.5;
  if (any(lessThan(q, vec3(0.0))) || any(greaterThan(q, vec3(1.0)))) return 1.0;
  float px = 1.0 / float(textureSize(uShadowMap, 0).x), s = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++)
    s += texture(uShadowMap, vec3(q.xy + vec2(i, j) * px * 1.2, q.z - 0.0012));
  return s / 9.0;
}

vec3 ambientRadiance(vec3 d) {
  float up = d.z;
  return up > 0.0 ? mix(uHorizonColor, uSkyColor, sqrt(up)) : mix(uHorizonColor * 0.6, uWaterColor, min(1.0, -3.0 * up));
}

// GGX specular + Lambert diffuse + two-tap environment. 'v' points to the eye.
vec3 shadeSurface(vec3 albedo, float rough, float metal, vec3 n, vec3 v, vec3 rel) {
  float nv = clamp(dot(n, v), 0.02, 1.0), nl = max(dot(n, uSunDir), 0.0);
  vec3 h = normalize(v + uSunDir);
  float nh = max(dot(n, h), 0.0), vh = clamp(dot(v, h), 0.0, 1.0);
  float a = max(rough * rough, 0.004), a2 = a * a;
  float d = a2 / (3.14159265 * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
  float k = a * 0.5, g = 1.0 / ((nv * (1.0 - k) + k) * (nl * (1.0 - k) + k));
  vec3 f0 = mix(vec3(0.04), albedo, metal);
  vec3 f = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
  vec3 kd = albedo * (1.0 - metal);
  float sh = nl > 0.0 ? shadowAt(rel, n) : 0.0;
  vec3 direct = uSunColor * nl * sh * (kd + f * d * g * 0.25 * 3.14159265);
  vec3 fe = f0 + (max(vec3(1.0 - rough), f0) - f0) * pow(1.0 - nv, 5.0);
  vec3 amb = kd * mix(ambientRadiance(n), 0.5 * (uSkyColor + uWaterColor), 0.4) + fe * ambientRadiance(reflect(-v, n)) * (1.0 - 0.5 * rough);
  return direct + amb;
}
`;

/** Upload `frame.light` and the shadow map to a program that includes LIGHTING_GLSL. */
export function uploadLighting(gl, prog, frame) {
  const { u } = prog, L = frame.light;
  gl.uniform3fv(u.uSunDir ?? null, L.sunDir);
  gl.uniform3fv(u.uSunColor ?? null, L.sunColor);
  gl.uniform3fv(u.uSkyColor ?? null, L.skyColor);
  gl.uniform3fv(u.uHorizonColor ?? null, L.horizonColor);
  gl.uniform3fv(u.uWaterColor ?? null, L.waterColor);
  gl.uniform1f(u.uShadowOn ?? null, frame.shadow ? 1 : 0);
  if (u.uShadowMat && frame.shadow) gl.uniformMatrix4fv(u.uShadowMat, false, frame.shadow.mat);
  if (u.uShadowMap) bindTexture(gl, SHADOW_UNIT, frame.shadowTexture, u.uShadowMap);
}
