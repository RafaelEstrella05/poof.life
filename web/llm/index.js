import { getPricing } from "./pricing.js";
import {
  initAnthropic, anthropicChat, anthropicMessages, anthropicVision,
  initDeepSeek, deepseekChat, deepseekMessages,
} from "./providers.js";

// ── Initialise providers ──────────────────────────────────────────────────────

export function initProviders({ anthropicKey, deepseekKey }) {
  initAnthropic(anthropicKey);
  initDeepSeek(deepseekKey);
}

// ── Stage → model resolution ─────────────────────────────────────────────────
// All LLM_*_MODEL env vars are optional. Falls back to CLAUDE_MODEL (legacy) or claude-sonnet-4-6.

const STAGE_ENV = {
  conversation:  "LLM_CONVERSATION_MODEL",
  suggest:       "LLM_SUGGEST_MODEL",
  brand_brief:   "LLM_BRAND_BRIEF_MODEL",
  copywriting:   "LLM_COPYWRITING_MODEL",
  html:          "LLM_HTML_MODEL",
  revision:      "LLM_REVISION_MODEL",
  vision:        "LLM_VISION_MODEL",
};

function resolveModel(stageKey) {
  const envVar = STAGE_ENV[stageKey];
  if (envVar && process.env[envVar]) return process.env[envVar];
  if (process.env.LLM_DEFAULT_MODEL) return process.env.LLM_DEFAULT_MODEL;
  return process.env.CLAUDE_MODEL ?? "claude-sonnet-4-6";
}

// ── Unified callLLM ───────────────────────────────────────────────────────────
//
// opts:
//   extended     — Anthropic 128k output beta (html stage only)
//   messages     — pass full messages array for multi-turn (conversation/suggest)
//   imageContent — { base64, mimeType } for vision stage
//
// Returns: { text, usage: { input_tokens, output_tokens }, model, provider }

export async function callLLM(stageKey, systemPrompt, content, onToken, maxTokens = 8192, opts = {}) {
  const model = resolveModel(stageKey);
  const { provider } = getPricing(model);

  let result;

  if (stageKey === "vision") {
    if (!opts.imageContent) throw new Error("callLLM vision stage requires opts.imageContent");
    if (provider !== "anthropic") {
      console.warn(`[LLM] Vision stage using non-Anthropic model ${model} — falling back to anthropic vision.`);
      const visionModel = process.env.CLAUDE_MODEL ?? "claude-sonnet-4-6";
      result = await anthropicVision(visionModel, opts.imageContent.base64, opts.imageContent.mimeType);
      return { ...result, model: visionModel, provider: "anthropic" };
    }
    result = await anthropicVision(model, opts.imageContent.base64, opts.imageContent.mimeType);
  } else if (opts.messages) {
    // Multi-turn conversation path
    if (provider === "anthropic") {
      result = await anthropicMessages(model, systemPrompt, opts.messages, onToken, maxTokens);
    } else {
      result = await deepseekMessages(model, systemPrompt, opts.messages, onToken, maxTokens);
    }
  } else {
    // Single-turn path
    if (provider === "anthropic") {
      result = await anthropicChat(model, systemPrompt, content, onToken, maxTokens, opts.extended ?? false);
    } else {
      result = await deepseekChat(model, systemPrompt, content, onToken, maxTokens, opts.extended ?? false);
    }
  }

  return { ...result, model, provider };
}
