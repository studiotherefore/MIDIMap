// Flat (non-360°) Mapillary photos drawn inside a panorama where their cameras pointed:
// the shared parts of experiment 5 (experiments/mix/) and the editor's flat photos layer.
//
// - camera(d): a flat photo's camera from Mapillary's reconstruction (computed_rotation,
//   camera_type, camera_parameters [focal, k1, k2], width, height).
// - kindOf(d): phone, action / dash cam, fisheye, camera or unknown, from make, model, lens.
// - FLAT_GLSL: the shader functions (lens projection, soft edges, the photos' own look,
//   the age rule). A shader that includes it declares uFeather, uLook, uTint, uAgeRule.

export const FLAT_FIELDS = 'id,sequence,geometry,computed_geometry,computed_rotation,computed_compass_angle,compass_angle,camera_type,camera_parameters,width,height,captured_at,make,model,thumb_1024_url';

export const SCALES = [0.1, 0.5, 1, 1.5, 2, 3, 4];
export const LOOK0 = { brightness: 1, contrast: 1, saturation: 1, hue: 0, tint: 0, tint_r: 1, tint_g: 0.55, tint_b: 0.2 };
export const AGE_RULES = ['off', 'fainter', 'sepia', 'both'];
export const AGE_SPANS = [5, 10, 20];
export const ORDERS = ['nearest', 'newest', 'oldest'];
export const KINDS = { any: 'any camera', phone: 'phone', action: 'action / dash cam', fisheye: 'fisheye', camera: 'camera', unknown: 'unknown' };

// Mapillary gives captured_at as ms since 1970 (a number, not text).
export const timeOf = (d) => new Date(d.captured_at).getTime() || 0;
export const yearOf = (d) => new Date(d.captured_at).getFullYear();
export const whereOf = (d) => {
  const g = d.computed_geometry || d.geometry;
  return { lng: g.coordinates[0], lat: g.coordinates[1] };
};

// How old a flat photo is for the age rule: 0 (as old as the 360° photo, or newer) to 1
// (span years older, or more).
const YEAR_MS = 365.25 * 864e5;
export function ageOf(d, panoTime, span) {
  return Math.max(0, Math.min(1, (panoTime - timeOf(d)) / (span * YEAR_MS)));
}

// Which kind of camera. Fisheye goes by the lens whatever the make (GoPros and dashcams often are).
const PHONE = /apple|samsung|onepl|xiaomi|redmi|huawei|honor|oppo|vivo|realme|google|lge|motorola|nokia|hmd|fairphone|htc|asus|zte|meizu|sony mobile/;
const ACTION = /gopro|xiaoyi|yi tech|blackvue|garmin|nextbase|viofo|thinkware|insta360|dji|sjcam|akaso|transcend|lytx|nexar|mobileye|cobra|rexing|vantrue/;
export function kindOf(d) {
  if (d._kind) return d._kind;
  const mk = (d.make || '').trim().toLowerCase();
  const md = (d.model || '').trim();
  let k = 'camera';
  if (/fisheye/.test(d.camera_type || '')) k = 'fisheye';
  else if (!mk || mk === 'none') k = 'unknown';
  else if (ACTION.test(mk)) k = 'action';
  else if (PHONE.test(mk) || /xperia|^[A-Z]\d{4}$/.test(md)) k = 'phone'; // Sony phones: D6603 etc.
  return (d._kind = k);
}

// A flat photo's camera, from Mapillary's fields: computed_rotation (angle-axis,
// world ENU -> camera), camera_type, camera_parameters [focal, k1, k2], width, height.
// Also its heading, pitch and roll, and the horizontal field of view it covers.
export function camera(d) {
  if (d._cam) return d._cam;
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
  const cam = { toCam, focal, k1, k2, fisheye, limit, sx: big / (d.width || big), sy: big / (d.height || big), heading, pitch, roll, hfov };
  Object.defineProperty(d, '_cam', { value: cam, enumerable: false, writable: true, configurable: true }); // kept out of JSON (mirroring)
  return cam;
}

// How far off-axis (tan for perspective, angle for fisheye) a ray still lands inside the
// photo: where the lens reaches the corner, a little beyond, but never past the point
// where the polynomial stops growing (it bends back there and the photo would reappear
// as thin rings across the view).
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

// Shader functions. The including shader declares:
//   uniform float uFeather;  // soft edge width, 0..0.5 of the photo
//   uniform vec4 uLook;      // brightness, contrast, saturation (1 = as is), hue (degrees)
//   uniform vec4 uTint;      // tint colour, amount
//   uniform vec2 uAgeRule;   // fainter (0/1), sepia (0/1)
export const FLAT_GLSL = `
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

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 hueRotate(vec3 c, float deg) {
  float a = radians(deg);
  vec3 k = vec3(0.57735);
  return c * cos(a) + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - cos(a));
}
// The flat photos' own look (the editor's colour destinations and units), then sepia by age.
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
`;
