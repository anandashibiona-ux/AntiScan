import express from "express";
import cors from "cors";
import { GoogleGenerativeAI } from "@google/generative-ai";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3-flash-preview",
  "gemini-3.6-flash",
  "gemini-flash-latest"
];
const MODEL_TIMEOUT_MS = 8000;
const FAST_RACE_COUNT = 3;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/;

let cachedKey = "";
let cachedClient = null;

function getRuntimeConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const hasValidKey = Boolean(apiKey && !apiKey.includes("PASTE_YOUR"));
  const model = (process.env.GEMINI_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const customFallbacks = (process.env.GEMINI_FALLBACK_MODELS || "")
    .split(",")
    .map(m => m.trim())
    .filter(Boolean);
  const fallbacks = customFallbacks.length ? customFallbacks : DEFAULT_FALLBACK_MODELS;
  const candidateModels = [model, ...fallbacks]
    .filter((name, index, arr) => name && arr.indexOf(name) === index);

  return { apiKey, hasValidKey, model, candidateModels };
}

function getGeminiClient(apiKey) {
  if (!apiKey) return null;
  if (cachedClient && cachedKey === apiKey) return cachedClient;
  cachedKey = apiKey;
  cachedClient = new GoogleGenerativeAI(apiKey);
  return cachedClient;
}

function maskApiKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function isRetryableModelError(error) {
  const msg = String(error?.message || "");
  return /503|service unavailable|high demand|404|not found|no longer available|429|quota|resource exhausted|rate.?limit|timeout|timed out|abort|econnreset|etimedout|fetch failed/i.test(msg);
}

/**
 * Race candidate Gemini models concurrently and return the first successful response.
 */
async function raceModels(client, candidates, request) {
  const controller = new AbortController();
  try {
    return await Promise.any(
      candidates.map(async (candidate) => {
        try {
          const candidateModel = client.getGenerativeModel({ model: candidate });
          return await candidateModel.generateContent(request, {
            timeout: MODEL_TIMEOUT_MS,
            signal: controller.signal
          });
        } catch (error) {
          if (!controller.signal.aborted) {
            console.warn(`Model ${candidate} failed (${String(error?.message || "").split("\n")[0]})`);
          }
          throw error;
        }
      })
    );
  } catch (aggregateError) {
    const errors = Array.isArray(aggregateError?.errors) ? aggregateError.errors : [aggregateError];
    const fatalError = errors.find(err => !isRetryableModelError(err));
    if (fatalError) throw fatalError;
    throw errors[0] || aggregateError;
  } finally {
    controller.abort();
  }
}

/**
 * Execute a Gemini generation request across wave1/wave2 model fallbacks.
 */
async function generateWithFallback(request) {
  const { apiKey, hasValidKey, candidateModels } = getRuntimeConfig();
  if (!hasValidKey) {
    const err = new Error("Missing GEMINI_API_KEY in Vercel Environment Variables.");
    err.statusCode = 500;
    throw err;
  }
  const client = getGeminiClient(apiKey);
  const wave1 = candidateModels.slice(0, FAST_RACE_COUNT);
  const wave2 = candidateModels.slice(FAST_RACE_COUNT);

  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (wave1.length > 0) {
      try {
        return await raceModels(client, wave1, request);
      } catch (error) {
        lastError = error;
        if (!isRetryableModelError(error)) throw error;
      }
    }
    if (wave2.length > 0 && attempt === 0) {
      try {
        return await raceModels(client, wave2, request);
      } catch (error) {
        lastError = error;
        if (!isRetryableModelError(error)) throw error;
      }
    }
  }
  throw lastError;
}

/**
 * Validate and decode a base64 image data URL within a byte size limit.
 */
function parseImageDataUrl(imageData, maxBytes, emptyMsg, tooLargeMsg) {
  if (typeof imageData !== "string") {
    return { errorStatus: 400, error: emptyMsg };
  }
  const match = imageData.match(IMAGE_DATA_URL_RE);
  if (!match) {
    return { errorStatus: 400, error: emptyMsg };
  }
  const mimeType = match[1] === "jpg" ? "image/jpeg" : `image/${match[1]}`;
  const base64Data = match[2];
  const byteLength = Buffer.byteLength(base64Data, "base64");
  if (byteLength > maxBytes) {
    return { errorStatus: 413, error: tooLargeMsg };
  }
  return { mimeType, base64Data };
}

