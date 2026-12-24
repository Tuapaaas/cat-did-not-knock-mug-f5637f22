// The Cat Clearly Did Not Knock Over That Mug
// A wordless visual gag, drawn from scratch: a tiny software rasterizer
// (supersampled shapes, alpha blending) plus a hand-rolled PNG encoder.
// Zero dependencies, no assets, no network. Writes one 1024x1024 PNG.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const OUT = process.env.ENTRY_OUT || process.argv[2] || "/output/entry.png";
const W = 1024;
const SS = 2; // supersample factor: render at 2048, box-downsample to 1024
const RW = W * SS;
const buf = new Uint8Array(RW * RW * 4);

// ---------- colour helpers ----------
function C(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, a === undefined ? 255 : a];
}
function mix(c1, c2, t) {
  return [
    c1[0] + (c2[0] - c1[0]) * t,
    c1[1] + (c2[1] - c1[1]) * t,
    c1[2] + (c2[2] - c1[2]) * t,
    c1[3] + (c2[3] - c1[3]) * t,
  ];
}
function blend(x, y, c) {
  if (x < 0 || y < 0 || x >= RW || y >= RW) return;
  const i = (y * RW + x) * 4;
  const a = c[3] / 255;
  if (a >= 1) {
    buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2]; buf[i + 3] = 255;
  } else if (a > 0) {
    buf[i] = c[0] * a + buf[i] * (1 - a);
    buf[i + 1] = c[1] * a + buf[i + 1] * (1 - a);
    buf[i + 2] = c[2] * a + buf[i + 2] * (1 - a);
    buf[i + 3] = 255;
  }
}

// ---------- shape primitives (coords in 1024 space) ----------
function scan(x0, y0, x1, y1, test, colorFn) {
  const ix0 = Math.max(0, Math.floor(x0 * SS));
  const iy0 = Math.max(0, Math.floor(y0 * SS));
  const ix1 = Math.min(RW - 1, Math.ceil(x1 * SS));
  const iy1 = Math.min(RW - 1, Math.ceil(y1 * SS));
  for (let y = iy0; y <= iy1; y++) {
    const py = (y + 0.5) / SS;
    for (let x = ix0; x <= ix1; x++) {
      const px = (x + 0.5) / SS;
      if (test(px, py)) blend(x, y, typeof colorFn === "function" ? colorFn(px, py) : colorFn);
    }
  }
}
function rect(x, y, w, h, c) {
  scan(x, y, x + w, y + h, (px, py) => px >= x && px < x + w && py >= y && py < y + h, c);
}
function ellipse(cx, cy, rx, ry, c, rot) {
  const r = rot || 0;
  const cos = Math.cos(-r), sin = Math.sin(-r);
  const ext = Math.max(rx, ry) + 2;
  scan(cx - ext, cy - ext, cx + ext, cy + ext, (px, py) => {
    const dx = px - cx, dy = py - cy;
    const lx = dx * cos - dy * sin, ly = dx * sin + dy * cos;
    return (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry) <= 1;
  }, c);
}
function ring(cx, cy, rx, ry, thick, c, a0, a1, rot) {
  const r = rot || 0;
  const cos = Math.cos(-r), sin = Math.sin(-r);
  const ext = Math.max(rx, ry) + thick + 2;
  scan(cx - ext, cy - ext, cx + ext, cy + ext, (px, py) => {
    const dx = px - cx, dy = py - cy;
    const lx = dx * cos - dy * sin, ly = dx * sin + dy * cos;
    const q = Math.sqrt((lx * lx) / (rx * rx) + (ly * ly) / (ry * ry));
    if (Math.abs(q - 1) * Math.min(rx, ry) > thick / 2) return false;
    if (a0 !== undefined) {
      let ang = Math.atan2(ly / ry, lx / rx);
      if (ang < a0) ang += Math.PI * 2;
      if (ang > a1) return false;
    }
    return true;
  }, c);
}
function poly(points, c) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of points) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  scan(x0, y0, x1, y1, (px, py) => {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const xi = points[i][0], yi = points[i][1];
      const xj = points[j][0], yj = points[j][1];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }, c);
}
function capsule(x1, y1, x2, y2, w, c) {
  const r = w / 2;
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  scan(Math.min(x1, x2) - r, Math.min(y1, y2) - r, Math.max(x1, x2) + r, Math.max(y1, y2) + r,
    (px, py) => {
      let t = ((px - x1) * dx + (py - y1) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const ex = x1 + dx * t - px, ey = y1 + dy * t - py;
      return ex * ex + ey * ey <= r * r;
    }, c);
}
function curve(points, w, c) {
  // Catmull-Rom spline through points, stroked with capsules.
  const pts = [points[0], ...points, points[points.length - 1]];
  let prev = null;
  for (let s = 0; s < pts.length - 3; s++) {
    const p0 = pts[s], p1 = pts[s + 1], p2 = pts[s + 2], p3 = pts[s + 3];
    const steps = 24;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, t2 = t * t, t3 = t2 * t;
      const x = 0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
        (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y = 0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      if (prev) capsule(prev[0], prev[1], x, y, w, c);
      prev = [x, y];
    }
  }
}
function blob(cx, cy, r, wobbles, c, squash) {
  // Organic closed blob (puddles, fluff) from polar wobble radii.
  const pts = [];
  const n = 72;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    let rr = r;
    for (const [freq, amp, phase] of wobbles) rr += Math.sin(a * freq + phase) * amp;
    pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr * (squash || 1)]);
  }
  poly(pts, c);
}
function softShadow(cx, cy, rx, ry, alpha) {
  for (let i = 6; i >= 1; i--) {
    ellipse(cx, cy, rx * (0.55 + i * 0.09), ry * (0.55 + i * 0.09),
      C("#3a1f10", Math.round(alpha / i)));
  }
}
function sparkle(cx, cy, r, c) {
  poly([[cx, cy - r], [cx + r * 0.22, cy - r * 0.22], [cx + r, cy],
    [cx + r * 0.22, cy + r * 0.22], [cx, cy + r], [cx - r * 0.22, cy + r * 0.22],
    [cx - r, cy], [cx - r * 0.22, cy - r * 0.22]], c);
}

