import { config as dotenvConfig } from "dotenv";
import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "http";
import fs from "fs";
import path from "path";
import net from "net";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { createHash } from "crypto";
import heicConvert from "heic-convert";
import Anthropic from "@anthropic-ai/sdk";
import session from "express-session";
import { callLLM, initProviders } from "./llm/index.js";
import { computeCosts } from "./llm/pricing.js";
import connectPgSimple from "connect-pg-simple";
import bcrypt from "bcryptjs";
import { pool, query, queryOne } from "./db/pool.js";
import { requireAuth, requireAdmin, requireSiteOwner } from "./middleware/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, "..");
const APP_VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf-8')).version;

// ── Subscription tiers ─────────────────────────────────────────────────────────
const TIERS = {
  starter:  { price: 59,  hosting: 7,  images: 8,    pages: 1, revisions: 1, customDomain: false },
  standard: { price: 99,  hosting: 9,  images: 20,   pages: 3, revisions: 3, customDomain: true  },
  premium:  { price: 149, hosting: 12, images: null,  pages: 6, revisions: 5, customDomain: true  },
};

// Load .env from web/ first, then fall back to project root
dotenvConfig({ path: path.join(__dirname, ".env") });
dotenvConfig({ path: path.join(ROOT_DIR, ".env") });

const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const VERCEL_TEAM_ID = process.env.VERCEL_TEAM_ID ?? null;
const BREVO_API_KEY = process.env.BREVO_API_KEY ?? null;
const BREVO_SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL ?? "noreply@example.com";
const API_BASE = "https://api.vercel.com";
const POLL_INTERVAL_MS = 2000;
const OLLAMA_BASE = process.env.OLLAMA_BASE ?? "http://localhost:11434";
const CLARIFICATION_MODEL = process.env.CLARIFICATION_MODEL ?? "qwen2.5:latest";
const BUILDER_MODEL = process.env.BUILDER_MODEL ?? "qwen2.5-coder:32b";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY ?? null;
const CLAUDE_MODEL = process.env.CLAUDE_MODEL ?? "claude-sonnet-4-6";
const TEST_SITES_DIR = process.env.TEST_SITES_DIR ?? path.join(ROOT_DIR, "test-sites");
const PORT = process.env.PORT ?? 4000;

const anthropic = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null;

// Keeps active build sessions alive across WS disconnects so builds finish in the background
const activeSessions = new Map(); // userId → Session

initProviders({
  anthropicKey: ANTHROPIC_API_KEY,
  deepseekKey: process.env.DEEPSEEK_API_KEY ?? null,
});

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

async function uploadVercelFile(buffer) {
  if (!VERCEL_TOKEN) throw new Error("VERCEL_TOKEN is not set in .env");
  const sha = createHash("sha1").update(buffer).digest("hex");
  const url = VERCEL_TEAM_ID
    ? `${API_BASE}/v2/files?teamId=${VERCEL_TEAM_ID}`
    : `${API_BASE}/v2/files`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${VERCEL_TOKEN}`,
      "Content-Type": "application/octet-stream",
      "Content-Length": buffer.length.toString(),
      "x-vercel-digest": sha,
    },
    body: buffer,
  });
  // 200 = uploaded, 409 = already exists — both are fine
  if (!res.ok && res.status !== 409) {
    const data = await res.json();
    throw new Error(data?.error?.message ?? JSON.stringify(data));
  }
  return { sha, size: buffer.length };
}

async function createDeployment(name, files) {
  // Upload each file individually to avoid Vercel's 10MB body limit, then
  // reference them by SHA so the deployment payload stays small.
  const fileRefs = await Promise.all(
    files.map(async (f) => {
      const buffer = f.encoding === "base64"
        ? Buffer.from(f.data, "base64")
        : Buffer.from(f.data, "utf-8");
      const { sha, size } = await uploadVercelFile(buffer);
      return { file: f.file, sha, size };
    })
  );
  const res = await vercelFetch("/v13/deployments", {
    method: "POST",
    body: JSON.stringify({ name, files: fileRefs, projectSettings: { framework: null }, target: "production" }),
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

// ── Registry helpers (PostgreSQL-backed) ──────────────────────────────────────

async function loadRegistry() {
  try {
    const sites = await query(
      `SELECT name, port, pid, created_at AS "createdAt", status, vercel_url AS "vercelUrl", app_version AS "appVersion"
       FROM sites WHERE status != 'deleted' ORDER BY created_at`
    );
    return { sites };
  } catch (e) {
    console.error("[db] loadRegistry failed:", e.message);
    return { sites: [] };
  }
}

async function saveRegistryEntry(userId, siteName, port, pid) {
  await query(
    `INSERT INTO sites (user_id, name, port, pid, status, app_version)
     VALUES ($1, $2, $3, $4, 'local', $5)
     ON CONFLICT (name) DO UPDATE SET port = $3, pid = $4`,
    [userId, siteName, port, pid ?? null, APP_VERSION]
  );
}

async function updateSitePid(siteName, pid) {
  await query(`UPDATE sites SET pid = $1 WHERE name = $2`, [pid ?? null, siteName]);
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

async function nextAvailablePort() {
  const rows = await query(`SELECT port FROM sites WHERE status != 'deleted'`);
  const used = new Set(rows.map((r) => r.port));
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
  if (start === -1) return JSON.parse(cleaned);

  // Track bracket depth so trailing prose (which may contain {} or []) doesn't
  // fool us into slicing past the actual end of the JSON value.
  const openChar = cleaned[start];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0, inString = false, escape = false, end = -1;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\" && inString) { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === openChar) depth++;
    else if (ch === closeChar && --depth === 0) { end = i; break; }
  }

  if (end !== -1) cleaned = cleaned.slice(start, end + 1);
  return JSON.parse(cleaned);
}

// ── Multi-file output helper ───────────────────────────────────────────────────

// Base JS always injected — handles animations, nav, hamburger, parallax.
// AI-generated JS is appended after this if present.
const BASE_SCRIPT = `
// ── Scroll animations ──────────────────────────────────────────────────────────
(function() {
  const obs = new IntersectionObserver((entries) => {
    entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('visible'); obs.unobserve(e.target); } });
  }, { threshold: 0.06 });
  document.querySelectorAll('.animate-in').forEach(el => obs.observe(el));

  // ── Nav scroll effect ────────────────────────────────────────────────────────
  const nav = document.getElementById('main-nav');
  if (nav) {
    window.addEventListener('scroll', () => {
      nav.style.background = window.scrollY > 60 ? 'rgba(20,20,20,0.95)' : '';
      nav.style.backdropFilter = window.scrollY > 60 ? 'blur(12px)' : '';
      nav.style.boxShadow = window.scrollY > 60 ? '0 2px 20px rgba(0,0,0,0.3)' : '';
    }, { passive: true });
  }

  // ── Hamburger menu ───────────────────────────────────────────────────────────
  const hamburger = document.getElementById('hamburger');
  const mobileMenu = document.getElementById('mobile-menu');
  if (hamburger && mobileMenu) {
    mobileMenu.style.display = 'none';
    hamburger.addEventListener('click', () => {
      const open = mobileMenu.style.display !== 'none';
      mobileMenu.style.display = open ? 'none' : 'block';
    });
  }
  window.closeMobileMenu = function() { if (mobileMenu) mobileMenu.style.display = 'none'; };

  // ── Hero parallax ────────────────────────────────────────────────────────────
  const hero = document.querySelector('.hero-section, .hero, [id="hero"]');
  if (hero) {
    window.addEventListener('scroll', () => {
      hero.style.backgroundPositionY = \`calc(center + \${window.scrollY * 0.3}px)\`;
    }, { passive: true });
  }

  // ── Smooth scroll ────────────────────────────────────────────────────────────
  document.querySelectorAll('a[href^="#"]').forEach(a => {
    a.addEventListener('click', e => {
      const t = document.querySelector(a.getAttribute('href'));
      if (t) { e.preventDefault(); t.scrollIntoView({ behavior: 'smooth', block: 'start' }); window.closeMobileMenu(); }
    });
  });
})();
`.trim();

function splitHtmlToFiles(rawHtml) {
  let html = rawHtml.trim();
  if (html.startsWith("```")) html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();

  // Extract <style> content
  const styleMatch = html.match(/<style[^>]*>([\s\S]*?)<\/style>/i);
  const css = styleMatch ? styleMatch[1].trim() : "";

  // Extract inline JS — skip type="application/ld+json" and other non-JS script blocks
  const scriptMatches = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
  const inlineScript = scriptMatches.find(m => {
    const attrs = m[1].toLowerCase();
    if (attrs.includes("src=")) return false;
    if (attrs.includes("application/ld+json")) return false;
    if (attrs.includes("type=") && !attrs.includes("text/javascript") && !attrs.includes("module")) return false;
    return m[2].trim().length > 50;
  });
  const aiJs = inlineScript ? inlineScript[2].trim() : "";

  // Merge: base script always present; AI JS appended if it exists
  const js = aiJs ? `${BASE_SCRIPT}\n\n// ── AI-generated JS ──────────────────────────────────────────────────────────\n${aiJs}` : BASE_SCRIPT;

  // Build clean index.html
  let cleanHtml = html;

  if (styleMatch) {
    cleanHtml = cleanHtml.replace(/<style[^>]*>[\s\S]*?<\/style>/i, '<link rel="stylesheet" href="style.css">');
  }

  // Inject Tailwind CDN if not already present
  if (!cleanHtml.includes("cdn.tailwindcss.com")) {
    cleanHtml = cleanHtml.replace(/<\/head>/i, '  <script src="https://cdn.tailwindcss.com"></script>\n</head>');
  }

  // Replace inline AI script with external ref, or inject before </body> if none
  if (inlineScript) {
    cleanHtml = cleanHtml.replace(inlineScript[0], '');
  }
  cleanHtml = cleanHtml.replace(/<\/body>/i, '  <script src="script.js" defer></script>\n</body>');

  return { html: cleanHtml, css, js };
}

function writeSiteFiles(sitePath, rawHtml, imageAnalyses) {
  fs.mkdirSync(sitePath, { recursive: true });

  const { html, css, js } = splitHtmlToFiles(rawHtml);
  fs.writeFileSync(path.join(sitePath, "index.html"), html, "utf-8");
  if (css) fs.writeFileSync(path.join(sitePath, "style.css"), css, "utf-8");
  fs.writeFileSync(path.join(sitePath, "script.js"), js, "utf-8"); // always written

  if (imageAnalyses.length > 0) {
    const imagesDir = path.join(sitePath, "images");
    fs.mkdirSync(imagesDir, { recursive: true });
    for (const img of imageAnalyses) {
      if (img.data == null) continue; // already on disk; base64 not loaded from DB
      fs.writeFileSync(path.join(imagesDir, img.filename), Buffer.from(img.data, "base64"));
    }
  }
}

function buildVercelFiles(rawHtml, imageAnalyses) {
  const { html, css, js } = splitHtmlToFiles(rawHtml);
  const files = [
    { file: "index.html", data: Buffer.from(html, "utf-8").toString("base64"), encoding: "base64" },
  ];
  if (css) files.push({ file: "style.css", data: Buffer.from(css, "utf-8").toString("base64"), encoding: "base64" });
  if (js) files.push({ file: "script.js", data: Buffer.from(js, "utf-8").toString("base64"), encoding: "base64" });
  for (const img of imageAnalyses) {
    files.push({ file: `images/${img.filename}`, data: img.data, encoding: "base64" });
  }
  return files;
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

// ── Claude API helpers ─────────────────────────────────────────────────────────

function isOverloadedError(e) {
  return e?.error?.error?.type === 'overloaded_error'
    || e?.status === 529
    || String(e?.message).toLowerCase().includes('overloaded');
}

async function callClaude(model, systemPrompt, userContent, onToken, maxTokens = 8192, extended = false) {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY is not set.");
  const delays = [5000, 15000, 30000];
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      let full = "";
      const messages = [{ role: "user", content: userContent }];
      const streamParams = { model, max_tokens: maxTokens, messages };
      if (systemPrompt) streamParams.system = systemPrompt;
      const requestOptions = extended ? { headers: { "anthropic-beta": "output-128k-2025-02-19" } } : {};
      const stream = anthropic.messages.stream(streamParams, requestOptions);
      for await (const chunk of stream) {
        if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") {
          full += chunk.delta.text;
          onToken?.(chunk.delta.text);
        }
      }
      const finalMsg = await stream.finalMessage();
      const usage = finalMsg.usage ?? { input_tokens: 0, output_tokens: 0 };
      return { text: full, usage };
    } catch (e) {
      if (isOverloadedError(e) && attempt < 3) {
        const wait = delays[attempt] ?? 30000;
        console.warn(`[API] Overloaded, retrying in ${wait / 1000}s (attempt ${attempt + 1}/3)...`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

async function callClaudeMessages(model, systemPrompt, messages, onToken, maxTokens = 4096) {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY is not set.");
  const delays = [5000, 15000, 30000];
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      let full = "";
      const streamParams = { model, max_tokens: maxTokens, messages };
      if (systemPrompt) streamParams.system = systemPrompt;
      const stream = anthropic.messages.stream(streamParams);
      for await (const chunk of stream) {
        if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") {
          full += chunk.delta.text;
          onToken?.(chunk.delta.text);
        }
      }
      const finalMsg = await stream.finalMessage();
      const usage = finalMsg.usage ?? { input_tokens: 0, output_tokens: 0 };
      return { text: full, usage };
    } catch (e) {
      if (isOverloadedError(e) && attempt < 3) {
        const wait = delays[attempt] ?? 30000;
        console.warn(`[API] Overloaded, retrying in ${wait / 1000}s (attempt ${attempt + 1}/3)...`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

async function analyzeImageWithClaude(base64Image, mimeType) {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY is not set.");
  const content = [
    {
      type: "image",
      source: { type: "base64", media_type: mimeType ?? "image/jpeg", data: base64Image },
    },
    {
      type: "text",
      text: `Analyze this event photo for a professional event/celebration website. Return ONLY valid JSON — no markdown fences, no explanations:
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
}`,
    },
  ];
  const response = await anthropic.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 1024,
    messages: [{ role: "user", content }],
  });
  return { text: response.content[0]?.text ?? "", usage: response.usage ?? { input_tokens: 0, output_tokens: 0 } };
}

// ── Usage tracking ────────────────────────────────────────────────────────────

async function trackUsage(chatSessionId, userId, eventType, usage, model, metadata = null, provider = null) {
  try {
    const inp = usage?.input_tokens  ?? 0;
    const out = usage?.output_tokens ?? 0;
    const { inCost, outCost, totalCost, provider: detectedProvider } = computeCosts(model, inp, out);
    const resolvedProvider = provider ?? detectedProvider;
    const row = await queryOne(
      `INSERT INTO usage_events
         (chat_session_id, user_id, model, event_type,
          input_tokens, output_tokens, input_cost_usd, output_cost_usd, total_cost_usd, metadata, provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
       RETURNING id`,
      [
        chatSessionId ?? null,
        userId ?? null,
        model,
        eventType,
        inp,
        out,
        inCost.toFixed(8),
        outCost.toFixed(8),
        totalCost.toFixed(8),
        metadata ? JSON.stringify(metadata) : null,
        resolvedProvider,
      ]
    );
    return row?.id ?? null;
  } catch (e) {
    console.error("[usage] trackUsage failed:", e.message);
    return null;
  }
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

// ── Email notifications ────────────────────────────────────────────────────────

async function sendVerificationEmail(toEmail, code) {
  if (!BREVO_API_KEY) return;
  try {
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        sender: { name: "Event Web Gen", email: BREVO_SENDER_EMAIL },
        to: [{ email: toEmail }],
        subject: "Event Web Gen — verify your email",
        htmlContent: `
          <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:2rem;">
            <h2 style="color:#5b21b6;margin-bottom:1rem;">Verify your email</h2>
            <p style="margin-bottom:1.5rem;">Enter this code to complete your Event Web Gen account setup:</p>
            <div style="font-size:2.25rem;font-weight:800;letter-spacing:0.6rem;color:#5b21b6;text-align:center;padding:1.25rem;background:#f3f0ff;border-radius:10px;margin-bottom:1.5rem;">${code}</div>
            <p style="color:#6b7280;font-size:0.875rem;">This code expires in <strong>5 minutes</strong>. If you didn't create an Event Web Gen account, you can ignore this email.</p>
          </div>
        `,
      }),
    });
  } catch (err) {
    console.error("[brevo] Failed to send verification email:", err.message);
  }
}

async function sendBuildNotificationEmail(userId, siteUrl, siteName) {
  if (!BREVO_API_KEY) return;
  try {
    const user = await queryOne("SELECT email FROM users WHERE id = $1", [userId]);
    if (!user?.email) return;
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        sender: { name: "Event Web Gen", email: BREVO_SENDER_EMAIL },
        to: [{ email: user.email }],
        subject: `Your website "${siteName}" is live!`,
        htmlContent: `
          <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:2rem;">
            <h2 style="color:#5b21b6;margin-bottom:1rem;">Your site is live! 🎉</h2>
            <p>Great news — <strong>${siteName}</strong> has finished building and is now live on the web.</p>
            <p style="margin:1.5rem 0;">
              <a href="${siteUrl}" style="background:#7c3aed;color:#fff;padding:0.75rem 1.5rem;border-radius:8px;text-decoration:none;font-weight:600;">
                Visit your site
              </a>
            </p>
            <p style="color:#6b7280;font-size:0.875rem;">You can also find it any time in your Event Web Gen dashboard.</p>
          </div>
        `,
      }),
    });
  } catch (err) {
    console.error("[brevo] Failed to send build notification:", err.message);
  }
}

// ── Session (WebSocket state machine) ─────────────────────────────────────────

class Session {
  constructor(ws, userId, userRole) {
    this.ws = ws;
    this.userId = userId;
    this.userRole = userRole;
    this.chatSessionId = null; // UUID of active chat_sessions row
    this._resolve = null;
    this._euResolve = null;
    this.aborted = false;
    this.cancelled = false; // explicit user cancel — build checks this, not aborted
    this.eventBuffer = []; // events queued while client is disconnected
    this.busy = false;
    this.buildFailed = false; // prevents auto-retry storm when deferred build errors
    // EU state
    this.euHistory = [];
    this.euHistorySnapshots = [];
    this.euImageAnalyses = [];
    this.euSiteName = null;
    this.euSiteId = null;
    this.euContext = null;
    this.euRawHtml = null;
    this.euBrandBrief = null;
    this.euGenId = 0;
    this.euEventHint = null;
    this.euBuildStep = null;  // 'brand_brief' | 'copywriting' | 'html' | null
    this.euCopyDoc   = null;  // persisted copywriting JSON
    this.euSelectedSections = null; // sections chosen in questionnaire
    ws.on("close", () => {
      this.aborted = true;
      this.ws = null; // mark as disconnected so send() buffers events
      if (this.chatSessionId) this._persistState().catch(() => {});
      if (this._resolve) { this._resolve(null); this._resolve = null; }
      if (this._euResolve) { this._euResolve(null); this._euResolve = null; }
    });
  }

  _deriveState() {
    if (this.euBuildStep) return "building";
    if (this.euRawHtml) return "revision";
    if (this.euContext) return "planning";
    if (this.euHistory.length > 0) return "planning";
    return "idle";
  }

  async _persistState() {
    if (!this.chatSessionId) return;
    try {
      await query(
        `UPDATE chat_sessions
         SET state = $1, eu_context = $2, eu_raw_html = $3,
             eu_brand_brief = $4, eu_gen_id = $5, site_id = $6,
             eu_build_step = $7, eu_copy_doc = $8, updated_at = now()
         WHERE id = $9`,
        [
          this._deriveState(),
          this.euContext ?? null,
          this.euRawHtml ?? null,
          this.euBrandBrief ? JSON.stringify(this.euBrandBrief) : null,
          this.euGenId,
          this.euSiteId ?? null,
          this.euBuildStep ?? null,
          this.euCopyDoc ? JSON.stringify(this.euCopyDoc) : null,
          this.chatSessionId,
        ]
      );
    } catch (e) {
      console.error("[db] _persistState failed:", e.message);
    }
  }

