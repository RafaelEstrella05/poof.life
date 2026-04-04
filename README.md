# hello-world-agent

Deploys a styled static "Hello World" site to Vercel using only the Vercel REST API — no Vercel CLI, no Git, no build step.

This is the foundation for an AI-driven deployment agent where arbitrary files generated at runtime are pushed directly to Vercel on demand.

---

## How it works

1. Builds `index.html` in memory (Base64-encoded)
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
npm run deploy
```

Expected output:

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

## Extending for an AI agent

The `buildFiles()` function in [deploy.js](deploy.js) is the only thing you need to replace. It returns an array of file objects:

```js
[
  {
    file: "index.html",          // path inside the deployment
    data: "<base64-string>",     // file contents, Base64-encoded
    encoding: "base64",
  },
  // add more files here — CSS, JS, images, etc.
]
```

Swap `buildFiles()` with a function that accepts agent-generated content and returns the same shape, and the rest of the deployment pipeline stays unchanged.

---

## Requirements

- Node.js 18+ (uses native `fetch`)
- A Vercel account (free tier works)
