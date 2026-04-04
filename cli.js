import "dotenv/config";
import readline from "readline/promises";
import { stdin as input, stdout as output } from "process";
import fs from "fs";
import path from "path";
import net from "net";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const API_BASE = "https://api.vercel.com";
const POLL_INTERVAL_MS = 2000;
const OLLAMA_BASE = "http://localhost:11434";
const CLARIFICATION_MODEL = "qwen2.5:latest";
const BUILDER_MODEL = "qwen2.5-coder:32b";

const TEST_SITES_DIR = path.join(__dirname, "test-sites");
const REGISTRY_FILE = path.join(TEST_SITES_DIR, "registry.json");
const PORT_RANGE_START = 3001;
const PORT_RANGE_END = 3100;

const rl = readline.createInterface({ input, output });

// ---------------------------------------------------------------------------
// Vercel helpers
// ---------------------------------------------------------------------------

function vercelFetch(path, options = {}) {
  if (!VERCEL_TOKEN) throw new Error("VERCEL_TOKEN is not set in .env");
  return fetch(`${API_BASE}${path}`, {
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

async function deleteDeployment(id) {
  const res = await vercelFetch(`/v13/deployments/${id}`, { method: "DELETE" });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));
  return data;
}

async function createDeployment(name, files) {
  const res = await vercelFetch("/v13/deployments", {
    method: "POST",
    body: JSON.stringify({
      name,
      files,
      projectSettings: { framework: null },
      target: "production",
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));
  return data;
}

async function pollDeployment(deploymentId) {
  while (true) {
    const res = await vercelFetch(`/v13/deployments/${deploymentId}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message ?? JSON.stringify(data));

    const { readyState, url } = data;
    process.stdout.write(`  Status: ${readyState}          \r`);

    if (readyState === "READY") {
      process.stdout.write("\n");
      return url;
    }
    if (readyState === "ERROR" || readyState === "CANCELED") {
      const reason = data?.errorMessage ?? data?.error?.message ?? "unknown";
      throw new Error(`Deployment ${readyState.toLowerCase()}: ${reason}`);
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

// ---------------------------------------------------------------------------
// Ollama helpers
// ---------------------------------------------------------------------------

async function callOllama(model, systemPrompt, userPrompt) {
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

  let fullResponse = "";
  const decoder = new TextDecoder();
  let dotTimer = setInterval(() => process.stdout.write("."), 1500);

  for await (const chunk of res.body) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.response) fullResponse += obj.response;
        if (obj.done) break;
      } catch {
        // partial line — ignore
      }
    }
  }

  clearInterval(dotTimer);
  process.stdout.write("\n");
  return fullResponse;
}

function safeParseJSON(text) {
  let cleaned = text.trim();
  // Strip markdown fences
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  }
  // Strip any leading/trailing non-JSON text before the first { or [
  const start = cleaned.search(/[{[]/);
  const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
  if (start !== -1 && end !== -1) {
    cleaned = cleaned.slice(start, end + 1);
  }
  return JSON.parse(cleaned);
}

async function getLargeModel() {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`);
    if (!res.ok) return CLARIFICATION_MODEL;
    const data = await res.json();
    const models = (data.models ?? []).map((m) => m.name);
    if (models.length === 0) return CLARIFICATION_MODEL;

    // Sort by parameter count extracted from model name (e.g. "32b" > "14b" > "7b")
    const getParams = (name) => {
      const match = name.match(/(\d+)b/i);
      return match ? parseInt(match[1], 10) : 0;
    };
    models.sort((a, b) => getParams(b) - getParams(a));
    return models[0];
  } catch {
    return CLARIFICATION_MODEL;
  }
}

// ---------------------------------------------------------------------------
// Event page generation pipeline
// ---------------------------------------------------------------------------

async function runEventPagePipeline(topic) {
  const largeModel = await getLargeModel();

  // --- ROUND 1: First Clarification ---
  console.log("\n[ROUND 1] Generating questions...");
  const r1Raw = await callOllama(
    CLARIFICATION_MODEL,
    `You are a warm, caring event page creator who has just read someone's event description carefully. Ask 2-3 specific, human follow-up questions that will help you create a deeply personal webpage. Never ask about anything already mentioned in the description. Sound like a thoughtful friend, not a generic form. Be warm and genuinely curious.`,
    `The person wants to create an event page for:\n\n"${topic}"\n\nAsk 2-3 warm, specific follow-up questions based on what they've shared.`
  );

  console.log("\n" + r1Raw.trim());
  const r1Answers = await rl.question("\n> ");

  // --- ROUND 2: Deep Clarification ---
  console.log("\n[ROUND 2] Checking for follow-ups...");
  const r2Raw = await callOllama(
    CLARIFICATION_MODEL,
    `You are a warm event page creator. You have an event description and initial answers. Your job: decide if you need 1-2 deeper questions about personal details, emotional moments, or key people — details that would make the page truly special and personal. If you already have enough information to create something beautiful and meaningful, respond with exactly one word: SKIP\nOtherwise, ask 1-2 deeper questions in a warm, human tone.`,
    `Original event:\n"${topic}"\n\nRound 1 answers:\n${r1Answers}\n\nDo you need deeper details, or do you have enough? (Respond SKIP or ask 1-2 questions)`
  );

  let r2Answers = "";
  const r2Trimmed = r2Raw.trim();
  if (r2Trimmed.toUpperCase().startsWith("SKIP")) {
    console.log("\nPerfect — I have everything I need. Building your page now...");
  } else {
    console.log("\n" + r2Trimmed);
    r2Answers = await rl.question("\n> ");
  }

  // Build full context for the generation passes
  const fullContext = [
    `Original event: "${topic}"`,
    `Round 1 answers: ${r1Answers}`,
    r2Answers ? `Round 2 answers: ${r2Answers}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  // --- PASS 1: Event Intelligence ---
  console.log("\n[PASS 1] Analyzing event...");

  const pass1System = `You are an event intelligence analyst. Analyze the event details and output ONLY a valid JSON object — no markdown fences, no explanation, no extra text before or after. The JSON must have exactly these fields:
{
  "event_type": "",
  "tone": "",
  "cultural_context": "",
  "key_people": [],
  "traditions": [],
  "palette": ["#hex1", "#hex2", "#hex3"],
  "mood": "",
  "sections": [],
  "sensitivity": "",
  "do_not_say": [],
  "audience": ""
}`;

  let eventBrief;
  try {
    eventBrief = safeParseJSON(await callOllama(largeModel, pass1System, fullContext));
  } catch {
    console.log("  Retrying Pass 1...");
    eventBrief = safeParseJSON(await callOllama(largeModel, pass1System, fullContext));
  }

  // --- PASS 2: Copywriting & Narrative ---
  console.log("\n[PASS 2] Writing copy...");

  const pass2System = `You are a warm, gifted event copywriter. You write as if you know the family personally. Never echo the user's exact words back verbatim — transform them into something beautiful and emotionally resonant. Match the cultural tone and sensitivity indicated in the brief. Output ONLY a valid JSON object — no markdown fences, no explanation, nothing else before or after the JSON. The JSON must have exactly these fields:
{
  "page_title": "",
  "meta_description": "",
  "hero_headline": "",
  "hero_subheading": "",
  "story_paragraphs": [],
  "pull_quote": "",
  "sections": [
    { "heading": "", "body": "" }
  ],
  "footer_note": ""
}`;

  const pass2Input = `Event brief:\n${JSON.stringify(eventBrief, null, 2)}`;
  let contentDoc;
  try {
    contentDoc = safeParseJSON(await callOllama(largeModel, pass2System, pass2Input));
  } catch {
    console.log("  Retrying Pass 2...");
    contentDoc = safeParseJSON(await callOllama(largeModel, pass2System, pass2Input));
  }

  // --- PASS 3: Design & Build ---
  console.log("\n[PASS 3] Building the page...");

  const pass3System = `You are an expert frontend developer who creates emotionally resonant, premium event pages. You will receive a design brief and a content document. Output ONLY a single complete index.html file — no markdown fences, no explanation, no text before or after the HTML.

Requirements:
- Use the exact color palette from the design brief
- Embed ALL copy from the content document exactly as written — do not rewrite or summarize it
- Mobile responsive layout
- Smooth CSS animations: fade-in on scroll, subtle transitions throughout
- Image placeholder zones styled with the palette (rounded containers with a soft background)
- No external dependencies — pure HTML, CSS, and vanilla JS only
- All CSS inside a <style> tag in <head>; all JS inside a <script> tag before </body>
- The page should feel premium and emotionally resonant, not like a generic template`;

  const pass3Input = `Design brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}`;
  const rawHtml = await callOllama(BUILDER_MODEL, pass3System, pass3Input);

  let html = rawHtml.trim();
  if (html.startsWith("```")) {
    html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  }

  // --- PASS 4: Review & Refinement ---
  console.log("\n[PASS 4] Reviewing and refining the page...");

  const pass4System = `You are a senior frontend developer reviewing an event page for quality. You will receive the original design brief, the content document, and the generated HTML. Your job is to find and fix any issues, then output the corrected HTML.

Check for:
1. Content fidelity — every section, headline, paragraph, and pull quote from the content document must appear verbatim in the HTML
2. Visual hierarchy — hero, story sections, and footer must be structurally distinct and well-weighted
3. Palette usage — the 3 brand colors from the design brief must be used consistently throughout (backgrounds, accents, text highlights)
4. Animation quality — at least 3 CSS animations that match the event's emotional tone
5. Mobile responsiveness — layout must work cleanly at 375px viewport width
6. Accessibility — images have alt text, headings are semantic, text contrast is sufficient
7. Premium polish — generous whitespace, coherent typography scale, section rhythm feels intentional

If you find issues, fix them. If the HTML is already excellent, output it unchanged.

Output ONLY the full HTML document — no markdown fences, no explanation, no text before or after the HTML.`;

  const pass4Input = `Design brief:\n${JSON.stringify(eventBrief, null, 2)}\n\nContent:\n${JSON.stringify(contentDoc, null, 2)}\n\nGenerated HTML:\n${html}`;
  const refinedRawHtml = await callOllama(BUILDER_MODEL, pass4System, pass4Input);

  let refinedHtml = refinedRawHtml.trim();
  if (refinedHtml.startsWith("```")) {
    refinedHtml = refinedHtml.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  }

  // Fall back to pass 3 output if pass 4 returns something that doesn't look like HTML
  if (!refinedHtml.includes("<html") && !refinedHtml.includes("<!DOCTYPE")) {
    console.log("  Pass 4 output invalid, keeping pass 3 result.");
    return html;
  }

  return refinedHtml;
}

// ---------------------------------------------------------------------------
// Test deployment helpers
// ---------------------------------------------------------------------------

function loadRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) return { sites: [] };
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8"));
  } catch {
    return { sites: [] };
  }
}

