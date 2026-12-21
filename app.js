// WOJOD kiosk — presence -> open palm -> countdown -> still photo -> AI transformation -> before/after -> full screen -> reset.
// Everything before the capture runs locally in the browser. Only the one intentionally captured still is sent,
// to this machine's own server, which forwards it to the configured image-generation service.
import { FilesetResolver, ImageSegmenter, GestureRecognizer } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";

const VERSION = "k5";
const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const SEG_MODEL = "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite";
const GESTURE_MODEL = "https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/latest/gesture_recognizer.task";
const MATTING_LIB = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3";
const MATTING_MODEL = "Xenova/modnet"; // Apache-2.0 portrait matting, used for the clean cut-out of the still

// ---------------- settings: defaults <- saved (developer panel) <- URL ----------------
const DEFAULTS = {
  cameraId: "", camW: 1920, camH: 1080, mirror: true, rot: 0,
  palmScore: 0.6, holdMs: 1000, countdownS: 5, capMax: 1536,
  provider: "", model: "", style: "particles",
  compareS: 5, fullS: 20, waitS: 120, touch: false, share: false, debug: false,
};
const Q = new URLSearchParams(location.search);
const SAVED = JSON.parse(localStorage.getItem("wojod.kiosk") || "{}");
const S = { ...DEFAULTS, ...SAVED };
for (const k of Object.keys(DEFAULTS)) if (Q.has(k)) S[k] = typeof DEFAULTS[k] === "boolean" ? Q.get(k) !== "0" : typeof DEFAULTS[k] === "number" ? +Q.get(k) : Q.get(k);
if (Q.has("debug")) S.debug = Q.get("debug") !== "0";
const API = (Q.get("api") || localStorage.getItem("wojod.api") || "").replace(/\/?$/, "/").replace(/^\/$/, ""); // "" = same place the page came from
// hosted server: the screen is authorised once with ?key=ACCESS_CODE; the code is then kept on this device and removed from the address bar
if (Q.has("key")) { localStorage.setItem("wojod.key", Q.get("key")); Q.delete("key"); history.replaceState(null, "", location.pathname + (Q.size ? "?" + Q : "")); }
if (Q.has("api")) localStorage.setItem("wojod.api", Q.get("api"));
const KEY = localStorage.getItem("wojod.key") || "";
const TEST_SRC = Q.get("src"); // a picture instead of the camera, for testing without one
document.body.classList.toggle("debug", S.debug);
if (!("touch" in SAVED) && !Q.has("touch") && matchMedia("(pointer: coarse)").matches) S.touch = true;
document.body.classList.toggle("touch", S.touch);

const $ = (id) => document.getElementById(id);
const frame = $("frame"), video = $("cam"), hud = $("hud");
const fx = $("fx"), fxc = fx.getContext("2d"), preview = $("preview"), pvc = preview.getContext("2d");
const still = $("still"), stc = still.getContext("2d"), dust = $("dust"), dsc = dust.getContext("2d");
const show = (el, on) => el.classList.toggle("on", !!on);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// ---------------- server status (is a transformation service connected? logo file? sharing?) ----------------
let status = { transform: { configured: false, providers: [], styles: [] }, share: { available: false }, logo: null };
// says up front, before anyone poses, why this device cannot make a transformation (instead of failing after the photo)
function showGate() {
  const g = $("gate"); let msg = "", ask = false;
  if (!status.reached) msg = "هذا الرابط للعرض فقط، التحويل ما يشتغل منه. افتح: <a href='https://wojod-kiosk.onrender.com/'>wojod-kiosk.onrender.com</a>";
  else if (status.hosted && !status.authorized) { msg = KEY ? "رمز الدخول غير صحيح. أدخله مرة ثانية:" : "هذا الجهاز غير مفعّل. أدخل رمز الدخول مرة وحدة:"; ask = true; }
  else if (!status.transform.configured) msg = "الخادم ما عليه مفتاح خدمة التحويل.";
  g.style.display = msg ? "flex" : "none"; $("gateMsg").innerHTML = msg; $("gateForm").style.display = ask ? "flex" : "none";
}
async function loadStatus() {
  try { status = await (await fetch(API + "api/status", { cache: "no-store", headers: { "x-wojod-key": KEY } })).json(); status.reached = true; } catch {}
  showGate();
  if (status.logo) { $("logo").src = status.logo; $("logo").style.display = "block"; }
}

