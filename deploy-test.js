import "dotenv/config";

const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const API_BASE = "https://api.vercel.com";
const DEPLOYMENT_NAME = "hello-world-agent";
const POLL_INTERVAL_MS = 2000;

// ---------------------------------------------------------------------------
// File generation — swap this function out to deploy agent-generated content
// ---------------------------------------------------------------------------

function buildFiles() {
  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Hello World</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

      body {
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        background: linear-gradient(135deg, #0f0c29, #302b63, #24243e);
        font-family: "Segoe UI", system-ui, sans-serif;
        color: #fff;
      }

      .card {
        text-align: center;
        padding: 3rem 4rem;
        background: rgba(255, 255, 255, 0.07);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 1.5rem;
        backdrop-filter: blur(12px);
        box-shadow: 0 8px 40px rgba(0, 0, 0, 0.4);
      }

      h1 {
        font-size: clamp(2rem, 6vw, 3.5rem);
        font-weight: 700;
        letter-spacing: -0.02em;
        background: linear-gradient(90deg, #a78bfa, #60a5fa);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
        background-clip: text;
        margin-bottom: 1rem;
      }

      p {
        font-size: 1.1rem;
        color: rgba(255, 255, 255, 0.6);
        line-height: 1.6;
      }

      .badge {
        display: inline-block;
        margin-top: 2rem;
        padding: 0.35rem 1rem;
        border-radius: 999px;
        font-size: 0.8rem;
        font-weight: 600;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        background: rgba(167, 139, 250, 0.15);
        border: 1px solid rgba(167, 139, 250, 0.35);
        color: #a78bfa;
      }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Hello, World!</h1>
      <p>Deployed automatically via the Vercel REST API.</p>
      <span class="badge">Static Site</span>
    </div>
  </body>
</html>`;

  return [
    {
      file: "index.html",
      data: Buffer.from(html, "utf-8").toString("base64"),
      encoding: "base64",
    },
  ];
}

// ---------------------------------------------------------------------------
// Vercel API helpers
// ---------------------------------------------------------------------------

function vercelFetch(path, options = {}) {
  if (!VERCEL_TOKEN) {
    throw new Error("VERCEL_TOKEN is not set. Check your .env file.");
  }

  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${VERCEL_TOKEN}`,
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
}

async function createDeployment(files) {
  const body = {
    name: DEPLOYMENT_NAME,
    files,
    projectSettings: {
      framework: null,
    },
    target: "production",
  };

  const res = await vercelFetch("/v13/deployments", {
    method: "POST",
    body: JSON.stringify(body),
  });

  const data = await res.json();

  if (!res.ok) {
    const reason = data?.error?.message ?? JSON.stringify(data);
    throw new Error(`Deployment creation failed (${res.status}): ${reason}`);
  }

  return data;
}

async function pollDeployment(deploymentId) {
  while (true) {
    const res = await vercelFetch(`/v13/deployments/${deploymentId}`);
    const data = await res.json();

    if (!res.ok) {
      const reason = data?.error?.message ?? JSON.stringify(data);
      throw new Error(`Polling failed (${res.status}): ${reason}`);
    }

    const { readyState, url } = data;

    process.stdout.write(`  Status: ${readyState}\r`);

    if (readyState === "READY") {
      process.stdout.write("\n");
      return url;
    }

    if (readyState === "ERROR" || readyState === "CANCELED") {
      const reason =
        data?.errorMessage ?? data?.error?.message ?? "unknown reason";
      throw new Error(`Deployment ${readyState.toLowerCase()}: ${reason}`);
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("Building files...");
  const files = buildFiles();
  console.log(`  ${files.length} file(s) prepared.\n`);

  console.log("Creating deployment...");
  const deployment = await createDeployment(files);
  console.log(`  Deployment ID : ${deployment.id}`);
  console.log(`  Initial state : ${deployment.readyState}\n`);

  console.log("Waiting for deployment to become READY...");
  const liveUrl = await pollDeployment(deployment.id);

  console.log(`\nDeployment live at: https://${liveUrl}`);
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
