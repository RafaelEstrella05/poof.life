import { config as dotenvConfig } from "dotenv";
import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "http";
import fs from "fs";
import path from "path";
import net from "net";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import heicConvert from "heic-convert";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, "..");

// Load .env from web/ first, then fall back to project root
dotenvConfig({ path: path.join(__dirname, ".env") });
dotenvConfig({ path: path.join(ROOT_DIR, ".env") });

const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const VERCEL_TEAM_ID = process.env.VERCEL_TEAM_ID ?? null;
const API_BASE = "https://api.vercel.com";
const POLL_INTERVAL_MS = 2000;
const OLLAMA_BASE = process.env.OLLAMA_BASE ?? "http://localhost:11434";
const CLARIFICATION_MODEL = process.env.CLARIFICATION_MODEL ?? "qwen2.5:latest";
const BUILDER_MODEL = process.env.BUILDER_MODEL ?? "qwen2.5-coder:32b";
const TEST_SITES_DIR = process.env.TEST_SITES_DIR ?? path.join(ROOT_DIR, "test-sites");
const REGISTRY_FILE = path.join(TEST_SITES_DIR, "registry.json");
const PORT = process.env.PORT ?? 4000;

// ── Vercel helpers ─────────────────────────────────────────────────────────────

function vercelFetch(urlPath, options = {}) {
  if (!VERCEL_TOKEN) throw new Error("VERCEL_TOKEN is not set in .env");
  const sep = urlPath.includes("?") ? "&" : "?";
  const url = VERCEL_TEAM_ID ? `${API_BASE}${urlPath}${sep}teamId=${VERCEL_TEAM_ID}` : `${API_BASE}${urlPath}`;
  return fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${VERCEL_TOKEN}`,
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
}

async function listProductionDeployments() {
  const res = await vercelFetch("/v6/deployments?target=production&limit=20");
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));
  return data.deployments ?? [];
}

async function cancelDeployment(id) {
  const res = await vercelFetch(`/v12/deployments/${id}/cancel`, { method: "PATCH" });
  if (!res.ok) {
    const data = await res.json();
    throw new Error(data?.error?.message ?? JSON.stringify(data));
  }
}

async function deleteDeployment(id, url) {
  const query = url ? `?url=${encodeURIComponent(url)}` : "";
  const res = await vercelFetch(`/v13/deployments/${id}${query}`, { method: "DELETE" });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));
  return data;
}

async function createDeployment(name, files) {
  const res = await vercelFetch("/v13/deployments", {
    method: "POST",
    body: JSON.stringify({ name, files, projectSettings: { framework: null }, target: "production" }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));
  return data;
}

async function getDeploymentStatus(id) {
  const res = await vercelFetch(`/v13/deployments/${id}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));
  return data;
}

// ── Registry helpers ───────────────────────────────────────────────────────────

function loadRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) return { sites: [] };
  try { return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8")); }
  catch { return { sites: [] }; }
}

function saveRegistry(registry) {
  fs.mkdirSync(TEST_SITES_DIR, { recursive: true });
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry, null, 2));
}

function isProcessRunning(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
}

async function nextAvailablePort(registry) {
  const used = new Set(registry.sites.map((s) => s.port));
  for (let p = 3001; p <= 3100; p++) {
    if (!used.has(p) && (await isPortAvailable(p))) return p;
  }
  throw new Error("No available ports in range 3001-3100");
}