// ---------------- camera / source ----------------
let source = null, camError = "";
const srcW = () => (source ? source.videoWidth || source.naturalWidth || 0 : 0);
const srcH = () => (source ? source.videoHeight || source.naturalHeight || 0 : 0);
async function startSource() {
  if (TEST_SRC) {
    const img = new Image(); img.src = TEST_SRC; await img.decode(); source = img; return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: S.cameraId ? { exact: S.cameraId } : undefined, facingMode: S.cameraId ? undefined : "user", width: { ideal: S.camW }, height: { ideal: S.camH }, frameRate: { ideal: 30 } } });
    video.srcObject = stream; await video.play(); source = video; camError = "";
    stream.getVideoTracks()[0].addEventListener("ended", () => { source = null; camError = "camera stopped"; setTimeout(startSource, 3000); });
  } catch (e) { camError = e.name + ": " + e.message; source = null; setTimeout(startSource, 5000); }
}
// draws the source so that it fills w x h (cover), with the mounting rotation and the mirror applied
function drawSource(ctx, w, h) {
  const sw = srcW(), sh = srcH(); if (!sw) return false;
  const r = S.rot & 3, ow = r & 1 ? sh : sw, oh = r & 1 ? sw : sh, sc = Math.max(w / ow, h / oh);
  ctx.save(); ctx.translate(w / 2, h / 2); if (S.mirror) ctx.scale(-1, 1); ctx.rotate((r * Math.PI) / 2); ctx.scale(sc, sc);
  ctx.drawImage(source, -sw / 2, -sh / 2); ctx.restore(); return true;
}
function sizeCanvases() {
  const r = frame.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2);
  let w = Math.round(r.width * d), h = Math.round(r.height * d);
  if (h > 1920) { w = Math.round((w * 1920) / h); h = 1920; }
  for (const c of [fx, preview, still, dust]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
}
addEventListener("resize", sizeCanvases);

// ---------------- local vision: presence (segmenter) + open palm (gesture recogniser) ----------------
let seg = null, gest = null, visionError = "";
const segCv = Object.assign(document.createElement("canvas"), { width: 144, height: 256 }), segCx = segCv.getContext("2d");
const gesCv = Object.assign(document.createElement("canvas"), { width: 360, height: 640 }), gesCx = gesCv.getContext("2d", { willReadFrequently: false });
async function startVision() {
  try {
    const files = await FilesetResolver.forVisionTasks(WASM);
    const make = async (Cls, opts) => { try { return await Cls.createFromOptions(files, { ...opts, baseOptions: { ...opts.baseOptions, delegate: "GPU" } }); } catch { return await Cls.createFromOptions(files, { ...opts, baseOptions: { ...opts.baseOptions, delegate: "CPU" } }); } };
    seg = await make(ImageSegmenter, { baseOptions: { modelAssetPath: SEG_MODEL }, runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false });
    gest = await make(GestureRecognizer, { baseOptions: { modelAssetPath: GESTURE_MODEL }, runningMode: "VIDEO", numHands: 4, minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5 });
  } catch (e) { visionError = String(e.message || e); }
}
const P = { cover: 0, x: 0.5, people: false, since: 0, goneSince: 0 }; // presence
function sensePresence(now) {
  if (!seg || !drawSource(segCx, segCv.width, segCv.height)) return;
  seg.segmentForVideo(segCv, now, (res) => {
    const bg = res.confidenceMasks[0].getAsFloat32Array(); let sum = 0, sx = 0; const w = res.confidenceMasks[0].width;
    for (let i = 0; i < bg.length; i += 2) { const p = 1 - bg[i]; if (p > 0.5) { sum++; sx += i % w; } }
    P.cover = (sum * 2) / bg.length; if (sum) P.x = P.x * 0.7 + (sx / sum / w) * 0.3;
    const here = P.cover > 0.04;
    if (here) { if (!P.people) P.since = now; P.goneSince = 0; } else if (!P.goneSince) P.goneSince = now;
    P.people = here;
  });
}
const G = { name: "", score: 0, heldSince: 0, lastSeen: 0, progress: 0, x: 0.5, y: 0.5, hands: 0 }; // gesture
let fakePalmUntil = 0; // test hook
function sensePalm(now) {
  let palm = now < fakePalmUntil; G.hands = 0; G.name = palm ? "Open_Palm (test)" : ""; G.score = palm ? 1 : 0;
  if (gest && !palm && drawSource(gesCx, gesCv.width, gesCv.height)) {
    const res = gest.recognizeForVideo(gesCv, now); G.hands = res.landmarks.length;
    res.gestures.forEach((g, i) => {
      const top = g[0]; if (!top) return;
      if (top.score > G.score) { G.name = top.categoryName; G.score = top.score; }
      if (top.categoryName === "Open_Palm" && top.score >= S.palmScore) { palm = true; const lm = res.landmarks[i]; G.x = (lm[0].x + lm[9].x) / 2; G.y = (lm[0].y + lm[9].y) / 2; }
    });
  }
  if (palm) { if (!G.heldSince) G.heldSince = now; G.lastSeen = now; }
  else if (now - G.lastSeen > 220) G.heldSince = 0; // a short dropout does not restart the hold
  G.progress = G.heldSince ? clamp((now - G.heldSince) / S.holdMs, 0, 1) : 0;
  return G.progress >= 1;
}
const resetPalm = () => { G.heldSince = 0; G.progress = 0; G.lastSeen = 0; fakePalmUntil = 0; };