  send(data) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(data));
    } else {
      this.eventBuffer.push(data);
      if (this.eventBuffer.length > 500) this.eventBuffer.shift();
    }
  }
  log(text)          { this.send({ type: "log", text }); }
  stream(text)       { this.send({ type: "stream", text }); }
  pass(n, label)     { this.send({ type: "pass", n, label }); }
  question(text)     { this.send({ type: "question", text }); }
  status(text)       { this.send({ type: "status", text }); }
  done(payload)      { this.send({ type: "done", ...payload }); this.busy = false; }
  error(msg)         { this.send({ type: "error", message: msg }); this.busy = false; }

  // EU-specific helpers
  euQuestion(q)       { this.send({ type: "eu-question", question: q }); }
  euAnalyzing(done, total) { this.send({ type: "eu-analyzing", done, total }); }
  euBuilding(step)    { this.send({ type: "eu-building", step }); }
  euPreviewReady(url, suggestions = []) { this.send({ type: "eu-preview-ready", previewUrl: url, suggestions }); this.busy = false; }
  euPatchApplied(url, usageEventId = null) { this.send({ type: "eu-patch-applied", previewUrl: url, usageEventId }); this.busy = false; }
  euPublished(url)    { this.send({ type: "eu-published", url }); this.busy = false; }
  euError(msg)        { this.send({ type: "eu-error", message: msg }); this.busy = false; }

  waitForAnswer() {
    return new Promise((resolve) => { this._resolve = resolve; });
  }
  answer(text) {
    if (this._resolve) { this._resolve(text); this._resolve = null; }
  }

  waitForEuAnswer() {
    return new Promise((resolve) => { this._euResolve = resolve; });
  }
  euAnswer(value) {
    if (this._euResolve) { this._euResolve(value); this._euResolve = null; }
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
{"event_type":"","tone":"","cultural_context":"","key_people":[],"traditions":[],"palette":["#hex1","#hex2","#hex3","#hex4"],"mood":"","visual_style":"","sections":[],"sensitivity":"","do_not_say":[],"audience":"","date_display":"","location":"","cta_primary":{"label":"","url":"#tickets"},"schedule":[{"time":"","activity":""}]}
Rules:
- "visual_style": describe the overall design direction in 1-2 sentences (e.g. "Elegant and romantic with warm golden tones").
- "date_display": a formatted date/time string for display on the page. If unknown, write "Date TBA" — NEVER leave blank or write "[Insert Date]".
- "location": venue/city name. If unknown, write "Location TBA".
- "cta_primary": the main call-to-action button for this event (e.g. "Get Your Tickets" for a public event, "RSVP Now" for a private one).
- "schedule": 3-6 key moments/activities with approximate times. If exact times are unknown, use relative ones like "10:00 AM", "Noon", "2:00 PM".`;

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
  const pass2System = `You are a warm, gifted event copywriter. You write as if you know the people personally. Never echo the user's exact words back verbatim — transform them into something beautiful and emotionally resonant. Output ONLY a valid JSON object — no markdown fences, no explanation. Fields:
{"page_title":"","meta_description":"","hero_headline":"","hero_subheading":"","story_paragraphs":[],"pull_quotes":["","",""],"cta_label":"","nav_links":[{"label":"","anchor":""}],"sections":[{"heading":"","body":"","image_hint":""}],"footer_note":""}
Rules:
- "story_paragraphs": 3 paragraphs, each 3-5 full sentences. Make them vivid and specific to this event.
- "pull_quotes": 2-3 short, memorable quotes (can be from key people or evocative statements). Not placeholders.
- "cta_label": engaging button text for the primary call-to-action (e.g. "Claim Your Spot", "Reserve My Seat", "Get Tickets").
- "nav_links": 4-6 navigation links pointing to section anchors (e.g. [{"label":"Story","anchor":"#story"},{"label":"Gallery","anchor":"#gallery"}]).
- "sections": 4-5 sections. Each "body" must be 2-3 punchy, vivid sentences — no filler. "image_hint" describes what kind of photo would pair well with this section (e.g. "wide group shot", "close-up detail", "action moment").
- "footer_note": a warm closing line that reflects the event's spirit.`;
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

═══ HEAD SECTION ═══
Include ALL of these in <head>:
1. <script src="https://cdn.tailwindcss.com"></script>  ← REQUIRED for layout utilities
2. <link href="https://fonts.googleapis.com/css2?family=..." rel="stylesheet">  ← high-elegance serif + humanist sans
3. <style> block for brand-specific CSS (variables, animations, hero parallax, custom components)
Use Tailwind utility classes (grid, flex, padding, responsive variants) for layout throughout the HTML.
Keep <style> only for things Tailwind can't do: CSS variables, keyframe animations, parallax, custom decorative elements.

═══ MANDATORY ELEMENTS ═══

1. STICKY NAVIGATION BAR
   • Fixed to top of page. Background: semi-transparent with backdrop-filter: blur(12px), darkens on scroll.
   • Brand name (event name) on the left. Nav links on the right from content.nav_links.
   • Each link uses smooth scroll (href="#anchor"). Active state on scroll.
   • On mobile: hamburger icon → slide-down menu. Keep it functional.

2. TYPOGRAPHY SYSTEM
   • Google Fonts: choose a high-elegance serif (Playfair Display, Cormorant Garamond, or Italiana) + clean sans (Inter, DM Sans, or Outfit).
   • Hero headline: clamp(2.5rem, 6vw, 6rem). Display font. Letter-spacing: -0.02em.
   • Section headings: clamp(1.5rem, 3vw, 3rem).
   • Body copy: clamp(0.875rem, 1.5vw, 1.1rem), line-height: 1.75, max-width: 65ch.
   • ALL font sizes use clamp() — never fixed rem/px for headings.

3. HERO SECTION — full 100vh
   ${heroImage ? `• Use images/${heroImage.filename} as full-bleed background (background-size: cover, background-position: center).` : "• Create a stunning multi-stop gradient background using palette colors."}
   • Gradient overlay: use literal rgba() values (e.g. rgba(0,0,0,0.55)) — NEVER rgba(var(--color),0.4) — that is invalid CSS.
   • Hero text: white, centered or left-aligned with dramatic negative space.
   • Animated scroll indicator at bottom (bouncing arrow).
   • Text entrance animation: headline fades in + slides up, subheading follows with 200ms delay.
   • CTA button below subheading: text from content.cta_label, styled prominently (large padding, rounded, brand color, hover scale + shadow).
   • ANIMATIONS — professional only: scroll-triggered fade-in/slide-up (.animate-in), one-time entrance animations, subtle hover transitions (scale, shadow, color). NEVER use infinite rotation/spin on decorative elements — no spinning circles, rotating rings, or continuously rotating gradient blobs. No "animation: spin" or similar on any decorative div.

4. COLOR SYSTEM
   • Palette as CSS custom properties (--color-primary, --color-accent, etc.) computed from actual hex values.
   • Use gradients, not flat fills. Cards use glassmorphism or deep shadows.
   • AVOID monotonous alternating: do NOT make every other section the same "accent" class. Vary backgrounds intentionally — some white/light, some gradient, one dark, one with image.

5. STORY SECTION
   • Two-column desktop layout (text left, decorative right), single-column mobile.
   • Oversized decorative quotation mark (6–8rem) in accent color.
   • Include first pull quote from content.pull_quotes[0].

6. ${hasImages && galleryImages.length > 0 ? `PHOTO GALLERY — all gallery images: ${galleryImages.map((img) => "images/" + img.filename).join(", ")}
   • Responsive masonry-style grid:
     ≤480px → 1 col, 481–768px → 2 col, 769–1280px → 3 col, 1281px+ → 4 col
   • Gallery container: width: 100%; overflow: hidden. Dark background section.
   • Images: width: 100%; height: auto; object-fit: cover; border-radius: 12px; hover scale(1.03).` : "VISUAL ACCENT SECTION — create a visually rich section with a bold background/gradient and decorative CSS elements."}

7. IMAGE-PAIRED SECTIONS (CRITICAL)
   • At least 3 content sections must use a 2-column layout: text on one side, image on the other.
   • Use Tailwind: class="grid md:grid-cols-2 gap-8 items-center"
   • Alternate which side the image appears on (even sections: image right; odd: image left).
   ${hasImages && imageAnalyses.length > galleryImages.length + 1 ? `• Use these images for paired sections: ${imageAnalyses.filter(img => !["hero","background"].includes(img.analysis.recommended_placement) && !galleryImages.includes(img)).map(img => "images/" + img.filename).slice(0, 4).join(", ")}` : "• Use any remaining images not in the gallery for paired sections."}

8. SECTIONS LAYOUT
   • 5-7 distinct content sections, each with a unique visual treatment.
   • Generous padding: clamp(4rem, 8vw, 7rem) top/bottom, clamp(1.5rem, 5vw, 4rem) left/right.
   • VARY layouts: 2-col, 3-col cards, asymmetric split, full-width. Never all the same.
   • Use wave or diagonal SVG dividers between 2-3 section transitions.
   • Include a schedule/timeline section if content.schedule has items.
   • Include pull quotes from content.pull_quotes in their own full-width sections.
   • Final section: warm closing with footer_note on a palette-tinted background + prominent CTA button.

9. SCROLL ANIMATIONS (IntersectionObserver)
   • CRITICAL: Set initial state in CSS: .animate-in { opacity: 0; transform: translateY(24px); transition: opacity 0.6s ease, transform 0.6s ease; }
   • When element enters viewport, JS adds class "visible": .animate-in.visible { opacity: 1; transform: translateY(0); }
   • Apply .animate-in to every section, heading, paragraph, card, and image.
   • Stagger siblings with nth-child delays (0ms, 100ms, 200ms, 300ms).
   • html { scroll-behavior: smooth }

10. DETAILS & MICRO-INTERACTIONS
    • Parallax on hero background (JS scroll event, backgroundPositionY).
    • Buttons/links: hover = color shift + subtle shadow.
    • Footer: event name, date_display from eventBrief, footer_note.

═══ TECHNICAL REQUIREMENTS ═══
• Tailwind CDN in <head> + Google Fonts link + custom <style> for brand CSS.
• All JS in one <script> block before </body>.
• ZERO horizontal scroll. overflow-x: hidden on body.
• All images: width: 100%; height: auto; object-fit: cover. NEVER fixed px widths.
• NO placeholder text: if date is unknown use "Date TBA", never "[Insert Date]" or "[...]".
• Alt text on every <img> tag — use the image's visual description or event context.
${imagePlacementBlock ? `USE ALL PROVIDED IMAGES — every image must appear somewhere in the page:\n${imagePlacementBlock}` : ""}`;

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

REVIEW CHECKLIST — fix every item that fails:

□ Nav bar: Is there a sticky navigation bar at the top with working anchor links and a CTA button?
□ CTA button: Is there at least one prominent call-to-action button in the hero? Is it styled (not a plain link)?
□ Tailwind CDN: Is <script src="https://cdn.tailwindcss.com"></script> in <head>?
□ Typography: Google Fonts loaded? High-quality serif + sans? Dramatic hierarchy? All sizes use clamp()?
□ Hero: Full 100vh? Compelling background + text overlay? Animated text entrance? Scroll indicator?
□ Gradient overlay bug: Does the hero use literal rgba(0,0,0,0.55) values? rgba(var(--color),0.4) is INVALID CSS — replace with literal values.
□ Animation initial state: Do animated elements have opacity: 0 set in CSS BEFORE JS adds the "visible" class? If .animate-in elements start visible, the animation is broken — fix it.
□ Color variety: Do sections have varied backgrounds? NOT every other section the same "accent" color — fix monotonous alternating patterns.
□ Layout variety: Are there at least 3 sections with 2-column side-by-side layouts (text + image)?
□ Section depth: Does each section body have at least 2 sentences? No single-sentence stubs.
□ Gallery: ${hasImages && galleryImages.length > 0 ? `Do images [${galleryImages.map((img) => "images/" + img.filename).join(", ")}] appear in a dark-background masonry grid?` : "Is there a visually rich accent section?"}
□ Placeholders: Zero instances of [Insert Date], [TBD], lorem ipsum, or generic placeholder text. Use "Date TBA" if date is unknown.
□ Image alt text: Every <img> has a descriptive alt attribute (not empty, not filename).
□ Overflow: body has overflow-x: hidden? All image containers have overflow: hidden; width: 100%?
□ Responsive: 4 breakpoints covered? Scrolls cleanly on 375px phone?
${hasImages ? `□ All images used: Every image (${imageAnalyses.map((img) => "images/" + img.filename).join(", ")}) appears somewhere in the page?` : ""}

Fix ALL issues. If already excellent, return unchanged.`;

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
    const existing = await queryOne(`SELECT id FROM sites WHERE name = $1`, [projectName]);
    if (existing) {
      throw new Error(`A test deployment named "${projectName}" already exists. Delete it first.`);
    }
    const sitePath = path.join(TEST_SITES_DIR, projectName);
    writeSiteFiles(sitePath, refined, imageAnalyses);

    const port = await nextAvailablePort();
    const pid = startTestServer(sitePath, port);
    await saveRegistryEntry(session.userId, projectName, port, pid);
    await new Promise((r) => setTimeout(r, 600));

    const genEnd = new Date();
    session.log(`Generation completed at ${genEnd.toLocaleTimeString()} (${((genEnd - genStart) / 1000).toFixed(1)}s total).`);
    session.done({ mode: "test", name: projectName, previewUrl: `/preview/${projectName}/` });
  } else {
    session.log("Creating Vercel deployment…");
    const files = buildVercelFiles(refined, imageAnalyses);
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
  const { sites } = await loadRegistry();
  const site = sites.find((s) => s.name === name);
  if (!site) throw new Error(`Test site "${name}" not found`);

  // n=3 triggers terminal mode on the client (n<=2 is chat/Q&A mode)
  session.pass(3, `Pushing "${site.name}" to Vercel production…`);

  const sitePath = path.join(TEST_SITES_DIR, site.name);
  const files = [];
  for (const filename of ["index.html", "style.css", "script.js"]) {
    const fp = path.join(sitePath, filename);
    if (fs.existsSync(fp)) {
      files.push({ file: filename, data: Buffer.from(fs.readFileSync(fp, "utf-8"), "utf-8").toString("base64"), encoding: "base64" });
    }
  }
  const imagesDir = path.join(sitePath, "images");
  if (fs.existsSync(imagesDir)) {
    for (const img of fs.readdirSync(imagesDir)) {
      const imgData = fs.readFileSync(path.join(imagesDir, img)).toString("base64");
      files.push({ file: `images/${img}`, data: imgData, encoding: "base64" });
    }
  }
  if (!files.some(f => f.file === "index.html")) throw new Error(`Site files not found for "${name}"`);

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

// ── Claude API pipeline ────────────────────────────────────────────────────────

async function runPipelineClaude(session, topic, mode, name, images = []) {
  if (!anthropic) {
    session.error("Claude API is not available — ANTHROPIC_API_KEY is not set in .env");
    return;
  }
  if (session.aborted) return;
  const genStart = new Date();
  session.log(`Claude API generation started at ${genStart.toLocaleTimeString()}.`);

  // ── Pre-phase: Analyze images with Claude Vision ────────────────────────────
  let imageAnalyses = [];
  if (images.length > 0) {
    const normalized = [];
    for (const img of images) {
      try { normalized.push(await normalizeImage(img)); }
      catch (err) { session.log(`Skipping ${img.filename}: ${err.message}`); }
    }
    images = normalized;

    session.log(`Claude Vision: analyzing ${images.length} photo${images.length > 1 ? "s" : ""}…`);
    session.send({ type: "image-analysis-start", total: images.length });

    for (let i = 0; i < images.length; i++) {
      if (session.aborted) return;
      const img = images[i];
      session.send({ type: "photo-analyzing", current: i + 1, total: images.length, filename: img.filename });

      let analysis = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const { text: raw } = await analyzeImageWithClaude(img.data, img.mimeType);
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

  const imageContextBlock = imageAnalyses.length > 0
    ? `\n\nUploaded photos (${imageAnalyses.length} image${imageAnalyses.length > 1 ? "s" : ""}):\n` +
      imageAnalyses.map((img, i) =>
        `Photo ${i + 1} — "${img.filename}"\n` +
        `  Description: ${img.analysis.visual_description ?? "N/A"}\n` +
        `  Mood: ${img.analysis.mood ?? "N/A"} | Energy: ${img.analysis.energy_level ?? "N/A"}\n` +
        `  Colors: ${(img.analysis.dominant_colors ?? []).join(", ") || "N/A"}\n` +
        `  Recommended placement: ${img.analysis.recommended_placement ?? "gallery"}\n` +
        `  Design notes: ${img.analysis.design_notes ?? "N/A"}`
      ).join("\n\n")
    : "";

  const imagePlacementBlock = imageAnalyses.length > 0
    ? `\n\nImage assets (use as src="images/filename"):\n` +
      imageAnalyses.map((img) =>
        `images/${img.filename} → placement: ${img.analysis.recommended_placement ?? "gallery"}, mood: ${img.analysis.mood ?? "N/A"}, colors: ${(img.analysis.dominant_colors ?? []).join(", ") || "N/A"}, notes: ${img.analysis.design_notes ?? "N/A"}`
      ).join("\n") +
      `\n\nYou MUST use every image somewhere in the page. Reference as <img src="images/filename.ext" alt="..."> or as CSS background-image. Do NOT base64-embed.`
    : "";

  // ── Pass 1 — Clarification round 1 ─────────────────────────────────────────
  session.pass(1, "Generating clarification questions…");
  const { text: r1Raw } = await callClaude(
    CLAUDE_MODEL,
    `You are a warm, caring event page creator. Ask 4-5 specific, genuinely curious follow-up questions to build a complete, personal picture of the event. Never ask about anything already mentioned. Cover: who's being honored, the atmosphere they're going for, key moments to capture, any traditions or cultural elements, and the one detail that makes this event uniquely theirs. Sound like a thoughtful friend, not a form.`,
    `Create an event page for:\n\n"${topic}"\n\nAsk 4-5 warm, specific follow-up questions.`,
    (t) => session.stream(t)
  );
  if (session.aborted) return;
  session.question(r1Raw.trim());
  const r1Answer = await session.waitForAnswer();
  if (session.aborted || r1Answer === null) return;

  // ── Pass 2 — Clarification round 2 ─────────────────────────────────────────
  session.pass(2, "Checking if deeper details are needed…");
  const { text: r2Raw } = await callClaude(
    CLAUDE_MODEL,
    `You are a warm event page creator. Given the description and answers, decide: do you need 1-2 deeper questions about emotional moments, specific people, or sensory details that would make the page truly unforgettable? If you have enough, respond with exactly one word: SKIP`,
    `Original event:\n"${topic}"\n\nRound 1 answers:\n${r1Answer}\n\nSKIP or ask 1-2 deeper questions.`,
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

  // ── Pass 3 — Brand Identity Brief ──────────────────────────────────────────
  session.pass(3, "Creating brand identity brief…");
  const brandSystem = `You are a senior creative director at a premium design agency. Given an event description, produce a detailed brand identity brief that will guide all design and copy decisions. Output ONLY valid JSON — no markdown fences, no explanation.
{
  "event_type": "",
  "tone": "",
  "cultural_context": "",
  "key_people": [],
  "traditions": [],
  "palette": ["#hex1", "#hex2", "#hex3", "#hex4"],
  "mood": "",
  "visual_theme_name": "",
  "visual_theme_description": "",
  "typography_rationale": "",
  "color_psychology": "",
  "layout_philosophy": "",
  "section_types": [],
  "emotional_core": "",
  "do_not_say": [],
  "audience": "",
  "date_display": "",
  "location": "",
  "cta_primary": { "label": "", "url": "#tickets" },
  "schedule": [{ "time": "", "activity": "" }],
  "sensitivity": ""
}
Rules:
- "visual_theme_name": a poetic 2-3 word name for this event's design theme (e.g. "Golden Homecoming", "Wild Roots", "Urban Bloom").
- "visual_theme_description": 2-3 sentences describing how the theme looks, feels, and what it communicates.
- "typography_rationale": which font pairing to use and why it fits this specific event.
- "color_psychology": how each palette color will be used and what emotion it evokes.
- "layout_philosophy": the overall structural approach (e.g. "editorial magazine-style", "intimate journal", "festival poster energy").
- "emotional_core": the single most important feeling the page must evoke.
- "date_display": formatted date string. Use "Date TBA" if unknown — NEVER "[Insert Date]".
- "schedule": 4-6 key moments/activities with times.${imageAnalyses.length > 0 ? " Derive palette from the uploaded photo colors." : ""}`;

  let eventBrief;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { text: brandRaw } = await callClaude(CLAUDE_MODEL, brandSystem, fullContext, (t) => session.stream(t));
      eventBrief = safeParseJSON(brandRaw);
      if (eventBrief) break;
    } catch {
      if (attempt === 2) throw new Error("Failed to parse brand identity brief");
    }
  }
  if (session.aborted) return;

  // ── Pass 4 — Copywriting ────────────────────────────────────────────────────
  session.pass(4, "Writing copy & narrative…");
  const copySystem = `You are an award-winning event copywriter with a gift for making people feel something. You write with warmth, specificity, and poetry — never generic, never corporate. Transform raw event details into copy that makes people want to be there. Output ONLY valid JSON — no markdown fences, no explanation.
{
  "page_title": "",
  "meta_description": "",
  "og_title": "",
  "og_description": "",
  "hero_headline": "",
  "hero_subheading": "",
  "story_paragraphs": [],
  "pull_quotes": [],
  "cta_label": "",
  "nav_links": [{ "label": "", "anchor": "" }],
  "sections": [{ "heading": "", "body": "", "image_hint": "" }],
  "schedule_intro": "",
  "footer_note": ""
}
Rules:
- "story_paragraphs": exactly 3 paragraphs, each 4-6 full sentences. Vivid, specific, emotionally resonant. Do not summarize — transport the reader.
- "pull_quotes": 3 short, memorable statements (can be attributed to key people or written as event poetry). Make them quotable.
- "cta_label": irresistible button text (e.g. "Save My Spot", "I'm In", "Reserve My Seat").
- "nav_links": 5-6 section navigation links.
- "sections": 4-5 sections. Each "body" is 2-3 punchy, vivid sentences — no filler. "image_hint" describes the ideal photo type for this section.
- "og_title" and "og_description": optimized for social sharing (Twitter/Facebook preview).
- "footer_note": a single warm, memorable closing line — something the host would say at the end of the night.`;

  let contentDoc;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { text: copyRaw } = await callClaude(
        CLAUDE_MODEL,
        copySystem,
        `Brand identity brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nFull context:\n${fullContext}`,
        (t) => session.stream(t)
      );
      contentDoc = safeParseJSON(copyRaw);
      if (contentDoc) break;
    } catch {
      if (attempt === 2) throw new Error("Failed to parse content document");
    }
  }
  if (session.aborted) return;

  // ── Pass 5 — Build HTML ─────────────────────────────────────────────────────
  session.pass(5, "Building the page…");

  const hasImages = imageAnalyses.length > 0;
  const heroImage = imageAnalyses.find((img) => img.analysis.recommended_placement === "hero")
    ?? imageAnalyses.find((img) => img.analysis.recommended_placement === "background")
    ?? (hasImages ? imageAnalyses[0] : null);
  const galleryImages = imageAnalyses.filter((img) =>
    ["gallery", "detail", "sidebar"].includes(img.analysis.recommended_placement)
  );

  const claudeHtmlSystem = `You are a world-class frontend developer and visual designer. Your job: create a breathtaking event page that feels like it was made by a premium design studio. This page must be beautiful, emotional, and functional. Output ONLY a single complete index.html — no markdown fences, nothing before <!DOCTYPE or after </html>.

═══ CREATIVE BRIEF ═══
Visual theme: ${eventBrief.visual_theme_name ?? ""} — ${eventBrief.visual_theme_description ?? ""}
Emotional core: ${eventBrief.emotional_core ?? ""}
Layout philosophy: ${eventBrief.layout_philosophy ?? ""}
Typography: ${eventBrief.typography_rationale ?? ""}
Color psychology: ${eventBrief.color_psychology ?? ""}

Let these guide every decision. Don't just follow a checklist — create something that embodies this theme.

═══ HEAD ═══
<script src="https://cdn.tailwindcss.com"></script>
<link href="https://fonts.googleapis.com/css2?family=..."> (choose fonts matching typography_rationale)
<style> (only for: CSS custom properties, keyframe animations, hero parallax, custom decorative elements)
Open Graph meta tags: og:title, og:description, og:image placeholder.

Use Tailwind utility classes for all layout, spacing, grid, and flex. Keep <style> minimal.

═══ STICKY NAV ═══
Position: fixed top-0, full width. Backdrop blur + semi-transparent dark bg. Brand name left, nav links right.
Nav links from content.nav_links. Include a CTA button in the nav (content.cta_label).
Mobile: hamburger → slide-down menu (functional JS).
JS: add scrolled class on scroll to deepen background.

═══ HERO (100vh) ═══
${heroImage ? `Background: images/${heroImage.filename} (background-size: cover, background-position: center).` : "Background: dramatic multi-stop gradient using palette colors."}
Overlay: linear-gradient with literal rgba() values — e.g. rgba(0,0,0,0.6) — NEVER rgba(var(--x), 0.4).
Content: hero_headline (huge, display font), hero_subheading, then a CTA button (cta_label, styled prominently).
Animations: headline fades+slides up, subheading follows (200ms delay), button follows (400ms delay).
Scroll indicator: bouncing arrow at bottom.

═══ SECTIONS ═══
Build all sections from content.sections. Each section needs:
1. Varied background: rotate through — white, light gradient, dark, image-backed, palette-tinted. NEVER monotonous alternating.
2. Varied layout: at least 3 sections use 2-column grid (text + image). Alternate image position.
3. Wave or diagonal SVG dividers between major section transitions (2-3 of them).
4. Pull quotes from content.pull_quotes placed naturally as full-width breaks between sections.
5. Include a Schedule/Timeline section (use eventBrief.schedule) with styled time entries.

Image-paired sections — use Tailwind "grid md:grid-cols-2 gap-12 items-center":
${hasImages && imageAnalyses.length > 1 ? imageAnalyses.slice(1, Math.min(5, imageAnalyses.length)).map((img, i) => `  Section ${i+1}: images/${img.filename}`).join("\n") : "  Use background images from the provided set."}

═══ GALLERY ═══
${hasImages && galleryImages.length > 0 ? `Images: ${galleryImages.map(img => "images/" + img.filename).join(", ")}
Dark-background section. CSS grid masonry layout:
≤480px: 1 col | 481-768px: 2 col | 769-1280px: 3 col | 1281px+: 4 col
Images: width: 100%; object-fit: cover; border-radius: 16px; hover scale(1.04) 200ms ease.` : "Create a visually rich decorative section with CSS patterns and palette colors."}

═══ SCROLL ANIMATIONS ═══
CSS initial state (REQUIRED — without this, animation is broken):
.animate-in { opacity: 0; transform: translateY(28px); transition: opacity 0.7s ease, transform 0.7s ease; }
.animate-in.visible { opacity: 1; transform: translateY(0); }
Apply .animate-in to every section, heading, paragraph, image, and card.
IntersectionObserver adds "visible" when element enters viewport. Stagger nth-child delays.

═══ TECHNICAL ═══
• All CSS in <style> for brand rules; Tailwind for layout.
• All JS in one <script> before </body>.
• overflow-x: hidden on body.
• All images: width: 100%; height: auto; object-fit: cover. No fixed pixel widths.
• ALL images must appear somewhere in the page.
• Alt text on every <img> (descriptive, not filename).
• NO placeholder text — use "Date TBA" for unknown dates, never "[Insert Date]".
• JSON-LD structured data: <script type="application/ld+json">{"@type":"Event",...}</script>
${imagePlacementBlock ? `\n${imagePlacementBlock}` : ""}`;

  const { text: rawHtml } = await callClaude(
    CLAUDE_MODEL,
    claudeHtmlSystem,
    `Brand brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}`,
    (t) => session.stream(t),
    48000,
    true
  );
  if (session.aborted) return;

  let html = rawHtml.trim();
  if (html.startsWith("```")) html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();

  const projectName = sanitizeName(name);

  if (mode === "test") {
    const existing = await queryOne(`SELECT id FROM sites WHERE name = $1`, [projectName]);
    if (existing) {
      throw new Error(`A test deployment named "${projectName}" already exists. Delete it first.`);
    }
    const sitePath = path.join(TEST_SITES_DIR, projectName);
    writeSiteFiles(sitePath, html, imageAnalyses);

    const port = await nextAvailablePort();
    const pid = startTestServer(sitePath, port);
    await saveRegistryEntry(session.userId, projectName, port, pid);
    await new Promise((r) => setTimeout(r, 600));

    const genEnd = new Date();
    session.log(`Claude generation completed at ${genEnd.toLocaleTimeString()} (${((genEnd - genStart) / 1000).toFixed(1)}s total).`);
    session.done({ mode: "test", name: projectName, previewUrl: `/preview/${projectName}/` });
  } else {
    session.log("Creating Vercel deployment…");
    const files = buildVercelFiles(html, imageAnalyses);
    const deployment = await createDeployment(projectName, files);
    session.log(`Deployment ID: ${deployment.id} — State: ${deployment.readyState ?? deployment.state}`);
    session.log("Waiting for deployment to become READY…");

    while (true) {
      if (session.aborted) return;
      const info = await getDeploymentStatus(deployment.id);
      session.status(info.readyState);
      if (info.readyState === "READY") {
        const genEnd = new Date();
        session.log(`Claude generation completed at ${genEnd.toLocaleTimeString()} (${((genEnd - genStart) / 1000).toFixed(1)}s total).`);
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

// ── End-user pipeline (Claude API only) ───────────────────────────────────────

// Find a section/div by ID, returning its { start, end } indices in the HTML string.
function findSectionById(html, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const openPattern = new RegExp(`<(\\w+)[^>]*\\sid=["']${escaped}["'][^>]*>`, "i");
  const match = openPattern.exec(html);
  if (!match) return null;
  const tagName = match[1].toLowerCase();
  const start = match.index;
  let pos = match.index + match[0].length;
  let depth = 1;
  while (pos < html.length && depth > 0) {
    const lo = html.toLowerCase();
    const nextOpen = lo.indexOf(`<${tagName}`, pos);
    const nextClose = lo.indexOf(`</${tagName}>`, pos);
    if (nextClose === -1) break;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      pos = nextOpen + tagName.length + 1;
    } else {
      depth--;
      if (depth === 0) {
        const end = nextClose + tagName.length + 3;
        return { start, end };
      }
      pos = nextClose + tagName.length + 3;
    }
  }
  return null;
}

function applyEuPatch(html, patches) {
  for (const patch of patches) {
    switch (patch.op) {
      case "replace-css-var": {
        const v = patch.var.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        html = html.replace(new RegExp(`(--${v}\\s*:\\s*)[^;]+;`, "g"), `$1${patch.value};`);
        break;
      }
      case "replace-section": {
        const loc = findSectionById(html, patch.id);
        if (loc) html = html.slice(0, loc.start) + patch.html + html.slice(loc.end);
        break;
      }
      case "insert-after-id": {
        const loc = findSectionById(html, patch.id);
        if (loc) html = html.slice(0, loc.end) + "\n" + patch.html + html.slice(loc.end);
        break;
      }
      case "delete-id": {
        const loc = findSectionById(html, patch.id);
        if (loc) html = html.slice(0, loc.start) + html.slice(loc.end);
        break;
      }
      case "replace-style-prop": {
        const sel = patch.selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const prop = patch.property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        html = html.replace(
          new RegExp(`(${sel}\\s*\\{[^}]*?)(${prop}\\s*:\\s*)[^;]+;`, "gs"),
          `$1$2${patch.value};`
        );
        break;
      }
    }
  }
  return html;
}

function replaceElementText(html, elementId, newText) {
  const escaped = elementId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const openPattern = new RegExp(
    `(<(?:h[1-6]|p|span|li|a|div|button|label|td|th|dt|dd|figcaption|blockquote|cite|small|strong|em|b|i)[^>]*\\sid=["']${escaped}["'][^>]*>)`,
    "i"
  );
  const openMatch = openPattern.exec(html);
  if (!openMatch) return html;

  const tagMatch = openMatch[1].match(/^<(\w+)/);
  if (!tagMatch) return html;
  const tagName = tagMatch[1].toLowerCase();
  const contentStart = openMatch.index + openMatch[1].length;

  let pos = contentStart;
  let depth = 1;
  let end = -1;
  const lHtml = html.toLowerCase();
  while (pos < html.length && depth > 0) {
    const nextOpen = lHtml.indexOf(`<${tagName}`, pos);
    const nextClose = lHtml.indexOf(`</${tagName}>`, pos);
    if (nextClose === -1) break;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      pos = nextOpen + tagName.length + 1;
    } else {
      depth--;
      if (depth === 0) {
        end = nextClose;
      } else {
        pos = nextClose + tagName.length + 3;
      }
    }
  }
  if (end === -1) return html;

  const innerContent = html.slice(contentStart, end);
  const safeText = newText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  if (!/<[a-z]/i.test(innerContent)) {
    return html.slice(0, contentStart) + safeText + html.slice(end);
  }
  const lastTagEnd = innerContent.lastIndexOf(">");
  if (lastTagEnd !== -1 && lastTagEnd < innerContent.length - 1) {
    return html.slice(0, contentStart) + innerContent.slice(0, lastTagEnd + 1) + safeText + html.slice(end);
  }
  const firstTagStart = innerContent.indexOf("<");
  if (firstTagStart > 0) {
    return html.slice(0, contentStart) + safeText + innerContent.slice(firstTagStart) + html.slice(end);
  }
  return html;
}


function deleteByOuterHTML(html, outerHTML) {
  if (!outerHTML) return html;
  const idx = html.indexOf(outerHTML);
  if (idx === -1) return html;
  // Also eat a trailing newline so we don't leave blank lines
  const after = html[idx + outerHTML.length] === '\n' ? 1 : 0;
  return html.slice(0, idx) + html.slice(idx + outerHTML.length + after);
}

function replaceInnerHTML(html, oldInnerHTML, newInnerHTML, parentId) {
  if (!oldInnerHTML || oldInnerHTML === newInnerHTML) return html;
  if (parentId) {
    const loc = findSectionById(html, parentId);
    if (loc) {
      const section = html.slice(loc.start, loc.end);
      const idx = section.indexOf(oldInnerHTML);
      if (idx !== -1) {
        const updated = section.slice(0, idx) + newInnerHTML + section.slice(idx + oldInnerHTML.length);
        return html.slice(0, loc.start) + updated + html.slice(loc.end);
      }
    }
  }
  const idx = html.indexOf(oldInnerHTML);
  if (idx === -1) return html;
  return html.slice(0, idx) + newInnerHTML + html.slice(idx + oldInnerHTML.length);
}

async function processEuPhotos(session, files) {
  if (!files?.length) return;
  const toProcess = [];
  for (const f of files) {
    const m = f.dataUrl?.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) continue;
    toProcess.push({ filename: f.name, data: m[2], mimeType: m[1] });
  }
  if (!toProcess.length) return;

  session.euAnalyzing(0, toProcess.length);
  const normalized = [];
  for (const img of toProcess) {
    try { normalized.push(await normalizeImage(img)); }
    catch (e) { console.error(`[EU] Skip ${img.filename}: ${e.message}`); }
  }

  for (let i = 0; i < normalized.length; i++) {
    if (session.aborted) return;
    session.euAnalyzing(i, normalized.length);
    const img = normalized[i];
    let analysis = null;
    let imgUsage = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text: raw, usage, model: vModel, provider: vProvider } = await callLLM('vision', null, null, null, 1024, { imageContent: { base64: img.data, mimeType: img.mimeType } });
        imgUsage = { usage, model: vModel, provider: vProvider };
        try { analysis = safeParseJSON(raw); } catch { /* retry */ }
        if (analysis) break;
      } catch (e) {
        if (attempt === 2) console.error(`[EU] Vision error for ${img.filename}: ${e.message}`);
      }
    }
    if (imgUsage) trackUsage(session.chatSessionId, session.userId, 'image_analysis', imgUsage.usage, imgUsage.model, { filename: img.filename }, imgUsage.provider).catch(() => {});
    const finalAnalysis = analysis ?? { recommended_placement: "gallery", mood: "celebratory", dominant_colors: [], design_notes: "" };
    session.euImageAnalyses.push({
      filename: img.filename, data: img.data, mimeType: img.mimeType,
      analysis: finalAnalysis,
    });
    await saveImageAnalysisRecord(session.chatSessionId, { filename: img.filename, mimeType: img.mimeType, analysis: finalAnalysis }, i);
    session.euAnalyzing(i + 1, normalized.length);
  }
}