// ---------- palette ----------
const wallTop = C("#f7e3c3"), wallBot = C("#eec493");
const counterTop = C("#a9744f"), counterBot = C("#7c4f30");
const fur = C("#e8933c"), furDark = C("#c46a1e"), furLight = C("#f6b25e");
const cream = C("#fdf0dc"), pink = C("#f2a0a8"), nosePink = C("#e56b7c");
const ink = C("#33231a");
const teal = C("#17808a"), tealDark = C("#0e5c66"), tealLight = C("#3ba7b2");
const coffee = C("#4a2a16"), coffeeLight = C("#7a4a26");

// ---------- backdrop: warm kitchen ----------
rect(0, 0, 1024, 1024, (px, py) => mix(wallTop, wallBot, Math.min(1, py / 720)));
// faint subway tiles on the wall
for (let row = 0; row < 7; row++) {
  const y = 60 + row * 92;
  rect(0, y, 1024, 3, C("#d9a96f", 70));
  for (let col = 0; col < 6; col++) {
    const x = col * 190 + (row % 2) * 95 - 40;
    rect(x, y, 3, 92, C("#d9a96f", 55));
  }
}
// window with morning light, upper right
(function window_() {
  const x = 712, y = 56, w = 256, h = 320;
  rect(x - 14, y - 14, w + 28, h + 28, C("#8a5a36"));
  rect(x, y, w, h, (px, py) => mix(C("#cfeef2"), C("#fdf3cf"), (py - y) / h));
  ellipse(x + 190, y + 78, 42, 42, C("#ffe9a3"));
  ellipse(x + 190, y + 78, 60, 60, C("#ffe9a3", 60));
  blob(x + 70, y + 250, 62, [[3, 10, 1]], C("#9fc98e"), 0.55);
  blob(x + 185, y + 272, 72, [[3, 12, 4]], C("#86b874"), 0.5);
  rect(x + w / 2 - 6, y, 12, h, C("#8a5a36"));
  rect(x, y + h / 2 - 6, w, 12, C("#8a5a36"));
  rect(x - 26, y + h + 14, w + 52, 16, C("#9c683f"));
  // little plant on the sill
  poly([[x + 28, y + h + 14], [x + 78, y + h + 14], [x + 70, y + h - 34], [x + 36, y + h - 34]], C("#c25e3a"));
  for (const [dx, dy, r] of [[-16, -58, 0.6], [0, -74, 0], [18, -56, -0.6], [-6, -44, 0.3], [10, -42, -0.3]]) {
    ellipse(x + 53 + dx, y + h - 34 + dy + 30, 13, 30, C("#4e8f4a"), r);
  }
})();
// hanging lamp glow, upper left
capsule(150, 0, 150, 96, 7, C("#6b4a2f"));
poly([[92, 158], [208, 158], [176, 92], [124, 92]], C("#b8542f"));
ellipse(150, 160, 58, 13, C("#8f3d20"));
ellipse(150, 166, 30, 12, C("#ffd98a"));
for (let i = 5; i >= 1; i--) ellipse(150, 210, 60 + i * 46, 40 + i * 34, C("#ffdf9e", 13));
// shelf with jars, upper left-mid
rect(56, 330, 300, 16, C("#8a5a36"));
rect(80, 346, 14, 34, C("#75502f")); rect(312, 346, 14, 34, C("#75502f"));
for (const [jx, jw, jh, jc] of [[86, 56, 84, "#d97742"], [160, 46, 64, "#7fae8e"], [222, 62, 96, "#e3b34e"]]) {
  rect(jx, 330 - jh, jw, jh, C(jc));
  rect(jx - 4, 330 - jh - 14, jw + 8, 16, C("#6b4a2f"));
  rect(jx + 8, 330 - jh + 12, 10, jh - 26, C("#ffffff", 70));
}
// countertop
rect(0, 700, 1024, 324, (px, py) => mix(counterTop, counterBot, (py - 700) / 324));
rect(0, 700, 1024, 10, C("#c48d5c"));
for (let i = 0; i < 5; i++) {
  const y = 768 + i * 56;
  curve([[0, y], [260, y + 7], [540, y - 5], [800, y + 6], [1024, y]], 3, C("#6e452a", 110));
}
// warm pool of light on the counter
for (let i = 5; i >= 1; i--) ellipse(470, 830, 180 + i * 70, 60 + i * 26, C("#ffdf9e", 10));

