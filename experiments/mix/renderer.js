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
//   0 anchored  the panorama, with up to 4 flat photos placed where they were taken
//   1 layer B   the panorama, with one flat photo full frame over it (screen space)

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vNdc;
void main() { vNdc = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 outColor;
uniform sampler2D uPano, uF0, uF1, uF2, uF3;
uniform float uPanoYaw, uHasPano;
uniform mat3 uView;
uniform float uTanHalf, uAspect;
uniform int uMode, uBlend;
uniform float uMix, uFeather;
uniform mat3 uFR[4];     // our world -> each flat camera (x right, y down, z forward)
uniform vec4 uFP[4];     // focal, k1, k2, fisheye (0/1)
uniform vec3 uFS[4];     // max(w,h)/w, max(w,h)/h, weight (0 = off)
uniform float uFL[4];    // how far off-axis a ray may be (tan for perspective, angle for fisheye): the photo's corners
const float PI = 3.14159265;

vec2 equi(vec3 d, float yaw) {
  float heading = atan(d.x, -d.z);
  float lat = asin(clamp(d.y, -1.0, 1.0));
  return vec2(fract(0.5 + (heading - yaw) / (2.0 * PI)), 0.5 - lat / PI);
}

// A world direction through a flat camera: image uv, or < 0 if it misses the photo.
// The lens polynomial bends back on itself far off-axis (for a phone, ~77°), so rays
// beyond the photo's corners are refused (L) or the photo reappears there as thin rings.
vec2 project(vec3 d, mat3 R, vec4 P, vec3 S, float L) {
  vec3 c = R * d;
  if (c.z <= 0.01) return vec2(-1.0);
  vec2 n;
  if (P.w > 0.5) {
    float r = length(c.xy);
    float th = atan(r, c.z);
    if (th > L) return vec2(-1.0);
    float t2 = th * th;
    float thd = th * (1.0 + P.y * t2 + P.z * t2 * t2);
    n = r > 1e-6 ? P.x * thd * c.xy / r : vec2(0.0);
  } else {
    vec2 p = c.xy / c.z;
    float r2 = dot(p, p);
    if (r2 > L * L) return vec2(-1.0);
    n = P.x * p * (1.0 + P.y * r2 + P.z * r2 * r2);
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

vec4 flatPhoto(int i, vec3 d) {
  vec2 uv;
  vec3 col;
  if (i == 0) { uv = project(d, uFR[0], uFP[0], uFS[0], uFL[0]); col = texture(uF0, uv).rgb; }
  else if (i == 1) { uv = project(d, uFR[1], uFP[1], uFS[1], uFL[1]); col = texture(uF1, uv).rgb; }
  else if (i == 2) { uv = project(d, uFR[2], uFP[2], uFS[2], uFL[2]); col = texture(uF2, uv).rgb; }
  else { uv = project(d, uFR[3], uFP[3], uFS[3], uFL[3]); col = texture(uF3, uv).rgb; }
  return vec4(col, edge(uv) * uFS[i].z);
}

void main() {
  vec2 ndc = vNdc;
  vec3 d = normalize(uView * vec3(ndc.x * uTanHalf * uAspect, ndc.y * uTanHalf, -1.0));
  vec3 pano = uHasPano > 0.5 ? texture(uPano, equi(d, uPanoYaw)).rgb : vec3(0.0);
  vec3 col = pano;
  if (uMode == 0) {
    // Each photo keeps its slot while it shows (no re-uploads as the order changes).
    for (int i = 3; i >= 0; i--) {
      vec4 f = flatPhoto(i, d);
      col = mix(col, blend(col, f.rgb, uBlend), f.a * uMix);
    }
  } else if (uMode == 1) {
    // Full frame: the screen itself is the photo (cover-fit, centred).
    vec2 s = vec2(0.5) + 0.5 * vec2(ndc.x, -ndc.y);
    float photoAspect = uFS[0].y / uFS[0].x; // w / h
    vec2 k = uAspect > photoAspect ? vec2(1.0, photoAspect / uAspect) : vec2(uAspect / photoAspect, 1.0);
    vec2 uv = 0.5 + (s - 0.5) * k;
    vec3 b = texture(uF0, uv).rgb;
    col = uFS[0].z > 0.0 ? mix(pano, blend(pano, b, uBlend), uMix) : pano;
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
    for (const n of ['uPano', 'uF0', 'uF1', 'uF2', 'uF3', 'uPanoYaw', 'uHasPano', 'uView', 'uTanHalf', 'uAspect', 'uMode', 'uBlend', 'uMix', 'uFeather']) this.u[n] = gl.getUniformLocation(this.prog, n);
    for (const n of ['uFR', 'uFP', 'uFS', 'uFL']) this.u[n] = gl.getUniformLocation(this.prog, `${n}[0]`);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(this.prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.pano = { tex: texture(gl, true), yaw: 0, has: false };
    this.flats = Array.from({ length: 4 }, () => ({ tex: texture(gl, false), cam: null, img: null }));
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
  }

  // view: { yaw, pitch, fov, roll? }; mode 0–2; blend: { mode, mix }; feather 0..0.5
  render(view, mode, { mode: blendMode, mix }, feather) {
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
    const R = new Float32Array(36);
    const P = new Float32Array(16);
    const S = new Float32Array(12);
    const L = new Float32Array(4);
    this.flats.forEach((F, i) => {
      if (!F.cam) return;
      R.set(F.cam.toCam, i * 9);
      P.set([F.cam.focal, F.cam.k1, F.cam.k2, F.cam.fisheye ? 1 : 0], i * 4);
      S.set([F.cam.sx, F.cam.sy, F.weight ?? 1], i * 3);
      L[i] = F.cam.limit;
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