const EU_CONVERSATION_SYSTEM = `You are a warm, enthusiastic assistant helping someone create a beautiful event website. Ask ONE focused question at a time. Be conversational and encouraging — never clinical or form-like.

QUESTION ORDER — follow this priority strictly:
1. Photos first (ALWAYS ask as your very first question using "photo-upload" type)
2. Event name (if not obvious from their description)
3. Event type / occasion
4. Vibe / atmosphere
5. Color preference
6. Date
7. Start time (what time does the event start? Use "radio" with time-of-day options + other=true for custom time)
8. Location
9. Sections to include on the website (use "checkbox" type — suggest relevant sections based on the event type)
10. Section follow-ups — after the user answers the sections question, ask a targeted follow-up for each selected section that still has gaps. Ask one at a time:
   - Schedule / Agenda → "What's on the schedule? (e.g. 7pm doors, 8pm show, 10pm after-party)"
   - RSVP / Registration → "Do you have an RSVP link, or should I add a placeholder?"
   - Sponsors / Partners → "Do you have any sponsors or partners to feature? If not, we can skip this section."
   - Venue / Getting There → "What's the venue address or area? Any parking or transit tips?"
   - Team Profiles / About the People → "Who should be featured? Just names, or do you have descriptions too?"
   - Prizes / Awards → "What are the prizes or awards being given out?"
   - Rules → "Any key rules or requirements guests should know?"
   - Gallery → skip if photos already uploaded; otherwise ask "Do you have photos to share? You can upload them now or we can leave the gallery empty for now."
   - FAQ → "What are the most common questions guests might have?"
   - About the [Event] / Our Story → "Is there a story behind this event worth sharing?"
   If a section clearly needs no extra info (e.g. a simple countdown or hero), skip its follow-up.
11. Guest count / scale

Minimum info to collect before declaring done: event name, event type, approximate date, start time, location (even vague), vibe/tone, color preference, sections.
Nice to have: guest count, RSVP link, special notes.
After collecting minimum info + section follow-ups (or 14 questions total), set done: true. Skip questions if the user already answered them.

ALWAYS return valid JSON in exactly this format (no prose, no markdown fences):
{
  "done": false,
  "question": {
    "id": "snake_case_unique_id",
    "type": "text|radio|checkbox|mood-board|color|date|location|guest-count|toggle|photo-upload",
    "label": "The question",
    "sublabel": "Optional helpful hint",
    "options": [{ "value": "val", "label": "Label", "emoji": "🎉", "color": "#hex" }],
    "other": true,
    "other_label": "Something else..."
  },
  "context_so_far": "1–2 sentence running summary"
}
OR when done:
{
  "done": true,
  "question": null,
  "context_so_far": "Complete summary with: event name, type, date, start time, location, vibe, colors, sections, guest count, any special details."
}

Type rules:
- "text": no options, open input. Use for: event name, open descriptions.
- "radio": 3–5 options + other=true. Use for: single-pick choices (including start time).
- "checkbox": 4–6 options + other=true. Use for: multi-select features, sections to include.
- "mood-board": 4–6 options with emoji. No other needed. Use for: vibe/atmosphere.
- "color": 4–6 options each with a "color" hex field. other=true → color palette picker. Use for: color theme.
- "date": 3–4 options ("This weekend", "In 2–3 weeks", "Next month", "I'll set it later") + other=true → date picker.
- "location": 3–4 options ("At a venue", "Outdoor space", "Virtual/online", "Still deciding") + other=true → text input.
- "guest-count": exactly 5 options (Intimate <25, Small 25–75, Medium 75–300, Large 300+, Online only). No other.
- "toggle": 2 options only (Yes / Not yet). Use for: RSVP link, logo, sponsors.
- "photo-upload": no options needed. Use ONLY for the photos question (always first). Label should warmly invite them to share event photos using the upload button.
Make options concrete and evocative, not generic.

SECTIONS question guidance — tailor checkbox options to the event type. Keep it lean: suggest only what genuinely fits. Examples:
- For sports/tournaments: Schedule & Brackets, Team Profiles, Gallery, Registration/Sign-up, Sponsors, Venue & Directions, Results/Standings, About the Tournament
- For weddings: Our Story, Schedule, Gallery, RSVP, Registry, Travel & Stay, Wedding Party, FAQ
- For conferences: Agenda, Speakers, Sponsors, Register, Venue, FAQ, About
- For birthdays/parties: About the Celebration, Schedule, Gallery, RSVP, Gift Registry, Getting There
- For simple invites or one-off events (party, dinner, casual gathering): suggest only 4 options — hero/details are always included, so focus on: Gallery, RSVP, Schedule, About. Fewer choices = tighter site.
- For post-event / keepsake / relive pages (memoir, milestone recap, graduation): suggest 6–8 options, pre-select as many as make sense — these pages earn their length.
Always include other=true.`;

async function suggestMoreOptions(session, questionId, questionLabel, questionType, multi, existingValues) {
  const typeHint = questionType === 'mood-board'
    ? 'vibe/atmosphere mood options with emoji'
    : multi ? 'multi-select checkbox options' : 'single-select radio options';
  const system = `You generate additional question options for an event website questionnaire. Return ONLY a valid JSON array with no prose or markdown. Each element: {"value":"snake_case","label":"Display Label","emoji":"optional_emoji"}.`;
  const prompt = `Generate 4 more ${typeHint} for the question: "${questionLabel}"\nAlready shown values (do NOT repeat): ${existingValues.join(', ') || 'none'}\nMake options concrete, evocative, and varied. No duplicates.`;
  try {
    const { text: raw, usage, model, provider } = await callLLM('suggest', system, null, null, 512, { messages: [{ role: "user", content: prompt }] });
    trackUsage(session.chatSessionId, session.userId, 'suggest_more_options', usage, model, null, provider).catch(() => {});
    const options = safeParseJSON(raw);
    if (!Array.isArray(options)) throw new Error("Expected array");
    session.send({ type: 'eu-more-options', questionId, options, multi, questionType });
  } catch (e) {
    console.error("[EU] suggestMoreOptions parse error:", e.message);
    session.send({ type: 'eu-more-options', questionId, options: [], multi, questionType });
  }
}

// ── Chat session persistence helpers ──────────────────────────────────────────