function parseAutoScanQuestions(result, firstOnly) {
  let parsed;
  const raw = result.response.text().trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(raw);
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(raw.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
  }
  if (!parsed || !Array.isArray(parsed.questions)) {
    const err = new Error("Gemini returned an unreadable answer. Press Retry to try again.");
    err.statusCode = 502;
    throw err;
  }
  return parsed.questions.slice(0, firstOnly ? 1 : 20).map(q => ({
    question: String(q?.question || "Question not clearly detected").slice(0, 3000),
    options: Array.isArray(q?.options) ? q.options.slice(0, 12).map(o => String(o).slice(0, 500)) : [],
    answer: String(q?.answer || "No reliable answer returned.").slice(0, 4000),
    explanation: String(q?.explanation || "").slice(0, 4000)
  }));
}

function mapGeminiError(error, defaultMessage) {
  if (error?.statusCode === 502) return { status: 502, message: error.message };
  const message = String(error?.message || "");
  if (/Missing GEMINI_API_KEY/i.test(message)) {
    return { status: 500, message: "Missing GEMINI_API_KEY in Vercel Environment Variables." };
  }
  if (/503|service unavailable|high demand/i.test(message)) {
    return { status: 503, message: "Gemini is temporarily experiencing high demand. Press Retry in a moment." };
  }
  if (/timeout|timed out|abort/i.test(message)) {
    return { status: 504, message: "Gemini took too long to respond. Press Retry in a moment." };
  }
  if (/quota|resource exhausted|429/i.test(message)) {
    return { status: 429, message: "Gemini quota is exhausted or rate-limited. Wait a little, check your Gemini usage, and retry." };
  }
  if (/api key|unauthenticated|permission denied|401|403/i.test(message)) {
    return { status: 502, message: "Gemini rejected the API key. Check GEMINI_API_KEY in Vercel Environment Variables." };
  }
  return { status: 500, message: defaultMessage };
}

const app = express();

app.use(cors({
  origin(origin, callback) {
    if (!origin || origin.startsWith("chrome-extension://")) {
      return callback(null, true);
    }
    const corsError = new Error("Origin not allowed");
    corsError.statusCode = 403;
    return callback(corsError);
  }
}));
app.use(express.json({ limit: "10mb" }));

app.get("/", (_req, res) => {
  const { hasValidKey, model } = getRuntimeConfig();
  res.json({
    ok: true,
    service: "ask-gemini-scan-vercel-backend",
    runtime: process.env.VERCEL ? "vercel" : "node",
    model,
    hasApiKey: hasValidKey,
    health: "/health"
  });
});

app.get("/health", (_req, res) => {
  const { hasValidKey, model } = getRuntimeConfig();
  res.json({
    ok: hasValidKey,
    model,
    hasApiKey: hasValidKey,
    supportsSettingsApi: false
  });
});

app.get("/api/settings", (_req, res) => {
  const { apiKey, hasValidKey, model, candidateModels } = getRuntimeConfig();
  res.json({
    ok: true,
    model,
    hasApiKey: hasValidKey,
    apiKeyPreview: hasValidKey ? maskApiKey(apiKey) : "",
    availableModels: candidateModels,
    supportsSettingsApi: false
  });
});

app.post("/api/settings", (_req, res) => {
  res.status(403).json({
    error: "Settings are managed via Vercel Environment Variables on cloud deployments."
  });
});

app.post("/api/scan", async (req, res) => {
  try {
    const parsedImage = parseImageDataUrl(
      req.body?.image,
      8 * 1024 * 1024,
      "A PNG/JPEG/WEBP image data URL is required.",
      "Selected region is too large. Select a smaller area."
    );
    if (parsedImage.error) {
      return res.status(parsedImage.errorStatus).json({ error: parsedImage.error });
    }

    const cloudPrompt = [
      "You are Ask Gemini, a helpful study assistant.",
      "Read and answer the question shown in this screenshot.",
      "If it is a multiple-choice question, identify the correct option and explain briefly.",
      "If the question is incomplete or unreadable, say what is missing instead of inventing details.",
      "Give a clear, direct answer followed by a short explanation when useful."
    ].join("\n");

    const result = await generateWithFallback({
      contents: [{
        role: "user",
        parts: [
          { text: cloudPrompt },
          { inlineData: { mimeType: parsedImage.mimeType, data: parsedImage.base64Data } }
        ]
      }]
    });

    return res.json({ extractedText: "", answer: result.response.text() });
  } catch (error) {
    console.error("Scan request failed:", error?.message || error);
    const mapped = mapGeminiError(
      error,
      "Scan failed. Check GEMINI_API_KEY, GEMINI_MODEL, and Gemini API quota in Vercel."
    );
    return res.status(mapped.status).json({ error: mapped.message });
  }
});

