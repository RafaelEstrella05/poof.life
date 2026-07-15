# AI Event Website Generator

**AI-powered event website builder** — an agentic LLM pipeline that turns a plain-language description into a fully designed, deployed website, with no manual coding required.

![AI Event Website Generator screenshot](sample_image.png)

## Overview

**Event Web Gen** is a full-stack SaaS application: a user describes the event site they want, and a multi-step agentic pipeline clarifies requirements, plans the page structure, generates production-ready HTML/CSS/JS, analyzes uploaded photos to inform design placement, and deploys the result live — then keeps iterating based on follow-up edits.

## Highlights

- **Agentic AI pipelines** — multi-stage workflow (clarify → plan → build → patch/refine) that accumulates context across iterations and can resume in-progress builds after a disconnect
- **Multi-LLM orchestration** — provider-agnostic layer routing between **Claude (Anthropic)**, **DeepSeek**, and local **Ollama** models, with retry/backoff for rate limits and per-request token/cost tracking
- **Prompt engineering & structured JSON outputs** — LLM responses are constrained to structured JSON for image analysis, section suggestions, and design decisions
- **Computer vision / image classification** — vision-LLM pipeline analyzes uploaded event photos (mood, lighting, placement, etc.) to drive AI design decisions
- **Real-time streaming** — WebSocket-based live build progress and token-by-token streaming to the UI
- **Full-stack & production-ready** — Node.js/Express, PostgreSQL, authentication (bcrypt, sessions, email verification), subscription tiers
- **REST API automation** — programmatic Vercel deployments via the REST API (no CLI, Git, or build step)
- **Containerized** — Docker Compose setup for local dev, with support for hosted Postgres (Supabase, Neon, Railway, Render)

---

## Project layout

| Path | Purpose |
|------|---------|
| [web/](web/) | Full-stack web app — the AI website builder, with auth, PostgreSQL, and real-time agentic builds |
| [deploy.js](deploy.js) | One-shot deploy of the built-in "Hello World" site |
| [cli.js](cli.js) | Interactive console app for managing and creating deployments |
| [image-analyzer.js](image-analyzer.js) | Vision-LLM pipeline that classifies event photos for design placement |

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

## Web App — Docker Setup

The web app requires **PostgreSQL**. The easiest way to run it is with Docker Compose, which starts both the app and a Postgres instance.

### Prerequisites

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (Windows/Mac) or Docker Engine (Linux)
- A `.env` file in the project root (see below)

### 1. Configure `.env`

Add these variables to your existing `.env` file (or copy `.env.example` if one exists):

```env
# PostgreSQL
POSTGRES_PASSWORD=changeme
DATABASE_URL=postgresql://eventwebgen:changeme@postgres:5432/eventwebgen

# Session security — generate with:
# node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
SESSION_SECRET=your_64_char_random_hex_string

# Admin account (used by seed script)
ADMIN_EMAIL=admin@example.com
ADMIN_USERNAME=admin
ADMIN_PASSWORD=your_secure_admin_password

# Existing keys
ANTHROPIC_API_KEY=...
VERCEL_TOKEN=...
```

> **Local development** (without Docker): set `DATABASE_URL` to point to a local Postgres instance, e.g. `postgresql://postgres:postgres@localhost:5432/eventwebgen`.

### 2. Start with Docker Compose

```bash
# Start Postgres + web app
docker compose up

# Or run in the background
docker compose up -d
```

The first time, Docker pulls `postgres:16-alpine` and automatically runs `web/db/schema.sql` to create all tables.

The app is available at **http://localhost:4000**.

### 3. Seed the admin user

Run this once after the containers are up:

```bash
# Inside the running container:
docker compose exec web node web/db/seed.js

# Or from your host machine (with DATABASE_URL pointing to localhost:5432):
node web/db/seed.js
```

### 4. Migrate existing test sites (if upgrading)

If you have sites in `test-sites/registry.json` from before this update, import them:

```bash
docker compose exec web node web/db/migrate-registry.js
```

This assigns all existing sites to the admin user.

### 5. Stop / reset

```bash
# Stop containers (preserves data)
docker compose down

# Stop and delete all data (including Postgres volume)
docker compose down -v
```

### Deploying to a hosted Postgres

The app reads `DATABASE_URL` at startup — swap in any Postgres connection string:

| Provider | Example `DATABASE_URL` |
|----------|------------------------|
| Supabase | `postgresql://postgres:[password]@db.[ref].supabase.co:5432/postgres` |
| Neon | `postgresql://[user]:[password]@[host]/[db]?sslmode=require` |
| Railway | Provided in Railway dashboard |
| Render | Provided in Render dashboard |

Add `?sslmode=require` when connecting to hosted providers that require TLS.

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
