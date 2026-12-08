import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { GoogleGenerativeAI } from "@google/generative-ai";
import Tesseract from "tesseract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, ".env");
dotenv.config({ path: envPath });

const app = express();
const isVercel = Boolean(process.env.VERCEL);
const port = Number(process.env.PORT || 3037);
let currentApiKey = (process.env.GEMINI_API_KEY || "").trim();
let currentModelName = (process.env.GEMINI_MODEL || "gemini-flash-lite-latest").trim() || "gemini-flash-lite-latest";

if ((!currentApiKey || currentApiKey.includes("PASTE_YOUR")) && !isVercel) {
  console.error("Missing GEMINI_API_KEY. Copy .env.example to .env and add your key.");
  process.exit(1);
}

app.use(cors({
  origin(origin, callback) {
    // Chrome and Edge extension pages send a chrome-extension:// or extension://
    // origin. Local requests without an Origin header are allowed for local testing.
    if (!origin || origin.startsWith("chrome-extension://") || origin.startsWith("extension://")) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  }
}));
app.use(express.json({ limit: "10mb" }));

let genAI = currentApiKey && !currentApiKey.includes("PASTE_YOUR") ? new GoogleGenerativeAI(currentApiKey) : null;

async function runLocalOcr(imageBuffer) {
  const { data } = await Tesseract.recognize(imageBuffer, "eng", { cachePath: __dirname });
  return (data.text || "").trim();
}
const DEFAULT_FALLBACK_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-flash-latest"
];
const MODEL_TIMEOUT_MS = 7000;
const HEDGE_AFTER_MS = 2400;
const SLOW_MODEL_TTL_MS = 2 * 60 * 1000;
const UNAVAILABLE_MODEL_TTL_MS = 15 * 60 * 1000;
const MODEL_NAME_RE = /^[a-zA-Z0-9._-]{2,80}$/;
const unavailableModels = new Map();
const slowModels = new Map();

function isModelUnavailableError(error) {
  return /404|not found|no longer available/i.test(String(error?.message || ""));
}

function isSlowOrBusyError(error) {
  return /503|service unavailable|high demand|timeout|timed out|abort|429|rate.?limit/i.test(String(error?.message || ""));
}

function isRetryableModelError(error) {
  const msg = String(error?.message || "");
  if (/api key|unauthenticated|permission denied|401|403/i.test(msg)) return false;
  return /503|service unavailable|high demand|404|not found|no longer available|429|quota|resource exhausted|rate.?limit|400|invalid.?argument|not supported|timeout|timed out|abort|econnreset|etimedout|fetch failed/i.test(msg);
}

function getCandidateModels(requestedModel = "") {
  const override = MODEL_NAME_RE.test(requestedModel) ? requestedModel : "";
  return [override, currentModelName, ...DEFAULT_FALLBACK_MODELS]
    .filter((name, index, arr) => name && arr.indexOf(name) === index);
}

function selectModelsToTry(candidates) {
  const now = Date.now();
  const activeModels = candidates.filter((name) => {
    const blockedUntil = unavailableModels.get(name);
    if (!blockedUntil) return true;
    if (now >= blockedUntil) {
      unavailableModels.delete(name);
      return true;
    }
    return false;
  });
  const base = activeModels.length ? activeModels : candidates;
  const healthy = [];
  const demoted = [];
  for (const name of base) {
    const demotedUntil = slowModels.get(name);
    if (demotedUntil && now < demotedUntil) demoted.push(name);
    else {
      if (demotedUntil) slowModels.delete(name);
      healthy.push(name);
    }
  }
  return [...healthy, ...demoted];
}

function maskApiKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function persistEnvUpdates(updates) {
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const lines = content ? content.split(/\r?\n/) : [];
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    const prefix = `${key}=`;
    const idx = lines.findIndex(line => line.startsWith(prefix));
    const entry = `${key}=${value}`;
    if (idx >= 0) lines[idx] = entry;
    else lines.push(entry);
  }
  const normalized = lines.filter((line, idx, arr) => !(idx === arr.length - 1 && line === "")).join("\n") + "\n";
  fs.writeFileSync(envPath, normalized, "utf8");
}

