// Image-to-image providers. Each takes the captured still (person on black) and returns the digital portrait.
// Keys are read by server.mjs from the environment; nothing here is ever sent to the browser.

const BASE = `Transform this photograph into a "digital human" portrait of the SAME person{S}.
Rebuild {THEM} entirely out of luminous digital matter instead of flesh and fabric: {LOOK}
Identity must be preserved exactly: the same facial structure and proportions, eyes, eyebrows, nose, lips and expression, the same age and body shape, the same hair and hairline, beard or moustache, glasses and accessories, and the same clothing with its real shape and folds, including any head covering such as a ghutra, shemagh with agal, or hijab, and garments such as a thobe or abaya. Do not beautify, slim, age, de-age or change anyone. Eyes, eyebrows, nose and lips must be clearly defined and attractive, never blank or hollow.
Keep exactly the same pose, the same framing, the same position and scale inside the frame, and the same number of people ({N}). Do not add or remove anyone.
Colour: only cyan, aqua and electric blue light with subtle deep indigo in the shadows. No skin tones and no photographic texture may remain anywhere. Give the figure real depth and volume through the density and brightness of the light.
Background: pure solid black (#000000) and nothing else. No text, letters, logos, watermark, interface elements, frames, floor, platform or extra objects. Toward the bottom edge the figure dissolves softly into fine drifting particles.
Mood: elegant, premium, sophisticated. Not a cartoon, not an avatar, not a robot or cyborg, not a colour filter over the photo, not a plain silhouette.`;

export const STYLES = {
  particles: "dense, carefully structured particles of light that follow the real three-dimensional surface of the face, hair, hands and clothing; a very fine glowing mesh of thin lines tracing the facial planes and the folds of the fabric; brighter contour lines along the edges; a soft halo of loose particles around the silhouette.",
  mesh: "a fine, precise glowing wireframe mesh that wraps the real three-dimensional surface of the face, hair, hands and clothing like a high-resolution 3D scan, with small bright nodes where the lines meet and a light dusting of particles between them; brighter contour lines along the edges.",
  lines: "thousands of thin flowing lines of light that follow the contours of the face, hair, hands and clothing like a topographic drawing, denser where the form turns, with fine particles scattered along them and a soft glow at the edges.",
};

export function buildPrompt(style, people = 1) {
  const many = people > 1;
  return BASE.replace("{S}", many ? " people" : "").replace("{THEM}", many ? "every person" : "the person").replace("{N}", many ? `${people} people` : "one person").replace("{LOOK}", STYLES[style] || STYLES.particles);
}

const fail = (message, code) => Object.assign(new Error(message), { code });
async function asJson(r, name) {
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok) throw fail(`${name} HTTP ${r.status}: ${(j?.error?.message || j?.detail || text).toString().slice(0, 300)}`, r.status === 429 ? "rate_limited" : r.status === 401 || r.status === 403 ? "auth" : "provider_error");
  return j;
}

// Request shapes follow the providers' documentation as read on 2026-12-21. They have NOT been exercised with a
// real key from this project yet: confirm each with one live call (the server logs the provider's error text).
const findImage = (o, depth = 0) => { // first base64 image anywhere in a response
  if (!o || typeof o !== "object" || depth > 8) return null;
  if (typeof o.data === "string" && o.data.length > 1000 && (o.type === "image" || o.mime_type || o.mimeType)) return { mime: o.mime_type || o.mimeType || "image/jpeg", b64: o.data };
  for (const v of Array.isArray(o) ? o : Object.values(o)) { const r = findImage(v, depth + 1); if (r) return r; }
  return null;
};

export const PROVIDERS = {
  gemini: {
    label: "Google Gemini image (Nano Banana)", keyEnv: "GEMINI_API_KEY", modelEnv: "GEMINI_MODEL",
    models: ["gemini-nano-banana-3", "gemini-3.1-flash-image", "gemini-nano-banana-2.1", "gemini-3-pro-image"],
    async run({ key, model, prompt, mime, b64, signal }) {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST", signal, headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ model, store: false, input: [{ type: "text", text: prompt }, { type: "image", mime_type: mime, data: b64 }], response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: "9:16", image_size: process.env.GEMINI_IMAGE_SIZE || "1K" } }),
      });
      const j = await asJson(r, "Gemini"), img = findImage(j.steps || j);
      if (!img) throw fail("Gemini returned no image (" + JSON.stringify(j).slice(0, 200) + ")", "no_image");
      return img;
    },
  },
  openai: {
    label: "OpenAI GPT Image", keyEnv: "OPENAI_API_KEY", modelEnv: "OPENAI_IMAGE_MODEL",
    models: ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"],
    async run({ key, model, prompt, mime, b64, signal }) {
      const r = await fetch("https://api.openai.com/v1/images/edits", {
        method: "POST", signal, headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt, images: [{ image_url: "data:" + mime + ";base64," + b64 }], size: process.env.OPENAI_IMAGE_SIZE || "1088x1920", quality: process.env.OPENAI_IMAGE_QUALITY || "medium", output_format: "jpeg" }),
      });
      const j = await asJson(r, "OpenAI");
      if (!j.data?.[0]?.b64_json) throw fail("OpenAI returned no image", "no_image");
      return { mime: "image/jpeg", b64: j.data[0].b64_json };
    },
  },
  bfl: {
    // note: BFL's API terms allow training on inputs and outputs; think twice before using it for staff photos
    label: "Black Forest Labs FLUX", keyEnv: "BFL_API_KEY", modelEnv: "BFL_MODEL",
    models: ["flux-3-image", "flux-3-image-klein"],
    async run({ key, model, prompt, b64, signal }) {
      const j = await asJson(await fetch("https://api.bfl.ai/v1/" + model, { method: "POST", signal, headers: { "x-key": key, "Content-Type": "application/json" }, body: JSON.stringify({ prompt, images: [b64], aspect_ratio: "9:16", resolution: process.env.BFL_RESOLUTION || "1.5k", grounding: false, safety_tolerance: 2 }) }), "BFL");
      if (!j.polling_url) throw fail("BFL returned no polling URL", "provider_error");
      for (;;) {
        await new Promise((ok) => setTimeout(ok, 700));
        const s = await asJson(await fetch(j.polling_url, { signal, headers: { "x-key": key } }), "BFL");
        if (s.status === "Ready") {
          const img = await fetch(s.result.sample, { signal });
          if (!img.ok) throw fail("BFL result download failed", "provider_error");
          return { mime: img.headers.get("content-type")?.split(";")[0] || "image/jpeg", b64: Buffer.from(await img.arrayBuffer()).toString("base64") };
        }
        if (!["Pending", "Reasoning", "Generating"].includes(s.status)) throw fail("BFL: " + s.status, /Moderated/.test(s.status || "") ? "moderated" : "provider_error");
      }
    },
  },
};
