(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.QuizLogic = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const QUIZ_LENGTH = 30;
  const QUESTION_TIME_LIMIT = 20;
  const BASE_POINTS = 100;
  const SPEED_BONUS_PER_SEC = 5;
  const INACTIVE_THRESHOLD_MS = 20000;

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function shuffleArray(items, rng) {
    const random = typeof rng === 'function' ? rng : Math.random;
    const arr = items.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function normalizeQuestionStem(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function extractJsonFromModelText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) {
      throw new Error('Empty response from AI question generator.');
    }

    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenceMatch ? fenceMatch[1].trim() : text;

    try {
      return JSON.parse(candidate);
    } catch (_) {
      const arrayStart = candidate.indexOf('[');
      const arrayEnd = candidate.lastIndexOf(']');
      if (arrayStart !== -1 && arrayEnd > arrayStart) {
        return JSON.parse(candidate.slice(arrayStart, arrayEnd + 1));
      }
      const objStart = candidate.indexOf('{');
      const objEnd = candidate.lastIndexOf('}');
      if (objStart !== -1 && objEnd > objStart) {
        return JSON.parse(candidate.slice(objStart, objEnd + 1));
      }
      throw new Error('Could not parse structured JSON from AI response.');
    }
  }

  function normalizeAndValidateQuestions(rawItems, options) {
    const opts = options || {};
    const rng = opts.rng;
    const avoidSet = new Set();
    if (Array.isArray(opts.avoidStems)) {
      opts.avoidStems.forEach(function (stem) {
        const norm = normalizeQuestionStem(stem);
        if (norm) avoidSet.add(norm);
      });
    }

    const list = Array.isArray(rawItems)
      ? rawItems
      : rawItems && Array.isArray(rawItems.questions)
        ? rawItems.questions
        : [];

    const seen = new Set();
    const valid = [];

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;

      const qText = String(item.q || item.question || '').trim();
      const stem = normalizeQuestionStem(qText);
      if (qText.length < 10 || !stem || seen.has(stem) || avoidSet.has(stem)) {
        continue;
      }

      if (!Array.isArray(item.options) || item.options.length !== 4) {
        continue;
      }

      const cleanedOptions = item.options.map(function (o) {
        return String(o == null ? '' : o).trim();
      });

      const uniqueOptionSet = new Set(cleanedOptions.map(function (o) { return o.toLowerCase(); }));
      if (cleanedOptions.some(function (o) { return !o; }) || uniqueOptionSet.size !== 4) {
        continue;
      }

      const correctIdx = Number(
        typeof item.correct === 'number'
          ? item.correct
          : item.correctIndex
      );
      if (!Number.isInteger(correctIdx) || correctIdx < 0 || correctIdx > 3) {
        continue;
      }

      const tagged = cleanedOptions.map(function (text, idx) {
        return { text: text, originalIdx: idx };
      });
      const shuffledOpts = shuffleArray(tagged, rng);
      const explanation = String(item.explanation || item.factNote || '').trim();

      seen.add(stem);
      valid.push({
        q: qText,
        options: shuffledOpts.map(function (o) { return o.text; }),
        correct: shuffledOpts.findIndex(function (o) { return o.originalIdx === correctIdx; }),
        explanation: explanation
      });
    }

    return valid;
  }

  function sanitizeGroundingSources(groundingChunks) {
    if (!Array.isArray(groundingChunks)) return [];
    const seen = new Set();
    const sources = [];
    for (let i = 0; i < groundingChunks.length; i++) {
      const web = groundingChunks[i] && groundingChunks[i].web;
      if (!web || typeof web.uri !== 'string') continue;
      try {
        const parsed = new URL(web.uri);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        const href = parsed.toString();
        if (seen.has(href)) continue;
        seen.add(href);
        sources.push({
          title: String(web.title || parsed.hostname).trim(),
          uri: href
        });
      } catch (_) {
        // Ignore malformed URIs
      }
    }
    return sources.slice(0, 8);
  }

  function calculateQuestionScore(isCorrect, timeLeft) {
    if (!isCorrect) return 0;
    const clampedTime = Math.max(0, Math.min(QUESTION_TIME_LIMIT, Math.floor(Number(timeLeft) || 0)));
    return BASE_POINTS + clampedTime * SPEED_BONUS_PER_SEC;
  }

  function calculateServerTimeLeft(issuedAtMs, nowMs, limitSec) {
    const limit = typeof limitSec === 'number' ? limitSec : QUESTION_TIME_LIMIT;
    const elapsedSec = Math.max(0, Math.floor((nowMs - issuedAtMs) / 1000));
    return Math.max(0, Math.min(limit, limit - elapsedSec));
  }

  function calculateAccuracy(correctCount, answeredCount) {
    const answered = Math.max(0, Number(answeredCount) || 0);
    if (answered === 0) return 0;
    const correct = Math.max(0, Math.min(answered, Number(correctCount) || 0));
    return Math.round((correct / answered) * 100);
  }

  function getParticipantProgress(record) {
    const total = Math.max(1, Number(record && record.totalQuestions) || QUIZ_LENGTH);
    const answered = Math.max(0, Math.min(total, Number(record && record.answeredCount) || 0));
    const currentQuestion = Math.min(answered + 1, total);

    return {
      answered: answered,
      total: total,
      currentQuestion: currentQuestion,
      label: answered + '/' + total,
      percent: Math.round((answered / total) * 100),
      activeQuestionLabel: 'Q ' + currentQuestion + '/' + total,
      activePercent: Math.round((currentQuestion / total) * 100)
    };
  }

  function isRecordValidForBoard(record, resetTs) {
    if (!record || !record.id) return false;
    const reset = Number(resetTs) || 0;
    const startedAt = Number(record.startedAt || record.lastUpdated) || 0;
    const lastUpdated = Number(record.lastUpdated) || 0;
    return startedAt > reset && lastUpdated > reset;
  }

  function prepareLeaderboard(participantsMap, options) {
    const opts = options || {};
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const resetTs = Number(opts.resetTs) || 0;
    const filter = opts.filter || 'all';
    const searchQuery = String(opts.searchQuery || '').trim().toLowerCase();

    const list = Object.values(participantsMap || {})
      .filter(function (p) { return isRecordValidForBoard(p, resetTs); })
      .map(function (p) {
        const clone = Object.assign({}, p);
        if (clone.status === 'playing' && (clone.connected === false || now - clone.lastUpdated > INACTIVE_THRESHOLD_MS)) {
          clone.status = 'inactive';
        }
        return clone;
      });

    list.sort(function (a, b) {
      const aWaiting = a.status === 'waiting' ? 1 : 0;
      const bWaiting = b.status === 'waiting' ? 1 : 0;
      if (aWaiting !== bWaiting) return aWaiting - bWaiting;
      if (aWaiting === 1 && bWaiting === 1) {
        return (a.startedAt || 0) - (b.startedAt || 0);
      }
      if (b.score !== a.score) return b.score - a.score;
      if (b.correctCount !== a.correctCount) return b.correctCount - a.correctCount;
      return a.timeTaken - b.timeTaken;
    });

    let nextRank = 1;
    list.forEach(function (p) {
      if (p.status === 'waiting') {
        p.rank = null;
      } else {
        p.rank = nextRank;
        nextRank += 1;
      }
    });

    const waitingList = list.filter(function (p) { return p.status === 'waiting'; });
    const activeList = list.filter(function (p) { return p.status === 'playing' || p.status === 'inactive'; });
    const completedList = list.filter(function (p) { return p.status === 'completed'; });

    const filtered = list.filter(function (p) {
      if (filter === 'waiting' && p.status !== 'waiting') return false;
      if (filter === 'active' && p.status !== 'playing' && p.status !== 'inactive') return false;
      if (filter === 'completed' && p.status !== 'completed') return false;
      if (searchQuery && !String(p.name || '').toLowerCase().includes(searchQuery)) return false;
      return true;
    });

    const rankedList = list.filter(function (p) { return p.status !== 'waiting'; });
    let totalScore = 0;
    let totalCorrect = 0;
    let totalAnswered = 0;
    for (let i = 0; i < rankedList.length; i++) {
      totalScore += Number(rankedList[i].score) || 0;
      totalCorrect += Number(rankedList[i].correctCount) || 0;
      totalAnswered += Number(rankedList[i].answeredCount) || 0;
    }

    const leader = rankedList[0] || null;
    const liveScoreStats = {
      rankedCount: rankedList.length,
      topScore: leader ? (Number(leader.score) || 0) : 0,
      leaderName: leader ? String(leader.name || '') : null,
      averageScore: rankedList.length > 0 ? Math.round(totalScore / rankedList.length) : 0,
      totalScore: totalScore,
      totalCorrect: totalCorrect,
      totalAnswered: totalAnswered,
      averageAccuracy: calculateAccuracy(totalCorrect, totalAnswered)
    };

    return {
      all: list,
      waiting: waitingList,
      active: activeList,
      completed: completedList,
      filtered: filtered,
      top3: rankedList.slice(0, 3),
      liveScoreStats: liveScoreStats
    };
  }

  return {
    QUIZ_LENGTH: QUIZ_LENGTH,
    QUESTION_TIME_LIMIT: QUESTION_TIME_LIMIT,
    BASE_POINTS: BASE_POINTS,
    SPEED_BONUS_PER_SEC: SPEED_BONUS_PER_SEC,
    INACTIVE_THRESHOLD_MS: INACTIVE_THRESHOLD_MS,
    escapeHtml: escapeHtml,
    shuffleArray: shuffleArray,
    normalizeQuestionStem: normalizeQuestionStem,
    extractJsonFromModelText: extractJsonFromModelText,
    normalizeAndValidateQuestions: normalizeAndValidateQuestions,
    sanitizeGroundingSources: sanitizeGroundingSources,
    calculateQuestionScore: calculateQuestionScore,
    calculateServerTimeLeft: calculateServerTimeLeft,
    calculateAccuracy: calculateAccuracy,
    getParticipantProgress: getParticipantProgress,
    isRecordValidForBoard: isRecordValidForBoard,
    prepareLeaderboard: prepareLeaderboard
  };
});
