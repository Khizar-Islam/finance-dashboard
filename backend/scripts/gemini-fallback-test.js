// Gemini retry and fallback test.
//
// Proves that:
//   (a) a temporary error (503, 5xx, timeout, network failure) is retried once
//       on the same model, and a success on the retry is used
//   (b) when the retry also fails, the fallback model is tried once
//   (c) a 429 skips the retry and goes straight to the fallback model
//   (d) any other error (e.g. 400) fails at once: no retry, no fallback
//   (e) the fallback is skipped when it is the same model as the primary
//   (f) GEMINI_FALLBACK_MODEL overrides the fallback (trimmed; unset or blank
//       means gemini-3.5-flash-lite)
//   (g) categorizeTransaction uses the same retry/fallback and still returns
//       "Other" when every attempt fails
//   (h) one "[gemini] <model> attempt <n>: <outcome> in <ms>ms" line is logged
//       per attempt
//   (i) GET /api/dashboard/insights returns { insights: [], unavailable: true }
//       when every attempt fails, and unavailable: false when Gemini answers
//
// Needs no Gemini and no database: @google/genai is replaced by a fake that
// plays back a script of replies, and Prisma by a stub with no transactions.
// Usage: npm run test:gemini-fallback

// Dummy values so loading the app never needs real credentials or a database.
// dotenv (called in server.js) does not override variables already set.
process.env.API_AUTH_SECRET = "gemini-fallback-test-secret-".padEnd(48, "x");
process.env.DATABASE_URL = "postgresql://invalid:invalid@127.0.0.1:1/invalid";
process.env.GEMINI_API_KEY = "invalid";

const PRIMARY = "primary-model";
const FALLBACK = "fallback-model";
const INSIGHTS = [{ text: "You spent less than last month.", type: "trend" }];
const OK = { text: JSON.stringify(INSIGHTS) };

function apiError(status) {
  const err = new Error(`stub ${status}`);
  err.name = "ApiError";
  err.status = status;
  return err;
}

function networkError() {
  const err = new TypeError("fetch failed");
  err.cause = { code: "ECONNRESET" };
  return err;
}

// Fake SDK: records the model of each call and plays back the next scripted
// reply: an Error is thrown, "hang" never answers, anything else is returned.
const calls = [];
let script = [];
const sdkPath = require.resolve("@google/genai");
require.cache[sdkPath] = {
  id: sdkPath,
  filename: sdkPath,
  loaded: true,
  exports: {
    GoogleGenAI: class {
      constructor() {
        this.models = {
          generateContent: async ({ model }) => {
            calls.push(model);
            const reply = script.length ? script.shift() : OK;
            if (reply instanceof Error) throw reply;
            if (reply === "hang") return new Promise(() => {});
            return reply;
          },
        };
      }
    },
  },
};

// Stub Prisma: a visitor with no transactions.
const prismaPath = require.resolve("../src/lib/prisma");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: { transaction: { findMany: async () => [] } },
};

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

function setEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// Loads a fresh copy of gemini.js with the given models and short waits.
function loadGemini(primary, fallback) {
  setEnv("GEMINI_MODEL", primary);
  setEnv("GEMINI_FALLBACK_MODEL", fallback);
  delete require.cache[require.resolve("../src/lib/gemini")];
  const gemini = require("../src/lib/gemini");
  gemini.retrySettings.retryDelayMs = 20;
  gemini.retrySettings.attemptTimeoutMs = 100;
  return gemini;
}

// Runs fn with console.log and console.error captured, so the test output
// stays readable and the "[gemini]" lines can be checked.
async function capture(fn) {
  const lines = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args) => lines.push(args.join(" "));
  console.error = () => {};
  try {
    const result = await fn();
    return { result, lines: lines.filter((l) => l.startsWith("[gemini]")) };
  } finally {
    console.log = realLog;
    console.error = realError;
  }
}

const INPUT = { totalSpent: 1000, prevTotal: 800, categoryBreakdown: [{ name: "Food", value: 1000 }] };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Runs generateInsights against a script and checks the models called, the
// result and the log lines.
async function insightsCase(name, gemini, replies, expectedCalls, expectUnavailable, expectedLogs) {
  calls.length = 0;
  script = [...replies];
  const { result, lines } = await capture(() => gemini.generateInsights(INPUT));

  check(`${name}: calls ${JSON.stringify(expectedCalls)}`, same(calls, expectedCalls), JSON.stringify(calls));
  check(`${name}: unavailable is ${expectUnavailable}`, result.unavailable === expectUnavailable,
    JSON.stringify(result));
  check(`${name}: insights are ${expectUnavailable ? "empty" : "returned"}`,
    same(result.insights, expectUnavailable ? [] : INSIGHTS), JSON.stringify(result.insights));
  const logsOk = lines.length === expectedLogs.length &&
    lines.every((line, i) => expectedLogs[i].test(line));
  check(`${name}: one log line per attempt`, logsOk, JSON.stringify(lines));
}

const log = (model, attempt, outcome) =>
  new RegExp(`^\\[gemini\\] ${model} attempt ${attempt}: ${outcome} in \\d+ms$`);

