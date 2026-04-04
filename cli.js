import "dotenv/config";
import readline from "readline/promises";
import { stdin as input, stdout as output } from "process";

const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const API_BASE = "https://api.vercel.com";
const POLL_INTERVAL_MS = 2000;
const OLLAMA_BASE = "http://localhost:11434";
const OLLAMA_MODEL = "qwen3:32b";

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
// Ollama helper
// ---------------------------------------------------------------------------

async function generateWithOllama(prompt) {
  process.stdout.write("\nGenerating HTML");
  const res = await fetch(`${OLLAMA_BASE}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: OLLAMA_MODEL, prompt, stream: true }),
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

// ---------------------------------------------------------------------------
// Menu actions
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
  const topic = await rl.question("What should the website be about? ");
  if (!topic.trim()) {
    console.log("No topic provided. Cancelled.");
    return;
  }

  const name = await rl.question("Website/project name (used as Vercel project name): ");
  if (!name.trim()) {
    console.log("No name provided. Cancelled.");
    return;
  }

  const projectName = name.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");

  const prompt = `You are an expert web developer. Create a complete, beautiful, single-file HTML page for the following topic:

"${topic.trim()}"

Requirements:
- All CSS must be inside a <style> tag in the <head>
- All JavaScript must be inside a <script> tag at the end of <body>
- No external dependencies — no CDN links, no external fonts (use system fonts)
- Modern, polished design with a dark or light theme (your choice)
- Fully responsive layout
- Include meaningful content relevant to the topic
- The page should feel complete and production-ready

Output ONLY the raw HTML — no markdown code fences, no explanation, no comments outside the HTML.`;

  const raw = await generateWithOllama(prompt);

  // Extract HTML — strip any accidental markdown fences
  let html = raw.trim();
  if (html.startsWith("```")) {
    html = html.replace(/^```[^\n]*\n/, "").replace(/```\s*$/, "").trim();
  }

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
// Main menu loop
// ---------------------------------------------------------------------------

async function main() {
  console.log("=== Vercel CLI ===\n");

  while (true) {
    console.log("What would you like to do?");
    console.log("  1. View production deployments");
    console.log("  2. Delete a production deployment");
    console.log("  3. Create a new website (AI-generated)");
    console.log("  0. Exit");
    console.log();

    const choice = await rl.question("Choice: ");

    try {
      if (choice.trim() === "0") {
        console.log("Bye!");
        break;
      } else if (choice.trim() === "1") {
        await viewDeployments();
      } else if (choice.trim() === "2") {
        await deleteDeploymentFlow();
      } else if (choice.trim() === "3") {
        await createWebsiteFlow();
      } else {
        console.log("Invalid choice.\n");
      }
    } catch (err) {
      console.error(`\nError: ${err.message}\n`);
    }
  }

  rl.close();
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  rl.close();
  process.exit(1);
});
