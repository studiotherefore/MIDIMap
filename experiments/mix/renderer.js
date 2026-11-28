// Experiment 5: a 360° panorama and flat (non-360°) photos in one view.
//
// Every view ray is a world direction. The panorama is sampled by direction, as
// in the editor. A flat photo is sampled through its own camera: the ray is
// turned into the camera's frame (Mapillary's computed_rotation), then projected
// with its lens (perspective or fisheye, OpenSfM's models with focal, k1, k2).
// So a flat photo sits in the panorama exactly where its camera pointed, at its
// real field of view, tilt and roll included.
//
// Two ways to show them (uMode):
//   0 anchored  the panorama, with up to 6 flat photos placed where they were taken (8 slots,
//               so photos fading out don't pop while 6 others show)
//   1 layer B   the panorama, with one flat photo full frame over it (screen space)

// Slots for flat photos (each its own texture unit; WebGL 2 gives at least 16).
export const SLOTS = 8;
const S8 = Array.from({ length: SLOTS }, (_, i) => i);

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vNdc;
void main() { vNdc = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 outColor;
uniform sampler2D uPano, ${S8.map((i) => `uF${i}`).join(', ')};
uniform float uPanoYaw, uHasPano;
uniform mat3 uView;
uniform float uTanHalf, uAspect;
uniform int uMode, uBlend;
uniform float uMix, uFeather;
uniform mat3 uFR[${SLOTS}];     // our world -> each flat camera (x right, y down, z forward)
uniform vec4 uFP[${SLOTS}];     // focal, k1, k2, fisheye (0/1)
uniform vec3 uFS[${SLOTS}];     // max(w,h)/w, max(w,h)/h, weight (0 = off)
uniform float uFL[${SLOTS}];    // how far off-axis a ray may be (tan for perspective, angle for fisheye): the photo's corners
uniform float uScale;    // anchored photos drawn this many times as wide (in degrees), around their own centre
// The flat photos' own look, as one group (the panorama keeps its own): the editor's
// colour destinations and units. Then the age rule: each photo's age 0..1 (uFA, older
// than the panorama, over a span of years) makes it fainter and/or sepia.
uniform vec4 uLook;      // brightness, contrast, saturation (1 = as is), hue (degrees)
uniform vec4 uTint;      // tint colour, amount
uniform vec2 uAgeRule;   // fainter (0/1), sepia (0/1)
uniform float uFA[${SLOTS}];
const float PI = 3.14159265;

vec2 equi(vec3 d, float yaw) {
  float heading = atan(d.x, -d.z);
  float lat = asin(clamp(d.y, -1.0, 1.0));
  return vec2(fract(0.5 + (heading - yaw) / (2.0 * PI)), 0.5 - lat / PI);
}

// A world direction through a flat camera: image uv, or < 0 if it misses the photo.
// The lens polynomial bends back on itself far off-axis (for a phone, ~77°), so rays
// beyond the photo's corners are refused (L) or the photo reappears there as thin rings.
// Scale K: a ray th degrees off the photo's axis is read as if it were th / K off it, so
// the photo covers K times the angle, still centred where its camera pointed.
vec2 project(vec3 d, mat3 R, vec4 P, vec3 S, float L, float K) {
  vec3 c = R * d;
  float r = length(c.xy);
  float th = atan(r, c.z) / K;
  vec2 dir = r > 1e-6 ? c.xy / r : vec2(0.0);
  vec2 n;
  if (P.w > 0.5) {
    if (th > L) return vec2(-1.0);
    float t2 = th * th;
    float thd = th * (1.0 + P.y * t2 + P.z * t2 * t2);
    n = P.x * thd * dir;
  } else {
    if (th > 1.55) return vec2(-1.0);
    float t = tan(th);
    if (t > L) return vec2(-1.0);
    float r2 = t * t;
    n = P.x * t * dir * (1.0 + P.y * r2 + P.z * r2 * r2);
  }
  return vec2(0.5 + n.x * S.x, 0.5 + n.y * S.y);
}

// Soft edges, so a photo melts into the panorama instead of sitting on it like a card.
float edge(vec2 uv) {
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  vec2 e = min(uv, 1.0 - uv) / max(uFeather, 1e-4);
  return clamp(min(e.x, e.y), 0.0, 1.0);
}

vec3 blend(vec3 a, vec3 b, int m) {
  if (m == 1) return a + b - a * b;
  if (m == 2) return a * b;
  if (m == 3) return abs(a - b);
  if (m == 4) return min(a + b, vec3(1.0));
  if (m == 5) return max(a, b);
  if (m == 6) return min(a, b);
  if (m == 7) return a + b - 2.0 * a * b;
  return b;
}

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 hueRotate(vec3 c, float deg) {
  float a = radians(deg);
  vec3 k = vec3(0.57735);
  return c * cos(a) + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - cos(a));
}
vec3 grade(vec3 c, float age) {
  c *= uLook.x;
  c = (c - 0.5) * uLook.y + 0.5;
  c = mix(vec3(luma(c)), c, uLook.z);
  if (uLook.w != 0.0) c = hueRotate(c, uLook.w);
  vec3 tinted = uTint.rgb * (luma(c) / max(luma(uTint.rgb), 0.05)); // like a 'color' blend
  c = mix(c, tinted, uTint.a);
  if (uAgeRule.y > 0.5) {
    vec3 sep = vec3(dot(c, vec3(0.393, 0.769, 0.189)), dot(c, vec3(0.349, 0.686, 0.168)), dot(c, vec3(0.272, 0.534, 0.131)));
    c = mix(c, sep * 0.95, age);
  }
  return clamp(c, 0.0, 1.0);
}
// How much of a photo shows: fainter with age when the rule says so (to 15% at full age).
float ageAlpha(float age) { return uAgeRule.x > 0.5 ? 1.0 - 0.85 * age : 1.0; }