// ---------- the crime scene: spill first (under everything) ----------
softShadow(760, 852, 210, 44, 90);
blob(742, 862, 168, [[3, 34, 0.6], [5, 20, 2.4], [8, 9, 5]], coffee, 0.42);
blob(742, 856, 150, [[3, 30, 0.6], [5, 17, 2.4]], coffeeLight, 0.4);
blob(700, 846, 84, [[4, 14, 1.2]], C("#8f5a30"), 0.36);
// glossy highlights on the puddle
ellipse(660, 838, 58, 13, C("#ffffff", 90), -0.12);
ellipse(812, 884, 40, 9, C("#ffffff", 60), 0.1);
ellipse(756, 852, 20, 6, C("#ffffff", 110), -0.2);
// splash droplets
for (const [dx, dy, r] of [[566, 818, 13], [596, 862, 9], [548, 872, 7], [918, 806, 11],
  [946, 856, 8], [884, 918, 12], [636, 928, 9], [782, 946, 7], [520, 806, 6]]) {
  ellipse(dx, dy, r, r * 0.62, coffee);
  ellipse(dx - r * 0.3, dy - r * 0.25, r * 0.35, r * 0.2, C("#ffffff", 110));
}
// coffee paw-prints trailing from the puddle straight to the cat
function pawPrint(cx, cy, s, rot, c) {
  ellipse(cx, cy, 15 * s, 12 * s, c, rot);
  for (const [ox, oy] of [[-17, -13], [-6, -19], [6, -19], [17, -13]]) {
    const cos = Math.cos(rot), sin = Math.sin(rot);
    ellipse(cx + (ox * cos - oy * sin) * s, cy + (ox * sin + oy * cos) * s,
      6.5 * s, 8.5 * s, c, rot);
  }
}
// (the trail itself is drawn later, in front of the tail, so it reads)