// ---------------- still photo: sharpest of a short burst, then a clean cut-out ----------------
function captureSize() {
  const r = S.rot & 1, ow = r ? srcH() : srcW(), oh = r ? srcW() : srcH();
  let h = Math.min(oh, (ow * 16) / 9), w = (h * 9) / 16; const k = Math.min(1, S.capMax / h);
  return [Math.round(w * k), Math.round(h * k)];
}
function sharpness(cv) { // variance of the Laplacian on a small grey copy
  const w = 160, h = Math.round((160 * cv.height) / cv.width), t = Object.assign(document.createElement("canvas"), { width: w, height: h }), c = t.getContext("2d", { willReadFrequently: true });
  c.drawImage(cv, 0, 0, w, h); const d = c.getImageData(0, 0, w, h).data, g = new Float32Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x, l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]; s += l; s2 += l * l; n++; }
  return s2 / n - (s / n) ** 2;
}
async function captureBurst() {
  const [w, h] = captureSize(); let best = null, bestS = -1; const scores = [];
  for (let i = 0; i < 5; i++) {
    const cv = Object.assign(document.createElement("canvas"), { width: w, height: h });
    drawSource(cv.getContext("2d"), w, h); const s = sharpness(cv); scores.push(Math.round(s));
    if (s > bestS) { bestS = s; best = cv; }
    if (i < 4) await sleep(70);
  }
  return { photo: best, scores };
}
let matting = null, mattingState = "loading";
async function loadMatting() {
  if (!navigator.gpu) { mattingState = "skipped (no WebGPU on this device; using the fast mask)"; return; }
  try {
    const T = await import(MATTING_LIB); T.env.allowLocalModels = false;
    const processor = await T.AutoProcessor.from_pretrained(MATTING_MODEL);
    let model; try { model = await T.AutoModel.from_pretrained(MATTING_MODEL, { device: "webgpu", dtype: "fp32" }); mattingState = "webgpu"; } catch { model = await T.AutoModel.from_pretrained(MATTING_MODEL, { dtype: "fp32" }); mattingState = "wasm"; }
    matting = { T, processor, model };
    try { // warm up, so the first visitor does not wait for shader compilation
      const c = Object.assign(document.createElement("canvas"), { width: 288, height: 512 }); c.getContext("2d").fillRect(0, 0, 288, 512);
      const { pixel_values } = await processor(T.RawImage.fromCanvas(c)); await model({ input: pixel_values });
    } catch {}
  } catch (e) { mattingState = "unavailable: " + String(e.message || e).slice(0, 80); }
}
// returns { cut: canvas (person on pure black), alpha: Uint8 w*h, how }
async function cutOut(photo) {
  const w = photo.width, h = photo.height, ctx = photo.getContext("2d", { willReadFrequently: true });
  let alpha = null, how = "";
  if (matting) {
    try {
      const { T, processor, model } = matting, image = T.RawImage.fromCanvas(photo);
      const { pixel_values } = await processor(image), { output } = await model({ input: pixel_values });
      const mask = await T.RawImage.fromTensor(output[0].mul(255).to("uint8")).resize(w, h);
      alpha = mask.data; how = "modnet/" + mattingState;
    } catch (e) { how = "modnet failed: " + String(e.message || e).slice(0, 60) + "; "; }
  }
  if (!alpha && seg) { // fallback: the presence model on the full-size still (softer edges)
    alpha = new Uint8ClampedArray(w * h);
    seg.segmentForVideo(photo, performance.now(), (res) => {
      const m = res.confidenceMasks[0], bg = m.getAsFloat32Array();
      if (m.width === w && m.height === h) for (let i = 0; i < alpha.length; i++) alpha[i] = 255 * (1 - bg[i]);
      else for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) alpha[y * w + x] = 255 * (1 - bg[Math.min(m.height - 1, ((y * m.height) / h) | 0) * m.width + Math.min(m.width - 1, ((x * m.width) / w) | 0)]);
    });
    how += "mediapipe";
  }
  const cut = Object.assign(document.createElement("canvas"), { width: w, height: h }), cc = cut.getContext("2d");
  const img = ctx.getImageData(0, 0, w, h), d = img.data;
  if (alpha) for (let i = 0; i < w * h; i++) { let a = alpha[i] / 255; a = clamp((a - 0.12) / 0.76, 0, 1); a = a * a * (3 - 2 * a); alpha[i] = a * 255; d[i * 4] *= a; d[i * 4 + 1] *= a; d[i * 4 + 2] *= a; d[i * 4 + 3] = 255; }
  cc.putImageData(img, 0, 0);
  return { cut, alpha, how: how || "none" };
}