async function saveChatMessage(chatSessionId, role, content, questionData = null) {
  try {
    await query(
      `INSERT INTO chat_messages (chat_session_id, role, content, question_data)
       VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
      [chatSessionId, role, JSON.stringify(content), questionData ? JSON.stringify(questionData) : null]
    );
  } catch (e) {
    console.error("[db] saveChatMessage failed:", e.message);
  }
}

async function saveHistorySnapshot(chatSessionId, index, euHistory) {
  try {
    await query(
      `INSERT INTO session_snapshots (chat_session_id, snapshot_index, eu_history)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (chat_session_id, snapshot_index) DO UPDATE SET eu_history = EXCLUDED.eu_history`,
      [chatSessionId, index, JSON.stringify(euHistory)]
    );
  } catch (e) {
    console.error("[db] saveHistorySnapshot failed:", e.message);
  }
}

async function saveImageAnalysisRecord(chatSessionId, img, sortOrder) {
  try {
    await query(
      `INSERT INTO image_analyses (chat_session_id, filename, mime_type, analysis, sort_order)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [chatSessionId, img.filename, img.mimeType ?? "image/jpeg", JSON.stringify(img.analysis ?? {}), sortOrder]
    );
  } catch (e) {
    console.error("[db] saveImageAnalysisRecord failed:", e.message);
  }
}

async function loadOrCreateChatSession(session, specificId = null) {
  try {
    // When specificId is provided, load that exact session (ownership verified).
    // Otherwise fall back to the most recent non-idle session for this user.
    const existing = specificId
      ? await queryOne(
          `SELECT cs.id, cs.state, cs.eu_context, cs.eu_raw_html, cs.eu_brand_brief,
                  cs.eu_gen_id, cs.event_hint, cs.site_id, cs.eu_build_step, cs.eu_copy_doc,
                  s.name AS site_name, s.vercel_url AS site_vercel_url, s.published_at AS site_published_at
           FROM chat_sessions cs
           LEFT JOIN sites s ON s.id = cs.site_id
           WHERE cs.id = $1 AND cs.user_id = $2`,
          [specificId, session.userId]
        )
      : await queryOne(
          `SELECT cs.id, cs.state, cs.eu_context, cs.eu_raw_html, cs.eu_brand_brief,
                  cs.eu_gen_id, cs.event_hint, cs.site_id, cs.eu_build_step, cs.eu_copy_doc,
                  s.name AS site_name, s.vercel_url AS site_vercel_url, s.published_at AS site_published_at
           FROM chat_sessions cs
           LEFT JOIN sites s ON s.id = cs.site_id
           WHERE cs.user_id = $1 AND cs.state != 'idle'
           ORDER BY cs.updated_at DESC LIMIT 1`,
          [session.userId]
        );

    if (existing) {
      session.chatSessionId = existing.id;
      session.euContext = existing.eu_context ?? null;
      session.euRawHtml = existing.eu_raw_html ?? null;
      session.euBrandBrief = existing.eu_brand_brief ?? null;
      session.euGenId = existing.eu_gen_id ?? 0;
      session.euEventHint = existing.event_hint ?? null;
      session.euBuildStep = existing.eu_build_step ?? null;
      session.euCopyDoc   = existing.eu_copy_doc ?? null;
      if (existing.site_name) session.euSiteName = existing.site_name;
      if (existing.site_id) session.euSiteId = existing.site_id;

      // Rebuild euHistory from saved messages
      const messages = await query(
        `SELECT role, content, question_data FROM chat_messages
         WHERE chat_session_id = $1 ORDER BY created_at`,
        [existing.id]
      );
      session.euHistory = messages.map((m) => ({
        role: m.role,
        content: (() => {
          if (typeof m.content !== "string") return m.content;
          try { return JSON.parse(m.content); } catch { return m.content; }
        })(),
      }));

      // Rebuild euHistorySnapshots
      const snapshots = await query(
        `SELECT snapshot_index, eu_history FROM session_snapshots
         WHERE chat_session_id = $1 ORDER BY snapshot_index`,
        [existing.id]
      );
      session.euHistorySnapshots = [];
      for (const snap of snapshots) {
        const hist = (() => {
          if (typeof snap.eu_history !== "string") return snap.eu_history;
          try { return JSON.parse(snap.eu_history); } catch { return snap.eu_history; }
        })();
        session.euHistorySnapshots[snap.snapshot_index] = hist;
      }

      // Rebuild image analyses (metadata only, no base64)
      const analyses = await query(
        `SELECT filename, mime_type, analysis FROM image_analyses
         WHERE chat_session_id = $1 ORDER BY sort_order`,
        [existing.id]
      );
      session.euImageAnalyses = analyses.map((a) => ({
        filename: a.filename,
        mimeType: a.mime_type,
        data: null, // base64 not stored in DB
        analysis: typeof a.analysis === "string" ? JSON.parse(a.analysis) : a.analysis,
      }));

      // Send resume payload to client
      // Only expose the preview URL when in a state where the linked site was produced
      // by this conversation. During planning/building the site_id may still point to a
      // previous site, so sending the URL would load the wrong canvas.
      const sitePreviewUrl =
        (existing.state === "revision" || existing.state === "done") && existing.site_name
          ? `/preview/${existing.site_name}/`
          : null;
      // When switching to a specific session, bump updated_at so it auto-resumes next time.
      if (specificId) {
        await query(`UPDATE chat_sessions SET updated_at = now() WHERE id = $1`, [existing.id]);
      }

      const inRevision = existing.state === "revision" || existing.state === "done";
      session.send({
        type: "eu-resume",
        chatSessionId: session.chatSessionId,
        state: existing.state,
        euHistory: session.euHistory,
        sitePreviewUrl,
        eventHint: existing.event_hint ?? null,
        vercelUrl: inRevision ? (existing.site_vercel_url ?? null) : null,
        publishedAt: inRevision ? (existing.site_published_at ?? null) : null,
      });
      console.log(`[WS] Resumed chat session ${existing.id} (state: ${existing.state}) for user ${session.userId}`);

      // For planning/building state, re-run the conversation or resume the build
      if (!inRevision) {
        if (existing.state === "building" && session.euBuildStep) {
          // Resume the build pipeline from the last completed checkpoint step
          const genId = ++session.euGenId;
          session.busy = true;
          console.log(`[WS] Resuming build from step '${session.euBuildStep}' for session ${existing.id}`);
          runEuBuild(session, genId, session.euBuildStep)
            .catch((e) => { console.error("[WS] Resume build error:", e); session.buildFailed = true; session.euError(e.message); });
        } else {
          const lastMsg = session.euHistory[session.euHistory.length - 1];
          if (lastMsg?.role === "assistant") {
            let pendingParsed = null;
            try {
              const raw = typeof lastMsg.content === "string" ? lastMsg.content : JSON.stringify(lastMsg.content);
              pendingParsed = safeParseJSON(raw);
            } catch {}
            if (pendingParsed?.question && !pendingParsed.done) {
              // Count answered questions to find the right loop index
              const answeredCount = session.euHistory.filter(
                (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("Answer to")
              ).length;
              // Pop the unanswered assistant message — runEuConversation will re-add it via resumedQuestion
              session.euHistory.pop();
              const genId = ++session.euGenId;
              session.busy = true;
              runEuConversation(session, existing.event_hint ?? "", genId, answeredCount, pendingParsed)
                .then(() => { if (!session.aborted && session.euGenId === genId) return runEuBuild(session, genId); })
                .catch((e) => { console.error("[WS] Resume conversation error:", e); session.buildFailed = true; session.euError(e.message); });
            } else if (session.euContext) {
              // Conversation is complete but the build was never triggered (tab closed between
              // conversation finish and build start) — kick it off now
              const genId = ++session.euGenId;
              session.busy = true;
              console.log(`[WS] Triggering deferred build for session ${existing.id}`);
              runEuBuild(session, genId)
                .catch((e) => { console.error("[WS] Deferred build error:", e); session.buildFailed = true; session.euError(e.message); });
            }
          }
        }
      }
    } else {
      // Create a fresh chat session row
      const row = await queryOne(
        `INSERT INTO chat_sessions (user_id, state) VALUES ($1, 'idle') RETURNING id`,
        [session.userId]
      );
      session.chatSessionId = row.id;
      session.send({ type: "eu-session-created", chatSessionId: row.id });
      console.log(`[WS] Created new chat session ${row.id} for user ${session.userId}`);
    }
  } catch (e) {
    console.error("[db] loadOrCreateChatSession failed:", e.message);
    // Don't crash the WS connection — just proceed without persistence
  }
}

async function runEuConversation(session, eventHint, genId = 0, startFromIndex = 0, resumedQuestion = null) {
  if (!anthropic && !process.env.DEEPSEEK_API_KEY) { session.euError("No LLM API key configured."); return; }
  if (session.aborted || session.euGenId !== genId) return;

  if (startFromIndex === 0) {
    session.euHistory = [];
    session.euImageAnalyses = [];
    session.euContext = null;
    session.euHistorySnapshots = [];
    session.euRawHtml = null;
    session.euBrandBrief = null;
    session.euSiteName = null;
    session.euSiteId = null;
    session.euSelectedSections = null;

    // Reset DB state for a fresh conversation
    if (session.chatSessionId) {
      await query(
        `UPDATE chat_sessions SET state = 'planning', event_hint = $1, eu_gen_id = $2,
         eu_context = NULL, eu_raw_html = NULL, eu_brand_brief = NULL, site_id = NULL, updated_at = now()
         WHERE id = $3`,
        [eventHint, genId, session.chatSessionId]
      );
      await query(`DELETE FROM chat_messages WHERE chat_session_id = $1`, [session.chatSessionId]);
      await query(`DELETE FROM session_snapshots WHERE chat_session_id = $1`, [session.chatSessionId]);
      await query(`DELETE FROM image_analyses WHERE chat_session_id = $1`, [session.chatSessionId]);
    }

    const initialMsg = `Someone wants to create an event website. They said: "${eventHint}"\n\nAsk your first question. Start with what's most important and missing. Be warm and excited for them.`;
    session.euHistory.push({ role: "user", content: initialMsg });
    await saveChatMessage(session.chatSessionId, "user", initialMsg);
  }

  for (let q = startFromIndex; q < 11; q++) {
    if (session.aborted || session.euGenId !== genId) return;

    let parsed;
    if (q === startFromIndex && resumedQuestion !== null) {
      // Resuming: re-push the assistant message that was popped during resume detection,
      // and skip the LLM call — no additional DB write needed (already persisted).
      session.euHistory.push({ role: "assistant", content: JSON.stringify(resumedQuestion) });
      parsed = resumedQuestion;
    } else {
      // Serialize history content to strings before sending to Claude (after a reconnect,
      // assistant message content may be parsed objects rather than raw strings).
      const apiHistory = session.euHistory.map((m) => ({
        role: m.role,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      }));
      const { text: raw, usage: convUsage, model: convModel, provider: convProvider } = await callLLM('conversation', EU_CONVERSATION_SYSTEM, null, null, 2048, { messages: apiHistory });
      if (session.euGenId !== genId) return; // Check after async call in case of restart
      session.euHistory.push({ role: "assistant", content: raw });

      try { parsed = safeParseJSON(raw); }
      catch (e) {
        console.error("[EU] Bad conversation JSON:", e.message, raw.slice(0, 200));
        session.euError("Something went wrong parsing AI response. Please refresh and try again.");
        return;
      }

      trackUsage(session.chatSessionId, session.userId, 'conversation_turn', convUsage, convModel, {
        question_index: q,
        question_id: parsed.question?.id ?? null,
        question_label: parsed.question?.label ?? (parsed.done ? '__done__' : null),
        question_type: parsed.question?.type ?? null,
      }, convProvider).catch(() => {});

      // Persist assistant message with structured question data
      await saveChatMessage(session.chatSessionId, "assistant", raw, parsed.done ? null : parsed.question);
    }

    if (parsed.done) {
      session.euContext = parsed.context_so_far;
      await session._persistState();
      return;
    }

    // Save history snapshot before waiting for answer (enables undo to restore here)
    session.euHistorySnapshots[q] = [...session.euHistory];
    await saveHistorySnapshot(session.chatSessionId, q, session.euHistory);

    session.euQuestion(parsed.question);
    const answer = await session.waitForEuAnswer();
    if (session.euGenId !== genId || answer === null) return;

    // Capture sections selection for build-time enforcement
    if (parsed.question.type === 'checkbox' && /section/i.test(parsed.question.label)) {
      session.euSelectedSections = Array.isArray(answer)
        ? answer.filter(Boolean)
        : String(answer).split(',').map(s => s.trim()).filter(Boolean);
    }

    const answerText = Array.isArray(answer) ? answer.join(", ") : String(answer);
    const userMsg = `Answer to "${parsed.question.label}": ${answerText}${parsed.context_so_far ? `\n\n[Summary so far: ${parsed.context_so_far}]` : ""}`;
    session.euHistory.push({ role: "user", content: userMsg });
    await saveChatMessage(session.chatSessionId, "user", userMsg);
    await session._persistState();
  }

  // Hit max questions — extract context from history
  session.euContext = session.euHistory
    .filter((m) => m.role === "user" && m.content.startsWith("Answer to"))
    .map((m) => m.content)
    .join("\n") || `Event: ${eventHint}`;
  await session._persistState();
}

function extractSectionsFromHistory(euHistory) {
  for (const msg of euHistory) {
    if (msg.role !== 'user') continue;
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
    const match = content.match(/^Answer to "([^"]*section[^"]*)": ([^\n]+)/i);
    if (match) return match[2].split(', ').map(s => s.trim()).filter(Boolean);
  }
  return null;
}

function buildEuContextFromSpec(spec) {
  const parts = [
    spec.eventName   && `Event name: ${spec.eventName}`,
    spec.eventType   && `Event type: ${spec.eventType}`,
    spec.date        && `Date: ${spec.date}`,
    spec.time        && `Time: ${spec.time}`,
    spec.location    && `Location: ${spec.location}`,
    spec.vibe        && `Vibe / atmosphere: ${spec.vibe}`,
    spec.colors?.length      && `Colors: ${spec.colors.join(", ")}`,
    spec.keyPeople?.length   && `Key people: ${spec.keyPeople.join(", ")}`,
    spec.story       && `Story: ${spec.story}`,
    spec.sections?.length    && `Sections to include: ${spec.sections.join(", ")}`,
    spec.guestCount  && `Guest count: ${spec.guestCount}`,
    (spec.existingBranding?.hasLogo || spec.existingBranding?.colors?.length || spec.existingBranding?.notes) &&
      `Existing branding: ${[
        spec.existingBranding.hasLogo ? "has logo" : "no logo",
        spec.existingBranding.colors?.length ? `colors: ${spec.existingBranding.colors.join(", ")}` : "",
        spec.existingBranding.notes ?? "",
      ].filter(Boolean).join(", ")}`,
    spec.additionalNotes && `Additional notes: ${spec.additionalNotes}`,
  ].filter(Boolean);
  return parts.join("\n");
}

async function runEuBuild(session, genId, resumeFromStep = null) {
  if (!anthropic && !process.env.DEEPSEEK_API_KEY) { session.euError("No LLM API key configured."); return; }
  if (session.cancelled || !session.euContext) { session.euError("No event context collected."); return; }
  if (genId !== undefined && session.euGenId !== genId) return; // stale build
  activeSessions.set(session.userId, session); // keep session alive across disconnects

  // Recover selected sections from history if not already set (e.g. after reconnect)
  if (!session.euSelectedSections) {
    session.euSelectedSections = extractSectionsFromHistory(session.euHistory);
  }
  const selectedSections = session.euSelectedSections;

  const imageAnalyses = session.euImageAnalyses;
  const imageContextBlock = imageAnalyses.length > 0
    ? `\n\nUploaded photos (${imageAnalyses.length}):\n` +
      imageAnalyses.map((img, i) =>
        `Photo ${i + 1} — "${img.filename}"\n` +
        `  Description: ${img.analysis.visual_description ?? "N/A"}\n` +
        `  Mood: ${img.analysis.mood ?? "N/A"} | Colors: ${(img.analysis.dominant_colors ?? []).join(", ") || "N/A"}\n` +
        `  Placement: ${img.analysis.recommended_placement ?? "gallery"} | Notes: ${img.analysis.design_notes ?? "N/A"}`
      ).join("\n\n")
    : "";
  const imagePlacementBlock = imageAnalyses.length > 0
    ? `\n\nImage assets (reference as src="images/filename"):\n` +
      imageAnalyses.map((img) =>
        `images/${img.filename} → placement: ${img.analysis.recommended_placement ?? "gallery"}, mood: ${img.analysis.mood ?? "N/A"}`
      ).join("\n") +
      `\n\nYou MUST use every image somewhere in the page. Reference as <img src="images/filename"> or CSS background-image. Do NOT base64-embed.`
    : "";

  const fullContext = session.euContext + imageContextBlock;

  // Pass 3 — Brand identity brief
  session.euBuilding("Designing your visual identity...");
  let eventBrief;
  const skipBrandBrief = ['brand_brief', 'copywriting', 'html'].includes(resumeFromStep);
  if (skipBrandBrief && session.euBrandBrief) {
    eventBrief = session.euBrandBrief;
    console.log(`[build] Skipping brand brief (already completed)`);
  } else {
    const brandSystem = `You are a senior creative director at a premium design agency. Output ONLY valid JSON — no markdown, no explanation.
{
  "event_type": "", "tone": "", "cultural_context": "", "key_people": [], "traditions": [],
  "palette": ["#hex1","#hex2","#hex3","#hex4"],
  "mood": "", "visual_theme_name": "", "visual_theme_description": "",
  "typography_rationale": "", "color_psychology": "", "layout_philosophy": "",
  "emotional_core": "", "do_not_say": [], "audience": "",
  "date_display": "", "location": "",
  "cta_primary": { "label": "", "url": "#rsvp" },
  "schedule": [{ "time": "", "activity": "" }], "sensitivity": ""
}
Rules: date_display must be a real string — use "Date TBA" if unknown, NEVER leave blank or use "[Insert Date]".${imageAnalyses.length > 0 ? " Derive palette from uploaded photo colors." : ""}`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text: brandRaw, usage: brandUsage, model: brandModel, provider: brandProvider } = await callLLM('brand_brief', brandSystem, fullContext, null);
        trackUsage(session.chatSessionId, session.userId, 'build_brand_brief', brandUsage, brandModel, null, brandProvider).catch(() => {});
        eventBrief = safeParseJSON(brandRaw);
        if (eventBrief) break;
      } catch (e) { console.error(`[build] Brand brief attempt ${attempt} failed:`, e?.message ?? e); if (attempt === 2) throw new Error("Failed to create brand brief"); }
    }
    if (session.cancelled) return;
    if (genId !== undefined && session.euGenId !== genId) return;
    session.euBrandBrief = eventBrief;
    session.euBuildStep = 'brand_brief';
    await session._persistState();
  }

  // Pass 4 — Copywriting
  session.euBuilding("Writing your content...");
  let contentDoc;
  const skipCopywriting = ['copywriting', 'html'].includes(resumeFromStep);
  if (skipCopywriting && session.euCopyDoc) {
    contentDoc = session.euCopyDoc;
    console.log(`[build] Skipping copywriting (already completed)`);
  } else {
    const isRich = ['celebrate', 'memoir', 'relive', 'keepsake', 'milestone', 'memorial', 'anniversary'].some(k =>
      (eventBrief.event_type ?? '').toLowerCase().includes(k) ||
      (eventBrief.tone ?? '').toLowerCase().includes(k)
    );
    const storyCount = isRich ? '2–3' : '0–1';
    const storyNote = isRich
      ? 'Write warmly and with detail — this is a keepsake.'
      : 'Only write story paragraphs if there is genuine context to share. If not, return an empty array [].';
    const pullQuoteCount = isRich ? '2–3' : '0';
    const pullQuoteRule = pullQuoteCount === '0'
      ? 'pull_quotes = empty array [].'
      : `pull_quotes = exactly ${pullQuoteCount} short memorable statements.`;
    const wordBudget = isRich ? '80–150' : '40–70';

    const sectionRule = selectedSections?.length
      ? `sections = exactly these ${selectedSections.length} in this order: ${selectedSections.join(', ')}. Do NOT add, remove, or rename sections. Each body: ${isRich ? '3–4' : '2–3'} sentences. Word budget per body: ${wordBudget} words.`
      : `sections = 3–5. Only what this event truly needs. Each body: 2–3 sentences, ${wordBudget} words.`;
    const copySystem = `You are an award-winning event copywriter. Output ONLY valid JSON — no markdown, no explanation.
{
  "page_title": "", "meta_description": "", "og_title": "", "og_description": "",
  "hero_headline": "", "hero_subheading": "",
  "story_paragraphs": [], "pull_quotes": [], "cta_label": "",
  "nav_links": [{ "label": "", "anchor": "" }],
  "sections": [{ "heading": "", "body": "", "image_hint": "" }],
  "schedule_intro": "", "footer_note": ""
}
Rules: story_paragraphs = ${storyCount} paragraphs of 3–4 sentences. ${storyNote} ${pullQuoteRule} ${sectionRule} footer_note = single warm closing line.`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { text: copyRaw, usage: copyUsage, model: copyModel, provider: copyProvider } = await callLLM(
          'copywriting', copySystem,
          `Brand brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContext:\n${fullContext}`,
          null
        );
        trackUsage(session.chatSessionId, session.userId, 'build_copywriting', copyUsage, copyModel, null, copyProvider).catch(() => {});
        contentDoc = safeParseJSON(copyRaw);
        if (contentDoc) break;
      } catch { if (attempt === 2) throw new Error("Failed to write copy"); }
    }
    if (session.cancelled) return;
    if (genId !== undefined && session.euGenId !== genId) return;
    session.euCopyDoc   = contentDoc;
    session.euBuildStep = 'copywriting';
    await session._persistState();
  }

  // Pass 5 — Build HTML
  session.euBuilding("Building your page...");
  const skipHtml = resumeFromStep === 'html';
  let html;
  if (skipHtml && session.euRawHtml) {
    html = session.euRawHtml;
    console.log(`[build] Skipping HTML generation (already completed)`);
  } else {
    const hasImages = imageAnalyses.length > 0;
    const heroImage = imageAnalyses.find((img) => img.analysis.recommended_placement === "hero")
      ?? imageAnalyses.find((img) => img.analysis.recommended_placement === "background")
      ?? (hasImages ? imageAnalyses[0] : null);
    const galleryImages = imageAnalyses.filter((img) =>
      ["gallery", "detail", "sidebar"].includes(img.analysis.recommended_placement)
    );

    const pullQuoteInstruction = contentDoc.pull_quotes?.length
      ? `Insert pull quotes from content.pull_quotes as full-width typographic breaks between sections (${contentDoc.pull_quotes.length} total).`
      : `Do NOT insert any pull quote breaks — the pull_quotes array is empty.`;

    const htmlSystem = `You are a world-class frontend developer and visual designer. Create a breathtaking event page that feels like it was made by a premium design studio. Output ONLY a single complete index.html — no markdown fences, nothing before <!DOCTYPE or after </html>.

═══ CREATIVE BRIEF ═══
Visual theme: ${eventBrief.visual_theme_name ?? ""} — ${eventBrief.visual_theme_description ?? ""}
Emotional core: ${eventBrief.emotional_core ?? ""}
Layout philosophy: ${eventBrief.layout_philosophy ?? ""}
Typography: ${eventBrief.typography_rationale ?? ""}
Color psychology: ${eventBrief.color_psychology ?? ""}

═══ HEAD ═══
<script src="https://cdn.tailwindcss.com"></script>
<link href="https://fonts.googleapis.com/css2?family=..."> (match typography_rationale)
<style> (CSS custom properties, keyframe animations, hero parallax, decorative elements only)
Open Graph meta tags.

═══ STICKY NAV ═══
Fixed top-0, full width. Backdrop blur + semi-transparent dark bg. Brand name left, nav links right. Mobile hamburger → slide-down menu.

═══ HERO (100vh) ═══
${heroImage ? `Background: images/${heroImage.filename} (background-size: cover, background-position: center).` : "Background: dramatic multi-stop gradient using palette colors."}
Overlay: literal rgba() values — e.g. rgba(0,0,0,0.6) — NEVER rgba(var(--x), 0.4).
Content: hero_headline (huge display font), hero_subheading, CTA button (cta_label).
Animated text entrance, bouncing scroll indicator.

═══ SECTIONS ═══
Build EXACTLY ${contentDoc.sections?.length ?? 'all'} sections from content.sections — no additions, no omissions.
Vary: backgrounds, layouts (2-col, 3-col, full-width), SVG dividers.
${pullQuoteInstruction} Schedule section from eventBrief.schedule if it has entries.
${hasImages && galleryImages.length > 0 ? `Gallery: dark bg, masonry grid, images: ${galleryImages.map((i) => "images/" + i.filename).join(", ")}` : "Add a visual accent section with palette colors."}

═══ SCROLL ANIMATIONS ═══
.animate-in { opacity: 0; transform: translateY(24px); transition: opacity 0.6s ease, transform 0.6s ease; }
.animate-in.visible { opacity: 1; transform: translateY(0); }
Apply .animate-in to every section, heading, paragraph, image, card.

═══ MOBILE FIRST (CRITICAL) ═══
Every layout MUST work beautifully on mobile (320px+). Violations will break the site.
- NEVER use multi-column grids without responsive prefixes. Wrong: "grid grid-cols-2" → Right: "grid grid-cols-1 md:grid-cols-2"
- Hero text: font-size clamp(2rem, 8vw, 5rem) — must be readable on a phone screen.
- Section padding: clamp(2.5rem, 6vw, 6rem) top/bottom, clamp(1rem, 4vw, 3rem) left/right — never fixed large px values.
- Gallery: "grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3" — single column on mobile.
- Cards and feature grids: "flex flex-col sm:flex-row" or "grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3".
- All images: width: 100%; height: auto; max-width: 100% — never fixed pixel widths.
- Buttons: min-height 44px, min-width 44px, padding adequate for touch.
- Nav hamburger: functional JS toggle, mobile menu covers full width, large tap targets.
- Font sizes: use Tailwind responsive (text-xl md:text-3xl) or CSS clamp().
- overflow-x: hidden on both html AND body elements.
- Image-paired sections on mobile: image stacks BELOW text (flex-col or grid-cols-1 on mobile, grid-cols-2 on md+).

═══ TECHNICAL ═══
All CSS in <style>; Tailwind for layout. All JS in one <script> before </body>.
overflow-x: hidden on html and body. All images: width:100%; object-fit:cover.
ZERO placeholder text — use "Date TBA" if date unknown, never "[Insert Date]".
Alt text on every <img>.${imagePlacementBlock ? `\n${imagePlacementBlock}` : ""}`;

    const { text: rawHtml, usage: htmlUsage, model: htmlModel, provider: htmlProvider } = await callLLM(
      'html', htmlSystem,
      `Brand brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}`,
      null, 48000, { extended: true }
    );
    trackUsage(session.chatSessionId, session.userId, 'build_html_generation', htmlUsage, htmlModel, null, htmlProvider).catch(() => {});
    if (session.cancelled) return;
    if (genId !== undefined && session.euGenId !== genId) return;

    html = rawHtml.trim();
    if (html.startsWith("```")) html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
    session.euRawHtml = html;
    session.euBuildStep = 'html';
    await session._persistState();
  }

  // Save test site
  const nameSeed = (eventBrief.event_type ?? "event") + "-" + Date.now().toString(36).slice(-5);
  const siteName = sanitizeName(nameSeed);
  session.euSiteName = siteName;

  const sitePath = path.join(TEST_SITES_DIR, siteName);
  writeSiteFiles(sitePath, html, imageAnalyses);

  const port = await nextAvailablePort();
  const pid = startTestServer(sitePath, port);
  await saveRegistryEntry(session.userId, siteName, port, pid);

  // Link site to the chat session and clear build-step tracking
  if (session.chatSessionId) {
    const siteRow = await queryOne(`SELECT id FROM sites WHERE name = $1`, [siteName]);
    if (siteRow) {
      session.euSiteId = siteRow.id;
      session.euBuildStep = null;
      session.euCopyDoc   = null;
      await query(
        `UPDATE chat_sessions
         SET site_id = $1, state = 'revision', eu_raw_html = $2, eu_brand_brief = $3,
             eu_build_step = NULL, eu_copy_doc = NULL, updated_at = now()
         WHERE id = $4`,
        [siteRow.id, html, session.euBrandBrief ? JSON.stringify(session.euBrandBrief) : null, session.chatSessionId]
      );
    }
  }

  await new Promise((r) => setTimeout(r, 600));

  session.euBuilding("Almost there...");
  activeSessions.delete(session.userId); // build done — no longer need background session

  const existingSectionNames = contentDoc?.sections?.map(s => s.heading) ?? [];
  const sectionSuggestions = await buildSectionSuggestions(session, existingSectionNames, []);
  session._sectionSuggestionsExclude = sectionSuggestions.map(s => s.label);
  session.euPreviewReady(`/preview/${siteName}/`, sectionSuggestions);
}

