const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const QRCode = require('qrcode');
const { WebSocketServer, WebSocket } = require('ws');
const {
  QUIZ_LENGTH,
  QUESTION_TIME_LIMIT,
  calculateQuestionScore,
  calculateServerTimeLeft,
  calculateAccuracy,
  prepareLeaderboard
} = require('./quiz-logic.js');

const indexPath = path.join(__dirname, 'index.html');
const quizLogicPath = path.join(__dirname, 'quiz-logic.js');
const configPath = path.join(__dirname, 'config.js');
const QUIZ_SHARE_URL = 'https://vikasuikey.github.io/ganesh-chaturthi-quiz/';
const SAFE_HOST_PATTERN = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;
const qrSvgCache = new Map();

async function getQrSvgForUrl(targetUrl) {
  const url = String(targetUrl || QUIZ_SHARE_URL);
  if (qrSvgCache.has(url)) {
    return qrSvgCache.get(url);
  }
  const svg = await QRCode.toString(url, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 2,
    color: {
      dark: '#250807',
      light: '#ffffff'
    }
  });
  if (qrSvgCache.size >= 16) {
    const oldestKey = qrSvgCache.keys().next().value;
    qrSvgCache.delete(oldestKey);
  }
  qrSvgCache.set(url, svg);
  return svg;
}

async function getShareQrSvg() {
  return getQrSvgForUrl(QUIZ_SHARE_URL);
}

function isLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local')
  );
}

function resolveServerPublicUrl(req, getPublicQuizUrl) {
  const configuredUrl = typeof getPublicQuizUrl === 'function'
    ? String(getPublicQuizUrl() || '').trim()
    : String(process.env.PUBLIC_QUIZ_URL || '').trim();
  if (configuredUrl) {
    try {
      const parsed = new URL(configuredUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const cleanPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
        return {
          liveUrl: `${parsed.origin}${cleanPath}`,
          isLocalhost: isLocalHostname(parsed.hostname)
        };
      }
    } catch (_) {
      // Fall through to sanitized request host inspection
    }
  }

  const rawHostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!rawHostHeader || !SAFE_HOST_PATTERN.test(rawHostHeader)) {
    return { liveUrl: null, isLocalhost: true };
  }

  const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  try {
    const parsed = new URL(`${proto}://${rawHostHeader}/`);
    return {
      liveUrl: parsed.href,
      isLocalhost: isLocalHostname(parsed.hostname)
    };
  } catch (_) {
    return { liveUrl: null, isLocalhost: true };
  }
}

