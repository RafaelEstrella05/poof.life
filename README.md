# hello-world-agent

A Node.js toolkit for deploying static sites to Vercel using only the Vercel REST API — no Vercel CLI, no Git, no build step.

Includes two entry points:

| File | Purpose |
|------|---------|
| [deploy.js](deploy.js) | One-shot deploy of the built-in "Hello World" site |
| [cli.js](cli.js) | Interactive console app for managing and creating deployments |

---

## CLI (`cli.js`)

An interactive menu-driven console app with three options:

### 1 — View production deployments
Lists all production deployments with index, name, ready state, and live URL.

### 2 — Delete a production deployment
Shows the deployment list → pick by index number → type `delete` to confirm → the deployment is stopped (if still active) and permanently deleted.

### 3 — Create a new website (AI-generated)
- Prompts for a topic description
- Prompts for a project/website name
- Streams generation from a local **Ollama** instance using **qwen3:32b**
- The model produces a complete, self-contained `index.html` (all CSS and JS inline, no external dependencies)
- Deploys directly to Vercel production and prints the live URL once ready

> **Ollama requirement:** Ollama must be running locally on port `11434` with the `qwen3:32b` model pulled (`ollama pull qwen3:32b`).

---

## One-shot deploy (`deploy.js`)

Builds a styled "Hello World" `index.html` in memory and deploys it to Vercel.

1. Builds `index.html` (Base64-encoded, inline CSS)
2. `POST /v13/deployments` — creates a Vercel deployment with the file payload
3. Polls `GET /v13/deployments/{id}` every 2 seconds
4. Prints the live URL once `readyState === "READY"`

---

## Getting a Vercel token

1. Log in to [vercel.com](https://vercel.com)
2. Go to **Account Settings → Tokens**
3. Click **Create Token**
4. Give it a name (e.g. `deploy-agent`), set the scope to **Full Account**, and choose an expiration
5. Copy the token — you won't see it again

---

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Create your .env file
cp .env.example .env

# 3. Paste your token into .env
#    VERCEL_TOKEN=your_actual_token_here
```

---

## Run

```bash
# Interactive CLI (manage deployments + AI site creation)
node cli.js

# One-shot Hello World deploy
npm run deploy
```

### CLI example session

```
=== Vercel CLI ===

What would you like to do?
  1. View production deployments
  2. Delete a production deployment
  3. Create a new website (AI-generated)
  0. Exit

Choice: 3

What should the website be about? A portfolio for a fictional photographer
Website/project name: luna-portfolio

Generating HTML.......

Creating Vercel deployment...
  Deployment ID : dpl_xxxxxxxxxxxx
  Initial state : QUEUED

Waiting for deployment to become READY...
  Status: BUILDING

Deployment live at: https://luna-portfolio-xxxxxxxxxxxx.vercel.app
```

### One-shot deploy example

```
Building files...
  1 file(s) prepared.

Creating deployment...
  Deployment ID : dpl_xxxxxxxxxxxx
  Initial state : QUEUED

Waiting for deployment to become READY...
  Status: BUILDING

Deployment live at: https://hello-world-agent-xxxxxxxxxxxx.vercel.app
```

---

## Image Analyzer

Scans event photo folders, runs each image through a local Ollama vision model, and stores structured design-ready descriptions in SQLite. Results are browsable in a dark-theme viewer.

### Folder layout

```
images/
  site-bday/
    photo1.jpg
    photo2.heic
  site-prom/
    group.png
```

Each folder name must start with `site-`. Supported formats: `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.avif`, `.heic`, `.heif`.

### Requirements

- Node.js 24+ (uses built-in `node:sqlite`)
- Ollama running locally with a vision model pulled:
  ```bash
  ollama pull llama3.2-vision   # recommended
  # or
  ollama pull llava
  ```

### Analyze images

```bash
# Analyze all site folders
npm run analyze

# Re-analyze everything (ignore cache)
npm run analyze:force

# One site only
npm run analyze -- --site-id=bday
npm run analyze:force -- --site-id=bday
```

The script auto-detects the best available vision model, skips already-analyzed images, and saves results to `images.db`.

### Browse results

```bash
npm run view
```

Opens the viewer at `http://localhost:3000`. Load `images.db` with the **Open DB** button, then browse by site, filter by placement type, orientation, mood, or free-text search.

Placement color guide: **hero** = gold · **gallery** = blue · **sidebar** = purple · **detail** = green · **skip** = red

---

## Requirements

- Node.js 24+ (uses built-in `node:sqlite` and native `fetch`)
- A Vercel account (free tier works)
- Ollama running locally — models needed:
  - Site generation: `qwen3:32b`
  - Image analysis: `llama3.2-vision` or `llava`