// ---------- the knocked-over mug (on its side, mouth toward viewer-left) ----------
(function mug() {
  const cx = 770, cy = 762; // centre of mug body
  // handle, sticking up-back
  ring(cx + 96, cy - 58, 52, 62, 21, tealDark, Math.PI * 0.75, Math.PI * 2.15, 0.5);
  ring(cx + 96, cy - 58, 52, 62, 13, teal, Math.PI * 0.75, Math.PI * 2.15, 0.5);
  // body: a lying cylinder, base at right, open mouth at left
  poly([[cx - 88, cy - 74], [cx + 92, cy - 92], [cx + 104, cy + 66], [cx - 76, cy + 82]], teal);
  poly([[cx - 88, cy - 74], [cx + 92, cy - 92], [cx + 96, cy - 40], [cx - 84, cy - 22]], tealLight);
  poly([[cx - 80, cy + 44], [cx + 100, cy + 28], [cx + 104, cy + 66], [cx - 76, cy + 82]], tealDark);
  // white stripe + a little heart that makes the loss sadder
  poly([[cx + 6, cy - 84], [cx + 34, cy - 86], [cx + 40, cy + 74], [cx + 12, cy + 76]], C("#fdf6e9"));
  ellipse(cx - 44, cy - 14, 13, 13, C("#fdf6e9"));
  ellipse(cx - 20, cy - 14, 13, 13, C("#fdf6e9"));
  poly([[cx - 56, cy - 8], [cx - 8, cy - 8], [cx - 32, cy + 30]], C("#fdf6e9"));
  // base rim (right end)
  ellipse(cx + 98, cy - 13, 20, 79, tealDark, 0.06);
  ellipse(cx + 98, cy - 13, 12, 66, teal, 0.06);
  // open mouth (left end): rim, dark coffee inside, last drip escaping
  ellipse(cx - 82, cy + 4, 30, 80, C("#fdf6e9"), 0.05);
  ellipse(cx - 82, cy + 4, 22, 69, coffee, 0.05);
  ellipse(cx - 86, cy - 26, 10, 30, coffeeLight, 0.1);
  ellipse(cx - 82, cy + 66, 13, 20, coffee);
  curve([[cx - 82, cy + 78], [cx - 88, cy + 98], [cx - 80, cy + 112]], 9, coffee);
  // steam curls rising from the spill / mouth
  for (const [sx, ph] of [[cx - 96, 0], [cx - 40, 2], [cx + 30, 4]]) {
    curve([[sx, cy - 96], [sx - 16, cy - 140], [sx + 14, cy - 182], [sx - 8, cy - 226]],
      11, C("#ffffff", 120));
    curve([[sx, cy - 96], [sx - 16, cy - 140], [sx + 14, cy - 182], [sx - 8, cy - 226]],
      5, C("#ffffff", 150));
  }
})();
// scattered sugar cubes + spoon
for (const [sx, sy, r] of [[618, 742, 0.3], [660, 928, -0.2], [930, 800, 0.5]]) {
  poly([[sx - 17, sy - 6], [sx + 4, sy - 19], [sx + 19, sy - 4], [sx - 2, sy + 10]], C("#fffaf0"));
  poly([[sx - 17, sy - 6], [sx - 2, sy + 10], [sx - 2, sy + 24], [sx - 17, sy + 9]], C("#e8dcc4"));
  poly([[sx - 2, sy + 10], [sx + 19, sy - 4], [sx + 19, sy + 11], [sx - 2, sy + 24]], C("#f4ead2"));
}
curve([[880, 930], [928, 902], [962, 884]], 13, C("#c9ccd4"));
ellipse(874, 934, 30, 19, C("#dfe3ea"), 0.5);
ellipse(874, 934, 20, 12, C("#b9bec9"), 0.5);
ellipse(866, 928, 9, 5, C("#ffffff", 160), 0.5);

// ---------- THE CAT (clearly innocent) ----------
const catX = 392;
softShadow(catX + 10, 902, 252, 46, 110);
// tail curled primly around the front, tip pointing at the evidence
curve([[catX - 196, 806], [catX - 238, 880], [catX - 120, 928], [catX + 60, 934],
  [catX + 196, 908], [catX + 238, 856]], 62, furDark);
curve([[catX - 196, 800], [catX - 232, 872], [catX - 118, 918], [catX + 60, 924],
  [catX + 192, 900], [catX + 230, 852]], 50, fur);