// ---------------- visuals ----------------
// idle: a quiet ribbon of digital particles that leans toward whoever comes near
const RIB = Array.from({ length: 1100 }, (_, i) => ({ u: Math.random(), v: Math.random(), s: Math.random(), k: i % 7 }));
let energy = 0, focus = 0.5;
function drawIdle(t, alphaAll) {
  const w = fx.width, h = fx.height; fxc.clearRect(0, 0, w, h); if (alphaAll <= 0.01) return;
  energy += ((P.people ? clamp(P.cover * 4, 0.25, 1) : 0) - energy) * 0.04; focus += (P.x - focus) * 0.05;
  for (const p of RIB) {
    const u = (p.u + t * 0.008 * (0.4 + p.s)) % 1, x = u * w;
    const near = Math.exp(-(((u - focus) * 3.2) ** 2)) * energy;
    const y = h * (0.6 + 0.07 * Math.sin(u * 6.3 + t * 0.35) + 0.035 * Math.sin(u * 15 - t * 0.5) + (p.v - 0.5) * (0.05 + 0.16 * u * u + 0.2 * near) - 0.09 * near);
    const a = (0.12 + 0.6 * p.s * (0.35 + 0.65 * Math.sin(u * Math.PI))) * (0.75 + 0.6 * near) * alphaAll, r = (0.6 + 1.3 * p.s) * (w / 720);
    fxc.fillStyle = p.k === 0 ? `rgba(125,240,247,${a})` : p.k < 3 ? `rgba(59,110,216,${a * 0.8})` : `rgba(53,214,230,${a * 0.75})`;
    fxc.fillRect(x, y, r, r);
  }
}
// transformation: the captured photo breaks into luminous particles and keeps moving until the real result arrives
let grains = null;
function makeGrains(cut, alpha) {
  const gw = 108, gh = 192, t = Object.assign(document.createElement("canvas"), { width: gw, height: gh }), c = t.getContext("2d", { willReadFrequently: true });
  c.drawImage(cut, 0, 0, gw, gh); const d = c.getImageData(0, 0, gw, gh).data; grains = [];
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const i = (y * gw + x) * 4, l = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255;
    const a = alpha ? alpha[Math.min(cut.height - 1, ((y + 0.5) * cut.height / gh) | 0) * cut.width + Math.min(cut.width - 1, ((x + 0.5) * cut.width / gw) | 0)] / 255 : l > 0.04 ? 1 : 0;
    if (a > 0.5) grains.push({ x: (x + 0.5) / gw, y: (y + 0.5) / gh, l, s: Math.random(), ph: Math.random() * 6.283 });
  }
}
function drawDust(t, settle) { // t: seconds since the animation began; settle 0..1 pulls every grain home
  const w = dust.width, h = dust.height; dsc.clearRect(0, 0, w, h); if (!grains) return;
  const band = 0.5 + 0.62 * Math.sin(t * 0.9), sz = Math.max(1.4, w / 300), open = clamp(t / 1.4, 0, 1) * (1 - settle);
  dsc.globalCompositeOperation = "lighter";
  for (const g of grains) {
    const wave = Math.exp(-(((g.y - band) * 5.5) ** 2)), amp = open * (0.006 + 0.05 * wave * (0.3 + g.s));
    const x = (g.x + amp * Math.sin(g.ph + t * (0.8 + g.s) + g.y * 9)) * w, y = (g.y + amp * 0.7 * Math.cos(g.ph * 1.7 + t * (0.6 + g.s)) - open * 0.012 * wave) * h;
    const b = 0.25 + 0.75 * g.l + 0.5 * wave;
    dsc.fillStyle = `rgba(${(40 + 120 * g.l * wave) | 0},${(150 + 90 * g.l) | 0},${(215 + 40 * g.l) | 0},${clamp(b * (0.55 + 0.45 * g.s), 0, 1)})`;
    dsc.fillRect(x, y, sz * (0.7 + 0.8 * g.s), sz * (0.7 + 0.8 * g.s));
  }
  dsc.globalCompositeOperation = "source-over";
}
function drawPalmMark() { // a ring on the raised hand that fills while it is held
  if (!G.progress) return; const w = preview.width, h = preview.height, r = w * 0.075;
  pvc.lineWidth = Math.max(2, w / 260); pvc.strokeStyle = "rgba(255,255,255,.35)"; pvc.beginPath(); pvc.arc(G.x * w, G.y * h, r, 0, 6.283); pvc.stroke();
  pvc.strokeStyle = "#35d6e6"; pvc.shadowColor = "#35d6e6"; pvc.shadowBlur = w / 60; pvc.beginPath(); pvc.arc(G.x * w, G.y * h, r, -1.571, -1.571 + 6.283 * G.progress); pvc.stroke(); pvc.shadowBlur = 0;
}