async function generateWithFallback(baseRequest, requestedModel = "") {
  if (!genAI) {
    throw new Error("Missing GEMINI_API_KEY in server environment variables.");
  }
  const modelsToTry = selectModelsToTry(getCandidateModels(requestedModel));

  const runCandidate = async (candidate) => {
    const startedAt = Date.now();
    try {
      const candidateModel = genAI.getGenerativeModel({ model: candidate });
      const result = await candidateModel.generateContent(baseRequest, { timeout: MODEL_TIMEOUT_MS });
      slowModels.delete(candidate);
      if (result && typeof result === "object") result._usedModel = candidate;
      return result;
    } catch (error) {
      console.warn(`Model ${candidate} failed (${String(error?.message || "").split("\n")[0]})`);
      if (isModelUnavailableError(error)) {
        unavailableModels.set(candidate, Date.now() + UNAVAILABLE_MODEL_TTL_MS);
      } else if (isSlowOrBusyError(error) || Date.now() - startedAt >= HEDGE_AFTER_MS) {
        slowModels.set(candidate, Date.now() + SLOW_MODEL_TTL_MS);
      }
      throw error;
    }
  };

  let lastError;
  let nextIndex = 0;

  if (modelsToTry.length >= 2) {
    const primary = modelsToTry[0];
    const backup = modelsToTry[1];
    nextIndex = 2;

    const p0 = runCandidate(primary);
    let hedgeTimer;
    const raceWinner = await Promise.race([
      p0.then(
        (res) => ({ status: "ok", res }),
        (err) => ({ status: "err", err })
      ),
      new Promise((resolve) => {
        hedgeTimer = setTimeout(() => resolve({ status: "hedge" }), HEDGE_AFTER_MS);
      })
    ]);
    clearTimeout(hedgeTimer);

    if (raceWinner.status === "ok") return raceWinner.res;
    if (raceWinner.status === "err") {
      lastError = raceWinner.err;
      if (!isRetryableModelError(raceWinner.err)) throw raceWinner.err;
      nextIndex = 1;
    } else {
      slowModels.set(primary, Date.now() + SLOW_MODEL_TTL_MS);
      const p1 = runCandidate(backup);
      try {
        return await Promise.any([p0, p1]);
      } catch (aggErr) {
        const errors = aggErr?.errors || [];
        lastError = errors[errors.length - 1] || lastError;
        const fatal = errors.find((e) => !isRetryableModelError(e));
        if (fatal) throw fatal;
      }
    }
  }

  for (let i = nextIndex; i < modelsToTry.length; i++) {
    try {
      return await runCandidate(modelsToTry[i]);
    } catch (error) {
      lastError = error;
      if (!isRetryableModelError(error)) throw error;
    }
  }
  if (isSlowOrBusyError(lastError) && modelsToTry.length > 0) {
    await new Promise((r) => setTimeout(r, 350));
    try {
      return await runCandidate(modelsToTry[0]);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

app.get("/", (_req, res) => res.json({
  ok: true,
  service: "ask-gemini-scan-server",
  model: currentModelName,
  hasApiKey: Boolean(currentApiKey),
  health: "/health"
}));

app.get("/health", (_req, res) => res.json({
  ok: Boolean(currentApiKey),
  model: currentModelName,
  hasApiKey: Boolean(currentApiKey),
  supportsSettingsApi: !isVercel,
  supportsClientModel: true
}));

app.get("/api/settings", (_req, res) => {
  res.json({
    ok: true,
    model: currentModelName,
    hasApiKey: Boolean(currentApiKey),
    apiKeyPreview: maskApiKey(currentApiKey),
    availableModels: getCandidateModels(),
    supportsSettingsApi: !isVercel,
    supportsClientModel: true
  });
});

app.post("/api/settings", (req, res) => {
  if (isVercel) {
    return res.status(403).json({ error: "Settings are managed via Vercel Environment Variables on cloud deployments." });
  }
  try {
    const nextModel = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    const nextApiKey = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";

    if (!nextModel && !nextApiKey) {
      return res.status(400).json({ error: "Provide a model name or API key to update." });
    }
    if (nextModel && !MODEL_NAME_RE.test(nextModel)) {
      return res.status(400).json({ error: "Invalid model name format." });
    }
    if (nextApiKey && (nextApiKey.length < 10 || nextApiKey.includes("PASTE_YOUR") || /[\r\n]/.test(nextApiKey))) {
      return res.status(400).json({ error: "Invalid Gemini API key." });
    }

    const envUpdates = {};
    if (nextModel) {
      currentModelName = nextModel;
      envUpdates.GEMINI_MODEL = nextModel;
    }
    if (nextApiKey) {
      currentApiKey = nextApiKey;
      genAI = new GoogleGenerativeAI(currentApiKey);
      envUpdates.GEMINI_API_KEY = nextApiKey;
    }
    persistEnvUpdates(envUpdates);

    return res.json({
      ok: true,
      model: currentModelName,
      hasApiKey: Boolean(currentApiKey),
      apiKeyPreview: maskApiKey(currentApiKey),
      availableModels: getCandidateModels(),
      supportsSettingsApi: true,
      supportsClientModel: true
    });
  } catch (error) {
    console.error("Failed to update settings:", error?.message || error);
    return res.status(500).json({ error: "Failed to save server settings." });
  }
});

app.post("/api/scan", async (req, res) => {
  try {
    const imageData = req.body?.image;
    if (typeof imageData !== "string" || !imageData.startsWith("data:image/")) {
      return res.status(400).json({ error: "A PNG/JPEG image data URL is required." });
    }
    const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(400).json({ error: "Unsupported or malformed image." });

    const mimeType = match[1] === "jpg" ? "image/jpeg" : `image/${match[1]}`;
    const imageBuffer = Buffer.from(match[2], "base64");
    if (imageBuffer.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "Selected region is too large. Select a smaller area." });
    }
    const requestedModel = typeof req.body?.model === "string" ? req.body.model.trim() : "";

    if (!isVercel) {
      // OCR runs locally on this computer using Tesseract.js (English language data).
      const extractedText = await runLocalOcr(imageBuffer);
      if (!extractedText) {
        return res.status(422).json({
          error: "OCR could not read text in this region. Try selecting a larger, sharper area."
        });
      }

      const prompt = [
        "You are Ask Gemini, a helpful study assistant.",
        "Answer the question extracted from a screenshot.",
        "If it is a multiple-choice question, verify every option step-by-step, identify the exact correct option, and explain briefly.",
        "If OCR contains obvious recognition errors, infer cautiously from context.",
        "If the question is incomplete or unreadable, say what is missing instead of inventing details.",
        "Give a clear, direct answer followed by a short explanation when useful.",
        "",
        "OCR-extracted question:",
        extractedText
      ].join("\n");

      const result = await generateWithFallback(prompt, requestedModel);
      const answer = result.response.text();
      return res.json({ extractedText, answer });
    }

    const cloudPrompt = [
      "You are Ask Gemini, a helpful study assistant.",
      "Read and answer the question shown in this screenshot.",
      "If it is a multiple-choice question, verify every option step-by-step, identify the exact correct option, and explain briefly.",
      "If the question is incomplete or unreadable, say what is missing instead of inventing details.",
      "Give a clear, direct answer followed by a short explanation when useful."
    ].join("\n");
    const result = await generateWithFallback({
      contents: [{
        role: "user",
        parts: [
          { text: cloudPrompt },
          { inlineData: { mimeType, data: match[2] } }
        ]
      }]
    }, requestedModel);
    return res.json({ extractedText: "", answer: result.response.text() });
  } catch (error) {
    console.error("Scan request failed:", error?.message || error);
    return res.status(500).json({
      error: "Scan failed. Check the API key, model name, network connection, and Gemini API quota."
    });
  }
});


app.post("/api/autoscan", async (req, res) => {
  try {
    const domText = typeof req.body?.domText === "string" ? req.body.domText.slice(0, 12000).trim() : "";
    const imageData = req.body?.image;
    const hasImage = typeof imageData === "string" && imageData.length > 0;
    let mimeType = "";
    let base64Data = "";
    let imageBuffer = null;

    if (hasImage) {
      const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        return res.status(400).json({ error: "A valid PNG/JPEG screenshot is required. Press Alt+X and retry." });
      }
      mimeType = match[1] === "jpg" ? "image/jpeg" : `image/${match[1]}`;
      base64Data = match[2];
      imageBuffer = Buffer.from(base64Data, "base64");
      if (imageBuffer.length > 6 * 1024 * 1024) return res.status(413).json({ error: "Screenshot is too large. Zoom out or reduce the browser window size, then retry." });
    } else if (domText.length < 15) {
      return res.status(400).json({ error: "A screenshot or readable question text is required. Press Alt+X and retry." });
    }

    const requestedModel = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    const ocrText = !isVercel && imageBuffer ? (await runLocalOcr(imageBuffer)).slice(0, 14000) : "";
    if (!isVercel && !ocrText && !domText) return res.status(422).json({ error: "No readable text found. Make the question larger and clearer, then scan again." });

    const tryParseJson = (candidate) => {
      if (!candidate) return null;
      try {
        return JSON.parse(candidate);
      } catch {
        try {
          return JSON.parse(candidate.replace(/\\(?!["\\/bfnrtu])/g, "\\\\"));
        } catch {
          return null;
        }
      }
    };
    const repairLatex = (text) => String(text || "")
      .replace(/\f(?=[a-zA-Z])/g, "\\f")
      .replace(/\x08(?=[a-zA-Z])/g, "\\b")
      .replace(/\r(?=[a-zA-Z])/g, "\\r")
      .replace(/\t(?=(?:imes|ext|heta|au|an|o\b|riangle|op|frac))/g, "\\t");

    const parseQuestions = (result) => {
      const raw = result.response.text().trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      let parsed = tryParseJson(raw);
      if (!parsed) {
        const start = raw.indexOf("{");
        const end = raw.lastIndexOf("}");
        if (start >= 0 && end > start) {
          parsed = tryParseJson(raw.slice(start, end + 1));
        }
      }
      if (!parsed || !Array.isArray(parsed.questions)) {
        const err = new Error("Gemini returned an unreadable answer. Press Retry to try again.");
        err.statusCode = 502;
        throw err;
      }
      return parsed.questions.slice(0, req.body?.firstOnly ? 1 : 20).map(q => {
        const rawAnswer = Array.isArray(q?.answer) ? q.answer.join("\n") : q?.answer;
        return {
          question: repairLatex(q?.question || "Question not clearly detected").slice(0, 3000),
          options: Array.isArray(q?.options) ? q.options.slice(0, 12).map(o => repairLatex(o).slice(0, 500)) : [],
          answer: repairLatex(rawAnswer || "No reliable answer returned.").slice(0, 4000),
          explanation: repairLatex(q?.explanation || "").slice(0, 4000)
        };
      });
    };

    let usedModel = requestedModel || currentModelName;
    const generateParsedQuestions = async (request) => {
      try {
        const resObj = await generateWithFallback(request, requestedModel);
        usedModel = resObj?._usedModel || usedModel;
        return parseQuestions(resObj);
      } catch (err) {
        if (err?.statusCode === 502) {
          const resObj = await generateWithFallback(request, requestedModel);
          usedModel = resObj?._usedModel || usedModel;
          return parseQuestions(resObj);
        }
        throw err;
      }
    };

    const firstOnly = Boolean(req.body?.firstOnly);
    const baseRules = [
      "You are Ask Gemini AutoScan, an exact and careful study assistant.",
      "Use only visible questions, answer options, ordering steps, and any visible code editors or reference panes on screen (plus `VISIBLE_OR_DOM_CODE`, or `PREVIOUS_QUIZ_CODE` ONLY when a question asks about 'the provided implementation/code' and none is currently visible); ignore navigation, ads, unrelated paragraphs, browser UI, and page boilerplate.",
      "Preserve the original question order.",
      "Do not guess missing or unreadable text; say when something is unclear.",
      "In `explanation` (ultra-concise, <=35 words), verify EVERY step BEFORE writing `answer`: (1) for ciphers/codes, map every position 1..N and compare left-to-right against every option (watch swapped letters like GULNQ vs GULQN); (2) for code, trace line-by-line; (3) for math/logic, compute step-by-step; (4) check exact question constraints & negative wording (e.g. NOT/EXCEPT/FALSE, count/number vs nodes/items themselves); (5) list brief T/F verdict per option.",
      "Question-type formatting rules for `answer`:",
      "- Single-choice MCQ (round radio buttons or A/B/C/D cards): give the exact option label (e.g. A/B/C/D or 1/2/3/4) and exact option text as shown (never reword or invent options).",
      "- Multi-select ('Select all that apply' or square checkboxes, even if not explicitly stated, or when multiple options are valid): ignore any currently checked/selected box on screen and copy EVERY option marked T/True in `explanation` into `answer` (one per line).",
      "- Ordering / Arrange / Drag-and-Drop steps: return the COMPLETE ordered sequence from step 1 to the last step (numbered 1, 2, 3...) with the exact step text.",
      "- Short answer / fill-in-the-blank: give the exact concise answer.",
      "For each question provide `question`, `options` (array of strings), `explanation` (brief verification <=35 words), and `answer` (string). Escape any LaTeX backslashes as \\\\ in JSON strings (e.g. \\\\frac, \\\\alpha, \\\\beta, \\\\times).",
      'Return compact single-line JSON only (no indentation or pretty-printing), matching this exact schema: {"questions":[{"question":"...","options":["..."],"explanation":"...","answer":"..."}]}. If no question is detected, return {"questions":[]}.'
    ].join(" ");

    const firstOnlyInstruction = firstOnly
      ? "QUESTION_SCOPE: If multiple separate questions are visible on screen, return only the first question object in the `questions` array. Never limit a multi-select question to one option — still evaluate every option and list ALL correct options in `answer`."
      : "";

    let questions = [];
    if (isVercel && base64Data) {
      const cloudPrompt = [
        baseRules,
        "Read the visible questions, options, ordering steps, and any diagrams, trees, charts, code panes, or figures from the screenshot and accessible webpage text.",
        firstOnlyInstruction,
        `ACCESSIBLE_DOM_TEXT (supporting text; use the screenshot for diagrams, figures, and visual layout):\n${domText}`
      ].filter(Boolean).join("\n");
      questions = await generateParsedQuestions({
        contents: [{
          role: "user",
          parts: [
            { text: cloudPrompt },
            { inlineData: { mimeType, data: base64Data } }
          ]
        }],
        generationConfig: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 1400 }
      });
    } else if (ocrText || domText) {
      const textPrompt = [
        baseRules,
        ocrText
          ? "Extract the visible questions from the supplied OCR and optional accessible webpage text."
          : "Read the question and options directly from the extracted webpage text below (especially DETECTED_OPTIONS). NEVER invent or guess missing/placeholder options; if options are missing for a multiple-choice question, return {\"questions\":[]}.",
        firstOnlyInstruction,
        ocrText ? `OCR_TEXT:\n${ocrText}` : "",
        `ACCESSIBLE_DOM_TEXT:\n${domText}`
      ].filter(Boolean).join("\n");
      questions = await generateParsedQuestions({
        contents: [{ role: "user", parts: [{ text: textPrompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 1400 }
      });
    }

    if (!base64Data && questions.some((q) => /^(?:unclear|unknown|n\/a)\b|missing\s+options|options?\s+(?:are\s+)?(?:not\s+visible|missing|not\s+provided)|placeholder/i.test(`${q.answer} ${q.options.join(" ")}`))) {
      questions = [];
    }

    if (!questions.length) return res.status(422).json({ error: "Text was detected, but no question could be identified. Scroll the question fully into view and retry." });
    return res.json({ questions, ocrText, model: usedModel });
  } catch (error) {
    if (error?.statusCode === 502) return res.status(502).json({ error: error.message });
    const message = String(error?.message || "");
    console.error("AutoScan request failed:", message);
    if (/503|service unavailable|high demand/i.test(message)) return res.status(503).json({ error: "Gemini is temporarily experiencing high demand. Press Retry in a moment." });
    if (/timeout|timed out|abort/i.test(message)) return res.status(504).json({ error: "Gemini took too long to respond. Press Retry in a moment." });
    if (/quota|resource exhausted|429/i.test(message)) return res.status(429).json({ error: "Gemini quota is exhausted or rate-limited. Wait a little, check your Gemini usage, and retry." });
    if (/api key|unauthenticated|permission denied|401|403/i.test(message)) return res.status(502).json({ error: "Gemini rejected the API key. Check GEMINI_API_KEY in server/.env and restart the server." });
    const shortDetail = message.split("\n")[0].replace(/\[GoogleGenerativeAI Error\]:\s*/i, "").slice(0, 180);
    return res.status(500).json({ error: shortDetail ? `AutoScan failed (${shortDetail})` : "AutoScan failed. Check the local server terminal, internet connection, model configuration, and Gemini quota." });
  }
});

if (!isVercel) {
  app.listen(port, "127.0.0.1", () => {
    console.log(`Ask Gemini local server listening at http://127.0.0.1:${port}`);
    console.log("OCR is processed locally; only extracted text and nearby accessible question text are sent to Gemini.");
  });
}

export default app;
