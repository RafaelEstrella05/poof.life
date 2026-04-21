import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

// ── Retry helper ──────────────────────────────────────────────────────────────

const RETRY_DELAYS = [5000, 15000, 30000];

function isRetryable(e) {
  return e?.status === 429
    || e?.status === 503
    || e?.status === 529
    || e?.error?.error?.type === "overloaded_error"
    || String(e?.message).toLowerCase().includes("overloaded");
}

async function withRetry(fn) {
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (isRetryable(e) && attempt < 3) {
        const wait = RETRY_DELAYS[attempt] ?? 30000;
        console.warn(`[LLM] Retryable error, waiting ${wait / 1000}s (attempt ${attempt + 1}/3):`, e?.message ?? e);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

// ── Anthropic ─────────────────────────────────────────────────────────────────

let _anthropic = null;

export function initAnthropic(apiKey) {
  if (apiKey) _anthropic = new Anthropic({ apiKey });
}

export async function anthropicChat(model, systemPrompt, userContent, onToken, maxTokens = 8192, extended = false) {
  if (!_anthropic) throw new Error("ANTHROPIC_API_KEY is not set.");
  return withRetry(async () => {
    let full = "";
    const messages = [{ role: "user", content: userContent }];
    const params = { model, max_tokens: maxTokens, messages };
    if (systemPrompt) params.system = systemPrompt;
    const reqOpts = extended ? { headers: { "anthropic-beta": "output-128k-2025-02-19" } } : {};
    const stream = _anthropic.messages.stream(params, reqOpts);
    for await (const chunk of stream) {
      if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") {
        full += chunk.delta.text;
        onToken?.(chunk.delta.text);
      }
    }
    const final = await stream.finalMessage();
    const usage = final.usage ?? { input_tokens: 0, output_tokens: 0 };
    return { text: full, usage };
  });
}

export async function anthropicMessages(model, systemPrompt, messages, onToken, maxTokens = 4096) {
  if (!_anthropic) throw new Error("ANTHROPIC_API_KEY is not set.");
  return withRetry(async () => {
    let full = "";
    const params = { model, max_tokens: maxTokens, messages };
    if (systemPrompt) params.system = systemPrompt;
    const stream = _anthropic.messages.stream(params);
    for await (const chunk of stream) {
      if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") {
        full += chunk.delta.text;
        onToken?.(chunk.delta.text);
      }
    }
    const final = await stream.finalMessage();
    const usage = final.usage ?? { input_tokens: 0, output_tokens: 0 };
    return { text: full, usage };
  });
}

export async function anthropicVision(model, base64Image, mimeType) {
  if (!_anthropic) throw new Error("ANTHROPIC_API_KEY is not set.");
  const content = [
    { type: "image", source: { type: "base64", media_type: mimeType ?? "image/jpeg", data: base64Image } },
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
  const response = await _anthropic.messages.create({
    model,
    max_tokens: 1024,
    messages: [{ role: "user", content }],
  });
  return { text: response.content[0]?.text ?? "", usage: response.usage ?? { input_tokens: 0, output_tokens: 0 } };
}

// ── DeepSeek (OpenAI-compatible) ──────────────────────────────────────────────

let _deepseek = null;

export function initDeepSeek(apiKey) {
  if (apiKey) _deepseek = new OpenAI({ apiKey, baseURL: "https://api.deepseek.com/v1" });
}

async function deepseekStream(model, messages, onToken, maxTokens, extended) {
  if (!_deepseek) throw new Error("DEEPSEEK_API_KEY is not set.");
  if (extended) console.warn("[LLM] extended output not supported by DeepSeek — capped at provider max.");
  const cappedTokens = Math.min(maxTokens, 8192);
  if (cappedTokens < maxTokens) console.warn(`[LLM] DeepSeek max_tokens capped from ${maxTokens} to ${cappedTokens}.`);
  return withRetry(async () => {
    let full = "";
    const stream = await _deepseek.chat.completions.create({ model, messages, max_tokens: cappedTokens, stream: true });
    let usage = { input_tokens: 0, output_tokens: 0 };
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) { full += delta; onToken?.(delta); }
      if (chunk.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 };
    }
    if (usage.output_tokens > 0 && usage.output_tokens === cappedTokens) {
      console.warn("[LLM] WARNING: output_tokens === maxTokens — response may be truncated.");
    }
    return { text: full, usage };
  });
}

export async function deepseekChat(model, systemPrompt, userContent, onToken, maxTokens = 8192, extended = false) {
  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: userContent });
  return deepseekStream(model, messages, onToken, maxTokens, extended);
}

export async function deepseekMessages(model, systemPrompt, messages, onToken, maxTokens = 4096) {
  const apiMessages = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;
  return deepseekStream(model, apiMessages, onToken, maxTokens, false);
}