function startTestServer(sitePath, port) {
  const serverScript = path.join(ROOT_DIR, "test-server.js");
  const child = spawn(process.execPath, [serverScript, "--dir", sitePath, "--port", String(port)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child.pid;
}

function sanitizeName(raw) {
  return raw.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}

// ── Ollama helpers ─────────────────────────────────────────────────────────────

function safeParseJSON(text) {
  let cleaned = text.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  }
  const start = cleaned.search(/[{[]/);
  const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
  if (start !== -1 && end !== -1) cleaned = cleaned.slice(start, end + 1);
  return JSON.parse(cleaned);
}

async function getLargeModel() {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`);
    if (!res.ok) return CLARIFICATION_MODEL;
    const data = await res.json();
    const models = (data.models ?? []).map((m) => m.name);
    if (!models.length) return CLARIFICATION_MODEL;
    const getParams = (name) => { const m = name.match(/(\d+)b/i); return m ? parseInt(m[1], 10) : 0; };
    models.sort((a, b) => getParams(b) - getParams(a));
    return models[0];
  } catch { return CLARIFICATION_MODEL; }
}

async function callOllama(model, systemPrompt, userPrompt, onToken) {
  const body = { model, prompt: userPrompt, stream: true };
  if (systemPrompt) body.system = systemPrompt;

  const res = await fetch(`${OLLAMA_BASE}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Ollama error (${res.status}): ${text}`);
  }

  let full = "";
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.response) { full += obj.response; onToken?.(obj.response); }
        if (obj.done) break;
      } catch { /* partial */ }
    }
  }
  return full;
}

// ── Vision model helpers ───────────────────────────────────────────────────────

const PREFERRED_VISION_MODELS = [
  "llama3.2-vision",
  "llava",
  "bakllava",
  "moondream",
];

async function selectVisionModel() {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`);
    if (!res.ok) return null;
    const data = await res.json();
    const models = (data.models ?? []).map((m) => m.name);
    for (const pref of PREFERRED_VISION_MODELS) {
      const found = models.find(
        (m) => m === pref || m.startsWith(pref + ":") || m.split(":")[0] === pref.split(":")[0]
      );
      if (found) return found;
    }
    return null;
  } catch {
    return null;
  }
}

const VISION_PROMPT = `Analyze this event photo for a professional event/celebration website. Return ONLY valid JSON — no markdown fences, no explanations:
{
  "visual_description": "",
  "subjects": [],
  "moment_type": "candid|posed|detail|landscape|abstract",
  "mood": "",
  "energy_level": "low|medium|high",
  "dominant_colors": [],
  "lighting": "natural|artificial|golden-hour|harsh|soft",
  "recommended_placement": "hero|gallery|sidebar|detail|background|skip",
  "placement_reasoning": "",
  "event_context_clues": "",
  "guest_count_hint": "intimate|small|medium|large|unknown",
  "design_notes": ""
}
Field definitions:
- visual_description: detailed plain-language description of everything visible — people, objects, setting, actions — as if describing to someone who cannot see it
- subjects: array of main subjects or objects visible
- moment_type: one of the listed values
- mood: emotional tone, e.g. "joyful", "intimate", "celebratory", "peaceful", "solemn"
- energy_level: one of the listed values
- dominant_colors: 2-4 specific color descriptions
- lighting: one of the listed values
- recommended_placement: where this image best fits on a webpage
- placement_reasoning: one sentence why
- event_context_clues: observable details that reveal the event type and nature — include any visible decorations, venue type, attire (formal/casual/cultural), food, signage, activities, floral arrangements, or cultural symbols that hint at what kind of event this is (wedding, birthday, graduation, memorial, quinceañera, corporate, etc.)
- guest_count_hint: approximate gathering size inferred from visible people — "intimate" (<10), "small" (10–30), "medium" (30–100), "large" (100+), or "unknown"
- design_notes: freeform notes for a web designer about how to incorporate this photo`;

async function analyzeImageWithVision(model, base64Image) {
  const body = {
    model,
    prompt: VISION_PROMPT,
    images: [base64Image],
    stream: false,
    options: { temperature: 0.1 },
  };
  const res = await fetch(`${OLLAMA_BASE}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Ollama vision error (${res.status}): ${text}`);
  }
  const data = await res.json();
  return data.response;
}

// Convert HEIC/HEIF to JPEG so vision models and browsers can handle them.
// For all other formats the image is returned unchanged.
async function normalizeImage(img) {
  const isHeic =
    img.mimeType === "image/heic" ||
    img.mimeType === "image/heif" ||
    /\.(heic|heif)$/i.test(img.filename);

  if (!isHeic) return img;

  const inputBuffer = Buffer.from(img.data, "base64");
  const jpegBuffer = Buffer.from(
    await heicConvert({ buffer: inputBuffer, format: "JPEG", quality: 0.85 })
  );
  const newFilename = img.filename.replace(/\.(heic|heif)$/i, ".jpg");
  return { ...img, filename: newFilename, data: jpegBuffer.toString("base64"), mimeType: "image/jpeg" };
}

// ── Session (WebSocket state machine) ─────────────────────────────────────────

class Session {
  constructor(ws) {
    this.ws = ws;
    this._resolve = null;
    this.aborted = false;
    this.busy = false;
    ws.on("close", () => {
      this.aborted = true;
      if (this._resolve) { this._resolve(null); this._resolve = null; }
    });
  }

  send(data) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(data));
  }
  log(text)          { this.send({ type: "log", text }); }
  stream(text)       { this.send({ type: "stream", text }); }
  pass(n, label)     { this.send({ type: "pass", n, label }); }
  question(text)     { this.send({ type: "question", text }); }
  status(text)       { this.send({ type: "status", text }); }
  done(payload)      { this.send({ type: "done", ...payload }); this.busy = false; }
  error(msg)         { this.send({ type: "error", message: msg }); this.busy = false; }

  waitForAnswer() {
    return new Promise((resolve) => { this._resolve = resolve; });
  }
  answer(text) {
    if (this._resolve) { this._resolve(text); this._resolve = null; }
  }
}