async function buildSectionSuggestions(session, existingSections = [], exclude = []) {
  const brief = session.euBrandBrief ?? {};
  const context = session.euContext ?? '';
  const system = `You are a website section advisor. Given an event and its current sections, suggest up to 4 additional sections that would genuinely enhance this site. Return ONLY a valid JSON array — no prose, no markdown.
Each element:
{
  "id": "snake_case_id",
  "label": "Section Name",
  "description": "One sentence on what this section adds and why it is worth having.",
  "questions": [
    { "id": "q_id", "label": "Question text", "sublabel": "Optional hint", "type": "text|radio|toggle", "options": [] }
  ]
}
questions: only include if you genuinely need info from the user to build this section well. 0–2 questions max. If no info needed, return questions: [].
For toggle questions use options: [{ "value": "yes", "label": "Yes" }, { "value": "no", "label": "No, skip this section" }].
Do NOT suggest sections already in the site or already suggested.`;

  const prompt = `Event context:\n${context}\n\nBrand brief:\n${JSON.stringify(brief, null, 2)}\n\nExisting sections: ${existingSections.join(', ') || 'none'}\nAlready suggested (exclude): ${exclude.join(', ') || 'none'}\n\nSuggest up to 4 new sections.`;

  try {
    const { text: raw, usage, model, provider } = await callLLM('suggest', system, null, null, 1024, {
      messages: [{ role: 'user', content: prompt }]
    });
    trackUsage(session.chatSessionId, session.userId, 'suggest_more_options', usage, model, null, provider).catch(() => {});
    const suggestions = safeParseJSON(raw);
    if (!Array.isArray(suggestions)) throw new Error('Expected array');
    return suggestions.slice(0, 4);
  } catch (e) {
    console.error('[EU] buildSectionSuggestions error:', e.message);
    return [];
  }
}

async function generateAndPatchSection(session, suggestion, answers) {
  session.euBuilding(`Adding "${suggestion.label}"...`);
  const brief = session.euBrandBrief ?? {};
  const answerText = Object.entries(answers).map(([k, v]) => `${k}: ${v}`).join('\n');

  const system = `You are editing an event website HTML. Return ONLY a JSON array with a single patch operation to insert a new section — no prose, no markdown.
Use: { "op": "insert-after-id", "id": "existing-section-id", "html": "<section id=\\"${suggestion.id}\\">...</section>" }
The new section must match the site's visual style (fonts, colors, Tailwind classes, animation classes). Make it feel native to the page.`;

  const prompt = `Site HTML:\n${session.euRawHtml}\n\nBrand brief:\n${JSON.stringify(brief, null, 2)}\n\nAdd a "${suggestion.label}" section.\nDescription: ${suggestion.description}\nUser answers:\n${answerText || 'No additional info needed.'}\n\nInsert it in the most logical position.`;

  try {
    const { text: raw, usage, model, provider } = await callLLM('revision', system, null, null, 16000, {
      messages: [{ role: 'user', content: prompt }]
    });
    const usageEventId = await trackUsage(session.chatSessionId, session.userId, 'revision', usage, model, null, provider);
    const patchArray = safeParseJSON(raw);
    if (!Array.isArray(patchArray)) throw new Error('Expected patch array');

    session.euRawHtml = applyEuPatch(session.euRawHtml, patchArray);
    const sitePath = path.join(TEST_SITES_DIR, session.euSiteName);
    writeSiteFiles(sitePath, session.euRawHtml, session.euImageAnalyses ?? []);
    if (session.chatSessionId) {
      await query(
        `UPDATE chat_sessions SET eu_raw_html = $1, updated_at = now() WHERE id = $2`,
        [session.euRawHtml, session.chatSessionId]
      );
    }
    session.euPatchApplied(`/preview/${session.euSiteName}/`, usageEventId);
  } catch (e) {
    console.error('[EU] generateAndPatchSection error:', e.message);
    session.euError('Something went wrong adding that section. Try again or describe it in the chat.');
  }
}

async function runEuRevision(session, request) {
  if (!anthropic) { session.euError("Claude API not available."); return; }
  if (!session.euRawHtml || !session.euSiteName) { session.euError("No site to revise yet."); return; }
  if (session.aborted) return;

  const revisionSystem = `You are editing an event website HTML. Given the HTML and a revision request, return ONLY a JSON array of patch operations — no prose, no markdown.

Patch operations:
{ "op": "replace-css-var", "var": "varname-no-dashes", "value": "#hex or value" }
{ "op": "replace-section", "id": "section-id", "html": "<section id=\\"section-id\\">...complete replacement HTML...</section>" }
{ "op": "insert-after-id", "id": "existing-section-id", "html": "<section id=\\"new-section\\">...</section>" }
{ "op": "delete-id", "id": "section-id" }
{ "op": "replace-style-prop", "selector": "css-selector", "property": "property-name", "value": "new-value" }

Rules:
- For text/copy changes: use replace-section with the fully updated section HTML.
- For color changes: prefer replace-css-var if CSS variables exist; else replace-style-prop.
- For font size changes: use replace-style-prop targeting the CSS selector.
- Return ONLY the JSON array. Even for one change, return an array.
- IDs in the patch must exactly match IDs in the HTML.
- Keep replacements complete and valid HTML — don't truncate.`;

  const { text: patches, usage: revUsage, model: revModel, provider: revProvider } = await callLLM(
    'revision', revisionSystem,
    `Revision request: "${request}"\n\nCurrent HTML:\n${session.euRawHtml}`,
    null, 32000
  );
  const usageEventId = await trackUsage(
    session.chatSessionId, session.userId, 'revision', revUsage, revModel,
    { revision_request: request.slice(0, 500) }, revProvider
  );
  if (session.aborted) return;

  let patchArray;
  try { patchArray = safeParseJSON(patches); }
  catch (e) {
    console.error("[EU] Bad patch JSON:", e.message);
    session.euError("Could not parse revision instructions. Please try rephrasing.");
    return;
  }

  session.euRawHtml = applyEuPatch(session.euRawHtml, patchArray);

  // Re-write test site files and persist updated HTML
  const sitePath = path.join(TEST_SITES_DIR, session.euSiteName);
  writeSiteFiles(sitePath, session.euRawHtml, session.euImageAnalyses);
  if (session.chatSessionId) {
    await query(
      `UPDATE chat_sessions SET eu_raw_html = $1, updated_at = now() WHERE id = $2`,
      [session.euRawHtml, session.chatSessionId]
    );
  }

  session.euPatchApplied(`/preview/${session.euSiteName}/`, usageEventId);
}

// ── Resume an existing site for editing (no prior chat session) ────────────────
async function resumeSiteForEditing(session, siteId) {
  const site = await queryOne(
    `SELECT id, name, status, vercel_url, published_at FROM sites WHERE id = $1 AND user_id = $2 AND status != 'deleted'`,
    [siteId, session.userId]
  );
  if (!site) return session.euError("Site not found.");

  const htmlPath = path.join(TEST_SITES_DIR, site.name, "index.html");
  if (!fs.existsSync(htmlPath)) return session.euError("Site files not found on disk.");
  const rawHtml = fs.readFileSync(htmlPath, "utf-8");

  // Create a fresh chat_session in revision state linked to this site
  const newRow = await queryOne(
    `INSERT INTO chat_sessions (user_id, site_id, state, eu_raw_html, event_hint, updated_at)
     VALUES ($1, $2, 'revision', $3, $4, now()) RETURNING id`,
    [session.userId, site.id, rawHtml, site.name]
  );

  session.chatSessionId = newRow.id;
  session.euRawHtml = rawHtml;
  session.euSiteName = site.name;
  session.euSiteId = site.id;
  session.euHistory = [];
  session.euHistorySnapshots = [];
  session.euImageAnalyses = [];
  session.euContext = null;

  session.send({
    type: "eu-resume",
    chatSessionId: session.chatSessionId,
    state: "revision",
    euHistory: [],
    sitePreviewUrl: `/preview/${site.name}/`,
    eventHint: site.name,
    vercelUrl: site.vercel_url ?? null,
    publishedAt: site.published_at ?? null,
  });
}

async function runEuPublish(session) {
  if (!session.euRawHtml || !session.euSiteName) { session.euError("No site to publish yet."); return; }
  if (session.aborted) return;

  session.send({ type: "eu-building", step: "Publishing your site to the web..." });

  const files = buildVercelFiles(session.euRawHtml, session.euImageAnalyses);
  const deployment = await createDeployment(session.euSiteName, files);

  while (true) {
    if (session.aborted) return;
    const info = await getDeploymentStatus(deployment.id);
    if (info.readyState === "READY") {
      const url = `https://${info.url}`;
      let publishedAt = null;
      if (session.euSiteId) {
        const updated = await queryOne(
          `UPDATE sites SET status = 'published', vercel_url = $1, published_at = now()
           WHERE id = $2 RETURNING published_at`,
          [url, session.euSiteId]
        );
        publishedAt = updated?.published_at ?? null;
      }
      session.send({ type: "eu-published", url, publishedAt, siteName: session.euSiteName ?? null });
      session.busy = false;
      if (session.userId) sendBuildNotificationEmail(session.userId, url, session.euSiteName ?? "your site");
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

// ── Session middleware ─────────────────────────────────────────────────────────
const PgSession = connectPgSimple(session);
const sessionMiddleware = session({
  store: new PgSession({
    pool,
    tableName: "http_sessions",
    pruneSessionInterval: 900,
  }),
  secret: process.env.SESSION_SECRET ?? "dev-secret-change-in-production",
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.SECURE_COOKIES === "true",
  },
});
app.use(sessionMiddleware);

// ── Page routes (must come before express.static so auth middleware runs first) ──
app.get("/login", (req, res) => res.sendFile(path.join(__dirname, "public", "login.html")));
app.get("/create", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "public", "create.html")));
app.get("/", (req, res, next) => {
  if (!req.session?.userId) return res.redirect("/login?next=/");
  if (req.session.role !== "admin") return res.redirect("/create");
  next();
}, (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

// ── Static assets (index:false prevents express.static from auto-serving index.html at /) ──
app.use(express.static(path.join(__dirname, "public"), { index: false }));

// ── Auth routes ────────────────────────────────────────────────────────────────

// Step 1: validate credentials, send verification email
app.post("/api/auth/initiate-verification", async (req, res) => {
  try {
    const { email, username, password } = req.body ?? {};
    if (!email?.trim() || !username?.trim() || !password) {
      return res.status(400).json({ error: "email, username and password are required" });
    }
    if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });

    const normalEmail = email.trim().toLowerCase();
    const normalUsername = username.trim();

    const existing = await queryOne(
      `SELECT id FROM users WHERE email = $1 OR username = $2`,
      [normalEmail, normalUsername]
    );
    if (existing) return res.status(409).json({ error: "Email or username already taken" });

    const pendingToken = await queryOne(
      `SELECT attempts FROM email_verification_tokens WHERE email = $1`,
      [normalEmail]
    );
    if (pendingToken && pendingToken.attempts >= 3) {
      return res.status(429).json({ error: "Maximum resend attempts reached. Please wait and try again later." });
    }

    const hash = await bcrypt.hash(password, 12);
    const code = String(Math.floor(100000 + Math.random() * 900000));

    await queryOne(
      `INSERT INTO email_verification_tokens (email, code, data, attempts, expires_at)
       VALUES ($1, $2, $3, 0, now() + INTERVAL '5 minutes')
       ON CONFLICT (email) DO UPDATE
         SET code = EXCLUDED.code,
             data = EXCLUDED.data,
             attempts = 0,
             expires_at = now() + INTERVAL '5 minutes'
       RETURNING id`,
      [normalEmail, code, JSON.stringify({ username: normalUsername, password_hash: hash })]
    );

    await sendVerificationEmail(normalEmail, code);
    res.json({ ok: true, pending: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Step 2: verify code — stores credentials in session, no user created yet
app.post("/api/auth/verify-email", async (req, res) => {
  try {
    const { email, code } = req.body ?? {};
    if (!email?.trim() || !code?.trim()) {
      return res.status(400).json({ error: "email and code are required" });
    }
    const normalEmail = email.trim().toLowerCase();

    const token = await queryOne(
      `SELECT id, code, data, expires_at FROM email_verification_tokens WHERE email = $1`,
      [normalEmail]
    );
    if (!token) return res.status(400).json({ error: "No pending verification for this email" });
    if (new Date(token.expires_at) < new Date()) {
      return res.status(410).json({ error: "Code expired. Request a new one." });
    }
    if (token.code !== code.trim()) {
      return res.status(400).json({ error: "Invalid code" });
    }

    await queryOne(`DELETE FROM email_verification_tokens WHERE email = $1`, [normalEmail]);

    req.session.pendingSignup = { email: normalEmail, username: token.data.username, password_hash: token.data.password_hash };
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: "Session save failed" });
      res.json({ ok: true, verified: true });
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/auth/resend-verification", async (req, res) => {
  try {
    const { email } = req.body ?? {};
    if (!email?.trim()) return res.status(400).json({ error: "email is required" });
    const normalEmail = email.trim().toLowerCase();

    const token = await queryOne(
      `SELECT id, attempts FROM email_verification_tokens WHERE email = $1`,
      [normalEmail]
    );
    if (!token) return res.status(400).json({ error: "No pending verification for this email" });
    if (token.attempts >= 3) return res.status(429).json({ error: "Maximum resend attempts reached" });

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const updated = await queryOne(
      `UPDATE email_verification_tokens
       SET code = $1, attempts = attempts + 1, expires_at = now() + INTERVAL '5 minutes'
       WHERE email = $2
       RETURNING attempts`,
      [code, normalEmail]
    );

    await sendVerificationEmail(normalEmail, code);
    res.json({ ok: true, attemptsLeft: 3 - updated.attempts });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Step 4: create account after tier selection and payment
app.post("/api/auth/signup", async (req, res) => {
  try {
    const pending = req.session.pendingSignup;
    if (!pending?.email) return res.status(400).json({ error: "Email not verified. Please complete email verification first." });

    const { tier, paymentRef } = req.body ?? {};
    const selectedTier = tier && TIERS[tier] ? tier : "starter";
    if (!paymentRef?.trim()) return res.status(400).json({ error: "Payment reference is required" });

    const user = await queryOne(
      `INSERT INTO users (email, username, password_hash, role, tier, tier_purchased_at, tier_payment_ref,
                          tier_amount_usd, tier_expires_at, subscription_status)
       VALUES ($1, $2, $3, 'user', $4, now(), $5, $6, now() + INTERVAL '30 days', 'active')
       RETURNING id, email, username, role, tier`,
      [pending.email, pending.username, pending.password_hash, selectedTier, paymentRef.trim(), TIERS[selectedTier].price]
    );

    delete req.session.pendingSignup;
    req.session.userId = user.id;
    req.session.role = user.role;
    req.session.tier = user.tier;
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: "Session save failed" });
      res.json({ ok: true, user: { id: user.id, email: user.email, username: user.username, role: user.role, tier: user.tier } });
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email?.trim() || !password) return res.status(400).json({ error: "email and password are required" });

    const user = await queryOne(
      `SELECT id, email, username, password_hash, role, tier FROM users WHERE email = $1`,
      [email.trim().toLowerCase()]
    );
    if (!user) return res.status(401).json({ error: "Invalid email or password" });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: "Invalid email or password" });

    req.session.userId = user.id;
    req.session.role = user.role;
    req.session.tier = user.tier;
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: "Session save failed" });
      res.json({ ok: true, user: { id: user.id, email: user.email, username: user.username, role: user.role, tier: user.tier } });
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: "Could not log out" });
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });
});

