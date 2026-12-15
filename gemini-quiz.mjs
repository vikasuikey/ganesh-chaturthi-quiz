import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

const require = createRequire(import.meta.url);
const {
  QUIZ_LENGTH,
  extractJsonFromModelText,
  normalizeAndValidateQuestions,
  sanitizeGroundingSources
} = require('./quiz-logic.js');

const MODEL_NAME = 'gemini-4-hydrogen';

const TOPIC_THEMES = [
  'Ashtavinayak temples of Maharashtra and their specific locations and legends',
  'Mudgala Purana and Ganesha Purana stories, avatars, and demons defeated',
  'Iconography, mudras, sacred weapons (ankusha, pasha), broken tusk, and 32 forms of Ganesha',
  'Ganesh Chaturthi history, Lokmanya Bal Gangadhar Tilak, and Sarvajanik Ganeshotsav traditions',
  'Rituals, Ganapati Atharvashirsha, Sankashti Chaturthi, Prana Pratishtha, and Anant Chaturdashi Visarjan',
  'Traditional offerings, 21 modaks, Durva grass, shami leaves, and regional culinary traditions',
  'Famous historic Ganesha temples across India (Siddhivinayak, Dagdusheth, Kanipakam, Pillayarpatti, Ranthambore, Dodda Ganapathi)',
  'Sacred literature, Samarth Ramdas aartis, Mahabharata scribing legend, and classical hymns',
  'Ganesha worship and iconography across Asia (Nepal, Thailand, Indonesia, Japan Kangiten, Cambodia)',
  'Names and epithets of Ganesha (108 names / Ashtottara Shatanamavali) and their Sanskrit meanings'
];

const QUESTION_LIST_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          q: {
            type: Type.STRING,
            description: 'Clear, unambiguous, factually verified multiple-choice question about Lord Ganesha or Ganesh Chaturthi without giving away the answer in the question text.'
          },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Exactly 4 distinct, plausible answer choices.'
          },
          correct: {
            type: Type.INTEGER,
            description: 'Zero-based index (0, 1, 2, or 3) of the single factually correct option.'
          },
          explanation: {
            type: Type.STRING,
            description: 'One concise fact-checked sentence explaining why the correct answer is right.'
          }
        },
        required: ['q', 'options', 'correct', 'explanation']
      }
    }
  },
  required: ['questions']
};

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    const err = new Error('AI question generation requires GEMINI_API_KEY to be configured in Settings > Secrets.');
    err.statusCode = 503;
    throw err;
  }

  return new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

function buildPrompt({ count, avoidStems, sessionNonce, themes }) {
  const activeThemes = Array.isArray(themes) && themes.length > 0
    ? themes
    : TOPIC_THEMES.slice().sort(() => Math.random() - 0.5);
  const avoidList = Array.isArray(avoidStems) ? avoidStems.slice(-50) : [];
  const avoidSection = avoidList.length > 0
    ? `\nDO NOT repeat or closely paraphrase any of these already-used questions from other participants:\n- ${avoidList.join('\n- ')}\n`
    : '';

  return [
    `Generate exactly ${count} unique, fresh, web-fact-checked multiple-choice quiz questions about Lord Ganesha and the festival of Ganesh Chaturthi for participant session ${sessionNonce}.`,
    `Use Google Search to fact-check specific temple locations, historical dates, scripture names, Sanskrit meanings, and Puranic legends so every single question and answer is 100% factually accurate.`,
    `Focus on these specific themes: ${activeThemes.join('; ')}.`,
    `Strict rules:`,
    `1. Every question must have exactly 4 distinct options and exactly ONE undeniably correct answer.`,
    `2. NEVER include the answer or a parenthetical hint inside the question text.`,
    `3. Vary difficulty from approachable to challenging championship trivia.`,
    `4. Include a concise 1-sentence factual explanation for each answer.`,
    `5. Return ONLY valid JSON matching {"questions":[{"q":"...","options":["...","...","...","..."],"correct":0,"explanation":"..."}]}.`,
    avoidSection
  ].join('\n');
}