async function checkRetryAndFallback() {
  const gemini = loadGemini(PRIMARY, FALLBACK);

  await insightsCase("success first time", gemini, [OK], [PRIMARY], false,
    [log(PRIMARY, 1, "ok")]);

  await insightsCase("503 then success", gemini, [apiError(503), OK], [PRIMARY, PRIMARY], false,
    [log(PRIMARY, 1, "failed \\(503\\)"), log(PRIMARY, 2, "ok")]);

  await insightsCase("500 then success", gemini, [apiError(500), OK], [PRIMARY, PRIMARY], false,
    [log(PRIMARY, 1, "failed \\(500\\)"), log(PRIMARY, 2, "ok")]);

  await insightsCase("network failure then success", gemini, [networkError(), OK],
    [PRIMARY, PRIMARY], false,
    [log(PRIMARY, 1, "failed \\(network\\)"), log(PRIMARY, 2, "ok")]);

  await insightsCase("timeout then success", gemini, ["hang", OK], [PRIMARY, PRIMARY], false,
    [log(PRIMARY, 1, "timeout"), log(PRIMARY, 2, "ok")]);

  await insightsCase("503 twice then fallback succeeds", gemini, [apiError(503), apiError(503), OK],
    [PRIMARY, PRIMARY, FALLBACK], false,
    [log(PRIMARY, 1, "failed \\(503\\)"), log(PRIMARY, 2, "failed \\(503\\)"), log(FALLBACK, 1, "ok")]);

  await insightsCase("everything fails", gemini, [apiError(503), apiError(503), apiError(503)],
    [PRIMARY, PRIMARY, FALLBACK], true,
    [log(PRIMARY, 1, "failed \\(503\\)"), log(PRIMARY, 2, "failed \\(503\\)"),
      log(FALLBACK, 1, "failed \\(503\\)")]);

  await insightsCase("429 goes straight to fallback", gemini, [apiError(429), OK],
    [PRIMARY, FALLBACK], false,
    [log(PRIMARY, 1, "failed \\(429\\)"), log(FALLBACK, 1, "ok")]);

  await insightsCase("503 then 429 goes to fallback", gemini, [apiError(503), apiError(429), OK],
    [PRIMARY, PRIMARY, FALLBACK], false,
    [log(PRIMARY, 1, "failed \\(503\\)"), log(PRIMARY, 2, "failed \\(429\\)"), log(FALLBACK, 1, "ok")]);

  await insightsCase("400 fails at once", gemini, [apiError(400)], [PRIMARY], true,
    [log(PRIMARY, 1, "failed \\(400\\)")]);

  await insightsCase("503 then 400 stops without fallback", gemini, [apiError(503), apiError(400)],
    [PRIMARY, PRIMARY], true,
    [log(PRIMARY, 1, "failed \\(503\\)"), log(PRIMARY, 2, "failed \\(400\\)")]);

  await insightsCase("non-API error fails at once", gemini, [new Error("boom")], [PRIMARY], true,
    [log(PRIMARY, 1, "failed \\(error\\)")]);

  // The 2 s wait (shortened to 20 ms here) happens before the retry only.
  gemini.retrySettings.retryDelayMs = 300;
  calls.length = 0;
  script = [apiError(503), OK];
  let started = Date.now();
  await capture(() => gemini.generateInsights(INPUT));
  let elapsed = Date.now() - started;
  check("retry waits for retryDelayMs first", elapsed >= 280, `${elapsed}ms`);

  script = [apiError(429), OK];
  started = Date.now();
  await capture(() => gemini.generateInsights(INPUT));
  elapsed = Date.now() - started;
  check("429 does not wait before the fallback", elapsed < 250, `${elapsed}ms`);
}

async function checkSameModelSkipsFallback() {
  const gemini = loadGemini(PRIMARY, PRIMARY);
  await insightsCase("fallback equal to primary, 503 twice", gemini, [apiError(503), apiError(503)],
    [PRIMARY, PRIMARY], true,
    [log(PRIMARY, 1, "failed \\(503\\)"), log(PRIMARY, 2, "failed \\(503\\)")]);
  await insightsCase("fallback equal to primary, 429", gemini, [apiError(429)], [PRIMARY], true,
    [log(PRIMARY, 1, "failed \\(429\\)")]);

  // The default fallback is also skipped when it is the primary.
  const viaDefault = loadGemini("gemini-3.5-flash-lite", undefined);
  await insightsCase("primary equal to default fallback, 429", viaDefault, [apiError(429)],
    ["gemini-3.5-flash-lite"], true, [log("gemini-3.5-flash-lite", 1, "failed \\(429\\)")]);
}