function hashPin(pin, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyScryptPin(pin, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  const derivedHex = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  const a = Buffer.from(derivedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyPlainSecret(input, expected) {
  const a = Buffer.from(String(input), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

async function defaultQuestionGenerator(params) {
  const mod = await import('./gemini-quiz.mjs');
  return mod.generateFactCheckedQuestions(params);
}

function createApp(options = {}) {
  const questionGenerator = options.questionGenerator || defaultQuestionGenerator;
  const getEnvHostPin = options.getEnvHostPin || (() => (process.env.HOST_PIN || '').trim());
  const quizLength = Number(options.quizLength) || QUIZ_LENGTH;
  const nowFn = options.now || (() => Date.now());

  const app = express();
  app.disable('x-powered-by');

  const allowedOrigins = new Set(['https://vikasuikey.github.io']);
  const applyCorsHeaders = (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    return next();
  };

  app.use('/api', applyCorsHeaders);
  app.use('/health', applyCorsHeaders);
  app.use(express.json({ limit: '16kb' }));

  const sessionsById = new Map();
  const sessionIdByToken = new Map();
  const hostTokens = new Set();
  const recentQuestionStems = [];
  const recentScoreEvents = [];
  const hostLoginFailuresByIp = new Map();
  const maxHostLoginFailures = Number(options.maxLoginAttempts) > 0 ? Number(options.maxLoginAttempts) : 10;
  const hostLoginWindowMs = 5 * 60 * 1000;
  let resetTs = 0;
  let claimedHostPinHash = null;

  // Game lifecycle: 'lobby' (registration open) -> 'running' (registration locked) -> 'finished' (registration locked until host stops game)
  let gameStatus = 'lobby';
  let roundNumber = 1;
  let roundStartedAt = null;
  let roundEndedAt = null;
  const liveTickMs = Number(options.liveTickMs) > 0 ? Number(options.liveTickMs) : 2000;

  function isHostPinConfigured() {
    return Boolean(getEnvHostPin() || claimedHostPinHash);
  }

  function verifyHostPinValue(pin) {
    const envPin = getEnvHostPin();
    if (envPin) {
      return verifyPlainSecret(pin, envPin);
    }
    if (claimedHostPinHash) {
      return verifyScryptPin(pin, claimedHostPinHash);
    }
    return false;
  }

  function requireHostAuth(req, res, next) {
    const token = getBearerToken(req);
    if (!token || !hostTokens.has(token)) {
      return res.status(401).json({ error: 'Host authentication required.' });
    }
    return next();
  }

  function buildPublicParticipantRecord(session, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : nowFn();
    const liveTimeTaken = session.status === 'playing' && session.startedAt
      ? Math.max(session.timeTaken || 0, Math.floor((now - session.startedAt) / 1000))
      : session.timeTaken;

    return {
      id: session.id,
      name: session.name,
      score: session.score,
      correctCount: session.correctCount,
      answeredCount: session.answeredCount,
      totalQuestions: session.questions.length,
      accuracy: session.accuracy,
      timeTaken: liveTimeTaken,
      status: session.status,
      connected: session.connected,
      roundNumber: session.roundNumber,
      lastPointsEarned: typeof session.lastPointsEarned === 'number' ? session.lastPointsEarned : null,
      lastAnswerCorrect: typeof session.lastAnswerCorrect === 'boolean' ? session.lastAnswerCorrect : null,
      startedAt: session.startedAt,
      lastUpdated: session.lastUpdated
    };
  }

  function getRoundElapsedSec(nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : nowFn();
    if (gameStatus === 'running' && roundStartedAt) {
      return Math.max(0, Math.floor((now - roundStartedAt) / 1000));
    }
    if (gameStatus === 'finished' && roundStartedAt && roundEndedAt) {
      return Math.max(0, Math.floor((roundEndedAt - roundStartedAt) / 1000));
    }
    return 0;
  }

  function buildClientQuestion(questionObj) {
    if (!questionObj) return null;
    return {
      q: questionObj.q,
      options: questionObj.options.slice()
    };
  }

  function recordQuestionStems(questions) {
    for (const item of questions) {
      if (item && item.q) {
        recentQuestionStems.push(item.q);
      }
    }
    while (recentQuestionStems.length > 240) {
      recentQuestionStems.shift();
    }
  }

  function getWaitingSessions() {
    const list = [];
    for (const session of sessionsById.values()) {
      if (session.status === 'waiting') {
        list.push(session);
      }
    }
    return list;
  }

  function getPlayingSessions() {
    const list = [];
    for (const session of sessionsById.values()) {
      if (session.status === 'playing') {
        list.push(session);
      }
    }
    return list;
  }

  function checkAndMarkGameFinished() {
    if (gameStatus === 'running' && getPlayingSessions().length === 0) {
      gameStatus = 'finished';
      roundEndedAt = nowFn();
    }
  }

  function buildLobbySummary() {
    const now = nowFn();
    const waiting = getWaitingSessions();
    const playing = getPlayingSessions();
    let completedCount = 0;
    for (const session of sessionsById.values()) {
      if (session.status === 'completed') completedCount += 1;
    }

    return {
      gameStatus,
      roundNumber,
      roundElapsedSec: getRoundElapsedSec(now),
      registrationOpen: gameStatus === 'lobby',
      waitingCount: waiting.length,
      playingCount: playing.length,
      completedCount,
      waitingParticipants: waiting.map((s) => ({
        id: s.id,
        name: s.name
      }))
    };
  }

  function buildLeaderboardPayload(rawFilter, rawSearch) {
    const now = nowFn();
    const filter = ['all', 'waiting', 'active', 'completed'].includes(rawFilter) ? rawFilter : 'all';
    const searchQuery = typeof rawSearch === 'string' ? rawSearch.slice(0, 60) : '';

    const participantMap = {};
    for (const [id, session] of sessionsById.entries()) {
      participantMap[id] = buildPublicParticipantRecord(session, now);
    }

    const board = prepareLeaderboard(participantMap, {
      now,
      resetTs,
      filter,
      searchQuery
    });

    return {
      gameStatus,
      roundNumber,
      roundElapsedSec: getRoundElapsedSec(now),
      registrationOpen: gameStatus === 'lobby',
      counts: {
        all: board.all.length,
        waiting: board.waiting.length,
        active: board.active.length,
        completed: board.completed.length
      },
      top3: board.top3,
      waiting: board.waiting,
      active: board.active,
      participants: board.filtered,
      liveScoreStats: board.liveScoreStats,
      recentScoreEvents: recentScoreEvents.slice(0, 12)
    };
  }

  // --- REAL-TIME WEBSOCKET BROADCAST HUB ---
  const wsClients = new Set();

  function sendWs(ws, type, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type, payload }));
    } catch (_) {
      // Ignore broken socket write; close handler cleans it up
    }
  }

  function broadcastLobbyUpdate() {
    if (wsClients.size === 0) return;
    const summary = buildLobbySummary();
    for (const ws of wsClients) {
      sendWs(ws, 'lobby:update', summary);
    }
  }

  function broadcastHostLeaderboard() {
    if (wsClients.size === 0) return;
    for (const ws of wsClients) {
      if (ws.isHost && ws.hostToken && hostTokens.has(ws.hostToken)) {
        const payload = buildLeaderboardPayload(ws.hostFilter || 'all', ws.hostSearch || '');
        sendWs(ws, 'host:leaderboard', payload);
      }
    }
  }

  function notifyParticipant(participantId, type, payload) {
    if (wsClients.size === 0) return;
    for (const ws of wsClients) {
      if (ws.participantId === participantId) {
        sendWs(ws, type, payload);
      }
    }
  }

  function sendParticipantSync(ws, session) {
    if (!session) {
      sendWs(ws, 'participant:ended', {
        reason: 'The championship board was reset by the host.',
        gameStatus
      });
      return;
    }

    if (session.status === 'waiting') {
      sendWs(ws, 'participant:sync', {
        status: 'waiting',
        gameStatus,
        lobby: buildLobbySummary()
      });
      return;
    }

    if (session.status === 'playing') {
      const now = nowFn();
      sendWs(ws, 'participant:sync', {
        status: 'playing',
        gameStatus,
        currentIndex: session.currentQuestionIndex,
        totalQuestions: session.questions.length,
        score: session.score,
        timeLimit: QUESTION_TIME_LIMIT,
        timeRemaining: calculateServerTimeLeft(session.questionIssuedAt || session.startedAt, now, QUESTION_TIME_LIMIT),
        question: buildClientQuestion(session.questions[session.currentQuestionIndex]),
        sources: session.sources
      });
      return;
    }

    if (session.endedReason) {
      sendWs(ws, 'participant:ended', {
        reason: session.endedReason,
        gameStatus
      });
      return;
    }

    sendWs(ws, 'participant:sync', {
      status: 'completed',
      gameStatus,
      totalScore: session.score,
      correctCount: session.correctCount,
      totalQuestions: session.questions.length,
      accuracy: session.accuracy,
      timeTaken: session.timeTaken,
      sources: session.sources
    });
  }

  function attachWebSocketServer(httpServer) {
    const wss = new WebSocketServer({
      server: httpServer,
      path: '/ws',
      maxPayload: 8 * 1024
    });

    const keepalive = setInterval(() => {
      for (const ws of wsClients) {
        if (ws.isAlive === false) {
          wsClients.delete(ws);
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch (_) {}
      }
    }, 25000);
    if (typeof keepalive.unref === 'function') {
      keepalive.unref();
    }

    // Live ticker: pushes ticking elapsed time & presence changes to subscribed host boards during a running round
    const liveHostTick = setInterval(() => {
      if (gameStatus !== 'running') return;
      let hasSubscribedHost = false;
      for (const ws of wsClients) {
        if (ws.isHost && ws.hostToken && hostTokens.has(ws.hostToken) && ws.readyState === WebSocket.OPEN) {
          hasSubscribedHost = true;
          break;
        }
      }
      if (hasSubscribedHost) {
        broadcastHostLeaderboard();
      }
    }, liveTickMs);
    if (typeof liveHostTick.unref === 'function') {
      liveHostTick.unref();
    }

    function hasOtherActiveSocketForParticipant(participantId, excludeWs) {
      for (const client of wsClients) {
        if (client !== excludeWs && client.participantId === participantId && client.readyState === WebSocket.OPEN) {
          return true;
        }
      }
      return false;
    }

    function handleSocketDisconnect(ws) {
      wsClients.delete(ws);
      const pid = ws.participantId;
      ws.participantId = null;
      if (!pid) return;
      const session = sessionsById.get(pid);
      if (!session || (session.status !== 'playing' && session.status !== 'waiting')) return;
      if (!hasOtherActiveSocketForParticipant(pid, ws)) {
        session.connected = false;
        if (session.status === 'playing') {
          broadcastHostLeaderboard();
        }
      }
    }

    wss.on('connection', (ws) => {
      ws.isAlive = true;
      ws.participantId = null;
      ws.isHost = false;
      ws.hostToken = null;
      ws.hostFilter = 'all';
      ws.hostSearch = '';
      wsClients.add(ws);

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      // Immediately push authoritative public lobby state on connect
      sendWs(ws, 'lobby:update', buildLobbySummary());

      ws.on('message', (rawData) => {
        let msg;
        try {
          msg = JSON.parse(String(rawData));
        } catch (_) {
          return;
        }
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'auth:participant') {
          const token = typeof msg.token === 'string' ? msg.token.trim() : '';
          const sessionId = token ? sessionIdByToken.get(token) : null;
          const session = sessionId ? sessionsById.get(sessionId) : null;
          if (!session) {
            ws.participantId = null;
            sendWs(ws, 'participant:ended', {
              reason: 'Quiz session not found or has been reset.',
              gameStatus
            });
            return;
          }
          const wasDisconnected = session.connected === false;
          ws.participantId = session.id;
          session.connected = true;
          session.lastUpdated = nowFn();
          sendParticipantSync(ws, session);
          if (wasDisconnected && session.status === 'playing') {
            broadcastHostLeaderboard();
          }
          return;
        }

        if (msg.type === 'participant:leave') {
          ws.participantId = null;
          return;
        }

        if (msg.type === 'participant:ping') {
          if (!ws.participantId) return;
          const session = sessionsById.get(ws.participantId);
          if (!session) return;
          const now = nowFn();
          session.lastUpdated = now;
          session.connected = true;
          if (session.status === 'playing') {
            session.timeTaken = Math.max(0, Math.floor((now - session.startedAt) / 1000));
          }
          return;
        }

        if (msg.type === 'auth:host') {
          const token = typeof msg.token === 'string' ? msg.token.trim() : '';
          if (!token || !hostTokens.has(token)) {
            ws.isHost = false;
            ws.hostToken = null;
            sendWs(ws, 'host:unauthorized', { error: 'Host authentication required.' });
            return;
          }
          ws.isHost = true;
          ws.hostToken = token;
          ws.hostFilter = ['all', 'waiting', 'active', 'completed'].includes(msg.filter) ? msg.filter : 'all';
          ws.hostSearch = typeof msg.search === 'string' ? msg.search.slice(0, 60) : '';
          sendWs(ws, 'host:leaderboard', buildLeaderboardPayload(ws.hostFilter, ws.hostSearch));
          return;
        }

        if (msg.type === 'host:subscribe') {
          if (!ws.isHost || !ws.hostToken || !hostTokens.has(ws.hostToken)) {
            sendWs(ws, 'host:unauthorized', { error: 'Host authentication required.' });
            return;
          }
          ws.hostFilter = ['all', 'waiting', 'active', 'completed'].includes(msg.filter) ? msg.filter : 'all';
          ws.hostSearch = typeof msg.search === 'string' ? msg.search.slice(0, 60) : '';
          sendWs(ws, 'host:leaderboard', buildLeaderboardPayload(ws.hostFilter, ws.hostSearch));
          return;
        }

        if (msg.type === 'host:unsubscribe') {
          ws.isHost = false;
          ws.hostToken = null;
        }
      });

      ws.on('close', () => {
        handleSocketDisconnect(ws);
      });

      ws.on('error', () => {
        handleSocketDisconnect(ws);
      });
    });

    wss.on('close', () => {
      clearInterval(keepalive);
      clearInterval(liveHostTick);
      wsClients.clear();
    });

    return wss;
  }

  app.attachWebSocketServer = attachWebSocketServer;

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/quiz-logic.js', (_req, res) => {
    res.type('application/javascript');
    res.sendFile(quizLogicPath);
  });

  app.get('/config.js', (_req, res) => {
    res.type('application/javascript');
    res.sendFile(configPath);
  });

  // --- PUBLIC LOBBY STATE ---

  app.get('/api/quiz/lobby-state', (_req, res) => {
    return res.status(200).json(buildLobbySummary());
  });

  // --- PARTICIPANT REGISTRATION & ANTI-LEAK QUIZ API ---

  async function handleRegisterParticipant(req, res) {
    if (gameStatus === 'running') {
      return res.status(403).json({
        error: 'Registration is closed while a game is in progress. Please wait until the host stops the game.',
        gameStatus
      });
    }
    if (gameStatus === 'finished') {
      return res.status(403).json({
        error: 'The game has ended. Registration remains locked until the host stops the game.',
        gameStatus
      });
    }

    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!rawName || rawName.length > 60) {
      return res.status(400).json({ error: 'Please enter a valid devotee full name (1-60 characters).' });
    }

    try {
      const generated = await questionGenerator({
        count: quizLength,
        avoidStems: recentQuestionStems.slice(-60)
      });

      // Re-check gameStatus after async generation in case host started or locked the game while generating
      if (gameStatus !== 'lobby') {
        return res.status(403).json({
          error: 'Registration closed before enrollment completed. Please wait until the host stops the current game.',
          gameStatus
        });
      }

      const questions = Array.isArray(generated?.questions) ? generated.questions : [];
      if (questions.length < quizLength) {
        return res.status(502).json({ error: 'Could not generate enough unique fact-checked questions. Please try again.' });
      }

      const selectedQuestions = questions.slice(0, quizLength);
      recordQuestionStems(selectedQuestions);

      const now = nowFn();
      const id = 'p_' + crypto.randomBytes(6).toString('hex') + '_' + now;
      const sessionToken = crypto.randomBytes(32).toString('hex');

      const session = {
        id,
        token: sessionToken,
        name: rawName,
        questions: selectedQuestions,
        sources: Array.isArray(generated?.sources) ? generated.sources : [],
        currentQuestionIndex: 0,
        score: 0,
        correctCount: 0,
        answeredCount: 0,
        accuracy: 0,
        timeTaken: 0,
        status: 'waiting',
        connected: true,
        roundNumber,
        endedReason: null,
        registeredAt: now,
        startedAt: now,
        questionIssuedAt: null,
        lastUpdated: now
      };

      sessionsById.set(id, session);
      sessionIdByToken.set(sessionToken, id);

      const lobby = buildLobbySummary();

      broadcastLobbyUpdate();
      broadcastHostLeaderboard();

      // Anti-leak: NO questions or answers are sent while waiting in the lobby!
      return res.status(201).json({
        sessionToken,
        participantId: id,
        name: rawName,
        status: 'waiting',
        gameStatus: lobby.gameStatus,
        totalQuestions: selectedQuestions.length,
        timeLimit: QUESTION_TIME_LIMIT,
        sourcesCount: session.sources.length,
        lobby
      });
    } catch (err) {
      const statusCode = Number(err?.statusCode) || 502;
      return res.status(statusCode).json({
        error: err?.message || 'Unable to generate verified questions right now. Please try again.'
      });
    }
  }

  app.post('/api/quiz/register', handleRegisterParticipant);
  app.post('/api/quiz/start', handleRegisterParticipant);

  app.post('/api/quiz/answer', (req, res) => {
    const token = getBearerToken(req);
    const sessionId = token ? sessionIdByToken.get(token) : null;
    const session = sessionId ? sessionsById.get(sessionId) : null;

    if (!session) {
      return res.status(401).json({
        error: 'Quiz session not found or has been reset.',
        ended: true,
        endedReason: 'The championship board was reset by the host.'
      });
    }

    if (session.status === 'waiting') {
      return res.status(409).json({
        error: 'The game has not started yet. Please wait in the lobby for the host to start.'
      });
    }

    if (session.status !== 'playing') {
      return res.status(409).json({
        error: session.endedReason || 'This quiz session is no longer active.',
        ended: true,
        endedReason: session.endedReason || 'Your quiz session has been ended by the host.'
      });
    }

    const expectedIdx = session.currentQuestionIndex;
    if (typeof req.body?.questionIndex === 'number' && req.body.questionIndex !== expectedIdx) {
      return res.status(409).json({ error: 'Question already answered or out of sequence.' });
    }

    const rawSelection = req.body?.selectedIndex;
    const selectedIndex = rawSelection === null || rawSelection === undefined ? null : Number(rawSelection);
    if (selectedIndex !== null && (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex > 3)) {
      return res.status(400).json({ error: 'Invalid option selection.' });
    }

    const currentQ = session.questions[expectedIdx];
    if (!currentQ) {
      return res.status(409).json({ error: 'Quiz already completed.' });
    }

    const now = nowFn();
    const serverTimeLeft = calculateServerTimeLeft(session.questionIssuedAt || session.startedAt, now, QUESTION_TIME_LIMIT);
    const isCorrect = selectedIndex !== null && selectedIndex === currentQ.correct;
    const pointsEarned = calculateQuestionScore(isCorrect, serverTimeLeft);

    if (isCorrect) {
      session.correctCount += 1;
      session.score += pointsEarned;
    }

    session.currentQuestionIndex += 1;
    session.answeredCount = session.currentQuestionIndex;
    session.accuracy = calculateAccuracy(session.correctCount, session.answeredCount);
    session.timeTaken = Math.max(0, Math.floor((now - session.startedAt) / 1000));
    session.lastUpdated = now;
    session.lastPointsEarned = pointsEarned;
    session.lastAnswerCorrect = isCorrect;

    recentScoreEvents.unshift({
      id: `${session.id}-${session.answeredCount}-${now}`,
      participantId: session.id,
      name: session.name,
      questionNumber: session.answeredCount,
      totalQuestions: session.questions.length,
      isCorrect,
      pointsEarned,
      totalScore: session.score,
      accuracy: session.accuracy,
      timestamp: now
    });
    if (recentScoreEvents.length > 24) {
      recentScoreEvents.length = 24;
    }

    const finished = session.currentQuestionIndex >= session.questions.length;
    if (finished) {
      session.status = 'completed';
      checkAndMarkGameFinished();
      broadcastLobbyUpdate();
    } else {
      session.questionIssuedAt = now;
    }

    broadcastHostLeaderboard();

    return res.status(200).json({
      isCorrect,
      correctIndex: currentQ.correct,
      explanation: currentQ.explanation || '',
      pointsEarned,
      totalScore: session.score,
      correctCount: session.correctCount,
      answeredCount: session.answeredCount,
      totalQuestions: session.questions.length,
      accuracy: session.accuracy,
      timeTaken: session.timeTaken,
      finished,
      gameStatus,
      nextIndex: finished ? null : session.currentQuestionIndex,
      nextQuestion: finished ? null : buildClientQuestion(session.questions[session.currentQuestionIndex])
    });
  });

  app.post('/api/quiz/heartbeat', (req, res) => {
    const token = getBearerToken(req);
    const sessionId = token ? sessionIdByToken.get(token) : null;
    const session = sessionId ? sessionsById.get(sessionId) : null;

    if (!session) {
      return res.status(200).json({
        status: 'reset',
        gameStatus,
        endedReason: 'The championship board was reset by the host.'
      });
    }

    const now = nowFn();
    if (session.status === 'waiting') {
      session.lastUpdated = now;
      return res.status(200).json({
        status: 'waiting',
        gameStatus,
        lobby: buildLobbySummary()
      });
    }

    if (session.status === 'playing') {
      session.lastUpdated = now;
      session.timeTaken = Math.max(0, Math.floor((now - session.startedAt) / 1000));

      const includeQuestion = Boolean(req.body?.awaitingStart);
      return res.status(200).json({
        status: 'playing',
        gameStatus,
        currentIndex: session.currentQuestionIndex,
        totalQuestions: session.questions.length,
        score: session.score,
        timeLimit: QUESTION_TIME_LIMIT,
        timeRemaining: calculateServerTimeLeft(session.questionIssuedAt || session.startedAt, now, QUESTION_TIME_LIMIT),
        question: includeQuestion ? buildClientQuestion(session.questions[session.currentQuestionIndex]) : undefined,
        sources: includeQuestion ? session.sources : undefined
      });
    }

    return res.status(200).json({
      status: session.status,
      gameStatus,
      endedReason: session.endedReason
    });
  });

  // --- HOST PORTAL AUTH & GAME CONTROL API ---

  app.get('/api/host/auth-status', (_req, res) => {
    res.status(200).json({
      configured: isHostPinConfigured(),
      source: getEnvHostPin() ? 'env' : claimedHostPinHash ? 'claimed' : 'unconfigured'
    });
  });

  app.post('/api/host/setup', (req, res) => {
    if (isHostPinConfigured()) {
      return res.status(409).json({ error: 'Host PIN is already configured.' });
    }
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (pin.length < 4 || pin.length > 32) {
      return res.status(400).json({ error: 'Please choose a Host PIN between 4 and 32 characters.' });
    }

    claimedHostPinHash = hashPin(pin);
    const hostToken = crypto.randomBytes(32).toString('hex');
    hostTokens.add(hostToken);

    return res.status(201).json({ hostToken, configured: true });
  });

  app.post('/api/host/login', (req, res) => {
    if (!isHostPinConfigured()) {
      return res.status(409).json({ error: 'Host PIN has not been set up yet.' });
    }

    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = nowFn();
    const record = hostLoginFailuresByIp.get(clientIp);
    if (record && now - record.windowStart < hostLoginWindowMs && record.count >= maxHostLoginFailures) {
      return res.status(429).json({ error: 'Too many failed PIN attempts. Please wait a few minutes before trying again.' });
    }

    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!pin || !verifyHostPinValue(pin)) {
      if (!record || now - record.windowStart >= hostLoginWindowMs) {
        hostLoginFailuresByIp.set(clientIp, { count: 1, windowStart: now });
      } else {
        record.count += 1;
      }
      return res.status(401).json({ error: 'Incorrect Host Security PIN.' });
    }

    hostLoginFailuresByIp.delete(clientIp);
    const hostToken = crypto.randomBytes(32).toString('hex');
    hostTokens.add(hostToken);

    return res.status(200).json({ hostToken });
  });

  app.post('/api/host/start-game', requireHostAuth, (req, res) => {
    if (gameStatus !== 'lobby') {
      return res.status(409).json({
        error: gameStatus === 'running'
          ? 'A game is already running.'
          : 'The previous game is over. Stop the game first before starting a new round.'
      });
    }

    const waiting = getWaitingSessions();
    if (waiting.length === 0) {
      return res.status(400).json({
        error: 'At least one participant must be registered in the lobby before starting the game.'
      });
    }

    const now = nowFn();
    gameStatus = 'running';
    roundStartedAt = now;
    roundEndedAt = null;

    for (const session of waiting) {
      session.status = 'playing';
      session.startedAt = now;
      session.questionIssuedAt = now;
      session.lastUpdated = now;
      session.timeTaken = 0;

      // Real-time synchronized start: deliver ONLY each participant's unique Q1 without correct index
      notifyParticipant(session.id, 'game:started', {
        status: 'playing',
        gameStatus,
        currentIndex: 0,
        totalQuestions: session.questions.length,
        score: 0,
        timeLimit: QUESTION_TIME_LIMIT,
        question: buildClientQuestion(session.questions[0]),
        sources: session.sources
      });
    }

    broadcastLobbyUpdate();
    broadcastHostLeaderboard();

    return res.status(200).json({
      ok: true,
      gameStatus,
      startedCount: waiting.length,
      roundNumber,
      leaderboard: buildLeaderboardPayload(req.body?.filter, req.body?.search)
    });
  });

  app.post('/api/host/stop-game', requireHostAuth, (req, res) => {
    if (gameStatus === 'lobby') {
      return res.status(409).json({ error: 'No active or finished game to stop. Registration is already open.' });
    }

    const now = nowFn();
    const stoppedIds = [];
    for (const session of sessionsById.values()) {
      if (session.status === 'playing') {
        session.status = 'completed';
        session.endedReason = 'The host has stopped the game.';
        session.lastUpdated = now;
        session.timeTaken = Math.max(0, Math.floor((now - session.startedAt) / 1000));
        stoppedIds.push(session.id);
      }
    }

    gameStatus = 'lobby';
    roundNumber += 1;
    roundStartedAt = null;
    roundEndedAt = null;

    for (const id of stoppedIds) {
      notifyParticipant(id, 'participant:ended', {
        reason: 'The host has stopped the game.',
        gameStatus
      });
    }

    broadcastLobbyUpdate();
    broadcastHostLeaderboard();

    return res.status(200).json({
      ok: true,
      gameStatus,
      roundNumber,
      stoppedActiveCount: stoppedIds.length,
      leaderboard: buildLeaderboardPayload(req.body?.filter, req.body?.search)
    });
  });

  app.get('/api/host/leaderboard', requireHostAuth, (req, res) => {
    return res.status(200).json(buildLeaderboardPayload(req.query.filter, req.query.search));
  });

  app.post('/api/host/end-session', requireHostAuth, (req, res) => {
    const participantId = typeof req.body?.participantId === 'string' ? req.body.participantId.trim() : '';
    const session = sessionsById.get(participantId);
    if (!session) {
      return res.status(404).json({ error: 'Participant not found.' });
    }

    const now = nowFn();
    if (session.status === 'waiting') {
      sessionsById.delete(participantId);
      sessionIdByToken.delete(session.token);
      notifyParticipant(participantId, 'participant:ended', {
        reason: 'You were removed from the lobby by the host.',
        removedFromLobby: true,
        gameStatus
      });
      broadcastLobbyUpdate();
      broadcastHostLeaderboard();
      return res.status(200).json({
        ok: true,
        removedFromLobby: true,
        leaderboard: buildLeaderboardPayload(req.body?.filter, req.body?.search)
      });
    }

    session.status = 'completed';
    session.endedReason = 'Your quiz session has been ended by the host.';
    session.lastUpdated = now;
    session.timeTaken = Math.max(0, Math.floor((now - session.startedAt) / 1000));
    checkAndMarkGameFinished();

    notifyParticipant(participantId, 'participant:ended', {
      reason: session.endedReason,
      gameStatus
    });
    broadcastLobbyUpdate();
    broadcastHostLeaderboard();

    return res.status(200).json({
      ok: true,
      gameStatus,
      participant: buildPublicParticipantRecord(session, now),
      leaderboard: buildLeaderboardPayload(req.body?.filter, req.body?.search)
    });
  });

  app.post('/api/host/reset', requireHostAuth, (req, res) => {
    const activeOrWaitingIds = [];
    for (const session of sessionsById.values()) {
      if (session.status === 'waiting' || session.status === 'playing') {
        activeOrWaitingIds.push(session.id);
      }
    }

    resetTs = nowFn();
    sessionsById.clear();
    sessionIdByToken.clear();
    recentQuestionStems.length = 0;
    recentScoreEvents.length = 0;
    gameStatus = 'lobby';
    roundNumber = 1;
    roundStartedAt = null;
    roundEndedAt = null;

    for (const id of activeOrWaitingIds) {
      notifyParticipant(id, 'participant:ended', {
        reason: 'The championship board was reset by the host.',
        gameStatus
      });
    }

    broadcastLobbyUpdate();
    broadcastHostLeaderboard();

    return res.status(200).json({
      ok: true,
      resetTs,
      gameStatus,
      leaderboard: buildLeaderboardPayload(req.body?.filter, req.body?.search)
    });
  });

  const getPublicQuizUrl = options.getPublicQuizUrl || (() => (process.env.PUBLIC_QUIZ_URL || '').trim());

  app.get('/api/share-info', (req, res) => {
    const { liveUrl, isLocalhost } = resolveServerPublicUrl(req, getPublicQuizUrl);
    return res.status(200).json({
      liveUrl,
      defaultUrl: QUIZ_SHARE_URL,
      isLocalhost,
      qrEndpoint: '/api/qr?live=1'
    });
  });

  app.get('/api/qr', async (req, res) => {
    try {
      const useLiveUrl = req.query.live === '1';
      const resolved = useLiveUrl ? resolveServerPublicUrl(req, getPublicQuizUrl) : null;
      const targetUrl = (resolved && resolved.liveUrl) ? resolved.liveUrl : QUIZ_SHARE_URL;
      const svg = await getQrSvgForUrl(targetUrl);
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('X-QR-Target-Url', targetUrl);
      if (useLiveUrl) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.setHeader('Vary', 'Host, X-Forwarded-Proto, X-Forwarded-Host');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
      return res.status(200).send(svg);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to generate QR code.' });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use('/api', (err, _req, res, _next) => {
    const status = Number(err?.status || err?.statusCode) || 500;
    const message = status === 400
      ? 'Invalid JSON request payload.'
      : (err?.message || 'Internal quiz server error. Please try again.');
    return res.status(status).json({ error: message });
  });

  app.get(['/', '/index.html'], (_req, res) => {
    res.sendFile(indexPath);
  });

  app.get('*', (_req, res) => {
    res.sendFile(indexPath);
  });

  return app;
}

function createServer(options = {}) {
  const app = createApp(options);
  const server = http.createServer(app);
  const wss = app.attachWebSocketServer(server);
  return { app, server, wss };
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

if (require.main === module) {
  const { server } = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`Server running at http://${HOST}:${PORT}`);
  });
}

module.exports = { createApp, createServer };