async function callGeminiWithRetry(ai, prompt) {
  const configs = [
    {
      systemInstruction: 'You are an expert scholar of Indian culture, Hindu scriptures, and Ganesh Chaturthi quizmaster. Always fact-check facts with Google Search before finalizing questions and return strictly valid JSON.',
      tools: [{ googleSearch: {} }],
      responseMimeType: 'application/json',
      responseSchema: QUESTION_LIST_SCHEMA,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }
    },
    {
      systemInstruction: 'You are an expert scholar of Indian culture, Hindu scriptures, and Ganesh Chaturthi quizmaster. Always fact-check facts with Google Search and return ONLY a raw JSON object with a "questions" array.',
      tools: [{ googleSearch: {} }],
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }
    }
  ];

  let lastError = null;
  for (let cfgIdx = 0; cfgIdx < configs.length; cfgIdx++) {
    try {
      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: prompt,
        config: configs[cfgIdx]
      });

      const parsed = extractJsonFromModelText(response.text);
      const sources = sanitizeGroundingSources(
        response.candidates?.[0]?.groundingMetadata?.groundingChunks
      );
      return { parsed, sources };
    } catch (err) {
      lastError = err;
      const msg = String(err?.message || '');
      const status = Number(err?.status || err?.statusCode || 0);
      if (status === 401 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)) {
        const authErr = new Error('Unable to verify Gemini API key. Please check GEMINI_API_KEY in your server environment settings.');
        authErr.statusCode = 502;
        throw authErr;
      }
      if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg)) {
        const quotaErr = new Error('Gemini API rate limit reached. Please wait a few seconds and try again.');
        quotaErr.statusCode = 429;
        throw quotaErr;
      }
      if (cfgIdx === 0) {
        await new Promise(r => setTimeout(r, 300));
      }
    }
  }

  const finalErr = new Error(
    lastError?.message
      ? `AI question generation failed: ${lastError.message}`
      : 'AI question generation failed. Please try again.'
  );
  finalErr.statusCode = 502;
  throw finalErr;
}

export async function generateFactCheckedQuestions({
  count = QUIZ_LENGTH,
  avoidStems = []
} = {}) {
  const ai = getAiClient();
  const targetCount = Math.max(1, Number(count) || QUIZ_LENGTH);
  const collected = [];
  const allSources = [];
  const seenSourceUris = new Set();
  const dynamicAvoid = Array.isArray(avoidStems) ? avoidStems.slice() : [];

  const shuffledThemes = TOPIC_THEMES.slice().sort(() => Math.random() - 0.5);
  const batchCount = targetCount >= 18 ? 3 : 1;
  const basePerBatch = Math.ceil(targetCount / batchCount);

  // Run disjoint theme batches in parallel so 30 fact-checked questions complete well within HTTP proxy timeouts
  const batchPromises = [];
  for (let b = 0; b < batchCount; b++) {
    const startTheme = Math.floor((b * shuffledThemes.length) / batchCount);
    const endTheme = Math.floor(((b + 1) * shuffledThemes.length) / batchCount);
    const batchThemes = shuffledThemes.slice(startTheme, Math.max(startTheme + 1, endTheme));
    const requestCount = basePerBatch + 1;
    const sessionNonce = crypto.randomBytes(6).toString('hex');
    const prompt = buildPrompt({
      count: requestCount,
      avoidStems: dynamicAvoid,
      sessionNonce,
      themes: batchThemes
    });
    batchPromises.push(callGeminiWithRetry(ai, prompt));
  }

  const batchResults = await Promise.allSettled(batchPromises);
  let firstRejectedError = null;

  for (const result of batchResults) {
    if (result.status !== 'fulfilled') {
      if (!firstRejectedError) firstRejectedError = result.reason;
      continue;
    }
    const { parsed, sources } = result.value;
    const validated = normalizeAndValidateQuestions(parsed, {
      avoidStems: dynamicAvoid
    });

    for (const q of validated) {
      if (collected.length >= targetCount) break;
      collected.push(q);
      dynamicAvoid.push(q.q);
    }

    for (const src of sources) {
      if (!seenSourceUris.has(src.uri)) {
        seenSourceUris.add(src.uri);
        allSources.push(src);
      }
    }
  }

  // If all parallel batches failed, propagate the real upstream error immediately
  if (collected.length === 0 && firstRejectedError) {
    throw firstRejectedError;
  }

  // One fast top-up call if deduplication or a single batch left us short of targetCount
  if (collected.length < targetCount) {
    const remaining = targetCount - collected.length;
    const sessionNonce = crypto.randomBytes(6).toString('hex');
    const prompt = buildPrompt({
      count: remaining + 2,
      avoidStems: dynamicAvoid,
      sessionNonce,
      themes: shuffledThemes
    });
    const { parsed, sources } = await callGeminiWithRetry(ai, prompt);
    const validated = normalizeAndValidateQuestions(parsed, {
      avoidStems: dynamicAvoid
    });

    for (const q of validated) {
      if (collected.length >= targetCount) break;
      collected.push(q);
      dynamicAvoid.push(q.q);
    }

    for (const src of sources) {
      if (!seenSourceUris.has(src.uri)) {
        seenSourceUris.add(src.uri);
        allSources.push(src);
      }
    }
  }

  if (collected.length < targetCount) {
    const err = new Error(`Only ${collected.length} of ${targetCount} verified unique questions were generated. Please try again.`);
    err.statusCode = 502;
    throw err;
  }

  return {
    questions: collected.slice(0, targetCount),
    sources: allSources.slice(0, 8),
    model: MODEL_NAME
  };
}
