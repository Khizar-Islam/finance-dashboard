const { GoogleGenAI } = require("@google/genai");

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Used for both categorization and insights. GEMINI_MODEL overrides it, so a
// retired model can be swapped without a code change.
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;

// Tried once when GEMINI_MODEL keeps failing with a temporary error.
// GEMINI_FALLBACK_MODEL overrides it; it is skipped when equal to GEMINI_MODEL.
const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL =
  (process.env.GEMINI_FALLBACK_MODEL || "").trim() || DEFAULT_GEMINI_FALLBACK_MODEL;

// Worst case is three attempts and one wait: 25 + 2 + 25 + 25 = 77 s, which
// stays under Cloudflare's 100 s limit. Tests shorten these.
const retrySettings = {
  attemptTimeoutMs: 25000,
  retryDelayMs: 2000,
};

const VALID_CATEGORIES = ["Food", "Transport", "Bills", "Shopping", "Entertainment", "Health", "Other"];

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

// Sorts a failed attempt into "timeout", "rate-limit" (429), "temporary"
// (5xx or a network failure) or "other" (fails at once, no retry or fallback).
function classifyError(err) {
  if (err && err.isGeminiTimeout) return "timeout";
  const status = Number(err && err.status);
  if (status === 429) return "rate-limit";
  if (status >= 500 && status <= 599) return "temporary";
  if (status) return "other";
  const code = (err && err.code) || (err && err.cause && err.cause.code);
  if (NETWORK_ERROR_CODES.has(code)) return "temporary";
  if (err && err.name === "AbortError") return "timeout";
  if (/fetch failed|network|socket hang up/i.test((err && err.message) || "")) return "temporary";
  return "other";
}

function describeOutcome(err, kind) {
  if (kind === "timeout") return "timeout";
  const status = Number(err && err.status);
  if (status) return `failed (${status})`;
  return kind === "temporary" ? "failed (network)" : "failed (error)";
}

// One request to one model, given up on after attemptTimeoutMs.
async function attemptOnce(model, prompt) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Gemini request timed out after ${retrySettings.attemptTimeoutMs}ms`);
      err.isGeminiTimeout = true;
      reject(err);
      controller.abort();
    }, retrySettings.attemptTimeoutMs);
  });

  try {
    const request = ai.models.generateContent({
      model,
      contents: prompt,
      config: { abortSignal: controller.signal },
    });
    // The timeout wins the race; a late rejection from the aborted request is ignored.
    request.catch(() => {});
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Calls Gemini with one retry and a fallback model:
//   - temporary error or timeout on GEMINI_MODEL: wait, then retry it once
//   - 429: skip the retry
//   - still failing: one attempt on GEMINI_FALLBACK_MODEL (unless it is the same model)
//   - any other error: thrown at once
// Returns the response, or throws the last error.
async function generateWithFallback(prompt) {
  const plan = [
    { model: GEMINI_MODEL, attempt: 1 },
    { model: GEMINI_MODEL, attempt: 2, isRetry: true },
  ];
  if (GEMINI_FALLBACK_MODEL !== GEMINI_MODEL) {
    plan.push({ model: GEMINI_FALLBACK_MODEL, attempt: 1 });
  }

  let lastError;
  let skipRetry = false;
  for (const step of plan) {
    if (step.isRetry) {
      if (skipRetry) continue;
      await wait(retrySettings.retryDelayMs);
    }

    const started = Date.now();
    try {
      const response = await attemptOnce(step.model, prompt);
      console.log(`[gemini] ${step.model} attempt ${step.attempt}: ok in ${Date.now() - started}ms`);
      return response;
    } catch (err) {
      const kind = classifyError(err);
      console.log(
        `[gemini] ${step.model} attempt ${step.attempt}: ${describeOutcome(err, kind)} in ${Date.now() - started}ms`
      );
      lastError = err;
      if (kind === "other") throw err;
      if (kind === "rate-limit") skipRetry = true;
    }
  }
  throw lastError;
}

async function categorizeTransaction({ merchant, description, amount }) {
  const prompt = `Categorize this transaction into exactly one of: ${VALID_CATEGORIES.join(", ")}.
Transaction: merchant="${merchant || "unknown"}", description="${description || "none"}", amount=${amount}.
Respond with only the category name, nothing else.`;

  try {
    const response = await generateWithFallback(prompt);

    const raw = (response.text || "").trim();
    const match = VALID_CATEGORIES.find(
      (cat) => cat.toLowerCase() === raw.toLowerCase()
    );
    return match || "Other";
  } catch (err) {
    console.error("Gemini categorization failed:", err.message);
    return "Other";
  }
}

// Returns { insights, unavailable }. unavailable is true when Gemini could not
// be reached or its reply could not be read, so callers can tell that apart
// from a genuine empty list.
async function generateInsights({ totalSpent, prevTotal, categoryBreakdown }) {
  const prompt = `Here is a user's spending data for this month:
Total spent: Rs ${totalSpent}
Previous month total: Rs ${prevTotal}
Category breakdown: ${categoryBreakdown.map((c) => `${c.name}: Rs ${c.value}`).join(", ")}

Generate exactly 3 short, specific, natural-language insights (max 20 words each) about this spending data. Mix in: one trend observation comparing to last month, one observation about the highest spending category, and one actionable tip.
Respond ONLY with a JSON array in this exact format, no markdown, no extra text:
[{"text": "...", "type": "trend"}, {"text": "...", "type": "warning"}, {"text": "...", "type": "tip"}]`;

  try {
    const response = await generateWithFallback(prompt);

    const raw = (response.text || "").trim();
    const cleaned = raw.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(cleaned);

    if (Array.isArray(parsed)) return { insights: parsed, unavailable: false };
    return { insights: [], unavailable: true };
  } catch (err) {
    console.error("Gemini insights generation failed:", err.message);
    return { insights: [], unavailable: true };
  }
}

module.exports = {
  categorizeTransaction,
  generateInsights,
  VALID_CATEGORIES,
  DEFAULT_GEMINI_MODEL,
  GEMINI_MODEL,
  DEFAULT_GEMINI_FALLBACK_MODEL,
  GEMINI_FALLBACK_MODEL,
  retrySettings,
};
