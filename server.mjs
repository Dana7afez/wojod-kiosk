// WOJOD kiosk server: serves the page, and keeps the image-generation key on this side only.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { PROVIDERS, buildPrompt, STYLES } from "./transform.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

// ---- .env (never served) ----
try {
  for (const line of fs.readFileSync(path.join(root, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const port = +process.env.PORT || 8787;
// Hosted mode (a public address): pages are served to anyone, but the paid/personal APIs need the access code.
const PUBLIC = process.env.PUBLIC === "1" || !!process.env.RENDER;
const ACCESS_CODE = process.env.ACCESS_CODE || "";
const ORIGINS = (process.env.ALLOW_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_PER_HOUR = +process.env.MAX_PER_HOUR || 60;
const host = process.env.HOST || (PUBLIC ? "0.0.0.0" : "127.0.0.1");
const shareBase = (process.env.SHARE_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
const shareTtlMs = (+process.env.SHARE_TTL_MIN || 10) * 60000;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4", ".webm": "video/webm", ".task": "application/octet-stream", ".tflite": "application/octet-stream", ".wasm": "application/wasm", ".woff2": "font/woff2" };
const PRIVATE = new Set(["server.mjs", "transform.mjs", "start.bat", "README.md", "render.yaml", "package.json"]);

const configured = () => Object.entries(PROVIDERS).filter(([, p]) => process.env[p.keyEnv]).map(([id, p]) => ({ id, label: p.label, models: p.models, model: process.env[p.modelEnv] || p.models[0] }));
const isLocal = (req) => !PUBLIC && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
const hasCode = (req) => { const k = String(req.headers["x-wojod-key"] || ""); return !!ACCESS_CODE && k.length === ACCESS_CODE.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ACCESS_CODE)); };
const allowed = (req) => isLocal(req) || (PUBLIC && hasCode(req));
const diag = { started: new Date().toISOString(), refused: 0, attempts: 0, last: null };
const recent = []; // start times of recent transformations, for the hourly cap
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
const readBody = (req, limit = 24e6) => new Promise((ok, bad) => {
  const chunks = []; let n = 0;
  req.on("data", (c) => { n += c.length; if (n > limit) { bad(new Error("too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => { try { ok(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { bad(e); } });
  req.on("error", bad);
});
const fromDataUrl = (s) => { const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/s.exec(s || ""); return m ? { mime: m[1], b64: m[2] } : null; };

// ---- temporary shares: memory only, random link, expire, never listed ----
const shares = new Map();
setInterval(() => { const t = Date.now(); for (const [k, v] of shares) if (v.exp < t) shares.delete(k); }, 30000).unref();

let busy = false;

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const rel = decodeURIComponent(url.pathname);
  if (req.headers.origin && ORIGINS.includes(req.headers.origin)) { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); res.setHeader("Access-Control-Allow-Headers", "content-type, x-wojod-key"); res.setHeader("Vary", "Origin"); }
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  try {
    if (rel === "/api/status") {
      const logo = ["logo.svg", "logo.png", "logo.webp"].find((f) => fs.existsSync(path.join(root, "assets", f)));
      const c = configured(), def = c.find((p) => p.id === process.env.TRANSFORM_PROVIDER) || c[0];
      return json(res, 200, { transform: { configured: !!def, provider: def?.id || null, model: def?.model || null, providers: c.map(({ id, label, models, model }) => ({ id, label, models, model })), styles: Object.keys(STYLES) }, share: { available: !!shareBase, ttlMin: shareTtlMs / 60000 }, hosted: PUBLIC, authorized: allowed(req), diag, logo: logo ? "assets/" + logo : null });
    }
    if (rel === "/api/transform" && req.method === "POST") {
      if (!allowed(req)) { diag.refused++; console.log("transform refused: no valid access code"); }
      if (!allowed(req)) return json(res, 401, { code: "no_access", error: "This screen is not authorised: open the page once with ?key=ACCESS_CODE." });
      const body = await readBody(req), img = fromDataUrl(body.image);
      if (!img) return json(res, 400, { error: "bad image" });
      const c = configured(), prov = c.find((p) => p.id === body.provider) || c.find((p) => p.id === process.env.TRANSFORM_PROVIDER) || c[0];
      if (!prov) return json(res, 503, { code: "not_configured", error: "No image-generation API key is configured on the server (.env)." });
      if (busy) return json(res, 429, { code: "busy", error: "A transformation is already running." });
      while (recent.length && recent[0] < Date.now() - 3600000) recent.shift();
      if (recent.length >= MAX_PER_HOUR) return json(res, 429, { code: "hourly_cap", error: "Hourly limit reached (MAX_PER_HOUR)." });
      recent.push(Date.now());
      const P = PROVIDERS[prov.id], model = P.models.includes(body.model) ? body.model : prov.model;
      busy = true; const t0 = Date.now(); diag.attempts++;
      try {
        const out = await P.run({ key: process.env[P.keyEnv], model, prompt: buildPrompt(body.style, +body.people || 1), mime: img.mime, b64: img.b64, signal: AbortSignal.timeout((+process.env.TRANSFORM_TIMEOUT_S || 120) * 1000) });
        console.log(`transform ${prov.id}/${out.model || model}: ${Date.now() - t0} ms`); diag.last = { at: new Date().toISOString(), ok: true, ms: Date.now() - t0, model: out.model || model, via: out.via || null, bytesIn: img.b64.length };
        return json(res, 200, { image: `data:${out.mime};base64,${out.b64}`, ms: Date.now() - t0, provider: prov.id, model: out.model || model });
      } catch (e) {
        console.log(`transform ${prov.id}/${model} failed after ${Date.now() - t0} ms: ${e.message}`); diag.last = { at: new Date().toISOString(), ok: false, ms: Date.now() - t0, model, code: e.code || null, error: String(e.message).slice(0, 900), bytesIn: img.b64.length };
        return json(res, 502, { code: e.code || "provider_error", error: String(e.message).slice(0, 400), ms: Date.now() - t0 });
      } finally { busy = false; }
    }
    if (rel === "/api/share" && req.method === "POST") {
      if (!allowed(req)) return json(res, 401, { code: "no_access", error: "not authorised" });
      if (!shareBase) return json(res, 503, { code: "share_off", error: "SHARE_BASE_URL is not set." });
      const img = fromDataUrl((await readBody(req)).image);
      if (!img) return json(res, 400, { error: "bad image" });
      if (shares.size >= 40) shares.delete(shares.keys().next().value);
      const token = crypto.randomBytes(18).toString("base64url");
      shares.set(token, { mime: img.mime, buf: Buffer.from(img.b64, "base64"), exp: Date.now() + shareTtlMs });
      return json(res, 200, { url: `${shareBase}/s/${token}`, ttlMin: shareTtlMs / 60000 });
    }
    const sm = /^\/s\/([A-Za-z0-9_-]{20,40})(\.img)?$/.exec(rel);
    if (sm) {
      const s = shares.get(sm[1]);
      const h = { "Cache-Control": "no-store, private", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };
      if (!s || s.exp < Date.now()) { res.writeHead(404, { ...h, "Content-Type": "text/html; charset=utf-8" }); return res.end('<meta charset="utf-8"><body style="background:#000;color:#9fdcf5;font:18px sans-serif;text-align:center;padding:20vh 8vw" dir="rtl">انتهت صلاحية هذا الرابط.</body>'); }
      if (sm[2]) { res.writeHead(200, { ...h, "Content-Type": s.mime, "Content-Disposition": 'inline; filename="wojod-digital-presence.jpg"' }); return res.end(s.buf); }
      res.writeHead(200, { ...h, "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>وجودك الرقمي</title><body style="margin:0;background:#000;color:#fff;font:16px 'Segoe UI',Tahoma,sans-serif;text-align:center"><img src="/s/${sm[1]}.img" style="width:100%;max-width:560px;display:block;margin:0 auto" alt=""><p style="margin:18px">هذا وجودك الثاني.</p><a href="/s/${sm[1]}.img" download="wojod-digital-presence.jpg" style="display:inline-block;margin:0 0 28px;padding:12px 26px;border:1px solid #35d6e6;border-radius:999px;color:#35d6e6;text-decoration:none">حفظ الصورة</a><p style="color:#7d8f96;font-size:13px;margin:0 20px 30px">الرابط مؤقت ويُحذف تلقائياً بعد ${Math.round(shareTtlMs / 60000)} دقائق.</p></body></html>`);
    }
    if (rel.startsWith("/api/")) return json(res, 404, { error: "not found" });

    // ---- static files ----
    if (!PUBLIC && !isLocal(req)) return res.writeHead(403).end();
    const file = path.join(root, rel === "/" ? "index.html" : rel);
    const parts = path.relative(root, file).split(path.sep);
    if (!file.startsWith(root) || parts.some((p) => p.startsWith(".")) || PRIVATE.has(parts[0])) return res.writeHead(403).end();
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end("not found");
      res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(data);
    });
  } catch (e) { json(res, 500, { error: String(e.message).slice(0, 200) }); }
}).listen(port, host, () => {
  const c = configured();
  console.log(`WOJOD kiosk: http://localhost:${port}` + (PUBLIC ? `  (hosted mode, access code ${ACCESS_CODE ? "set" : "MISSING - the APIs will refuse every request"})` : ""));
  console.log(c.length ? `AI transformation: ${c.map((p) => `${p.id} (${p.model})`).join(", ")}` : "AI transformation: NOT configured - add a key to .env (see .env.example)");
  console.log(shareBase ? `QR sharing: ${shareBase}/s/<token>, links expire after ${shareTtlMs / 60000} min` : "QR sharing: off (SHARE_BASE_URL not set)");
});