// ---------------- the journey ----------------
let state = "boot", stateAt = 0, session = 0, timers = [], shot = null, result = null, lastInfo = {};
const later = (ms, fn) => { const s = session, id = setTimeout(() => s === session && fn(), ms); timers.push(id); return id; };
const SCREENS = { idle: ["sIdle", "preview", "shade"], ask: ["sAsk", "preview", "shade"], count: ["sCount", "preview", "shade"], forming: ["sForm", "dust"], compare: ["sYours", "reveal"], full: ["sFull", "reveal"], sorry: ["sSorry"] };
const ALL = [...new Set(Object.values(SCREENS).flat())];
function go(next) {
  state = next; stateAt = performance.now();
  for (const id of ALL) show($(id), SCREENS[next]?.includes(id));
  $("foot").style.opacity = next === "idle" || next === "full" ? 1 : 0;
  if (next !== "forming") show(still, false);
}
function toIdle() {
  session++; timers.forEach(clearTimeout); timers = [];
  // nothing of the previous visitor is kept
  shot = null; result = null; grains = null; $("imgBefore").removeAttribute("src"); $("imgAfter").removeAttribute("src");
  stc.clearRect(0, 0, still.width, still.height); dsc.clearRect(0, 0, dust.width, dust.height); show(still, false);
  $("reveal").classList.remove("full"); $("qr").style.display = "none"; $("qr").innerHTML = ""; $("shareTxt").textContent = "";
  resetPalm(); P.since = performance.now() + 1500; // short pause before the next visitor is picked up
  go("idle");
}
function toAsk() { resetPalm(); $("palm").classList.remove("ok"); go("ask"); }
function toCount() {
  session++; const s = session; $("palm").classList.add("ok"); go("count");
  const total = Math.max(1, Math.round(S.countdownS)); let n = total;
  const tick = () => {
    if (s !== session) return;
    if (n === 0) return capture();
    const el = $("countNum"); el.textContent = n; el.classList.remove("tick"); void el.offsetWidth; el.classList.add("tick");
    $("countRing").style.strokeDashoffset = 289 * (1 - n / total); n--; later(1000, tick);
  };
  tick();
}
async function capture() {
  const s = session; state = "capture";
  const flash = $("flash"); flash.style.transition = "none"; show(flash, true); void flash.offsetWidth; flash.style.transition = ""; show(flash, false);
  const t0 = performance.now(), { photo, scores } = await captureBurst(); if (s !== session) return;
  stc.drawImage(photo, 0, 0, still.width, still.height); show(still, true); go("forming"); show(still, true);
  const { cut, alpha, how } = await cutOut(photo); if (s !== session) return;
  stc.drawImage(cut, 0, 0, still.width, still.height);
  const before = cut.toDataURL("image/jpeg", 0.92); shot = { before, w: cut.width, h: cut.height };
  lastInfo = { capture: `${cut.width}x${cut.height}`, sharp: scores.join(","), cutout: how, cutMs: Math.round(performance.now() - t0) };
  makeGrains(cut, alpha); formAt = performance.now(); settleAt = 0; later(900, () => show(still, false));
  transform(before, s);
}
let formAt = 0, settleAt = 0;
async function transform(before, s) {
  const t0 = performance.now(); let out = null, why = "";
  try {
    if (S.debug && window.__wojodTestResult) { // layout test only: a picture supplied by the tester stands in for the service
      await sleep(window.__wojodTestResult.delay || 0); const b = await (await fetch(window.__wojodTestResult.url)).blob();
      out = { image: await new Promise((ok) => { const f = new FileReader(); f.onload = () => ok(f.result); f.readAsDataURL(b); }), provider: "TEST", model: "not-a-real-result" }; throw 0;
    }
    const r = await fetch(API + "api/transform", { method: "POST", headers: { "Content-Type": "application/json", "x-wojod-key": KEY }, signal: AbortSignal.timeout(S.waitS * 1000), body: JSON.stringify({ image: before, style: S.style, provider: S.provider, model: S.model }) });
    const j = await r.json(); if (r.ok && j.image) out = j; else why = `${j.code || r.status}: ${j.error || ""}`;
  } catch (e) { if (e !== 0) why = e.name === "TimeoutError" ? "timeout" : "network: " + e.message; }
  lastInfo.transformMs = Math.round(performance.now() - t0); lastInfo.transform = out ? `${out.provider}/${out.model}` : why;
  if (s !== session) return;
  if (!out) { $("sorryWhy").textContent = S.debug ? why : /no_access/.test(why) ? "هذا الجهاز غير مفعّل برمز الدخول." : /^network/.test(why) ? "ما فيه اتصال بالخادم." : /busy|hourly_cap/.test(why) ? "الخدمة مشغولة الحين." : ""; if (/no_access/.test(why)) { status.authorized = false; showGate(); } go("sorry"); return void later(6000, toIdle); }
  const a = $("imgAfter"), b = $("imgBefore"); a.src = out.image; b.src = before;
  try { await Promise.all([a.decode(), b.decode()]); } catch {}
  if (s !== session) return;
  result = out.image;
  const wait = Math.max(0, 1500 - (performance.now() - formAt)); // never cut the opening of the animation short
  later(wait, () => { settleAt = performance.now(); later(600, toCompare); });
}
function toCompare() { $("reveal").classList.remove("full"); go("compare"); later(S.compareS * 1000, toFull); }
function toFull() {
  if (state === "full") return; timers.forEach(clearTimeout); timers = [];
  $("reveal").classList.add("full"); resetPalm(); go("full");
  if (S.share && status.share.available) $("shareTxt").innerHTML = `خذ وجودك الرقمي معك.<small>${S.touch ? "المس هنا أو ارفع كفّك" : "ارفع كفّك"} ليظهر لك رمز مؤقت لصورتك.</small>`;
  later(S.fullS * 1000, toIdle);
}
let sharing = false;
async function shareNow() {
  if (sharing || !result || !(S.share && status.share.available) || $("qr").style.display === "block") return; sharing = true; const s = session;
  try {
    const j = await (await fetch(API + "api/share", { method: "POST", headers: { "Content-Type": "application/json", "x-wojod-key": KEY }, body: JSON.stringify({ image: result }) })).json();
    if (s === session && j.url && window.qrcode) {
      const q = window.qrcode(0, "M"); q.addData(j.url); q.make(); $("qr").innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); $("qr").style.display = "block";
      $("shareTxt").innerHTML = `صوّر الرمز بجوالك.<small>الرابط مؤقت ويُحذف بعد ${j.ttlMin} دقائق.</small>`;
      timers.forEach(clearTimeout); timers = []; later(Math.max(S.fullS, 25) * 1000, toIdle);
    }
  } catch {} finally { sharing = false; }
}