// ── Generation pipeline ────────────────────────────────────────────────────────

async function runPipeline(session, topic, mode, name, images = []) {
  if (session.aborted) return;
  const largeModel = await getLargeModel();
  const genStart = new Date();
  session.log(`Generation started at ${genStart.toLocaleTimeString()}.`);

  // ── Pre-phase: Analyze uploaded images ──────────────────────────────────────
  let imageAnalyses = [];
  if (images.length > 0) {
    // Normalize HEIC/HEIF → JPEG before anything else touches the images
    const normalized = [];
    for (const img of images) {
      try {
        normalized.push(await normalizeImage(img));
      } catch (err) {
        session.log(`Skipping ${img.filename}: could not convert (${err.message})`);
      }
    }
    images = normalized;

    const visionModel = await selectVisionModel();
    if (!visionModel) {
      session.log(`No vision model found in Ollama — photos will be included in your site without AI analysis. Install llama3.2-vision or llava for image analysis.`);
      imageAnalyses = images.map((img) => ({
        filename: img.filename,
        data: img.data,
        mimeType: img.mimeType,
        analysis: { recommended_placement: "gallery", mood: "celebratory", dominant_colors: [], design_notes: "" },
      }));
      session.send({ type: "image-analysis-done", count: imageAnalyses.length, skipped: true });
    } else {
      session.log(`Vision model: ${visionModel} — analyzing ${images.length} photo${images.length > 1 ? "s" : ""}…`);
      session.send({ type: "image-analysis-start", total: images.length });

      for (let i = 0; i < images.length; i++) {
        if (session.aborted) return;
        const img = images[i];
        session.send({ type: "photo-analyzing", current: i + 1, total: images.length, filename: img.filename });

        let analysis = null;
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const raw = await analyzeImageWithVision(visionModel, img.data);
            try { analysis = safeParseJSON(raw); } catch { /* retry */ }
            if (analysis) break;
          } catch (err) {
            if (attempt === 2) session.log(`Could not analyze ${img.filename}: ${err.message}`);
          }
        }

        const finalAnalysis = analysis ?? {
          visual_description: img.filename,
          recommended_placement: "gallery",
          mood: "celebratory",
          dominant_colors: [],
          design_notes: "",
        };
        imageAnalyses.push({ filename: img.filename, data: img.data, mimeType: img.mimeType, analysis: finalAnalysis });
        session.send({ type: "photo-analyzed", index: i, filename: img.filename, analysis: finalAnalysis });
      }
      session.send({ type: "image-analysis-done", count: imageAnalyses.length, skipped: false });
      session.log(`${imageAnalyses.length} photo${imageAnalyses.length > 1 ? "s" : ""} analyzed — starting generation…`);
    }
  }

  // Build image context strings for prompts (no base64 — descriptions only)
  const imageContextBlock = imageAnalyses.length > 0
    ? `\n\nUploaded photos (${imageAnalyses.length} image${imageAnalyses.length > 1 ? "s" : ""}):\n` +
      imageAnalyses.map((img, i) =>
        `Photo ${i + 1} — "${img.filename}"\n` +
        `  Description: ${img.analysis.visual_description ?? "N/A"}\n` +
        `  Mood: ${img.analysis.mood ?? "N/A"} | Energy: ${img.analysis.energy_level ?? "N/A"} | Guest count: ${img.analysis.guest_count_hint ?? "unknown"}\n` +
        `  Colors: ${(img.analysis.dominant_colors ?? []).join(", ") || "N/A"}\n` +
        `  Lighting: ${img.analysis.lighting ?? "N/A"}\n` +
        `  Event context clues: ${img.analysis.event_context_clues ?? "N/A"}\n` +
        `  Recommended placement: ${img.analysis.recommended_placement ?? "gallery"}\n` +
        `  Design notes: ${img.analysis.design_notes ?? "N/A"}`
      ).join("\n\n")
    : "";

  const imagePlacementBlock = imageAnalyses.length > 0
    ? `\n\nAvailable image assets (reference these EXACTLY as src paths — they are saved in the images/ subfolder):\n` +
      imageAnalyses.map((img) =>
        `images/${img.filename} → placement: ${img.analysis.recommended_placement ?? "gallery"}, mood: ${img.analysis.mood ?? "N/A"}, colors: ${(img.analysis.dominant_colors ?? []).join(", ") || "N/A"}, notes: ${img.analysis.design_notes ?? "N/A"}`
      ).join("\n") +
      `\n\nIMPORTANT: You MUST use all provided images in the HTML layout. Reference them as <img src="images/filename.jpg"> or as CSS background-image: url('images/filename.jpg'). Do NOT embed base64.`
    : "";

  // ── Pass 1 — Round 1 clarification ──────────────────────────────────────────
  session.pass(1, "Generating clarification questions…");
  const r1Raw = await callOllama(
    CLARIFICATION_MODEL,
    `You are a warm, caring event page creator who has just read someone's event description carefully. Ask 4-5 specific, human follow-up questions to build a complete, personal picture of the event. Never ask about anything already mentioned. Cover a mix of: (1) the people being honored or celebrated, (2) the atmosphere or vibe they're going for (formal, casual, intimate, festive), (3) key moments or highlights they want captured, (4) any traditions, rituals, or cultural elements, and (5) special details that make this event unique. Sound like a thoughtful friend, not a generic form. Be warm and genuinely curious.`,
    `The person wants to create an event page for:\n\n"${topic}"\n\nAsk 4-5 warm, specific follow-up questions. Cover who's involved, the atmosphere they want, important moments, traditions, and any details that make this event special.`,
    (t) => session.stream(t)
  );
  if (session.aborted) return;
  session.question(r1Raw.trim());
  const r1Answer = await session.waitForAnswer();
  if (session.aborted || r1Answer === null) return;

  // ── Pass 2 — Round 2 clarification ──────────────────────────────────────────
  session.pass(2, "Checking if deeper details are needed…");
  const r2Raw = await callOllama(
    CLARIFICATION_MODEL,
    `You are a warm event page creator. You have an event description and initial answers. Your job: decide if you need 1-2 deeper questions about personal details, emotional moments, or key people — details that would make the page truly special and personal. If you already have enough information to create something beautiful and meaningful, respond with exactly one word: SKIP\nOtherwise, ask 1-2 deeper questions in a warm, human tone.`,
    `Original event:\n"${topic}"\n\nRound 1 answers:\n${r1Answer}\n\nDo you need deeper details, or do you have enough? (Respond SKIP or ask 1-2 questions)`,
    (t) => session.stream(t)
  );
  if (session.aborted) return;

  let r2Answer = "";
  if (r2Raw.trim().toUpperCase().startsWith("SKIP")) {
    session.log("I have everything I need — building your page now…");
  } else {
    session.question(r2Raw.trim());
    r2Answer = await session.waitForAnswer();
    if (session.aborted || r2Answer === null) return;
  }

  const fullContext = [
    `Original event: "${topic}"`,
    `Round 1 answers: ${r1Answer}`,
    r2Answer ? `Round 2 answers: ${r2Answer}` : "",
    imageContextBlock,
  ].filter(Boolean).join("\n");

  // ── Pass 3 — Event intelligence analysis ────────────────────────────────────
  session.pass(3, "Analyzing event intelligence…");
  const pass1System = `You are an event intelligence analyst. Analyze the event details and output ONLY a valid JSON object — no markdown fences, no explanation, no extra text.${imageAnalyses.length > 0 ? " Extract color palette inspiration from the uploaded photos' dominant colors and mood." : ""}
The JSON must have exactly these fields:
{"event_type":"","tone":"","cultural_context":"","key_people":[],"traditions":[],"palette":["#hex1","#hex2","#hex3","#hex4"],"mood":"","visual_style":"","sections":[],"sensitivity":"","do_not_say":[],"audience":""}
For "visual_style": describe the overall design direction in 1-2 sentences (e.g. "Elegant and romantic with warm golden tones", "Vibrant and celebratory with rich jewel tones").`;

  let eventBrief;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      eventBrief = safeParseJSON(await callOllama(largeModel, pass1System, fullContext, (t) => session.stream(t)));
      if (eventBrief) break;
    } catch {
      if (attempt < 3) session.log(`Retrying analysis (attempt ${attempt})…`);
      else throw new Error("Failed to parse event intelligence after 3 attempts");
    }
  }
  if (session.aborted) return;

  // ── Pass 4 — Copywriting ─────────────────────────────────────────────────────
  session.pass(4, "Writing copy & narrative…");
  const pass2System = `You are a warm, gifted event copywriter. You write as if you know the family personally. Never echo the user's exact words back verbatim — transform them into something beautiful and emotionally resonant. Output ONLY a valid JSON object — no markdown fences, no explanation. Fields:
{"page_title":"","meta_description":"","hero_headline":"","hero_subheading":"","story_paragraphs":[],"pull_quote":"","sections":[{"heading":"","body":""}],"footer_note":""}`;
  let contentDoc;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      contentDoc = safeParseJSON(await callOllama(largeModel, pass2System, `Event brief:\n${JSON.stringify(eventBrief, null, 2)}`, (t) => session.stream(t)));
      if (contentDoc) break;
    } catch {
      if (attempt < 3) session.log(`Retrying copywriting (attempt ${attempt})…`);
      else throw new Error("Failed to parse content doc after 3 attempts");
    }
  }
  if (session.aborted) return;

  // ── Pass 5 — Build HTML ──────────────────────────────────────────────────────
  session.pass(5, "Building the page…");

  const hasImages = imageAnalyses.length > 0;
  const heroImage = imageAnalyses.find((img) => img.analysis.recommended_placement === "hero")
    ?? imageAnalyses.find((img) => img.analysis.recommended_placement === "background")
    ?? (hasImages ? imageAnalyses[0] : null);
  const galleryImages = imageAnalyses.filter((img) =>
    ["gallery", "detail", "sidebar"].includes(img.analysis.recommended_placement)
  );

  const pass3System = `You are a world-class frontend developer and visual designer creating a breathtaking, emotionally resonant event page. This must look like it was crafted by a premium design agency — not a template. Output ONLY a single complete index.html — no markdown fences, no explanation, nothing before <!DOCTYPE or after </html>.

═══ DESIGN PHILOSOPHY ═══
Every pixel has intention. The page should feel like opening a beautiful keepsake — surprising, personal, and deeply moving. Avoid generic layouts. Create something the user will screenshot and share.

═══ MANDATORY DESIGN ELEMENTS ═══

1. TYPOGRAPHY SYSTEM
   • Include a Google Fonts <link> for a beautiful display font (Playfair Display, Cormorant Garamond, Italiana, or similar high-elegance serif) paired with a clean humanist sans-serif (Inter, DM Sans, or Outfit). Choose fonts that feel premium and intentional — avoid generic defaults like Arial or Times.
   • Hero headline: clamp(2.5rem, 6vw, 6rem). Display font. Letter-spacing: -0.02em.
   • Section headings: clamp(1.5rem, 3vw, 3rem). Mix of display and sans depending on section.
   • Body copy: clamp(0.875rem, 1.5vw, 1.1rem), line-height: 1.75, max-width: 65ch for readability.
   • All font sizes must use clamp() so they scale fluidly — smaller on phones, larger on desktops. Never use fixed rem/px for headings.
   • Use typographic hierarchy: oversized drop caps or decorative initials on the first story paragraph.

2. HERO SECTION — full 100vh
   ${heroImage ? `• Use images/${heroImage.filename} as the full-bleed background image (background-size: cover, background-position: center).` : "• Create a stunning multi-stop gradient background using the palette."}
   • Layer a gradient overlay (linear-gradient from rgba(0,0,0,0.55) to rgba(palette-color,0.4)) over the background for legibility.
   • Hero text: white or very light, perfectly centered or left-aligned with dramatic negative space.
   • Include a subtle animated scroll indicator at the bottom (bouncing arrow or fading dots).
   • Animated text entrance: headline fades in + slides up, subheading follows with 200ms delay.

3. COLOR SYSTEM
   • Extract and use the palette from the event brief as CSS custom properties (--color-primary, --color-accent, etc.)
   • Use gradients — not flat fills — for section backgrounds.
   • Cards use glassmorphism (backdrop-filter: blur; semi-transparent background) or deep shadows.
   • One "accent" section with an inverted dark background as a dramatic contrast break.

4. STORY SECTION
   • Elegant two-column layout on desktop (text + decorative element), single-column on mobile.
   • Oversized decorative quotation marks (5–8rem) in the accent color behind the pull quote.
   • Story paragraphs with comfortable spacing and a subtle decorative divider (SVG or CSS).

5. ${hasImages && galleryImages.length > 0 ? `PHOTO GALLERY — use these images: ${galleryImages.map((img) => "images/" + img.filename).join(", ")}
   • Responsive 4-tier grid using CSS grid with fr units ONLY — NEVER fixed pixel widths on images:
     @media (max-width: 480px)  → 1 column: grid-template-columns: 1fr
     @media (481px–768px)       → 2 columns: grid-template-columns: repeat(2, 1fr)
     @media (769px–1280px)      → 3 columns masonry style
     @media (min-width: 1281px) → 4 columns: repeat(4, 1fr)
   • Gallery container: width: 100%; overflow: hidden. Images: width: 100%; height: auto; object-fit: cover; display: block.
   • Each photo: border-radius: 12–16px, subtle box-shadow, hover scale(1.03) transition 200ms ease.
   • Wrap in a dark-background section for dramatic contrast.` : "VISUAL ACCENT SECTION\n   • Create a visually rich section with a bold background color/gradient from the palette.\n   • Include decorative geometric elements using CSS (circles, lines) as background accents."}

6. SECTIONS LAYOUT
   • Minimum 4 distinct sections, each with a unique visual treatment.
   • Every section must have generous padding: at minimum clamp(3rem, 8vw, 7rem) top/bottom and clamp(1.5rem, 5vw, 5rem) left/right. Never let content feel cramped against the edges.
   • VARY section layouts — not every section gets its own full row. Mix approaches:
     - Some sections: two columns side by side on desktop (e.g. text left, visual right) → single column on mobile.
     - Some sections: three equal columns on desktop → two on tablet → one on mobile.
     - Some sections: asymmetric split (e.g. 60/40) on desktop → stacked on mobile.
     - Some sections: full-width centered single column (for pull quotes, closings, dramatic moments).
     Use CSS Grid with responsive breakpoints for all multi-column layouts. Vary which sections are multi-column vs full-width to create rhythm.
   • Use diagonal or wave SVG dividers between 2–3 section transitions for visual flow.
   • Final section: a warm closing message with the footer_note, centered, on a palette-tinted background.

7. SCROLL ANIMATIONS (IntersectionObserver)
   • Every section element fades in as it enters the viewport.
   • Stagger children elements (nth-child delays: 0ms, 100ms, 200ms, etc.).
   • Smooth scroll: html { scroll-behavior: smooth }.

8. DETAILS & MICRO-INTERACTIONS
   • Subtle parallax on the hero background (JavaScript or CSS transform on scroll).
   • On hover: links and buttons animate (underline grow, background shift).
   • Footer: minimal, elegant — event name + date + footer_note.

═══ TECHNICAL REQUIREMENTS ═══
• Self-contained: all CSS in <style>, all JS in <script> before </body>.
• Google Fonts via <link> is the ONLY external resource allowed.
• Fluid responsive — mobile-first. ZERO horizontal scroll on any screen size. Add overflow-x: hidden to body and all image/gallery containers.
• 4 responsive breakpoints required: ≤480px (small phones), 481–768px (medium phones/tablets), 769–1280px (laptops), 1281px+ (large/high-res screens). Use clamp() for fluid font sizes.
• All images: width: 100%; max-width: 100%; height: auto; object-fit: cover. NEVER set a fixed pixel width on any image.
• All copy from the content document must appear verbatim in the final page.${imagePlacementBlock ? "\n" + imagePlacementBlock : ""}`;

  const rawHtml = await callOllama(
    BUILDER_MODEL,
    pass3System,
    `Event brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}`,
    (t) => session.stream(t)
  );
  if (session.aborted) return;

  let html = rawHtml.trim();
  if (html.startsWith("```")) html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();

  // ── Pass 6 — Review & Refine ─────────────────────────────────────────────────
  session.pass(6, "Reviewing & refining…");
  const pass4System = `You are a lead designer and senior developer doing a final quality pass on a premium event page. Your job: make it stunning. Output ONLY the full corrected HTML — no markdown, no explanation.

REVIEW CHECKLIST:
□ Typography: Are display fonts loaded via Google Fonts? Are fonts high-quality and intentional (not generic defaults)? Is the type hierarchy dramatic and clear? Do ALL font sizes use clamp() for fluid scaling?
□ Font size on mobile: Are headings and body text noticeably smaller on phones vs desktop? clamp() is mandatory — no fixed rem/px for headings.
□ Hero: Is it full-viewport with compelling background + text overlay? Does text animate on load?
□ Color: Are palette colors used as CSS variables with gradients (not flat fills)?
□ Padding: Does every section have generous breathing room — clamp(3rem, 8vw, 7rem) top/bottom? Content should never feel cramped.
□ Sections layout: Is there a VARIETY of layouts? Some sections should be multi-column (2-col, 3-col, or asymmetric split) side by side on desktop, collapsing to single column on mobile. Not every section should be full-width single column — mix it up intentionally.
□ Sections: Does each section have a visually distinct treatment? Are there wave/diagonal dividers?
□ Gallery: ${hasImages && galleryImages.length > 0 ? `Do images [${galleryImages.map((img) => "images/" + img.filename).join(", ")}] appear in an asymmetric masonry grid?` : "Is there a visually rich accent section?"}
□ Animations: Do elements fade+slide in on scroll via IntersectionObserver?
□ Pull quote: Is there an oversized decorative quotation mark? Is all copy from the content doc present?
□ Overflow: Does body have overflow-x: hidden? Do all image/gallery containers have overflow: hidden and width: 100%? Are image widths using fr/% units with NO fixed px widths?
□ Responsive: Are all 4 breakpoints covered? (≤480px → 1-col, 481–768px → 2-col, 769–1280px → 3-col, 1281px+ → 4-col). Does the page scroll cleanly on a 375px-wide phone?
□ Mobile: Is it fully responsive with fluid typography (clamp())?
□ Polish: Remove any Lorem ipsum, placeholder text, or generic content. Verify all copy is verbatim.
${hasImages ? `□ Images: Are all images (${imageAnalyses.map((img) => "images/" + img.filename).join(", ")}) correctly referenced as relative paths?` : ""}

Fix ALL issues found. If the page is already excellent, return it unchanged.`;

  const refinedRaw = await callOllama(
    BUILDER_MODEL,
    pass4System,
    `Event brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}\n\nGenerated HTML:\n${html}`,
    (t) => session.stream(t)
  );
  if (session.aborted) return;

  let refined = refinedRaw.trim();
  if (refined.startsWith("```")) refined = refined.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  if (!refined.includes("<html") && !refined.includes("<!DOCTYPE")) {
    session.log("Refinement pass returned invalid HTML, keeping pass 5 result.");
    refined = html;
  }

  const projectName = sanitizeName(name);

  // ── Save images + deploy ─────────────────────────────────────────────────────
  if (mode === "test") {
    const registry = loadRegistry();
    if (registry.sites.some((s) => s.name === projectName)) {
      throw new Error(`A test deployment named "${projectName}" already exists. Delete it first.`);
    }
    const sitePath = path.join(TEST_SITES_DIR, projectName);
    fs.mkdirSync(sitePath, { recursive: true });
    fs.writeFileSync(path.join(sitePath, "index.html"), refined, "utf-8");

    if (imageAnalyses.length > 0) {
      const imagesDir = path.join(sitePath, "images");
      fs.mkdirSync(imagesDir, { recursive: true });
      for (const img of imageAnalyses) {
        fs.writeFileSync(path.join(imagesDir, img.filename), Buffer.from(img.data, "base64"));
      }
    }

    const port = await nextAvailablePort(registry);
    const pid = startTestServer(sitePath, port);
    registry.sites.push({ name: projectName, port, pid, createdAt: new Date().toISOString() });
    saveRegistry(registry);
    await new Promise((r) => setTimeout(r, 600));

    const genEnd = new Date();
    session.log(`Generation completed at ${genEnd.toLocaleTimeString()} (${((genEnd - genStart) / 1000).toFixed(1)}s total).`);
    session.done({ mode: "test", name: projectName, previewUrl: `/preview/${projectName}/` });
  } else {
    session.log("Creating Vercel deployment…");
    const files = [
      { file: "index.html", data: Buffer.from(refined, "utf-8").toString("base64"), encoding: "base64" },
      ...imageAnalyses.map((img) => ({
        file: `images/${img.filename}`,
        data: img.data,
        encoding: "base64",
      })),
    ];
    const deployment = await createDeployment(projectName, files);
    session.log(`Deployment ID: ${deployment.id} — State: ${deployment.readyState ?? deployment.state}`);
    session.log("Waiting for deployment to become READY…");

    while (true) {
      if (session.aborted) return;
      const info = await getDeploymentStatus(deployment.id);
      session.status(info.readyState);
      if (info.readyState === "READY") {
        const genEnd = new Date();
        session.log(`Generation completed at ${genEnd.toLocaleTimeString()} (${((genEnd - genStart) / 1000).toFixed(1)}s total).`);
        session.done({ mode: "production", url: `https://${info.url}` });
        return;
      }
      if (info.readyState === "ERROR" || info.readyState === "CANCELED") {
        throw new Error(`Deployment ${info.readyState.toLowerCase()}: ${info.errorMessage ?? "unknown"}`);
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
  }
}

async function runPush(session, name) {
  const registry = loadRegistry();
  const site = registry.sites.find((s) => s.name === name);
  if (!site) throw new Error(`Test site "${name}" not found`);

  const htmlPath = path.join(TEST_SITES_DIR, site.name, "index.html");
  if (!fs.existsSync(htmlPath)) throw new Error(`Site files not found for "${name}"`);

  // n=3 triggers terminal mode on the client (n<=2 is chat/Q&A mode)
  session.pass(3, `Pushing "${site.name}" to Vercel production…`);

  const html = fs.readFileSync(htmlPath, "utf-8");
  const files = [{ file: "index.html", data: Buffer.from(html, "utf-8").toString("base64"), encoding: "base64" }];

  session.log("Creating Vercel deployment…");
  const deployment = await createDeployment(site.name, files);
  session.log(`Deployment ID: ${deployment.id}`);
  session.log("Waiting for deployment to become READY…");

  while (true) {
    if (session.aborted) return;
    const info = await getDeploymentStatus(deployment.id);
    session.status(info.readyState);
    if (info.readyState === "READY") {
      session.pass(6, "Deployment live!");
      session.done({ mode: "push", name: site.name, url: `https://${info.url}` });
      return;
    }
    if (info.readyState === "ERROR" || info.readyState === "CANCELED") {
      throw new Error(`Deployment ${info.readyState.toLowerCase()}: ${info.errorMessage ?? "unknown"}`);
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

// ── Express app ────────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Production deployments
app.get("/api/deployments", async (req, res) => {
  try { res.json(await listProductionDeployments()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/deployments/:id", async (req, res) => {
  try {
    const info = await getDeploymentStatus(req.params.id);
    const state = info?.readyState ?? info?.state ?? "";
    if (!["READY", "ERROR", "CANCELED"].includes(state)) {
      try { await cancelDeployment(req.params.id); } catch {}
    }
    await deleteDeployment(req.params.id, info?.url);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Test sites
app.get("/api/test-sites", (req, res) => {
  const registry = loadRegistry();
  res.json(registry.sites.map((s) => ({ ...s, running: isProcessRunning(s.pid) })));
});

app.post("/api/test-sites/:name/start", async (req, res) => {
  try {
    const registry = loadRegistry();
    const site = registry.sites.find((s) => s.name === req.params.name);
    if (!site) return res.status(404).json({ error: "Not found" });
    if (isProcessRunning(site.pid)) return res.json({ ok: true, port: site.port });
    const sitePath = path.join(TEST_SITES_DIR, site.name);
    if (!fs.existsSync(sitePath)) return res.status(404).json({ error: "Site files not found" });
    let port = site.port;
    if (!(await isPortAvailable(port))) port = await nextAvailablePort(registry);
    const pid = startTestServer(sitePath, port);
    site.pid = pid; site.port = port;
    saveRegistry(registry);
    await new Promise((r) => setTimeout(r, 600));
    res.json({ ok: true, port });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/test-sites/:name/stop", (req, res) => {
  try {
    const registry = loadRegistry();
    const site = registry.sites.find((s) => s.name === req.params.name);
    if (!site) return res.status(404).json({ error: "Not found" });
    if (isProcessRunning(site.pid)) { try { process.kill(site.pid); } catch {} }
    site.pid = null;
    saveRegistry(registry);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/test-sites/:name", (req, res) => {
  try {
    const registry = loadRegistry();
    const site = registry.sites.find((s) => s.name === req.params.name);
    if (!site) return res.status(404).json({ error: "Not found" });
    if (isProcessRunning(site.pid)) { try { process.kill(site.pid); } catch {} }
    const sitePath = path.join(TEST_SITES_DIR, site.name);
    if (fs.existsSync(sitePath)) fs.rmSync(sitePath, { recursive: true, force: true });
    registry.sites = registry.sites.filter((s) => s.name !== site.name);
    saveRegistry(registry);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Preview test sites directly (no separate server needed in web UI)
app.use("/preview/:name", (req, res) => {
  const name = sanitizeName(req.params.name);
  const sitePath = path.join(TEST_SITES_DIR, name);
  if (!fs.existsSync(sitePath)) return res.status(404).send("Test site not found");
  const filePath = req.path === "/" ? "/index.html" : req.path;
  const fullPath = path.join(sitePath, filePath);
  if (!fullPath.startsWith(sitePath)) return res.status(403).send("Forbidden");
  if (!fs.existsSync(fullPath)) return res.status(404).send("Not found");
  res.sendFile(fullPath);
});

// ── WebSocket ──────────────────────────────────────────────────────────────────

const server = createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 100 * 1024 * 1024 }); // 100MB for image uploads

wss.on("connection", (ws) => {
  console.log("[WS] client connected");
  const session = new Session(ws);

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    console.log("[WS] message received:", msg.type, msg.name ?? "");

    if (msg.type === "answer") {
      session.answer(msg.text ?? "");
      return;
    }

    if (session.busy) {
      session.error("A task is already running. Please wait.");
      return;
    }

    if (msg.type === "generate") {
      const { topic, name, mode, images = [] } = msg;
      if (!topic?.trim() || !name?.trim()) return session.error("Topic and name are required.");
      session.busy = true;
      runPipeline(session, topic.trim(), mode, name.trim(), images)
        .catch((e) => { console.error("[WS] pipeline error:", e); session.error(e.message); });
    }

    if (msg.type === "push") {
      if (!msg.name?.trim()) return session.error("Name is required.");
      session.busy = true;
      runPush(session, msg.name.trim())
        .catch((e) => { console.error("[WS] push error:", e); session.error(e.message); });
    }
  });

  ws.on("close", () => console.log("[WS] client disconnected"));
});

// ── Start ──────────────────────────────────────────────────────────────────────

server.listen(PORT, () => {
  console.log(`poof.life web app → http://localhost:${PORT}`);
});