app.post("/api/autoscan", async (req, res) => {
  try {
    const parsedImage = parseImageDataUrl(
      req.body?.image,
      6 * 1024 * 1024,
      "A valid PNG/JPEG screenshot is required. Press Alt+X and retry.",
      "Screenshot is too large. Zoom out or reduce the browser window size, then retry."
    );
    if (parsedImage.error) {
      return res.status(parsedImage.errorStatus).json({ error: parsedImage.error });
    }

    const domText = typeof req.body?.domText === "string" ? req.body.domText.slice(0, 12000).trim() : "";
    const firstOnly = Boolean(req.body?.firstOnly);

    const baseRules = [
      "You are Ask Gemini AutoScan, a careful study assistant.",
      "Use only visible questions, answer options, ordering steps, and any visible code editors or reference panes on screen (plus `VISIBLE_OR_DOM_CODE`, or `PREVIOUS_QUIZ_CODE` ONLY when a question asks about 'the provided implementation/code' and none is currently visible); ignore navigation, ads, unrelated paragraphs, browser UI, and page boilerplate.",
      "Preserve the original question order. If firstOnly is true, return only the first question.",
      "Do not guess missing or unreadable text; say when something is unclear.",
      "In `explanation`, trace operations, arithmetic, code execution, or math step-by-step carefully BEFORE writing `answer`, and double-check counts and signs.",
      "Question-type formatting rules for `answer`:",
      "- Single-choice MCQ: give the correct option letter/number and its text.",
      "- Multi-select ('Select all that apply' / checkboxes): list ALL correct options clearly (one per line).",
      "- Ordering / Arrange / Drag-and-Drop steps: return the COMPLETE ordered sequence from step 1 to the last step (numbered 1, 2, 3...) with the exact step text.",
      "- Short answer / fill-in-the-blank: give the exact concise answer.",
      "For each question provide `question`, `options` (array of strings), `explanation` (brief step-by-step verification), and `answer` (string).",
      'Return valid JSON only, matching this exact schema: {"questions":[{"question":"...","options":["..."],"explanation":"...","answer":"..."}]}. If no question is detected, return {"questions":[]}.'
    ].join(" ");

    const cloudPrompt = [
      baseRules,
      "Read the visible questions, options, ordering steps, and any diagrams, trees, charts, code panes, or figures from the screenshot and accessible webpage text.",
      `firstOnly: ${firstOnly}`,
      `ACCESSIBLE_DOM_TEXT (supporting text; use the screenshot for diagrams, figures, and visual layout):\n${domText}`
    ].join("\n");

    const request = {
      contents: [{
        role: "user",
        parts: [
          { text: cloudPrompt },
          { inlineData: { mimeType: parsedImage.mimeType, data: parsedImage.base64Data } }
        ]
      }],
      generationConfig: { responseMimeType: "application/json", temperature: 0 }
    };

    let questions;
    try {
      questions = parseAutoScanQuestions(await generateWithFallback(request), firstOnly);
    } catch (err) {
      if (err?.statusCode === 502) {
        questions = parseAutoScanQuestions(await generateWithFallback(request), firstOnly);
      } else {
        throw err;
      }
    }

    if (!questions.length) {
      return res.status(422).json({
        error: "Text was detected, but no question could be identified. Scroll the question fully into view and retry."
      });
    }

    return res.json({ questions, ocrText: "" });
  } catch (error) {
    console.error("AutoScan request failed:", error?.message || error);
    const mapped = mapGeminiError(
      error,
      "AutoScan failed. Check Vercel function logs, GEMINI_API_KEY, model configuration, and Gemini quota."
    );
    return res.status(mapped.status).json({ error: mapped.message });
  }
});

app.use((err, _req, res, _next) => {
  const status = err?.statusCode || err?.status || 500;
  res.status(status).json({ error: err?.message || "Unexpected server error." });
});

export default app;