// ---------------- main loop ----------------
let lastSeg = 0, lastGes = 0, frames = 0, fps = 0, fpsAt = 0;
function loop(now) {
  requestAnimationFrame(loop); frames++; if (now - fpsAt > 1000) { fps = frames; frames = 0; fpsAt = now; }
  const t = now / 1000, live = state === "idle" || state === "ask" || state === "count";
  if (now - lastSeg > (live ? 300 : 200) && ["idle", "ask", "count"].includes(state)) { lastSeg = now; sensePresence(now); }
  drawIdle(t, state === "sorry" || (state === "idle" && !source) ? 1 : 0);
  if (live) { pvc.fillStyle = "#000"; pvc.fillRect(0, 0, preview.width, preview.height); drawSource(pvc, preview.width, preview.height); }

  if (state === "idle") {
    if (P.people && source && now - P.since > 900) toAsk();
  } else if (state === "ask") {
    if (now - lastGes > 60) { lastGes = now; if (sensePalm(now)) toCount(); }
    $("palmProg").style.strokeDashoffset = 289 * (1 - G.progress); drawPalmMark();
    if (state === "ask" && !P.people && P.goneSince && now - P.goneSince > 2500) toIdle();
  } else if (state === "count") {
    if (!P.people && P.goneSince && now - P.goneSince > 1500) toIdle(); // everyone left: no photo
  } else if (state === "forming") {
    drawDust((now - formAt) / 1000, settleAt ? clamp((now - settleAt) / 550, 0, 1) : 0);
  } else if (state === "full" && S.share && status.share.available && now - stateAt > 1500) {
    if (now - lastGes > 80) { lastGes = now; if (sensePalm(now)) { resetPalm(); shareNow(); } }
  }
  if (S.debug) hud.textContent =
    `${VERSION}  state ${state}  ${fps} fps  source ${srcW()}x${srcH()}${TEST_SRC ? " (test picture)" : ""}\n` +
    `presence ${P.people ? "yes" : "no"} cover ${(P.cover * 100).toFixed(0)}%  hands ${G.hands}  gesture ${G.name || "-"} ${G.score.toFixed(2)}  hold ${(G.progress * 100).toFixed(0)}%\n` +
    `cut-out model ${mattingState}  AI ${status.transform.configured ? status.transform.provider + "/" + (S.model || status.transform.model) : "NOT CONFIGURED"}  share ${status.share.available ? "on" : "off"}${status.hosted ? "  screen " + (status.authorized ? "authorised" : "NOT AUTHORISED (?key=)") : ""}\n` +
    (camError ? `camera: ${camError}\n` : "") + (visionError ? `vision: ${visionError}\n` : "") +
    Object.entries(lastInfo).map(([k, v]) => `${k}: ${v}`).join("\n");
}