for (const t of [0.18, 0.42, 0.66, 0.88]) {
  const x = catX - 220 + t * 440;
  const y = 884 + Math.sin(t * Math.PI) * 34 - t * 26;
  capsule(x, y - 22, x + 10, y + 22, 17, furDark);
}
ellipse(catX + 238, 852, 30, 24, cream, -0.5); // cream tail tip
// tail top edge so it reads against the haunches
curve([[catX - 214, 852], [catX - 140, 902], [catX + 40, 912], [catX + 188, 886],
  [catX + 234, 838]], 6, C("#a35414", 170));
// haunches + plump sitting body
ellipse(catX - 168, 806, 104, 118, fur, 0.25);
ellipse(catX + 168, 806, 104, 118, fur, -0.25);
ellipse(catX, 716, 206, 224, fur);
ellipse(catX, 700, 206, 224, C("#ffffff", 0)); // no-op keep shape order clear
// side shading + belly
ellipse(catX - 150, 730, 74, 170, C("#c46a1e", 165), 0.18);
ellipse(catX + 152, 730, 72, 168, C("#c46a1e", 165), -0.18);
ellipse(catX, 748, 128, 178, cream);
blob(catX, 590, 92, [[7, 13, 0.4]], cream, 0.72); // chest fluff
// body stripes
for (const [sx, sy, r] of [[-176, 640, 0.7], [-188, 706, 0.9], [178, 640, -0.7], [190, 706, -0.9]]) {
  capsule(catX + sx, sy, catX + sx * 0.82, sy + 34, 17, furDark);
}
// front legs: primly together, one paw faintly coffee-stained
for (const side of [-1, 1]) {
  const lx = catX + side * 56;
  capsule(lx, 742, lx, 884, 64, fur);
  capsule(lx - 20, 760, lx - 20, 876, 14, furDark);
  ellipse(lx, 896, 46, 27, cream);
  for (const toe of [-20, 0, 20]) capsule(lx + toe, 884, lx + toe, 904, 5, C("#d8b98f"));
}
ellipse(catX + 56, 900, 34, 19, C("#6b3d1e", 120)); // the stained paw
ellipse(catX + 42, 890, 12, 8, C("#4a2a16", 130));
// raised left paw: "who, me?"
capsule(catX - 168, 668, catX - 252, 556, 58, fur);
capsule(catX - 252, 556, catX - 262, 500, 52, fur);
ellipse(catX - 264, 478, 40, 46, cream, -0.15);
for (const [ox, oy] of [[-24, -34], [0, -44], [24, -34]]) {
  ellipse(catX - 264 + ox, 478 + oy, 11, 15, pink);
}
ellipse(catX - 264, 492, 17, 13, pink); // main pad
capsule(catX - 196, 640, catX - 238, 572, 15, furDark); // arm stripe