app.get("/api/auth/me", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ user: null });
  try {
    const user = await queryOne(
      `SELECT id, email, username, role, tier,
              subscription_status, tier_expires_at, tier_next, subscription_autopay
       FROM users WHERE id = $1`,
      [req.session.userId]
    );
    if (!user) return res.status(401).json({ user: null });
    res.json({ user });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Production deployments ─────────────────────────────────────────────────────
app.get("/api/deployments", requireAdmin, async (req, res) => {
  try { res.json(await listProductionDeployments()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/deployments/:id", requireAdmin, async (req, res) => {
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

// ── Capabilities ───────────────────────────────────────────────────────────────
app.get("/api/capabilities", requireAuth, (req, res) => {
  res.json({ claudeAvailable: !!anthropic });
});

// ── Version ────────────────────────────────────────────────────────────────────
app.get("/api/version", (req, res) => {
  res.json({ version: APP_VERSION });
});

// ── My sites (current user) ────────────────────────────────────────────────────
app.get("/api/my-sites", requireAuth, async (req, res) => {
  try {
    const rows = await query(
      `WITH completed AS (
         SELECT DISTINCT ON (s.id)
                s.id, s.name, s.status, s.vercel_url, s.created_at,
                cs.id        AS chat_session_id,
                cs.event_hint,
                cs.state     AS chat_state,
                (SELECT expires_at FROM site_subscriptions
                 WHERE site_id = s.id ORDER BY expires_at DESC LIMIT 1) AS hosting_expires_at,
                (SELECT subscription_status FROM site_subscriptions
                 WHERE site_id = s.id ORDER BY expires_at DESC LIMIT 1) AS hosting_status
         FROM sites s
         LEFT JOIN chat_sessions cs ON cs.site_id = s.id AND cs.state IN ('revision', 'done')
         WHERE s.user_id = $1 AND s.status != 'deleted'
         ORDER BY s.id, cs.updated_at DESC NULLS LAST
       ),
       in_progress AS (
         SELECT NULL::uuid AS id,
                NULL::text AS name,
                'building'::text AS status,
                NULL::text AS vercel_url,
                cs.created_at,
                cs.id        AS chat_session_id,
                cs.event_hint,
                cs.state     AS chat_state,
                NULL::timestamptz AS hosting_expires_at,
                NULL::text        AS hosting_status
         FROM chat_sessions cs
         WHERE cs.user_id = $1
           AND cs.site_id IS NULL
           AND cs.state IN ('planning', 'building', 'revision')
       )
       SELECT * FROM completed
       UNION ALL
       SELECT * FROM in_progress
       ORDER BY created_at DESC`,
      [req.session.userId]
    );
    const sites = rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      vercel_url: r.vercel_url,
      created_at: r.created_at,
      hosting_active: r.hosting_expires_at ? new Date(r.hosting_expires_at) > new Date() : false,
      hosting_status: r.hosting_status ?? null,
      chat_session: r.chat_session_id
        ? { id: r.chat_session_id, event_hint: r.event_hint, state: r.chat_state }
        : null,
    }));
    res.json({
      sites,
      stats: { total: sites.length, published: sites.filter((s) => s.status === "published").length },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Revision feedback ──────────────────────────────────────────────────────────
app.post("/api/feedback/revision", requireAuth, async (req, res) => {
  try {
    const { chatSessionId, usageEventId, vote, revisionRequest } = req.body ?? {};
    if (!["up", "down"].includes(vote)) return res.status(400).json({ error: "vote must be 'up' or 'down'" });
    await query(
      `INSERT INTO revision_feedback (chat_session_id, user_id, usage_event_id, vote, revision_request)
       VALUES ($1, $2, $3, $4, $5)`,
      [chatSessionId ?? null, req.session.userId, usageEventId ?? null, vote, revisionRequest?.slice(0, 2000) ?? null]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Analytics ──────────────────────────────────────────────────────────────────
app.get("/api/analytics/summary", requireAdmin, async (req, res) => {
  try {
    const from = req.query.from?.trim() || null;
    const to   = req.query.to?.trim()   || null;
    const hasRange = !!(from && to);
    const rp = hasRange ? [from, to] : [];

    const ueWhere    = hasRange ? `WHERE created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')` : '';
    const rfWhere    = hasRange ? `WHERE created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')` : '';
    const dailyWhere = hasRange ? `WHERE DATE(created_at) >= $1 AND DATE(created_at) <= $2`
                                : `WHERE created_at >= now() - INTERVAL '30 days'`;
    const dailyParams = hasRange ? [from, to] : [];
    const byProviderWhere = hasRange
      ? `WHERE provider IS NOT NULL AND created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')`
      : `WHERE provider IS NOT NULL`;

    const [totalsRow, byType, daily, feedbackRow, storageStats] = await Promise.all([
      queryOne(`
        SELECT
          COALESCE(SUM(input_tokens), 0)::BIGINT   AS total_input_tokens,
          COALESCE(SUM(output_tokens), 0)::BIGINT  AS total_output_tokens,
          COALESCE(SUM(total_cost_usd), 0)::FLOAT  AS total_cost_usd,
          COUNT(*)::INT                             AS total_events
        FROM usage_events
        ${ueWhere}
      `, rp),
      query(`
        SELECT event_type,
          SUM(input_tokens)::INT      AS input_tokens,
          SUM(output_tokens)::INT     AS output_tokens,
          SUM(input_cost_usd)::FLOAT  AS input_cost_usd,
          SUM(output_cost_usd)::FLOAT AS output_cost_usd,
          SUM(total_cost_usd)::FLOAT  AS cost_usd,
          COUNT(*)::INT               AS call_count
        FROM usage_events
        ${ueWhere}
        GROUP BY event_type
        ORDER BY cost_usd DESC
      `, rp),
      query(`
        SELECT DATE(created_at) AS day,
          SUM(total_cost_usd)::FLOAT  AS cost_usd,
          SUM(input_tokens)::INT      AS input_tokens,
          SUM(output_tokens)::INT     AS output_tokens,
          COUNT(*)::INT               AS call_count
        FROM usage_events
        ${dailyWhere}
        GROUP BY day
        ORDER BY day ASC
      `, dailyParams),
      queryOne(`
        SELECT
          COUNT(*) FILTER (WHERE vote = 'up')::INT   AS thumbs_up,
          COUNT(*) FILTER (WHERE vote = 'down')::INT AS thumbs_down,
          COUNT(*)::INT                               AS total
        FROM revision_feedback
        ${rfWhere}
      `, rp),
      query(`
        SELECT relname AS table_name,
          pg_size_pretty(pg_total_relation_size(c.oid)) AS size_pretty,
          pg_total_relation_size(c.oid)::BIGINT          AS size_bytes,
          reltuples::BIGINT                              AS estimated_rows
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
        ORDER BY pg_total_relation_size(c.oid) DESC
      `),
    ]);
    const byProvider = await query(`
      SELECT provider,
        SUM(input_tokens)::INT     AS input_tokens,
        SUM(output_tokens)::INT    AS output_tokens,
        SUM(total_cost_usd)::FLOAT AS cost_usd,
        COUNT(*)::INT              AS call_count
      FROM usage_events
      ${byProviderWhere}
      GROUP BY provider
      ORDER BY cost_usd DESC
    `, rp);
    res.json({ totals: totalsRow, byType, byProvider, daily, feedback: feedbackRow, storageStats });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/analytics/storage", requireAdmin, (req, res) => {
  try {
    function dirSize(dir) {
      let total = 0;
      if (!fs.existsSync(dir)) return total;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) total += dirSize(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      }
      return total;
    }
    const totalBytes = dirSize(TEST_SITES_DIR);
    const perSite = [];
    if (fs.existsSync(TEST_SITES_DIR)) {
      for (const entry of fs.readdirSync(TEST_SITES_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        perSite.push({ name: entry.name, size_bytes: dirSize(path.join(TEST_SITES_DIR, entry.name)) });
      }
      perSite.sort((a, b) => b.size_bytes - a.size_bytes);
    }
    res.json({ totalBytes, siteCount: perSite.length, perSite: perSite.slice(0, 20) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/analytics/users", requireAdmin, async (req, res) => {
  try {
    const from = req.query.from?.trim() || null;
    const to   = req.query.to?.trim()   || null;
    const hasRange = !!(from && to);
    const rp = hasRange ? [from, to] : [];
    const joinDateCond = hasRange
      ? `AND ue.created_at >= $1::date AND ue.created_at < ($2::date + INTERVAL '1 day')`
      : '';
    const rows = await query(`
      SELECT u.id, u.username, u.email,
        COALESCE(SUM(ue.total_cost_usd), 0)::FLOAT AS total_cost_usd,
        COALESCE(SUM(ue.input_tokens), 0)::INT      AS input_tokens,
        COALESCE(SUM(ue.output_tokens), 0)::INT     AS output_tokens,
        COUNT(ue.id)::INT                           AS event_count,
        MAX(ue.created_at)                          AS last_activity
      FROM users u
      LEFT JOIN usage_events ue ON ue.user_id = u.id ${joinDateCond}
      WHERE u.role = 'user'
      GROUP BY u.id, u.username, u.email
      ORDER BY total_cost_usd DESC
    `, rp);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/analytics/versions", requireAdmin, async (req, res) => {
  try {
    const from = req.query.from?.trim() || null;
    const to   = req.query.to?.trim()   || null;
    const hasRange = !!(from && to);
    const rp = hasRange ? [from, to] : [];
    const ueDateCond = hasRange
      ? `AND ue.created_at >= $1::date AND ue.created_at < ($2::date + INTERVAL '1 day')`
      : '';
    const rows = await query(`
      SELECT
        s.app_version,
        COUNT(DISTINCT s.id)::INT                                           AS site_count,
        COALESCE(SUM(ue.total_cost_usd), 0)::FLOAT                         AS total_cost_usd,
        CASE WHEN COUNT(DISTINCT s.id) > 0
             THEN (SUM(ue.total_cost_usd) / COUNT(DISTINCT s.id))::FLOAT
             ELSE 0 END                                                     AS avg_cost_per_site,
        COUNT(rf.id) FILTER (WHERE rf.vote = 'up')::INT                    AS thumbs_up,
        COUNT(rf.id) FILTER (WHERE rf.vote = 'down')::INT                  AS thumbs_down,
        COUNT(rf.id)::INT                                                   AS total_feedback,
        MIN(s.created_at)                                                   AS first_site_at,
        MAX(s.created_at)                                                   AS last_site_at
      FROM sites s
      LEFT JOIN chat_sessions cs  ON cs.site_id = s.id
      LEFT JOIN usage_events ue   ON ue.chat_session_id = cs.id ${ueDateCond}
      LEFT JOIN revision_feedback rf ON rf.chat_session_id = cs.id
      GROUP BY s.app_version
      ORDER BY MIN(s.created_at) DESC
    `, rp);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/analytics/by-version-stage", requireAdmin, async (req, res) => {
  try {
    const from = req.query.from?.trim() || null;
    const to   = req.query.to?.trim()   || null;
    const hasRange = !!(from && to);
    const rp = hasRange ? [from, to] : [];
    const extraCond = hasRange
      ? `AND ue.created_at >= $1::date AND ue.created_at < ($2::date + INTERVAL '1 day')`
      : '';
    const rows = await query(`
      SELECT
        s.app_version,
        ue.event_type,
        ue.provider,
        SUM(ue.total_cost_usd)::FLOAT  AS cost_usd,
        SUM(ue.input_tokens)::INT      AS input_tokens,
        SUM(ue.output_tokens)::INT     AS output_tokens,
        COUNT(*)::INT                  AS call_count
      FROM usage_events ue
      JOIN chat_sessions cs ON cs.id = ue.chat_session_id
      JOIN sites s          ON s.id  = cs.site_id
      WHERE s.app_version IS NOT NULL ${extraCond}
      GROUP BY s.app_version, ue.event_type, ue.provider
      ORDER BY s.app_version DESC, cost_usd DESC
    `, rp);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/analytics/report.pdf", requireAdmin, async (req, res) => {
  try {
    const PDFDocument = (await import("pdfkit")).default;

    // Gather all data in parallel
    const [totalsRow, byType, byProvider, versionStage, feedbackRow, siteCount] = await Promise.all([
      queryOne(`
        SELECT
          COALESCE(SUM(input_tokens), 0)::BIGINT  AS total_input_tokens,
          COALESCE(SUM(output_tokens), 0)::BIGINT AS total_output_tokens,
          COALESCE(SUM(total_cost_usd), 0)::FLOAT AS total_cost_usd,
          COUNT(*)::INT                            AS total_events
        FROM usage_events
      `),
      query(`
        SELECT event_type,
          SUM(input_tokens)::INT    AS input_tokens,
          SUM(output_tokens)::INT   AS output_tokens,
          SUM(total_cost_usd)::FLOAT AS cost_usd,
          COUNT(*)::INT             AS call_count
        FROM usage_events
        GROUP BY event_type ORDER BY cost_usd DESC
      `),
      query(`
        SELECT provider,
          SUM(input_tokens)::INT    AS input_tokens,
          SUM(output_tokens)::INT   AS output_tokens,
          SUM(total_cost_usd)::FLOAT AS cost_usd,
          COUNT(*)::INT             AS call_count
        FROM usage_events WHERE provider IS NOT NULL
        GROUP BY provider ORDER BY cost_usd DESC
      `),
      query(`
        SELECT s.app_version, ue.event_type, ue.provider,
          SUM(ue.total_cost_usd)::FLOAT AS cost_usd,
          SUM(ue.input_tokens)::INT     AS input_tokens,
          SUM(ue.output_tokens)::INT    AS output_tokens,
          COUNT(*)::INT                 AS call_count
        FROM usage_events ue
        JOIN chat_sessions cs ON cs.id = ue.chat_session_id
        JOIN sites s ON s.id = cs.site_id
        WHERE s.app_version IS NOT NULL
        GROUP BY s.app_version, ue.event_type, ue.provider
        ORDER BY s.app_version DESC, cost_usd DESC
      `),
      queryOne(`SELECT COUNT(*) FILTER (WHERE vote='up')::INT AS thumbs_up, COUNT(*) FILTER (WHERE vote='down')::INT AS thumbs_down FROM revision_feedback`),
      queryOne(`SELECT COUNT(*)::INT AS count FROM sites WHERE status != 'deleted'`),
    ]);

    const totalCost = totalsRow?.total_cost_usd ?? 0;
    const siteTotal = siteCount?.count ?? 0;
    const avgCostPerSite = siteTotal > 0 ? totalCost / siteTotal : 0;
    const dateStr = new Date().toISOString().slice(0, 10);

    const doc = new PDFDocument({ margin: 50, size: "A4" });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="event-web-gen-report-${dateStr}.pdf"`);
    doc.pipe(res);

    const BLUE = "#1a6cf6";
    const DARK = "#1a1a2e";
    const GRAY = "#666666";
    const LINE = "#e0e0e0";
    const W = 495; // usable width

    function fmt$(n) { return `$${(n ?? 0).toFixed(4)}`; }
    function fmtN(n) { return (n ?? 0).toLocaleString(); }

    function sectionHeader(title) {
      doc.moveDown(0.8)
        .fillColor(BLUE).fontSize(13).font("Helvetica-Bold").text(title)
        .moveTo(50, doc.y).lineTo(545, doc.y).strokeColor(BLUE).lineWidth(1).stroke()
        .moveDown(0.4);
    }

    function tableRow(cols, widths, isHeader = false) {
      const y = doc.y;
      if (isHeader) doc.fillColor(DARK).font("Helvetica-Bold").fontSize(8);
      else doc.fillColor(DARK).font("Helvetica").fontSize(8);
      let x = 50;
      cols.forEach((col, i) => {
        doc.text(String(col ?? ""), x + 4, y + 4, { width: widths[i] - 8, lineBreak: false });
        x += widths[i];
      });
      doc.moveTo(50, y + 18).lineTo(545, y + 18).strokeColor(LINE).lineWidth(0.5).stroke();
      doc.y = y + 20;
    }

    // ── Header ──
    doc.fillColor(BLUE).fontSize(22).font("Helvetica-Bold").text("Event Web Gen Usage Report", 50, 50);
    doc.fillColor(GRAY).fontSize(10).font("Helvetica").text(`Generated ${dateStr} · App v${APP_VERSION}`, 50, 80);
    doc.moveDown(1.5);

    // ── Overall Summary ──
    sectionHeader("Overall Summary");
    tableRow(["Metric", "Value"], [300, 195], true);
    tableRow(["Total API Cost", fmt$(totalCost)], [300, 195]);
    tableRow(["Total Input Tokens", fmtN(totalsRow?.total_input_tokens)], [300, 195]);
    tableRow(["Total Output Tokens", fmtN(totalsRow?.total_output_tokens)], [300, 195]);
    tableRow(["Total API Calls", fmtN(totalsRow?.total_events)], [300, 195]);
    tableRow(["Total Sites", fmtN(siteTotal)], [300, 195]);
    tableRow(["Avg Cost per Site", fmt$(avgCostPerSite)], [300, 195]);
    tableRow(["Revision Thumbs Up / Down", `${feedbackRow?.thumbs_up ?? 0} / ${feedbackRow?.thumbs_down ?? 0}`], [300, 195]);

    // ── Cost by Provider ──
    sectionHeader("Cost by Provider");
    tableRow(["Provider", "Input Tokens", "Output Tokens", "Cost USD", "Calls"], [100, 100, 110, 100, 85], true);
    for (const r of byProvider) {
      tableRow([r.provider ?? "unknown", fmtN(r.input_tokens), fmtN(r.output_tokens), fmt$(r.cost_usd), fmtN(r.call_count)], [100, 100, 110, 100, 85]);
    }

    // ── Cost by Stage ──
    sectionHeader("Cost by Stage");
    const pct = (n) => totalCost > 0 ? `${((n / totalCost) * 100).toFixed(1)}%` : "—";
    tableRow(["Stage", "Input Tokens", "Output Tokens", "Cost USD", "% Total", "Calls"], [130, 85, 95, 85, 55, 45], true);
    for (const r of byType) {
      tableRow([r.event_type, fmtN(r.input_tokens), fmtN(r.output_tokens), fmt$(r.cost_usd), pct(r.cost_usd), fmtN(r.call_count)], [130, 85, 95, 85, 55, 45]);
    }

    // ── Version × Stage Matrix ──
    sectionHeader("Version × Stage Breakdown");
    const versions = [...new Set(versionStage.map(r => r.app_version))];
    for (const ver of versions) {
      doc.fillColor(DARK).font("Helvetica-Bold").fontSize(9).text(`Version ${ver}`, 50, doc.y + 4);
      doc.y += 18;
      tableRow(["Stage", "Provider", "Input Tokens", "Output Tokens", "Cost USD", "Calls"], [120, 80, 85, 95, 80, 35], true);
      for (const r of versionStage.filter(row => row.app_version === ver)) {
        tableRow([r.event_type, r.provider ?? "—", fmtN(r.input_tokens), fmtN(r.output_tokens), fmt$(r.cost_usd), fmtN(r.call_count)], [120, 80, 85, 95, 80, 35]);
      }
      doc.moveDown(0.5);
    }

    // ── Footer ──
    doc.moveDown(1);
    doc.fillColor(GRAY).fontSize(8).font("Helvetica")
      .text(`Event Web Gen admin dashboard · v${APP_VERSION} · ${dateStr}`, 50, doc.y, { align: "center", width: W });

    doc.end();
  } catch (e) {
    console.error("[PDF] report generation failed:", e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// ── Tiers (public) ────────────────────────────────────────────────────────────
app.get("/api/tiers", (req, res) => res.json(TIERS));

// ── Payment: monthly hosting subscription ─────────────────────────────────────
app.post("/api/payment/hosting/:name", requireAuth, requireSiteOwner, async (req, res) => {
  try {
    const { paymentRef } = req.body ?? {};
    if (!paymentRef?.trim()) return res.status(400).json({ error: "paymentRef is required" });

    const user = await queryOne(`SELECT tier FROM users WHERE id = $1`, [req.session.userId]);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const site = await queryOne(`SELECT id FROM sites WHERE name = $1 AND status != 'deleted'`, [req.params.name]);
    if (!site) return res.status(404).json({ error: "Site not found" });

    const tierConfig = TIERS[user.tier] ?? TIERS.starter;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // +30 days

    await query(
      `INSERT INTO site_subscriptions (site_id, user_id, amount_usd, payment_ref, expires_at, is_test)
       VALUES ($1, $2, $3, $4, $5, true)`,
      [site.id, req.session.userId, tierConfig.hosting, paymentRef.trim(), expiresAt]
    );

    res.json({ ok: true, expires_at: expiresAt, amount_usd: tierConfig.hosting });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Subscription management ────────────────────────────────────────────────────

async function getSubscriptionData(userId) {
  const user = await queryOne(
    `SELECT tier, tier_expires_at, tier_purchased_at, subscription_status,
            subscription_autopay, tier_next, subscription_cancelled_at
     FROM users WHERE id = $1`,
    [userId]
  );
  if (!user) return null;
  const periodStart = user.tier_purchased_at ?? new Date(0);
  const rows = await query(
    `SELECT COUNT(*) AS count FROM usage_events
     WHERE user_id = $1 AND event_type = 'revision' AND created_at >= $2`,
    [userId, periodStart]
  );
  const cfg = TIERS[user.tier] ?? TIERS.starter;
  return {
    ...user,
    revisions_used: parseInt(rows[0].count, 10),
    revisions_limit: cfg.revisions,
    price: cfg.price,
  };
}

app.get("/api/subscription", requireAuth, async (req, res) => {
  try {
    const data = await getSubscriptionData(req.session.userId);
    if (!data) return res.status(401).json({ error: "Unauthorized" });
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/cancel", requireAuth, async (req, res) => {
  try {
    const { unpublishNow = false } = req.body ?? {};
    await query(
      `UPDATE users SET subscription_status = 'cancelled', subscription_cancelled_at = now(),
       subscription_autopay = false, tier_next = NULL WHERE id = $1`,
      [req.session.userId]
    );
    if (unpublishNow) {
      await query(`UPDATE sites SET status = 'local' WHERE user_id = $1 AND status = 'published'`, [req.session.userId]);
      await query(
        `UPDATE site_subscriptions SET subscription_status = 'cancelled', cancelled_at = now(), autopay = false
         WHERE user_id = $1 AND subscription_status = 'active'`,
        [req.session.userId]
      );
    }
    res.json({ ok: true, unpublished: unpublishNow });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/upgrade", requireAuth, async (req, res) => {
  try {
    const { tier, paymentRef } = req.body ?? {};
    const TIER_ORDER = { starter: 0, standard: 1, premium: 2 };
    const user = await queryOne(`SELECT tier FROM users WHERE id = $1`, [req.session.userId]);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    if (!TIERS[tier] || TIER_ORDER[tier] <= TIER_ORDER[user.tier]) {
      return res.status(400).json({ error: "Target tier must be higher than current tier" });
    }
    if (!paymentRef?.trim()) return res.status(400).json({ error: "paymentRef is required" });
    const price = TIERS[tier].price;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await query(
      `UPDATE users SET tier = $1, tier_expires_at = $2, tier_purchased_at = now(),
       tier_payment_ref = $3, tier_amount_usd = $4, tier_next = NULL,
       subscription_status = 'active', subscription_cancelled_at = NULL
       WHERE id = $5`,
      [tier, expiresAt, paymentRef.trim(), price, req.session.userId]
    );
    req.session.tier = tier;
    await new Promise((ok, fail) => req.session.save(e => e ? fail(e) : ok()));
    res.json({ ok: true, tier, expires_at: expiresAt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/downgrade", requireAuth, async (req, res) => {
  try {
    const { tier } = req.body ?? {};
    const TIER_ORDER = { starter: 0, standard: 1, premium: 2 };
    const user = await queryOne(`SELECT tier, tier_expires_at FROM users WHERE id = $1`, [req.session.userId]);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    if (!TIERS[tier] || TIER_ORDER[tier] >= TIER_ORDER[user.tier]) {
      return res.status(400).json({ error: "Target tier must be lower than current tier" });
    }
    await query(`UPDATE users SET tier_next = $1 WHERE id = $2`, [tier, req.session.userId]);
    res.json({ ok: true, tier_next: tier, effective_at: user.tier_expires_at });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/resume", requireAuth, async (req, res) => {
  try {
    const { paymentRef, tier: requestedTier } = req.body ?? {};
    if (!paymentRef?.trim()) return res.status(400).json({ error: "paymentRef is required" });
    const user = await queryOne(`SELECT tier, subscription_status FROM users WHERE id = $1`, [req.session.userId]);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    // When resubscribing from a cancelled state, allow choosing a different (lower) tier
    const newTier = (user.subscription_status === 'cancelled' && requestedTier && TIERS[requestedTier])
      ? requestedTier
      : user.tier;
    const price = TIERS[newTier]?.price ?? TIERS.starter.price;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await query(
      `UPDATE users SET subscription_status = 'active', tier = $1, tier_expires_at = $2,
       tier_purchased_at = now(), tier_payment_ref = $3, tier_amount_usd = $4,
       subscription_cancelled_at = NULL, tier_next = NULL
       WHERE id = $5`,
      [newTier, expiresAt, paymentRef.trim(), price, req.session.userId]
    );
    req.session.tier = newTier;
    await new Promise((ok, fail) => req.session.save(e => e ? fail(e) : ok()));
    res.json({ ok: true, tier: newTier, expires_at: expiresAt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/reactivate", requireAuth, async (req, res) => {
  try {
    const user = await queryOne(
      `SELECT subscription_status, tier_expires_at FROM users WHERE id = $1`,
      [req.session.userId]
    );
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    if (user.subscription_status !== 'cancelled') {
      return res.status(400).json({ error: "Subscription is not cancelled" });
    }
    if (!user.tier_expires_at || new Date(user.tier_expires_at) <= new Date()) {
      return res.status(400).json({ error: "Subscription has already expired. Please resubscribe with payment." });
    }
    await query(
      `UPDATE users SET subscription_status = 'active', subscription_autopay = true,
       subscription_cancelled_at = NULL WHERE id = $1`,
      [req.session.userId]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/autopay", requireAuth, async (req, res) => {
  try {
    const { autopay } = req.body ?? {};
    if (typeof autopay !== "boolean") return res.status(400).json({ error: "autopay must be a boolean" });
    await query(`UPDATE users SET subscription_autopay = $1 WHERE id = $2`, [autopay, req.session.userId]);
    res.json({ ok: true, autopay });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/hosting/:name/cancel", requireAuth, requireSiteOwner, async (req, res) => {
  try {
    const site = await queryOne(`SELECT id FROM sites WHERE name = $1 AND status != 'deleted'`, [req.params.name]);
    if (!site) return res.status(404).json({ error: "Site not found" });
    await query(
      `UPDATE site_subscriptions SET subscription_status = 'cancelled', cancelled_at = now(), autopay = false
       WHERE site_id = $1 AND user_id = $2 AND subscription_status = 'active'`,
      [site.id, req.session.userId]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/subscription/hosting/:name/autopay", requireAuth, requireSiteOwner, async (req, res) => {
  try {
    const { autopay } = req.body ?? {};
    if (typeof autopay !== "boolean") return res.status(400).json({ error: "autopay must be a boolean" });
    const site = await queryOne(`SELECT id FROM sites WHERE name = $1 AND status != 'deleted'`, [req.params.name]);
    if (!site) return res.status(404).json({ error: "Site not found" });
    await query(
      `UPDATE site_subscriptions SET autopay = $1
       WHERE id = (SELECT id FROM site_subscriptions WHERE site_id = $2 ORDER BY expires_at DESC LIMIT 1)
         AND user_id = $3`,
      [autopay, site.id, req.session.userId]
    );
    res.json({ ok: true, autopay });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Admin: users table ─────────────────────────────────────────────────────────
app.get("/api/admin/users", requireAdmin, async (req, res) => {
  try {
    const rows = await query(`
      SELECT
        u.id,
        u.email,
        u.username,
        u.tier,
        u.tier_purchased_at,
        u.tier_amount_usd,
        u.created_at,
        u.deleted_at,
        COUNT(DISTINCT s.id) FILTER (
          WHERE s.status != 'deleted'
            AND ss_latest.expires_at IS NOT NULL
            AND ss_latest.expires_at > now()
        ) AS active_sites,
        COUNT(DISTINCT s.id) FILTER (
          WHERE s.status != 'deleted'
            AND (ss_latest.expires_at IS NULL OR ss_latest.expires_at <= now())
        ) AS inactive_sites
      FROM users u
      LEFT JOIN sites s ON s.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT expires_at
        FROM site_subscriptions
        WHERE site_id = s.id
        ORDER BY expires_at DESC
        LIMIT 1
      ) ss_latest ON true
      WHERE u.role != 'admin'
      GROUP BY u.id
      ORDER BY u.deleted_at NULLS FIRST, u.created_at DESC
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Admin: anonymize (delete) user ────────────────────────────────────────────
app.delete("/api/admin/users/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const user = await queryOne(`SELECT id, role, deleted_at FROM users WHERE id = $1`, [id]);
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.role === "admin") return res.status(403).json({ error: "Cannot delete admin accounts" });
    if (user.deleted_at) return res.status(409).json({ error: "User already deleted" });

    await query(
      `UPDATE users SET
         email                     = 'deleted-' || id || '@deleted.invalid',
         username                  = 'deleted-' || id,
         password_hash             = '',
         deleted_at                = now(),
         subscription_status       = 'cancelled',
         subscription_cancelled_at = now(),
         tier                      = 'starter',
         tier_expires_at           = now(),
         subscription_autopay      = false
       WHERE id = $1`,
      [id]
    );
    await query(`UPDATE sites SET status = 'deleted' WHERE user_id = $1`, [id]);
    await query(`DELETE FROM http_sessions WHERE sess->>'userId' = $1`, [id]);
    activeSessions.delete(id);

    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/test-email", requireAdmin, async (req, res) => {
  const { to } = req.body ?? {};
  if (!to) return res.status(400).json({ error: "to is required" });
  if (!BREVO_API_KEY) return res.status(503).json({ error: "BREVO_API_KEY is not configured" });
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        sender: { name: "Event Web Gen", email: BREVO_SENDER_EMAIL },
        to: [{ email: to }],
        subject: "Event Web Gen — email test",
        htmlContent: `<div style="font-family:sans-serif;padding:2rem;max-width:480px;margin:0 auto;">
          <h2 style="color:#5b21b6;">Email test</h2>
          <p>If you're reading this, Brevo is configured correctly on Event Web Gen.</p>
        </div>`,
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: body.message ?? "Brevo error" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Admin: import questionnaire spec ─────────────────────────────────────────
app.post("/api/admin/import-spec", requireAdmin, async (req, res) => {
  const payload = req.body;
  if (!payload?.spec || !payload?.transcript) {
    return res.status(400).json({ error: "Invalid import file — missing spec or transcript" });
  }
  if (payload.source !== "kprcs-intake") {
    return res.status(400).json({ error: `Unsupported import source: ${payload.source ?? "unknown"}` });
  }

  const spec = payload.spec;
  const transcript = Array.isArray(payload.transcript) ? payload.transcript : [];
  const imageUrls = Array.isArray(payload.imageUrls) ? payload.imageUrls : [];
  const euContext = buildEuContextFromSpec(spec);
  const eventHint = [spec.eventName, spec.eventType].filter(Boolean).join(" — ");

  try {
    const row = await queryOne(
      `INSERT INTO chat_sessions (user_id, state, eu_context, event_hint, updated_at)
       VALUES ($1, 'planning', $2, $3, now()) RETURNING id`,
      [req.session.userId, euContext, eventHint]
    );
    const sessionId = row.id;

    // Persist transcript as chat_messages so it's readable in the DB
    for (const m of transcript) {
      if (!m.role || !m.content) continue;
      await query(
        `INSERT INTO chat_messages (chat_session_id, role, content, created_at)
         VALUES ($1, $2, $3, now())`,
        [sessionId, m.role, typeof m.content === "string" ? m.content : JSON.stringify(m.content)]
      );
    }

    // Save a snapshot of the transcript history for undo/rollback compatibility
    const euHistory = transcript.map((m) => ({ role: m.role, content: m.content }));
    await query(
      `INSERT INTO session_snapshots (chat_session_id, snapshot_index, eu_history)
       VALUES ($1, 0, $2::jsonb)`,
      [sessionId, JSON.stringify(euHistory)]
    );

    // Download and analyze images (if any)
    for (let i = 0; i < imageUrls.length; i++) {
      try {
        const imgRes = await fetch(imageUrls[i]);
        if (!imgRes.ok) continue;
        const buffer = Buffer.from(await imgRes.arrayBuffer());
        const base64 = buffer.toString("base64");
        const mimeType = imgRes.headers.get("content-type") ?? "image/jpeg";
        const filename = (imageUrls[i].split("/").pop()?.split("?")[0] ?? `image-${i}.jpg`);

        let analysis = null;
        try {
          const { text: raw } = await callLLM("vision", null, null, null, 1024, { imageContent: { base64, mimeType } });
          analysis = safeParseJSON(raw);
        } catch (e) {
          console.error(`[import] Vision analysis failed for image ${i}:`, e.message);
        }
        const finalAnalysis = analysis ?? { recommended_placement: "gallery", mood: "celebratory", dominant_colors: [], design_notes: "" };
        await saveImageAnalysisRecord(sessionId, { filename, mimeType, analysis: finalAnalysis }, i);
      } catch (e) {
        console.error(`[import] Image ${i} processing error:`, e.message);
      }
    }

    res.json({ sessionId, eventName: spec.eventName ?? "Imported Event" });
  } catch (e) {
    console.error("[import] Failed to create session:", e);
    res.status(500).json({ error: e.message });
  }
});

// ── Test sites ─────────────────────────────────────────────────────────────────
app.get("/api/test-sites", requireAdmin, async (req, res) => {
  try {
    const { sites } = await loadRegistry();
    res.json(sites.map((s) => ({ ...s, running: isProcessRunning(s.pid) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/test-sites/:name/start", requireAdmin, async (req, res) => {
  try {
    const { sites } = await loadRegistry();
    const site = sites.find((s) => s.name === req.params.name);
    if (!site) return res.status(404).json({ error: "Not found" });
    if (isProcessRunning(site.pid)) return res.json({ ok: true, port: site.port });
    const sitePath = path.join(TEST_SITES_DIR, site.name);
    if (!fs.existsSync(sitePath)) return res.status(404).json({ error: "Site files not found" });
    let port = site.port;
    if (!(await isPortAvailable(port))) port = await nextAvailablePort();
    const pid = startTestServer(sitePath, port);
    await updateSitePid(site.name, pid);
    await query(`UPDATE sites SET port = $1 WHERE name = $2`, [port, site.name]);
    await new Promise((r) => setTimeout(r, 600));
    res.json({ ok: true, port });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/test-sites/:name/stop", requireAdmin, async (req, res) => {
  try {
    const site = await queryOne(`SELECT pid FROM sites WHERE name = $1 AND status != 'deleted'`, [req.params.name]);
    if (!site) return res.status(404).json({ error: "Not found" });
    if (isProcessRunning(site.pid)) { try { process.kill(site.pid); } catch {} }
    await updateSitePid(req.params.name, null);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/test-sites/:name", requireAuth, requireSiteOwner, async (req, res) => {
  try {
    const site = await queryOne(`SELECT pid, name FROM sites WHERE name = $1`, [req.params.name]);
    if (!site) return res.status(404).json({ error: "Not found" });
    if (isProcessRunning(site.pid)) { try { process.kill(site.pid); } catch {} }
    const sitePath = path.join(TEST_SITES_DIR, site.name);
    if (fs.existsSync(sitePath)) fs.rmSync(sitePath, { recursive: true, force: true });
    await query(`UPDATE sites SET status = 'deleted', pid = NULL WHERE name = $1`, [site.name]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Preview test sites ─────────────────────────────────────────────────────────
app.use("/preview/:name", requireAuth, async (req, res) => {
  const name = sanitizeName(req.params.name);
  // Non-admins can only preview their own sites
  if (req.session.role !== "admin") {
    const site = await queryOne(`SELECT user_id FROM sites WHERE name = $1 AND status != 'deleted'`, [name]);
    if (!site || site.user_id !== req.session.userId) return res.status(403).send("Forbidden");
  }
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
const wss = new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 }); // 100MB for image uploads

async function checkAIAccess(userId, msgType) {
  try {
    const user = await queryOne(
      `SELECT subscription_status, tier, tier_purchased_at FROM users WHERE id = $1`,
      [userId]
    );
    if (!user) return { allowed: false, code: "auth_error", msg: "User not found." };
    if (user.subscription_status === "paused") {
      return {
        allowed: false, code: "subscription_paused",
        msg: "Your subscription is paused. Please resubscribe to continue using AI features.",
      };
    }
    if (msgType === "eu-revise" && TIERS[user.tier]?.revisions !== null) {
      const periodStart = user.tier_purchased_at ?? new Date(0);
      const rows = await query(
        `SELECT COUNT(*) AS count FROM usage_events
         WHERE user_id = $1 AND event_type = 'revision' AND created_at >= $2`,
        [userId, periodStart]
      );
      const limit = TIERS[user.tier].revisions;
      const used = parseInt(rows[0].count, 10);
      if (used >= limit) {
        return {
          allowed: false, code: "revision_limit_reached",
          msg: `You've used all ${limit} revision${limit !== 1 ? "s" : ""} for this billing period. Upgrade your plan for more.`,
          revisions_used: used, revisions_limit: limit,
        };
      }
    }
    return { allowed: true };
  } catch (e) {
    console.error("[WS] checkAIAccess error:", e.message);
    return { allowed: true }; // fail open on DB error
  }
}

// Authenticate WS upgrade using the express-session cookie
server.on("upgrade", (req, socket, head) => {
  sessionMiddleware(req, {}, () => {
    if (!req.session?.userId) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
});

wss.on("connection", (ws, req) => {
  const userId = req.session.userId;
  const userRole = req.session.role;
  console.log("[WS] client connected, userId:", userId);

  let session;
  const existingSession = activeSessions.get(userId);
  if (existingSession) {
    // Reattach new socket to the existing in-memory session
    existingSession.ws = ws;
    existingSession.aborted = false;
    session = existingSession;
    console.log("[WS] Reattached to active session for user", userId);
    // Re-register the close handler on the new socket so future disconnects
    // still set aborted and persist state (the old socket's handler is gone)
    ws.on("close", () => {
      session.aborted = true;
      session.ws = null;
      if (session.chatSessionId) session._persistState().catch(() => {});
      if (session._resolve) { session._resolve(null); session._resolve = null; }
      if (session._euResolve) { session._euResolve(null); session._euResolve = null; }
    });
    // Flush buffered events so client catches up on missed progress
    for (const evt of session.eventBuffer) ws.send(JSON.stringify(evt));
    session.eventBuffer = [];
    session.send({ type: "capabilities", claudeAvailable: !!anthropic });
    // If the build was interrupted or never triggered, resume/start it now.
    // Skip if a previous auto-resume already failed (avoids reconnect retry storms).
    if (!session.busy && !session.buildFailed) {
      if (session.euBuildStep) {
        // Mid-build abort on tab-close — resume from the last checkpoint
        const genId = ++session.euGenId;
        session.busy = true;
        console.log(`[WS] Resuming interrupted build from step '${session.euBuildStep}' for user ${userId}`);
        runEuBuild(session, genId, session.euBuildStep)
          .catch((e) => { console.error("[WS] Resume build error:", e); session.buildFailed = true; session.euError(e.message); });
      } else if (session.euContext) {
        // Conversation done but build never started (tab closed between conversation end and build start)
        const genId = ++session.euGenId;
        session.busy = true;
        console.log(`[WS] Triggering deferred build for user ${userId}`);
        runEuBuild(session, genId)
          .catch((e) => { console.error("[WS] Deferred build error:", e); session.buildFailed = true; session.euError(e.message); });
      }
    }
  } else {
    session = new Session(ws, userId, userRole);
    // Tell client what providers are available
    session.send({ type: "capabilities", claudeAvailable: !!anthropic });
    // Load or create the user's persistent chat session
    loadOrCreateChatSession(session).catch((e) => console.error("[WS] loadOrCreateChatSession error:", e));
  }

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    console.log("[WS] message received:", msg.type, msg.name ?? "");

    // ── Legacy admin answers ─────────────────────────────────────────────────
    if (msg.type === "answer") {
      session.answer(msg.text ?? "");
      return;
    }

    // ── EU answers (can arrive while pipeline is waiting) ────────────────────
    if (msg.type === "eu-answer") {
      session.euAnswer(msg.value ?? "");
      return;
    }

    // ── EU photo uploads (processed independently, non-blocking) ────────────
    if (msg.type === "eu-photos") {
      const access = await checkAIAccess(userId, "eu-photos");
      if (!access.allowed) {
        session.send({ type: "eu-error", message: access.msg, code: access.code });
        return;
      }
      processEuPhotos(session, msg.files ?? [])
        .catch((e) => { console.error("[WS] eu-photos error:", e); session.euError(e.message); });
      return;
    }

    // ── EU suggest-more (non-blocking, can arrive while conversation waits) ──
    if (msg.type === "eu-suggest-more") {
      const access = await checkAIAccess(userId, "eu-suggest-more");
      if (!access.allowed) {
        session.send({ type: "eu-error", message: access.msg, code: access.code });
        return;
      }
      const { questionId, questionLabel, questionType, multi, existingValues } = msg;
      suggestMoreOptions(session, questionId, questionLabel, questionType, multi, existingValues ?? [])
        .catch((e) => console.error("[EU] suggest-more error:", e));
      return;
    }

    if (msg.type === "eu-suggest-more-sections") {
      const existing = session.euCopyDoc?.sections?.map(s => s.heading) ?? [];
      const exclude = session._sectionSuggestionsExclude ?? [];
      buildSectionSuggestions(session, existing, exclude)
        .then(more => {
          session._sectionSuggestionsExclude = [...exclude, ...more.map(s => s.label)];
          session.send({ type: 'eu-section-suggestions', suggestions: more });
        })
        .catch((e) => console.error("[EU] suggest-more-sections error:", e));
      return;
    }

    if (msg.type === "eu-add-section") {
      if (session.busy) { session.error("A task is already running. Please wait."); return; }
      if (!session.euRawHtml || !session.euSiteName) { session.euError("No site to add to yet."); return; }
      const { suggestion } = msg;
      if (!suggestion) return;
      session.busy = true;

      (async () => {
        try {
          // Sort questions so toggle (bail-out) comes first
          const questions = [...(suggestion.questions ?? [])].sort((a, b) =>
            a.type === 'toggle' ? -1 : b.type === 'toggle' ? 1 : 0
          );

          if (!questions.length) {
            await generateAndPatchSection(session, suggestion, {});
            return;
          }

          const answers = {};
          for (const q of questions) {
            session.euQuestion(q);
            const answer = await session.waitForEuAnswer();
            if (q.type === 'toggle' && answer === 'no') {
              session.send({ type: 'eu-section-skipped', sectionId: suggestion.id });
              session.busy = false;
              return;
            }
            answers[q.id] = answer;
          }

          await generateAndPatchSection(session, suggestion, answers);
        } catch (e) {
          console.error("[EU] eu-add-section error:", e);
          session.euError("Something went wrong. Please try again.");
          session.busy = false;
        }
      })();
      return;
    }

    // ── EU in-place answer edit (non-blocking) ───────────────────────────────
    if (msg.type === "eu-update-answer") {
      const { questionLabel, value } = msg;
      const answerText = Array.isArray(value) ? value.join(", ") : String(value);
      const target = (session.euHistory ?? []).find(
        m => m.role === "user" && m.content.startsWith(`Answer to "${questionLabel}":`)
      );
      if (target) {
        target.content = `Answer to "${questionLabel}": ${answerText}`;
        session.euContext = (session.euHistory ?? [])
          .filter(m => m.role === "user" && m.content.startsWith("Answer to"))
          .map(m => m.content).join("\n") || session.euContext;
      }
      return;
    }

    // ── EU direct edit batch (manual edit mode commit) ───────────────────────
    if (msg.type === "eu-direct-edit-batch") {
      if (!session.euRawHtml || !session.euSiteName) {
        session.send({ type: "eu-error", message: "No site to edit yet." });
        return;
      }
      try {
        for (const edit of (msg.edits || [])) {
          if (edit.action === "replace-inner-html") {
            if (edit.oldInnerHTML && edit.oldInnerHTML !== edit.newInnerHTML) {
              session.euRawHtml = replaceInnerHTML(session.euRawHtml, edit.oldInnerHTML, edit.newInnerHTML, edit.parentId);
            }
          } else if (edit.action === "delete-element") {
            if (edit.elementId) {
              const before = session.euRawHtml;
              session.euRawHtml = applyEuPatch(session.euRawHtml, [{ op: "delete-id", id: edit.elementId }]);
              if (session.euRawHtml === before && edit.outerHTML) {
                session.euRawHtml = deleteByOuterHTML(session.euRawHtml, edit.outerHTML);
              }
            } else if (edit.outerHTML) {
              session.euRawHtml = deleteByOuterHTML(session.euRawHtml, edit.outerHTML);
            }
          }
        }
        const sitePath = path.join(TEST_SITES_DIR, session.euSiteName);
        writeSiteFiles(sitePath, session.euRawHtml, session.euImageAnalyses ?? []);
        if (session.chatSessionId) {
          await query(
            "UPDATE chat_sessions SET eu_raw_html = $1, updated_at = now() WHERE id = $2",
            [session.euRawHtml, session.chatSessionId]
          );
        }
        session.send({ type: "eu-direct-edit-applied", previewUrl: `/preview/${session.euSiteName}/` });
      } catch (e) {
        console.error("[WS] eu-direct-edit-batch error:", e.message);
        session.send({ type: "eu-error", message: "Save failed: " + e.message });
      }
      return;
    }

    // ── EU direct edit (manual edit mode — no AI) ────────────────────────────
    if (msg.type === "eu-direct-edit") {
      if (!session.euRawHtml || !session.euSiteName) {
        session.send({ type: "eu-error", message: "No site to edit yet." });
        return;
      }
      try {
        const { action } = msg;
        if (action === "replace-inner-html") {
          if (!msg.oldInnerHTML || msg.oldInnerHTML === msg.newInnerHTML) return;
          session.euRawHtml = replaceInnerHTML(session.euRawHtml, msg.oldInnerHTML, msg.newInnerHTML, msg.parentId);
        } else if (action === "replace-text") {
          if (!msg.elementId || !msg.newText?.trim()) return;
          session.euRawHtml = replaceElementText(session.euRawHtml, msg.elementId, msg.newText.trim());
        } else if (action === "delete-element") {
          if (msg.elementId) {
            const before = session.euRawHtml;
            session.euRawHtml = applyEuPatch(session.euRawHtml, [{ op: "delete-id", id: msg.elementId }]);
            if (session.euRawHtml === before && msg.outerHTML) {
              session.euRawHtml = deleteByOuterHTML(session.euRawHtml, msg.outerHTML);
            }
          } else if (msg.outerHTML) {
            session.euRawHtml = deleteByOuterHTML(session.euRawHtml, msg.outerHTML);
          } else {
            return;
          }
        } else {
          session.send({ type: "eu-error", message: "Unknown direct edit action." });
          return;
        }
        const sitePath = path.join(TEST_SITES_DIR, session.euSiteName);
        writeSiteFiles(sitePath, session.euRawHtml, session.euImageAnalyses ?? []);
        if (session.chatSessionId) {
          await query(
            "UPDATE chat_sessions SET eu_raw_html = $1, updated_at = now() WHERE id = $2",
            [session.euRawHtml, session.chatSessionId]
          );
        }
        session.send({ type: "eu-direct-edit-applied", previewUrl: `/preview/${session.euSiteName}/` });
      } catch (e) {
        console.error("[WS] eu-direct-edit error:", e.message);
        session.send({ type: "eu-error", message: "Edit failed: " + e.message });
      }
      return;
    }

    if (session.busy) {
      session.error("A task is already running. Please wait.");
      return;
    }

    // ── AI access enforcement ────────────────────────────────────────────────
    if (msg.type === "eu-start" || msg.type === "eu-revise") {
      const access = await checkAIAccess(userId, msg.type);
      if (!access.allowed) {
        session.send({
          type: "eu-error", message: access.msg, code: access.code,
          revisions_used: access.revisions_used, revisions_limit: access.revisions_limit,
        });
        return;
      }
    }

    // ── Legacy admin generate ────────────────────────────────────────────────
    if (msg.type === "generate") {
      const { topic, name, mode, provider = "local", images = [] } = msg;
      if (!topic?.trim() || !name?.trim()) return session.error("Topic and name are required.");
      session.busy = true;
      const pipeline = provider === "claude" ? runPipelineClaude : runPipeline;
      pipeline(session, topic.trim(), mode, name.trim(), images)
        .catch((e) => { console.error("[WS] pipeline error:", e); session.error(e.message); });
    }

    if (msg.type === "push") {
      if (!msg.name?.trim()) return session.error("Name is required.");
      session.busy = true;
      runPush(session, msg.name.trim())
        .catch((e) => { console.error("[WS] push error:", e); session.error(e.message); });
    }

    // ── EU end-user pipeline ─────────────────────────────────────────────────
    if (msg.type === "eu-start") {
      if (!msg.eventHint?.trim()) return session.euError("Please describe your event first.");
      session.euEventHint = msg.eventHint.trim();
      session.buildFailed = false;
      if (!session.euGenId) session.euGenId = 0;
      const newGenId = ++session.euGenId;
      session.busy = true;
      runEuConversation(session, msg.eventHint.trim(), newGenId)
        .then(() => { if (!session.aborted && session.euGenId === newGenId) return runEuBuild(session, newGenId); })
        .catch((e) => { console.error("[WS] eu-start error:", e); session.euError(e.message); });
    }

    if (msg.type === "eu-revise") {
      if (!msg.request?.trim()) return session.euError("Please describe what you'd like to change.");
      session.busy = true;
      runEuRevision(session, msg.request.trim())
        .catch((e) => { console.error("[WS] eu-revise error:", e); session.euError(e.message); });
    }

    if (msg.type === "eu-publish") {
      session.busy = true;
      runEuPublish(session)
        .catch((e) => { console.error("[WS] eu-publish error:", e); session.euError(e.message); });
    }

    // ── Admin: build a website from an imported questionnaire session ────────
    if (msg.type === "admin-build") {
      if (userRole !== "admin") return;
      if (session.busy) return session.euError("A build is already in progress. Please wait.");
      const { sessionId: importSessionId } = msg;
      if (!importSessionId) return;
      session.busy = true;
      (async () => {
        try {
          const existing = await queryOne(
            `SELECT cs.id, cs.eu_context, cs.eu_brand_brief, cs.eu_gen_id, cs.event_hint,
                    cs.eu_build_step, cs.eu_copy_doc, cs.eu_raw_html
             FROM chat_sessions cs
             WHERE cs.id = $1 AND cs.user_id = $2`,
            [importSessionId, session.userId]
          );
          if (!existing) {
            session.euError("Imported session not found or not owned by this admin.");
            return;
          }
          // Load session state without triggering auto-resume
          session.chatSessionId  = existing.id;
          session.euContext      = existing.eu_context ?? null;
          session.euBrandBrief   = existing.eu_brand_brief ?? null;
          session.euBuildStep    = existing.eu_build_step ?? null;
          session.euCopyDoc      = existing.eu_copy_doc ?? null;
          session.euRawHtml      = existing.eu_raw_html ?? null;
          session.euGenId        = existing.eu_gen_id ?? 0;
          session.euEventHint    = existing.event_hint ?? null;
          session.euSelectedSections = null;

          const analyses = await query(
            `SELECT filename, mime_type, analysis FROM image_analyses
             WHERE chat_session_id = $1 ORDER BY sort_order`,
            [existing.id]
          );
          session.euImageAnalyses = analyses.map((a) => ({
            filename: a.filename,
            mimeType: a.mime_type,
            data: null,
            analysis: typeof a.analysis === "string" ? JSON.parse(a.analysis) : a.analysis,
          }));

          const genId = ++session.euGenId;
          runEuBuild(session, genId)
            .catch((e) => { console.error("[WS] admin-build error:", e); session.buildFailed = true; session.euError(e.message); });
        } catch (e) {
          console.error("[WS] admin-build load error:", e);
          session.euError(e.message);
        }
      })();
      return;
    }

    // ── Switch to a specific chat session (My Sites → Continue) ─────────────
    if (msg.type === "eu-load-session") {
      const { chatSessionId } = msg;
      if (!chatSessionId) return;
      if (session.busy) return session.euError("A task is in progress. Please wait.");
      loadOrCreateChatSession(session, chatSessionId)
        .catch((e) => { console.error("[WS] eu-load-session error:", e); session.euError("Failed to load session."); });
    }

    // ── Resume a site for editing when no chat session exists (My Sites → Edit) ─
    if (msg.type === "eu-resume-site") {
      const { siteId } = msg;
      if (!siteId) return;
      if (session.busy) return session.euError("A task is in progress. Please wait.");
      resumeSiteForEditing(session, siteId)
        .catch((e) => { console.error("[WS] eu-resume-site error:", e); session.euError("Failed to load site."); });
    }

  });

  ws.on("close", () => console.log("[WS] client disconnected, userId:", userId));
});

// ── Daily subscription sweep ───────────────────────────────────────────────────

let sweepRunning = false;

async function runDailySweep() {
  if (sweepRunning) { console.log("[sweep] skipping — already running"); return; }
  sweepRunning = true;
  console.log("[sweep] running daily subscription sweep…");
  try {
    // ── 1. User tier expirations ─────────────────────────────────────────────
    const expiredUsers = await query(
      `SELECT id, tier, subscription_status, subscription_autopay, tier_next
       FROM users
       WHERE tier_expires_at <= now() AND subscription_status IN ('active','cancelled')`
    );
    for (const user of expiredUsers) {
      const newTier = user.tier_next ?? user.tier;
      if (user.subscription_status === "active" && user.subscription_autopay) {
        const price = TIERS[newTier]?.price ?? TIERS.starter.price;
        const ref = `AUTO-${Date.now()}-${Math.random().toString(36).slice(2,8).toUpperCase()}`;
        await query(
          `UPDATE users SET tier = $1, tier_expires_at = now() + INTERVAL '30 days',
           tier_purchased_at = now(), tier_payment_ref = $2, tier_amount_usd = $3,
           tier_next = NULL, subscription_status = 'active' WHERE id = $4`,
          [newTier, ref, price, user.id]
        );
        console.log(`[sweep] autopay renewed user ${user.id} → ${newTier}`);
      } else {
        await query(
          `UPDATE users SET subscription_status = 'paused', tier = $1, tier_next = NULL WHERE id = $2`,
          [newTier, user.id]
        );
        console.log(`[sweep] paused user ${user.id}`);
      }
    }

    // ── 2. Site subscription expirations ─────────────────────────────────────
    const expiredSites = await query(
      `SELECT ss.id, ss.site_id, ss.autopay, u.tier
       FROM site_subscriptions ss
       JOIN users u ON u.id = ss.user_id
       WHERE ss.expires_at <= now() AND ss.subscription_status IN ('active','cancelled')
       ORDER BY ss.site_id, ss.expires_at DESC`
    );
    const seenSites = new Set();
    for (const ss of expiredSites) {
      if (seenSites.has(ss.site_id)) continue;
      seenSites.add(ss.site_id);
      if (ss.autopay) {
        const hosting = TIERS[ss.tier]?.hosting ?? TIERS.starter.hosting;
        const ref = `AUTO-HOSTING-${Date.now()}-${Math.random().toString(36).slice(2,8).toUpperCase()}`;
        await query(
          `UPDATE site_subscriptions SET expires_at = now() + INTERVAL '30 days',
           subscribed_at = now(), payment_ref = $1, amount_usd = $2,
           subscription_status = 'active' WHERE id = $3`,
          [ref, hosting, ss.id]
        );
        console.log(`[sweep] autopay renewed hosting for site ${ss.site_id}`);
      } else {
        await query(
          `UPDATE site_subscriptions SET subscription_status = 'paused' WHERE id = $1`,
          [ss.id]
        );
        console.log(`[sweep] paused hosting for site ${ss.site_id}`);
      }
    }

    console.log("[sweep] complete.");
  } catch (e) {
    console.error("[sweep] error:", e.message);
  } finally {
    sweepRunning = false;
  }
}

// ── Start ──────────────────────────────────────────────────────────────────────

async function applyMigrations() {
  await pool.query(`ALTER TABLE sites ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE sites ADD COLUMN IF NOT EXISTS app_version TEXT`);
  await pool.query(`UPDATE sites SET app_version = $1 WHERE app_version IS NULL`, [APP_VERSION]);
  await pool.query(`ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS eu_build_step TEXT CHECK (eu_build_step IN ('brand_brief', 'copywriting', 'html'))`);
  await pool.query(`ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS eu_copy_doc JSONB`);
  await pool.query(`ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS provider TEXT`);
  await pool.query(`UPDATE usage_events SET provider = 'anthropic' WHERE provider IS NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS usage_events_provider_idx ON usage_events (provider)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_session_id  UUID          REFERENCES chat_sessions(id) ON DELETE SET NULL,
      user_id          UUID          REFERENCES users(id) ON DELETE SET NULL,
      model            TEXT          NOT NULL,
      event_type       TEXT          NOT NULL
                                     CHECK (event_type IN (
                                       'conversation_turn',
                                       'image_analysis',
                                       'build_brand_brief',
                                       'build_copywriting',
                                       'build_html_generation',
                                       'revision',
                                       'suggest_more_options'
                                     )),
      input_tokens     INTEGER       NOT NULL DEFAULT 0,
      output_tokens    INTEGER       NOT NULL DEFAULT 0,
      input_cost_usd   NUMERIC(12,8) NOT NULL DEFAULT 0,
      output_cost_usd  NUMERIC(12,8) NOT NULL DEFAULT 0,
      total_cost_usd   NUMERIC(12,8) NOT NULL DEFAULT 0,
      metadata         JSONB,
      created_at       TIMESTAMPTZ   NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS usage_events_session_idx ON usage_events (chat_session_id);
    CREATE INDEX IF NOT EXISTS usage_events_user_idx    ON usage_events (user_id);
    CREATE INDEX IF NOT EXISTS usage_events_type_idx    ON usage_events (event_type);
    CREATE INDEX IF NOT EXISTS usage_events_date_idx    ON usage_events (created_at DESC);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS revision_feedback (
      id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_session_id  UUID        REFERENCES chat_sessions(id) ON DELETE SET NULL,
      user_id          UUID        REFERENCES users(id) ON DELETE SET NULL,
      usage_event_id   UUID        REFERENCES usage_events(id) ON DELETE SET NULL,
      vote             TEXT        NOT NULL CHECK (vote IN ('up', 'down')),
      revision_request TEXT,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS revision_feedback_session_idx ON revision_feedback (chat_session_id);
    CREATE INDEX IF NOT EXISTS revision_feedback_user_idx    ON revision_feedback (user_id);
  `);

  // Subscription lifecycle columns
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused'))`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_expires_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_next TEXT CHECK (tier_next IN ('starter','standard','premium'))`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_autopay BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_cancelled_at TIMESTAMPTZ`);
  await pool.query(`UPDATE users SET tier_expires_at = COALESCE(tier_purchased_at, now()) + INTERVAL '30 days' WHERE tier_expires_at IS NULL`);
  await pool.query(`ALTER TABLE site_subscriptions ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused'))`);
  await pool.query(`ALTER TABLE site_subscriptions ADD COLUMN IF NOT EXISTS autopay BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`ALTER TABLE site_subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
  await pool.query(`CREATE INDEX IF NOT EXISTS users_sub_status_expires_idx ON users (subscription_status, tier_expires_at) WHERE subscription_status IN ('active','cancelled')`);
  await pool.query(`CREATE INDEX IF NOT EXISTS site_subs_status_expires_idx ON site_subscriptions (subscription_status, expires_at) WHERE subscription_status IN ('active','cancelled')`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`);

  console.log("[db] migrations applied");
}

applyMigrations()
  .then(() => {
    runDailySweep();
    setInterval(runDailySweep, 24 * 60 * 60 * 1000);
    server.listen(PORT, () => {
      console.log(`Event Web Gen web app → http://localhost:${PORT}`);
    });
  })
  .catch((e) => {
    console.error("[db] migration failed:", e.message);
    process.exit(1);
  });
