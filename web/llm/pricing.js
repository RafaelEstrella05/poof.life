// LLM pricing lookup table — prices in USD per 1M tokens
export const MODEL_PRICING = {
  // Anthropic
  "claude-sonnet-4-6":         { input: 3.00,  output: 15.00, provider: "anthropic" },
  "claude-opus-4-6":           { input: 15.00, output: 75.00, provider: "anthropic" },
  "claude-haiku-4-5-20251001": { input: 0.80,  output: 4.00,  provider: "anthropic" },
  // DeepSeek
  "deepseek-chat":             { input: 0.27,  output: 1.10,  provider: "deepseek"  },
  "deepseek-reasoner":         { input: 0.55,  output: 2.19,  provider: "deepseek"  },
};

const FALLBACK = { input: 3.00, output: 15.00, provider: "anthropic" };

export function getPricing(model) {
  return MODEL_PRICING[model] ?? FALLBACK;
}

export function computeCosts(model, inputTokens, outputTokens) {
  const { input, output, provider } = getPricing(model);
  const inCost  = inputTokens  * (input  / 1_000_000);
  const outCost = outputTokens * (output / 1_000_000);
  return { inCost, outCost, totalCost: inCost + outCost, provider };
}