async function checkEnvOverride() {
  const cases = [
    [undefined, "gemini-3.5-flash-lite"],
    ["", "gemini-3.5-flash-lite"],
    ["   ", "gemini-3.5-flash-lite"],
    ["other-fallback", "other-fallback"],
    ["  other-fallback  ", "other-fallback"],
  ];
  for (const [value, expected] of cases) {
    const label = value === undefined ? "unset" : JSON.stringify(value);
    const gemini = loadGemini(PRIMARY, value);
    check(`GEMINI_FALLBACK_MODEL ${label} -> ${expected}`, gemini.GEMINI_FALLBACK_MODEL === expected,
      gemini.GEMINI_FALLBACK_MODEL);

    calls.length = 0;
    script = [apiError(429), OK];
    await capture(() => gemini.generateInsights(INPUT));
    check(`GEMINI_FALLBACK_MODEL ${label} -> a 429 falls back to ${expected}`,
      same(calls, [PRIMARY, expected]), JSON.stringify(calls));
  }

  const { DEFAULT_GEMINI_FALLBACK_MODEL, retrySettings } = (() => {
    delete require.cache[require.resolve("../src/lib/gemini")];
    return require("../src/lib/gemini");
  })();
  check("default fallback model is gemini-3.5-flash-lite",
    DEFAULT_GEMINI_FALLBACK_MODEL === "gemini-3.5-flash-lite", DEFAULT_GEMINI_FALLBACK_MODEL);
  const worstCase = 3 * retrySettings.attemptTimeoutMs + retrySettings.retryDelayMs;
  check("default waits: 2 s retry delay, 25 s per attempt, worst case under 100 s",
    retrySettings.retryDelayMs === 2000 && retrySettings.attemptTimeoutMs === 25000 && worstCase < 100000,
    JSON.stringify(retrySettings));
}

async function checkCategorize() {
  const gemini = loadGemini(PRIMARY, FALLBACK);
  const tx = { merchant: "Cafe", description: "coffee", amount: 250 };

  async function categorizeCase(name, replies, expectedCalls, expectedCategory) {
    calls.length = 0;
    script = [...replies];
    const { result, lines } = await capture(() => gemini.categorizeTransaction(tx));
    check(`categorize, ${name}: calls ${JSON.stringify(expectedCalls)}`, same(calls, expectedCalls),
      JSON.stringify(calls));
    check(`categorize, ${name}: returns ${expectedCategory}`, result === expectedCategory, result);
    check(`categorize, ${name}: one log line per attempt`, lines.length === expectedCalls.length,
      JSON.stringify(lines));
  }

  const food = { text: "Food" };
  await categorizeCase("503 then success", [apiError(503), food], [PRIMARY, PRIMARY], "Food");
  await categorizeCase("503 twice then fallback", [apiError(503), apiError(503), food],
    [PRIMARY, PRIMARY, FALLBACK], "Food");
  await categorizeCase("429 straight to fallback", [apiError(429), food], [PRIMARY, FALLBACK], "Food");
  await categorizeCase("400 fails at once", [apiError(400)], [PRIMARY], "Other");
  await categorizeCase("everything fails", [apiError(503), apiError(503), apiError(503)],
    [PRIMARY, PRIMARY, FALLBACK], "Other");
}

async function checkRoute() {
  // Fresh copies, so the app's controller uses a gemini.js with these models.
  loadGemini(PRIMARY, FALLBACK);
  const { SignJWT } = require("jose");
  const app = require("../src/server");
  const { ISSUER, AUDIENCE } = require("../src/middleware/auth");
  const gemini = require("../src/lib/gemini");
  gemini.retrySettings.retryDelayMs = 20;
  gemini.retrySettings.attemptTimeoutMs = 100;

  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("gemini-fallback-test-user")
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(process.env.API_AUTH_SECRET));

  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/dashboard/insights?month=2026-10`;

  async function get(replies) {
    calls.length = 0;
    script = [...replies];
    const { result } = await capture(async () => {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      return { status: res.status, body: await res.json().catch(() => null) };
    });
    return result;
  }

  try {
    let r = await get([apiError(503), apiError(503), apiError(503)]);
    check("route, everything fails -> 200", r.status === 200, `got ${r.status}`);
    check("route, everything fails -> { insights: [], unavailable: true }",
      same(r.body, { insights: [], unavailable: true }), JSON.stringify(r.body));
    check("route, everything fails -> primary twice, then fallback",
      same(calls, [PRIMARY, PRIMARY, FALLBACK]), JSON.stringify(calls));

    r = await get([apiError(400)]);
    check("route, 400 from Gemini -> { insights: [], unavailable: true }",
      r.status === 200 && same(r.body, { insights: [], unavailable: true }), JSON.stringify(r.body));

    r = await get([apiError(503), OK]);
    check("route, 503 then success -> insights with unavailable: false",
      r.status === 200 && same(r.body, { insights: INSIGHTS, unavailable: false }), JSON.stringify(r.body));

    r = await get([{ text: "[]" }]);
    check("route, Gemini answers with no insights -> { insights: [], unavailable: false }",
      r.status === 200 && same(r.body, { insights: [], unavailable: false }), JSON.stringify(r.body));
  } finally {
    server.close();
  }
}

async function main() {
  await checkRetryAndFallback();
  await checkSameModelSkipsFallback();
  await checkEnvOverride();
  await checkCategorize();
  await checkRoute();

  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_FALLBACK_MODEL;
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