// head
const headY = 392;
// ears, tipped slightly back/out in wounded innocence
for (const side of [-1, 1]) {
  const ex = catX + side * 128;
  poly([[ex - side * 66, headY - 96], [ex + side * 58, headY - 196], [ex + side * 88, headY - 52]], fur);
  poly([[ex - side * 34, headY - 104], [ex + side * 48, headY - 168], [ex + side * 64, headY - 72]], pink);
  capsule(ex + side * 58, headY - 196, ex + side * 78, headY - 224, 9, furDark); // ear tuft
}
ellipse(catX, headY, 188, 168, fur);
ellipse(catX - 128, headY + 66, 66, 84, furLight, 0.3); // cheek light
ellipse(catX + 128, headY + 66, 66, 84, furLight, -0.3);
// forehead + cheek stripes
for (const [ox, len] of [[-56, 52], [0, 62], [56, 52]]) {
  capsule(catX + ox, headY - 158, catX + ox * 0.9, headY - 158 + len, 17, furDark);
}
for (const side of [-1, 1]) {
  capsule(catX + side * 176, headY + 6, catX + side * 128, headY + 22, 15, furDark);
  capsule(catX + side * 172, headY + 52, catX + side * 130, headY + 60, 14, furDark);
}
// muzzle
ellipse(catX, headY + 92, 96, 66, cream);
ellipse(catX - 52, headY + 84, 48, 40, cream);
ellipse(catX + 52, headY + 84, 48, 40, cream);
// huge glossy eyes, looking pointedly AWAY from the mug (up-left)
for (const side of [-1, 1]) {
  const ex = catX + side * 74, ey = headY - 16;
  ellipse(ex, ey, 47, 56, C("#ffffff"));
  ellipse(ex - 17, ey - 20, 30, 38, C("#2e6b46")); // iris, shoved up-left
  ellipse(ex - 19, ey - 22, 17, 25, ink); // pupil
  ellipse(ex - 27, ey - 36, 10, 13, C("#ffffff")); // big highlight
  ellipse(ex - 8, ey - 8, 5, 6, C("#ffffff", 220));
  ring(ex, ey, 47, 56, 6, C("#8a4d16"), Math.PI * 1.02, Math.PI * 1.98); // upper lid line
}
// raised brows: the picture of wounded innocence
curve([[catX - 126, headY - 96], [catX - 78, headY - 118], [catX - 30, headY - 104]], 11, furDark);
curve([[catX + 30, headY - 104], [catX + 78, headY - 118], [catX + 126, headY - 96]], 11, furDark);
// nose + tiny mouth, slightly aghast
poly([[catX - 21, headY + 62], [catX + 21, headY + 62], [catX, headY + 86]], nosePink);
capsule(catX, headY + 86, catX, headY + 100, 6, C("#b04a58"));
ellipse(catX, headY + 114, 13, 15, C("#7c2d38")); // small "o"
ellipse(catX, headY + 120, 8, 7, pink);
// whiskers
for (const side of [-1, 1]) {
  for (const [dy, droop] of [[64, -16], [86, 2], [108, 20]]) {
    curve([[catX + side * 58, headY + dy], [catX + side * 150, headY + dy + droop * 0.4],
      [catX + side * 238, headY + dy + droop]], 5, C("#ffffff", 215));
  }
}
// blush of pure innocence
ellipse(catX - 140, headY + 74, 30, 17, C("#f49a8a", 110), 0.2);
ellipse(catX + 140, headY + 74, 30, 17, C("#f49a8a", 110), -0.2);
// a faint, slightly crooked halo — protesting too much
ring(catX + 6, headY - 238, 92, 26, 15, C("#ffd94d", 90), 0, Math.PI * 2, -0.07);
ring(catX + 6, headY - 238, 92, 26, 8, C("#ffe98a", 190), 0, Math.PI * 2, -0.07);
sparkle(catX - 212, headY - 168, 26, C("#fff3b0", 230));
sparkle(catX + 224, headY - 128, 19, C("#fff3b0", 200));
sparkle(catX - 252, headY - 40, 15, C("#ffffff", 180));

// THE evidence: coffee paw-prints trailing from the puddle to the cat,
// drawn in front of everything so nobody can miss them. Case closed.
pawPrint(596, 946, 1.0, 0.45, C("#3d2210", 235));
pawPrint(522, 972, 0.95, 0.85, C("#3d2210", 215));
pawPrint(462, 938, 0.9, 0.3, C("#3d2210", 195));
pawPrint(512, 902, 0.8, 0.7, C("#3d2210", 150));

// gentle vignette to focus the scene
scan(0, 0, 1024, 1024, () => true, (px, py) => {
  const dx = (px - 512) / 720, dy = (py - 512) / 720;
  const d = Math.max(0, dx * dx + dy * dy - 0.55);
  return C("#4a2410", Math.min(70, Math.round(d * 95)));
});

// ---------- downsample 2048 -> 1024 ----------
const out = new Uint8Array(W * W * 4);
for (let y = 0; y < W; y++) {
  for (let x = 0; x < W; x++) {
    const oi = (y * W + x) * 4;
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      for (let dy = 0; dy < SS; dy++)
        for (let dx = 0; dx < SS; dx++)
          sum += buf[((y * SS + dy) * RW + (x * SS + dx)) * 4 + ch];
      out[oi + ch] = Math.round(sum / (SS * SS));
    }
  }
}

// ---------- PNG encoder ----------
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(W, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const raw = Buffer.alloc(W * (W * 4 + 1));
for (let y = 0; y < W; y++) {
  raw[y * (W * 4 + 1)] = 0; // filter: none
  Buffer.from(out.buffer, y * W * 4, W * 4).copy(raw, y * (W * 4 + 1) + 1);
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, png);
console.log("wrote " + OUT + " (" + png.length + " bytes, " + W + "x" + W + ")");