// ---------------- touch (optional) and developer panel (Ctrl+Shift+D) ----------------
$("btnCapture").onclick = () => state === "ask" && toCount();
$("btnExpand").onclick = () => state === "compare" && toFull();
$("btnRetake").onclick = () => { if (state === "full") { toIdle(); P.since = 0; } };
$("btnEnd").onclick = () => state === "full" && toIdle();
$("share").style.pointerEvents = "auto"; $("share").onclick = () => S.touch && state === "full" && shareNow();

async function buildDev() {
  let cams = []; try { cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput"); } catch {}
  const opt = (v, label, cur) => `<option value="${v}"${String(v) === String(cur) ? " selected" : ""}>${label}</option>`;
  const num = (k, label, step, min, max) => `<label>${label}<input type="number" data-k="${k}" value="${S[k]}" step="${step}" min="${min}" max="${max}"></label>`;
  const chk = (k, label) => `<label>${label}<input type="checkbox" data-k="${k}"${S[k] ? " checked" : ""}></label>`;
  const provs = status.transform.providers || [];
  $("dev").innerHTML = `<h2>WOJOD — developer settings</h2><p>Hidden from visitors. <code>Ctrl+Shift+D</code> opens and closes this panel. Saved on this device.</p>
  <h3>Camera</h3>
  <label>Camera<select data-k="cameraId">${opt("", "Default", S.cameraId)}${cams.map((c, i) => opt(c.deviceId, c.label || "Camera " + (i + 1), S.cameraId)).join("")}</select></label>
  <label>Resolution<select data-k="res">${[[1280, 720], [1920, 1080], [2560, 1440], [3840, 2160]].map(([w, h]) => opt(`${w}x${h}`, `${w} × ${h}`, `${S.camW}x${S.camH}`)).join("")}</select></label>
  <label>Mounting rotation<select data-k="rot">${[0, 1, 2, 3].map((r) => opt(r, r * 90 + "°", S.rot)).join("")}</select></label>
  ${chk("mirror", "Mirror (like a mirror)")}
  <h3>Palm gesture</h3>
  ${num("palmScore", "Sensitivity (lower = easier)", 0.05, 0.3, 0.95)}${num("holdMs", "Hold to confirm (ms)", 100, 300, 3000)}
  <h3>Capture</h3>
  ${num("countdownS", "Countdown (s)", 1, 1, 10)}
  <label>Capture quality (long side)<select data-k="capMax">${[1024, 1280, 1536, 2048].map((v) => opt(v, v + " px", S.capMax)).join("")}</select></label>
  <h3>AI transformation</h3>
  <p>${provs.length ? "Keys found on the server for: " + provs.map((p) => p.id).join(", ") : "<b style='color:#f0b8b8'>No API key on the server.</b> Copy <code>.env.example</code> to <code>.env</code>, add a key, restart."}</p>
  <label>Service<select data-k="provider">${opt("", "Server default", S.provider)}${provs.map((p) => opt(p.id, p.label, S.provider)).join("")}</select></label>
  <label>Model<select data-k="model">${opt("", "Server default", S.model)}${provs.flatMap((p) => p.models.map((m) => opt(m, `${p.id}: ${m}`, S.model))).join("")}</select></label>
  <label>Style<select data-k="style">${(status.transform.styles?.length ? status.transform.styles : ["particles"]).map((v) => opt(v, v, S.style)).join("")}</select></label>
  ${num("waitS", "Give up after (s)", 5, 20, 300)}
  <h3>Reveal</h3>
  ${num("compareS", "Before / after (s)", 1, 2, 30)}${num("fullS", "Full screen (s)", 1, 5, 120)}
  <h3>Mode</h3>
  ${chk("touch", "Touchscreen controls")}
  <label>QR sharing ${status.share.available ? "" : "(server: off)"}<input type="checkbox" data-k="share"${S.share ? " checked" : ""}${status.share.available ? "" : " disabled"}></label>
  ${chk("debug", "Debug overlay")}
  <div class="row"><button id="devSave">Save and reload</button><button class="sec" id="devReset">Reset</button><button class="sec" id="devClose">Close</button></div>`;
  $("devClose").onclick = () => document.body.classList.remove("dev");
  $("devReset").onclick = () => { localStorage.removeItem("wojod.kiosk"); location.reload(); };
  $("devSave").onclick = () => {
    const out = { ...S };
    $("dev").querySelectorAll("[data-k]").forEach((el) => {
      const k = el.dataset.k;
      if (k === "res") { [out.camW, out.camH] = el.value.split("x").map(Number); }
      else out[k] = el.type === "checkbox" ? el.checked : typeof DEFAULTS[k] === "number" ? +el.value : el.value;
    });
    localStorage.setItem("wojod.kiosk", JSON.stringify(out)); location.href = location.pathname;
  };
}
addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.shiftKey && e.code === "KeyD") { e.preventDefault(); if (document.body.classList.toggle("dev")) buildDev(); }
  else if (e.key === "F11" || (e.key === "f" && !document.body.classList.contains("dev"))) { if (e.key === "f") document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); }
});

// test hooks (no camera needed): __wojod.palm() holds a fake palm, __wojod.info() reads the state
window.__wojod = { S, palm: (ms = 1600) => { fakePalmUntil = performance.now() + ms; }, info: () => ({ state, P: { ...P }, G: { ...G }, status, mattingState, camError, visionError, lastInfo, hasResult: !!result }), go: { toIdle, toAsk, toCount } };

// ---------------- start ----------------
sizeCanvases(); go("idle"); requestAnimationFrame(loop);
$("gateForm").addEventListener("submit", (e) => { e.preventDefault(); const v = $("gateKey").value.trim(); if (v) { localStorage.setItem("wojod.key", v); location.reload(); } });
await loadStatus();
await Promise.all([startSource(), startVision()]);
loadMatting();
setInterval(loadStatus, 60000);
if (S.debug) { // reload when the files change, while developing only
  let sig = null; setInterval(async () => { try { const t = (await (await fetch("app.js", { cache: "no-store" })).text()).length + (await (await fetch("index.html", { cache: "no-store" })).text()).length; if (sig !== null && t !== sig && state === "idle") location.reload(); sig = t; } catch {} }, 3000);
}