function saveRegistry(registry) {
  fs.mkdirSync(TEST_SITES_DIR, { recursive: true });
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry, null, 2));
}

function isProcessRunning(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function nextAvailablePort(registry) {
  const usedPorts = new Set(registry.sites.map((s) => s.port));
  for (let p = PORT_RANGE_START; p <= PORT_RANGE_END; p++) {
    if (!usedPorts.has(p) && (await isPortAvailable(p))) return p;
  }
  throw new Error(`No available ports in range ${PORT_RANGE_START}-${PORT_RANGE_END}`);
}

function startTestServer(sitePath, port) {
  const serverScript = path.join(__dirname, "test-server.js");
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

function printTestSiteTable(sites) {
  console.log(`\n${"#".padEnd(4)} ${"Name".padEnd(30)} ${"Port".padEnd(8)} ${"Status".padEnd(10)} URL`);
  console.log("-".repeat(85));
  sites.forEach((s, i) => {
    const status = isProcessRunning(s.pid) ? "RUNNING" : "STOPPED";
    console.log(
      `${String(i + 1).padEnd(4)} ${s.name.padEnd(30)} ${String(s.port).padEnd(8)} ${status.padEnd(10)} http://localhost:${s.port}`
    );
  });
  console.log();
}

// ---------------------------------------------------------------------------
// Menu actions — production
// ---------------------------------------------------------------------------

async function viewDeployments() {
  console.log("\nFetching production deployments...");
  const deployments = await listProductionDeployments();

  if (deployments.length === 0) {
    console.log("  No production deployments found.");
    return;
  }

  console.log(`\n${"#".padEnd(4)} ${"Name".padEnd(30)} ${"State".padEnd(12)} URL`);
  console.log("-".repeat(90));
  deployments.forEach((d, i) => {
    const state = d.readyState ?? d.state ?? "UNKNOWN";
    const url = d.url ? `https://${d.url}` : "—";
    console.log(`${String(i + 1).padEnd(4)} ${(d.name ?? "").padEnd(30)} ${state.padEnd(12)} ${url}`);
  });
  console.log();
}

async function deleteDeploymentFlow() {
  console.log("\nFetching production deployments...");
  const deployments = await listProductionDeployments();

  if (deployments.length === 0) {
    console.log("  No production deployments found.");
    return;
  }

  console.log(`\n${"#".padEnd(4)} ${"Name".padEnd(30)} ${"State".padEnd(12)} URL`);
  console.log("-".repeat(90));
  deployments.forEach((d, i) => {
    const state = d.readyState ?? d.state ?? "UNKNOWN";
    const url = d.url ? `https://${d.url}` : "—";
    console.log(`${String(i + 1).padEnd(4)} ${(d.name ?? "").padEnd(30)} ${state.padEnd(12)} ${url}`);
  });
  console.log();

  const indexStr = await rl.question("Enter deployment number to delete (or 0 to cancel): ");
  const index = parseInt(indexStr, 10);

  if (!index || index < 1 || index > deployments.length) {
    console.log("Cancelled.");
    return;
  }

  const target = deployments[index - 1];
  const targetId = target.uid ?? target.id;
  console.log(`\nSelected: ${target.name} (${targetId})`);
  console.log(`URL: ${target.url ? `https://${target.url}` : "—"}`);

  const confirm = await rl.question('\nType "delete" to confirm deletion: ');
  if (confirm.trim() !== "delete") {
    console.log("Deletion cancelled.");
    return;
  }

  const state = target.readyState ?? target.state ?? "";
  if (!["READY", "ERROR", "CANCELED"].includes(state)) {
    console.log("  Cancelling active deployment...");
    try {
      await cancelDeployment(targetId);
      console.log("  Cancelled.");
    } catch (e) {
      console.warn(`  Could not cancel (continuing): ${e.message}`);
    }
  }

  console.log("  Deleting...");
  await deleteDeployment(targetId);
  console.log("  Deleted successfully.\n");
}

async function createWebsiteFlow() {
  console.log();
  const topic = await rl.question("Describe the event or occasion for this page: ");
  if (!topic.trim()) {
    console.log("No topic provided. Cancelled.");
    return;
  }

  const name = await rl.question("Website/project name (used as Vercel project name): ");
  if (!name.trim()) {
    console.log("No name provided. Cancelled.");
    return;
  }

  const projectName = sanitizeName(name);

  const html = await runEventPagePipeline(topic.trim());

  const files = [
    {
      file: "index.html",
      data: Buffer.from(html, "utf-8").toString("base64"),
      encoding: "base64",
    },
  ];

  console.log("\nCreating Vercel deployment...");
  const deployment = await createDeployment(projectName, files);
  console.log(`  Deployment ID : ${deployment.id}`);
  console.log(`  Initial state : ${deployment.readyState ?? deployment.state}\n`);

  console.log("Waiting for deployment to become READY...");
  const liveUrl = await pollDeployment(deployment.id);
  console.log(`\nDeployment live at: https://${liveUrl}\n`);
}

// ---------------------------------------------------------------------------
// Menu actions — test deployments
// ---------------------------------------------------------------------------

async function listTestDeploymentsFlow() {
  const registry = loadRegistry();
  if (registry.sites.length === 0) {
    console.log("\n  No test deployments found.\n");
    return;
  }
  printTestSiteTable(registry.sites);
}

async function deleteTestDeploymentFlow() {
  const registry = loadRegistry();
  if (registry.sites.length === 0) {
    console.log("\n  No test deployments found.\n");
    return;
  }

  printTestSiteTable(registry.sites);

  const indexStr = await rl.question("Enter test deployment number to delete (or 0 to cancel): ");
  const index = parseInt(indexStr, 10);

  if (!index || index < 1 || index > registry.sites.length) {
    console.log("Cancelled.");
    return;
  }

  const site = registry.sites[index - 1];
  console.log(`\nSelected: ${site.name} (http://localhost:${site.port})`);

  const confirm = await rl.question('Type "delete" to confirm: ');
  if (confirm.trim() !== "delete") {
    console.log("Cancelled.");
    return;
  }

  if (isProcessRunning(site.pid)) {
    try {
      process.kill(site.pid);
      console.log("  Stopped server.");
    } catch (e) {
      console.warn(`  Could not stop server: ${e.message}`);
    }
  }

  const sitePath = path.join(TEST_SITES_DIR, site.name);
  if (fs.existsSync(sitePath)) {
    fs.rmSync(sitePath, { recursive: true, force: true });
    console.log("  Deleted site files.");
  }

  registry.sites = registry.sites.filter((s) => s.name !== site.name);
  saveRegistry(registry);
  console.log("  Done.\n");
}

async function createTestDeploymentFlow() {
  const registry = loadRegistry();

  console.log();
  const topic = await rl.question("Describe the event or occasion for this page: ");
  if (!topic.trim()) {
    console.log("Cancelled.");
    return;
  }

  const name = await rl.question("Website/project name: ");
  if (!name.trim()) {
    console.log("Cancelled.");
    return;
  }

  const projectName = sanitizeName(name);

  // Duplicate check — test sites
  if (registry.sites.some((s) => s.name === projectName)) {
    console.log(`\n  A test deployment named "${projectName}" already exists. Delete it first or choose a different name.\n`);
    return;
  }

  // Duplicate check — production
  console.log("  Checking production deployments for name conflicts...");
  const prodDeployments = await listProductionDeployments();
  const prodNames = new Set(prodDeployments.map((d) => d.name));
  if (prodNames.has(projectName)) {
    console.log(`\n  A production site named "${projectName}" already exists. Choose a different name.\n`);
    return;
  }

  const html = await runEventPagePipeline(topic.trim());

  // Save site files
  const sitePath = path.join(TEST_SITES_DIR, projectName);
  fs.mkdirSync(sitePath, { recursive: true });
  fs.writeFileSync(path.join(sitePath, "index.html"), html, "utf-8");

  // Find port and start server
  const port = await nextAvailablePort(registry);
  const pid = startTestServer(sitePath, port);

  registry.sites.push({ name: projectName, port, pid, createdAt: new Date().toISOString() });
  saveRegistry(registry);

  // Give the server a moment to bind
  await new Promise((r) => setTimeout(r, 600));

  console.log(`\nTest deployment running at: http://localhost:${port}\n`);
}

async function stopTestDeploymentFlow() {
  const registry = loadRegistry();
  const running = registry.sites.filter((s) => isProcessRunning(s.pid));

  if (running.length === 0) {
    console.log("\n  No running test deployments found.\n");
    return;
  }

  printTestSiteTable(registry.sites);

  const indexStr = await rl.question("Enter test deployment number to stop (or 0 to cancel): ");
  const index = parseInt(indexStr, 10);

  if (!index || index < 1 || index > registry.sites.length) {
    console.log("Cancelled.");
    return;
  }

  const site = registry.sites[index - 1];

  if (!isProcessRunning(site.pid)) {
    console.log(`\n  "${site.name}" is already stopped.\n`);
    return;
  }

  try {
    process.kill(site.pid);
    console.log(`\n  Stopped "${site.name}".\n`);
  } catch (e) {
    console.warn(`  Could not stop server: ${e.message}`);
  }

  site.pid = null;
  saveRegistry(registry);
}

async function startTestDeploymentFlow() {
  const registry = loadRegistry();
  const stopped = registry.sites.filter((s) => !isProcessRunning(s.pid));

  if (stopped.length === 0) {
    console.log("\n  No stopped test deployments found.\n");
    return;
  }

  printTestSiteTable(registry.sites);

  const indexStr = await rl.question("Enter test deployment number to start (or 0 to cancel): ");
  const index = parseInt(indexStr, 10);

  if (!index || index < 1 || index > registry.sites.length) {
    console.log("Cancelled.");
    return;
  }

  const site = registry.sites[index - 1];

  if (isProcessRunning(site.pid)) {
    console.log(`\n  "${site.name}" is already running at http://localhost:${site.port}\n`);
    return;
  }

  const sitePath = path.join(TEST_SITES_DIR, site.name);
  if (!fs.existsSync(sitePath)) {
    console.log(`\n  Site files not found at ${sitePath}\n`);
    return;
  }

  // Reuse existing port if available, otherwise find a new one
  let port = site.port;
  if (!(await isPortAvailable(port))) {
    console.log(`  Port ${port} is in use, finding a new one...`);
    port = await nextAvailablePort(registry);
  }

  const pid = startTestServer(sitePath, port);
  site.pid = pid;
  site.port = port;
  saveRegistry(registry);

  await new Promise((r) => setTimeout(r, 600));
  console.log(`\n  Started "${site.name}" at http://localhost:${port}\n`);
}

async function pushToProductionFlow() {
  const registry = loadRegistry();
  if (registry.sites.length === 0) {
    console.log("\n  No test deployments found.\n");
    return;
  }

  printTestSiteTable(registry.sites);

  const indexStr = await rl.question("Enter test deployment number to push to production (or 0 to cancel): ");
  const index = parseInt(indexStr, 10);

  if (!index || index < 1 || index > registry.sites.length) {
    console.log("Cancelled.");
    return;
  }

  const site = registry.sites[index - 1];

  // Duplicate check — production
  console.log("  Checking production deployments for name conflicts...");
  const prodDeployments = await listProductionDeployments();
  const prodNames = new Set(prodDeployments.map((d) => d.name));
  if (prodNames.has(site.name)) {
    console.log(`\n  A production site named "${site.name}" already exists. Delete it from production first, or rename the test deployment.\n`);
    return;
  }

  const sitePath = path.join(TEST_SITES_DIR, site.name);
  const htmlPath = path.join(sitePath, "index.html");
  if (!fs.existsSync(htmlPath)) {
    console.log(`\n  Site files not found at ${sitePath}\n`);
    return;
  }

  const html = fs.readFileSync(htmlPath, "utf-8");
  const files = [
    {
      file: "index.html",
      data: Buffer.from(html, "utf-8").toString("base64"),
      encoding: "base64",
    },
  ];

  console.log(`\nPushing "${site.name}" to Vercel production...`);
  const deployment = await createDeployment(site.name, files);
  console.log(`  Deployment ID : ${deployment.id}`);
  console.log(`  Initial state : ${deployment.readyState ?? deployment.state}\n`);

  console.log("Waiting for deployment to become READY...");
  const liveUrl = await pollDeployment(deployment.id);
  console.log(`\nDeployment live at: https://${liveUrl}\n`);

  const keepTest = await rl.question("Remove test deployment now? (y/n): ");
  if (keepTest.trim().toLowerCase() === "y") {
    if (isProcessRunning(site.pid)) {
      try {
        process.kill(site.pid);
      } catch {}
    }
    if (fs.existsSync(sitePath)) {
      fs.rmSync(sitePath, { recursive: true, force: true });
    }
    registry.sites = registry.sites.filter((s) => s.name !== site.name);
    saveRegistry(registry);
    console.log("Test deployment removed.\n");
  }
}

// ---------------------------------------------------------------------------
// Main menu loop
// ---------------------------------------------------------------------------

async function main() {
  console.log("=== Vercel CLI ===\n");

  while (true) {
    console.log("What would you like to do?");
    console.log("  1. View production deployments");
    console.log("  2. Delete a production deployment");
    console.log("  3. Create a new website (AI-generated) → production");
    console.log("  4. List test deployments");
    console.log("  5. Start a test deployment");
    console.log("  6. Stop a test deployment");
    console.log("  7. Delete a test deployment");
    console.log("  8. Create a new test deployment (AI-generated)");
    console.log("  9. Push a test deployment to production");
    console.log("  0. Exit");
    console.log();

    const choice = await rl.question("Choice: ");

    try {
      switch (choice.trim()) {
        case "0":
          console.log("Bye!");
          rl.close();
          return;
        case "1":
          await viewDeployments();
          break;
        case "2":
          await deleteDeploymentFlow();
          break;
        case "3":
          await createWebsiteFlow();
          break;
        case "4":
          await listTestDeploymentsFlow();
          break;
        case "5":
          await startTestDeploymentFlow();
          break;
        case "6":
          await stopTestDeploymentFlow();
          break;
        case "7":
          await deleteTestDeploymentFlow();
          break;
        case "8":
          await createTestDeploymentFlow();
          break;
        case "9":
          await pushToProductionFlow();
          break;
        default:
          console.log("Invalid choice.\n");
      }
    } catch (err) {
      console.error(`\nError: ${err.message}\n`);
    }
  }
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  rl.close();
  process.exit(1);
});