vec4 flatPhoto(int i, vec3 d) {
  vec2 uv;
  vec3 col;
  if (uFS[i].z <= 0.0) return vec4(0.0); // an empty slot: skip the lens maths
${S8.map((i) => `  ${i ? 'else ' : ''}if (i == ${i}) { uv = project(d, uFR[${i}], uFP[${i}], uFS[${i}], uFL[${i}], uScale); col = texture(uF${i}, uv).rgb; }`).join('\n')}
  else return vec4(0.0);
  return vec4(grade(col, uFA[i]), edge(uv) * uFS[i].z * ageAlpha(uFA[i]));
}

void main() {
  vec2 ndc = vNdc;
  vec3 d = normalize(uView * vec3(ndc.x * uTanHalf * uAspect, ndc.y * uTanHalf, -1.0));
  vec3 pano = uHasPano > 0.5 ? texture(uPano, equi(d, uPanoYaw)).rgb : vec3(0.0);
  vec3 col = pano;
  if (uMode == 0) {
    // Each photo keeps its slot while it shows (no re-uploads as the order changes).
    for (int i = ${SLOTS - 1}; i >= 0; i--) {
      vec4 f = flatPhoto(i, d);
      col = mix(col, blend(col, f.rgb, uBlend), f.a * uMix);
    }
  } else if (uMode == 1) {
    // Full frame: the screen itself is the photo (cover-fit, centred).
    vec2 s = vec2(0.5) + 0.5 * vec2(ndc.x, -ndc.y);
    float photoAspect = uFS[0].y / uFS[0].x; // w / h
    vec2 k = uAspect > photoAspect ? vec2(1.0, photoAspect / uAspect) : vec2(uAspect / photoAspect, 1.0);
    vec2 uv = 0.5 + (s - 0.5) * k;
    vec3 b = grade(texture(uF0, uv).rgb, uFA[0]);
    col = uFS[0].z > 0.0 ? mix(pano, blend(pano, b, uBlend), uMix * ageAlpha(uFA[0])) : pano;
  }
  outColor = vec4(col, 1.0);
}`;

export const BLEND_MODES = ['crossfade', 'screen', 'multiply', 'difference', 'add', 'lighten', 'darken', 'exclusion'];
export const MODES = ['anchored', 'layer b'];

export class MixRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true }); // kept: tests and screenshots read it back
    if (!gl) throw new Error('This browser has no WebGL 2');
    this.gl = gl;
    this.prog = program(gl, VERT, FRAG);
    this.u = {};
    for (const n of ['uPano', ...S8.map((i) => `uF${i}`), 'uPanoYaw', 'uHasPano', 'uView', 'uTanHalf', 'uAspect', 'uMode', 'uBlend', 'uMix', 'uFeather', 'uScale', 'uLook', 'uTint', 'uAgeRule']) this.u[n] = gl.getUniformLocation(this.prog, n);
    for (const n of ['uFR', 'uFP', 'uFS', 'uFL', 'uFA']) this.u[n] = gl.getUniformLocation(this.prog, `${n}[0]`);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(this.prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.pano = { tex: texture(gl, true), yaw: 0, has: false };
    this.flats = Array.from({ length: SLOTS }, () => ({ tex: texture(gl, false), cam: null, img: null }));
  }

  setPano(img, compassDeg) {
    upload(this.gl, this.pano.tex, img);
    this.pano.yaw = (compassDeg * Math.PI) / 180;
    this.pano.has = true;
  }

  // slot 0–3; flat = { img, cam } (cam from camera()), or null to clear.
  setFlat(slot, flat) {
    const F = this.flats[slot];
    if (!flat) { F.cam = null; F.img = null; return; }
    if (F.img !== flat.img) upload(this.gl, F.tex, flat.img);
    F.img = flat.img;
    F.cam = flat.cam;
    F.weight = flat.weight ?? 1; // 0..1, for fading in and out
    F.age = flat.age ?? 0; // 0..1, for the age rule
  }

  // The flat photos' look (the editor's names and units) and the age rule.
  setLook(look, rule = { fainter: false, sepia: false }) {
    this.look = look;
    this.rule = rule;
  }

  // view: { yaw, pitch, fov, roll? }; mode 0–2; blend: { mode, mix }; feather 0..0.5
  render(view, mode, { mode: blendMode, mix }, feather, scale = 1) {
    const gl = this.gl;
    const c = this.canvas;
    const w = Math.round(c.clientWidth * devicePixelRatio);
    const h = Math.round(c.clientHeight * devicePixelRatio);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.pano.tex);
    gl.uniform1i(this.u.uPano, 0);
    this.flats.forEach((F, i) => {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, F.tex);
      gl.uniform1i(this.u[`uF${i}`], 1 + i);
    });
    const R = new Float32Array(9 * SLOTS);
    const P = new Float32Array(4 * SLOTS);
    const S = new Float32Array(3 * SLOTS);
    const L = new Float32Array(SLOTS);
    const A = new Float32Array(SLOTS);
    this.flats.forEach((F, i) => {
      if (!F.cam) return;
      R.set(F.cam.toCam, i * 9);
      P.set([F.cam.focal, F.cam.k1, F.cam.k2, F.cam.fisheye ? 1 : 0], i * 4);
      S.set([F.cam.sx, F.cam.sy, F.weight ?? 1], i * 3);
      L[i] = F.cam.limit;
      A[i] = F.age || 0;
    });
    gl.uniformMatrix3fv(this.u.uFR, false, R);
    gl.uniform4fv(this.u.uFP, P);
    gl.uniform3fv(this.u.uFS, S);
    gl.uniform1fv(this.u.uFL, L);
    gl.uniform1f(this.u.uPanoYaw, this.pano.yaw);
    gl.uniform1f(this.u.uHasPano, this.pano.has ? 1 : 0);
    gl.uniformMatrix3fv(this.u.uView, false, viewMatrix(view.yaw, view.pitch, view.roll || 0));
    gl.uniform1f(this.u.uTanHalf, Math.tan((view.fov * Math.PI) / 360));
    gl.uniform1f(this.u.uAspect, w / h);
    gl.uniform1i(this.u.uMode, mode);
    gl.uniform1i(this.u.uBlend, blendMode);
    gl.uniform1f(this.u.uMix, mix);
    gl.uniform1f(this.u.uFeather, feather);
    gl.uniform1f(this.u.uScale, scale);
    gl.uniform1fv(this.u.uFA, A);
    const k = this.look || {};
    gl.uniform4f(this.u.uLook, k.brightness ?? 1, k.contrast ?? 1, k.saturation ?? 1, k.hue ?? 0);
    gl.uniform4f(this.u.uTint, k.tint_r ?? 1, k.tint_g ?? 0.55, k.tint_b ?? 0.2, k.tint ?? 0);
    gl.uniform2f(this.u.uAgeRule, this.rule?.fainter ? 1 : 0, this.rule?.sepia ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

// A flat photo's camera, from Mapillary's fields: computed_rotation (angle-axis,
// world ENU -> camera), camera_type, camera_parameters [focal, k1, k2], width, height.
// Also its heading, pitch and roll, and the horizontal field of view it covers.
export function camera(d) {
  const R = rodrigues(d.computed_rotation || [0, 0, 0]);
  // Our world: x east, y up, -z north. ENU = (x, -z, y).
  const P = [[1, 0, 0], [0, 0, -1], [0, 1, 0]];
  const M = mul(R, P); // our world -> camera
  const [focal = 0.85, k1 = 0, k2 = 0] = d.camera_parameters || [];
  const fisheye = /fisheye/.test(d.camera_type || '');
  const big = Math.max(d.width || 1, d.height || 1);
  const fwd = [R[2][0], R[2][1], R[2][2]]; // camera z in ENU
  const up = [-R[1][0], -R[1][1], -R[1][2]]; // camera -y in ENU
  const heading = ((Math.atan2(fwd[0], fwd[1]) * 180) / Math.PI + 360) % 360;
  const pitch = (Math.asin(Math.max(-1, Math.min(1, fwd[2]))) * 180) / Math.PI;
  // Roll: how far the camera's up leans from the vertical, seen along the view.
  const right = [Math.cos((heading * Math.PI) / 180), -Math.sin((heading * Math.PI) / 180), 0];
  const roll = (Math.atan2(dot(up, right), up[2]) * 180) / Math.PI;
  const halfW = (d.width || big) / big / 2; // half the width in normalised units
  const limit = lensLimit(focal, k1, k2, fisheye, Math.hypot(halfW, (d.height || big) / big / 2));
  const hfov = fisheye ? (2 * halfW / focal) * (180 / Math.PI) : 2 * Math.atan(halfW / focal) * (180 / Math.PI);
  // Column-major for GLSL.
  const toCam = [M[0][0], M[1][0], M[2][0], M[0][1], M[1][1], M[2][1], M[0][2], M[1][2], M[2][2]];
  return { toCam, focal, k1, k2, fisheye, limit, sx: big / (d.width || big), sy: big / (d.height || big), heading, pitch, roll, hfov };
}

// How far off-axis (tan for perspective, angle for fisheye) a ray still lands inside the
// photo: where the lens reaches the corner, a little beyond, but never past the point
// where the polynomial stops growing (it bends back there and the photo would reappear).
function lensLimit(focal, k1, k2, fisheye, corner) {
  const g = (r) => focal * r * (1 + k1 * r * r + k2 * r ** 4);
  const max = fisheye ? Math.PI / 2 : 50;
  let prev = 0;
  for (let r = 0.002; r < max; r += 0.002) {
    const v = g(r);
    if (v < prev) return r - 0.002; // folds before the corner: stop at the fold
    if (v >= corner * 1.02) return r;
    prev = v;
  }
  return max;
}

function rodrigues(r) {
  const th = Math.hypot(r[0], r[1], r[2]);
  if (th < 1e-9) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const [x, y, z] = r.map((v) => v / th);
  const c = Math.cos(th);
  const s = Math.sin(th);
  const C = 1 - c;
  return [[c + x * x * C, x * y * C - z * s, x * z * C + y * s], [y * x * C + z * s, c + y * y * C, y * z * C - x * s], [z * x * C - y * s, z * y * C + x * s, c + z * z * C]];
}
const mul = (A, B) => A.map((row) => [0, 1, 2].map((j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Camera -> world rotation (as the editor's renderer), with an optional roll.
function viewMatrix(yawDeg, pitchDeg, rollDeg) {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const q = (rollDeg * Math.PI) / 180;
  const f = [Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)];
  const r0 = [Math.cos(y), 0, Math.sin(y)];
  const u0 = [r0[1] * f[2] - r0[2] * f[1], r0[2] * f[0] - r0[0] * f[2], r0[0] * f[1] - r0[1] * f[0]];
  const r = r0.map((v, i) => v * Math.cos(q) + u0[i] * Math.sin(q));
  const u = u0.map((v, i) => v * Math.cos(q) - r0[i] * Math.sin(q));
  return new Float32Array([...r, ...u, -f[0], -f[1], -f[2]]);
}

function texture(gl, wrap) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 1, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0]));
  return tex;
}
function upload(gl, tex, img) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
}
function program(gl, vs, fs) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}
