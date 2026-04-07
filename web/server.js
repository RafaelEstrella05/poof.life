import { config as dotenvConfig } from "dotenv";
import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "http";
import fs from "fs";
import path from "path";
import net from "net";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, "..");

// Load .env from web/ first, then fall back to project root
dotenvConfig({ path: path.join(__dirname, ".env") });
dotenvConfig({ path: path.join(ROOT_DIR, ".env") });

const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const VERCEL_TEAM_ID = process.env.VERCEL_TEAM_ID ?? null;
const API_BASE = "https://api.vercel.com";
const POLL_INTERVAL_MS = 2000;
const OLLAMA_BASE = process.env.OLLAMA_BASE ?? "http://host.docker.internal:11434";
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

async function runPipeline(session, topic, mode, name) {
  if (session.aborted) return;
  const largeModel = await getLargeModel();

  // Pass 1 — Round 1 clarification
  session.pass(1, "Generating clarification questions…");
  const r1Raw = await callOllama(
    CLARIFICATION_MODEL,
    `You are a warm, caring event page creator who has just read someone's event description carefully. Ask 2-3 specific, human follow-up questions that will help you create a deeply personal webpage. Never ask about anything already mentioned in the description. Sound like a thoughtful friend, not a generic form. Be warm and genuinely curious.`,
    `The person wants to create an event page for:\n\n"${topic}"\n\nAsk 2-3 warm, specific follow-up questions based on what they've shared.`,
    (t) => session.stream(t)
  );
  if (session.aborted) return;
  session.question(r1Raw.trim());
  const r1Answer = await session.waitForAnswer();
  if (session.aborted || r1Answer === null) return;

  // Pass 2 — Round 2 clarification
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
  ].filter(Boolean).join("\n");

  // Pass 3 — Event intelligence analysis
  session.pass(3, "Analyzing event intelligence…");
  const pass1System = `You are an event intelligence analyst. Analyze the event details and output ONLY a valid JSON object — no markdown fences, no explanation, no extra text. The JSON must have exactly these fields:
{"event_type":"","tone":"","cultural_context":"","key_people":[],"traditions":[],"palette":["#hex1","#hex2","#hex3"],"mood":"","sections":[],"sensitivity":"","do_not_say":[],"audience":""}`;
  let eventBrief;
  try {
    eventBrief = safeParseJSON(await callOllama(largeModel, pass1System, fullContext, (t) => session.stream(t)));
  } catch {
    session.log("Retrying analysis…");
    eventBrief = safeParseJSON(await callOllama(largeModel, pass1System, fullContext, (t) => session.stream(t)));
  }
  if (session.aborted) return;

  // Pass 4 — Copywriting
  session.pass(4, "Writing copy & narrative…");
  const pass2System = `You are a warm, gifted event copywriter. You write as if you know the family personally. Never echo the user's exact words back verbatim — transform them into something beautiful and emotionally resonant. Output ONLY a valid JSON object — no markdown fences, no explanation. Fields:
{"page_title":"","meta_description":"","hero_headline":"","hero_subheading":"","story_paragraphs":[],"pull_quote":"","sections":[{"heading":"","body":""}],"footer_note":""}`;
  let contentDoc;
  try {
    contentDoc = safeParseJSON(await callOllama(largeModel, pass2System, `Event brief:\n${JSON.stringify(eventBrief, null, 2)}`, (t) => session.stream(t)));
  } catch {
    session.log("Retrying copywriting…");
    contentDoc = safeParseJSON(await callOllama(largeModel, pass2System, `Event brief:\n${JSON.stringify(eventBrief, null, 2)}`, (t) => session.stream(t)));
  }
  if (session.aborted) return;

  // Pass 5 — Build HTML
  session.pass(5, "Building the page…");
  const pass3System = `You are an expert frontend developer who creates emotionally resonant, premium event pages. Output ONLY a single complete index.html — no markdown fences, no explanation, no text before or after. Requirements: use exact color palette; embed ALL copy verbatim; mobile responsive; CSS animations; no external dependencies; all CSS in <style>; all JS in <script> before </body>.`;
  const rawHtml = await callOllama(BUILDER_MODEL, pass3System, `Design brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}`, (t) => session.stream(t));
  if (session.aborted) return;

  let html = rawHtml.trim();
  if (html.startsWith("```")) html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();

  // Pass 6 — Review & Refine
  session.pass(6, "Reviewing & refining…");
  const pass4System = `You are a senior frontend developer reviewing an event page for quality. Fix any issues found. Output ONLY the full HTML document — no markdown fences, no explanation.

Check for: content fidelity, visual hierarchy, palette usage, animation quality, mobile responsiveness, accessibility, premium polish.`;
  const refinedRaw = await callOllama(BUILDER_MODEL, pass4System, `Design brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}\n\nGenerated HTML:\n${html}`, (t) => session.stream(t));
  if (session.aborted) return;

  let refined = refinedRaw.trim();
  if (refined.startsWith("```")) refined = refined.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  if (!refined.includes("<html") && !refined.includes("<!DOCTYPE")) {
    session.log("Refinement pass returned invalid HTML, keeping pass 5 result.");
    refined = html;
  }

  const projectName = sanitizeName(name);

  if (mode === "test") {
    const registry = loadRegistry();
    if (registry.sites.some((s) => s.name === projectName)) {
      throw new Error(`A test deployment named "${projectName}" already exists. Delete it first.`);
    }
    const sitePath = path.join(TEST_SITES_DIR, projectName);
    fs.mkdirSync(sitePath, { recursive: true });
    fs.writeFileSync(path.join(sitePath, "index.html"), refined, "utf-8");

    const port = await nextAvailablePort(registry);
    const pid = startTestServer(sitePath, port);
    registry.sites.push({ name: projectName, port, pid, createdAt: new Date().toISOString() });
    saveRegistry(registry);
    await new Promise((r) => setTimeout(r, 600));

    session.done({ mode: "test", name: projectName, previewUrl: `/preview/${projectName}/` });
  } else {
    session.log("Creating Vercel deployment…");
    const files = [{ file: "index.html", data: Buffer.from(refined, "utf-8").toString("base64"), encoding: "base64" }];
    const deployment = await createDeployment(projectName, files);
    session.log(`Deployment ID: ${deployment.id} — State: ${deployment.readyState ?? deployment.state}`);
    session.log("Waiting for deployment to become READY…");

    // Poll
    while (true) {
      if (session.aborted) return;
      const info = await getDeploymentStatus(deployment.id);
      session.status(info.readyState);
      if (info.readyState === "READY") {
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
const wss = new WebSocketServer({ server });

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
      const { topic, name, mode } = msg;
      if (!topic?.trim() || !name?.trim()) return session.error("Topic and name are required.");
      session.busy = true;
      runPipeline(session, topic.trim(), mode, name.trim())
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
