const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createServer } = require('./server.js');

async function startTestServer(options) {
  const { app, server, wss } = createServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const openSockets = new Set();

  function connectWs() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const queue = [];
      const waiters = [];

      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        for (let i = 0; i < waiters.length; i++) {
          if (waiters[i].predicate(msg)) {
            const waiter = waiters.splice(i, 1)[0];
            clearTimeout(waiter.timer);
            waiter.resolve(msg);
            return;
          }
        }
        queue.push(msg);
      });

      const client = {
        ws,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(predicate, timeoutMs = 3000) {
          for (let i = 0; i < queue.length; i++) {
            if (predicate(queue[i])) {
              return Promise.resolve(queue.splice(i, 1)[0]);
            }
          }
          return new Promise((res, rej) => {
            const entry = {
              predicate,
              resolve: res,
              timer: setTimeout(() => {
                const idx = waiters.indexOf(entry);
                if (idx >= 0) waiters.splice(idx, 1);
                rej(new Error('Timed out waiting for WebSocket event'));
              }, timeoutMs)
            };
            waiters.push(entry);
          });
        },
        close() {
          openSockets.delete(ws);
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        }
      };

      ws.once('open', () => {
        openSockets.add(ws);
        resolve(client);
      });
      ws.once('error', reject);
    });
  }

  return {
    app,
    baseUrl,
    wsUrl,
    connectWs,
    close: async () => {
      for (const ws of openSockets) {
        try {
          ws.terminate();
        } catch (_) {}
      }
      openSockets.clear();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function makeFakeGenerator() {
  let batchNum = 0;
  const seenAvoidCalls = [];
  const generator = async ({ count, avoidStems }) => {
    batchNum += 1;
    seenAvoidCalls.push(avoidStems.slice());
    const questions = [];
    for (let i = 0; i < count; i++) {
      questions.push({
        q: `Batch ${batchNum} verified Ganesh Chaturthi question #${i + 1}?`,
        options: [`Opt A ${i}`, `Correct B ${i}`, `Opt C ${i}`, `Opt D ${i}`],
        correct: 1,
        explanation: `Verified fact explanation for question #${i + 1}.`
      });
    }
    return {
      questions,
      sources: [{ title: 'Wikipedia - Ganesha', uri: 'https://en.wikipedia.org/wiki/Ganesha' }],
      model: 'gemini-4-hydrogen'
    };
  };
  return { generator, seenAvoidCalls };
}

test('server protects source files and serves HTML/JS/health routes', async () => {
  const { generator } = makeFakeGenerator();
  const srv = await startTestServer({ questionGenerator: generator, quizLength: 2 });
  try {
    const healthRes = await fetch(`${srv.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok' });

    const jsRes = await fetch(`${srv.baseUrl}/quiz-logic.js`);
    assert.equal(jsRes.status, 200);
    assert.match(await jsRes.text(), /QuizLogic/);

    const serverLeakRes = await fetch(`${srv.baseUrl}/server.js`);
    const serverLeakBody = await serverLeakRes.text();
    assert.doesNotMatch(serverLeakBody, /createApp/);
    assert.match(serverLeakBody, /<!DOCTYPE html>/i);

    const pkgLeakRes = await fetch(`${srv.baseUrl}/package.json`);
    const pkgLeakBody = await pkgLeakRes.text();
    assert.doesNotMatch(pkgLeakBody, /@google\/genai/);
  } finally {
    await srv.close();
  }
});

test('real-time lobby, synchronized host start, anti-leak scoring, game-over lock, and host stop-game reopen', async () => {
  let fakeNow = 100000;
  const { generator, seenAvoidCalls } = makeFakeGenerator();
  const srv = await startTestServer({
    questionGenerator: generator,
    getEnvHostPin: () => '',
    quizLength: 2,
    now: () => fakeNow
  });

  try {
    // Public spectator connects to WebSocket and immediately receives initial lobby:update
    const publicWs = await srv.connectWs();
    const initialLobbyMsg = await publicWs.waitFor((m) => m.type === 'lobby:update');
    assert.equal(initialLobbyMsg.payload.gameStatus, 'lobby');
    assert.equal(initialLobbyMsg.payload.registrationOpen, true);
    assert.equal(initialLobbyMsg.payload.waitingCount, 0);

    // Host claims PIN and authenticates over WebSocket
    const setupRes = await fetch(`${srv.baseUrl}/api/host/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '787898' })
    });
    assert.equal(setupRes.status, 201);
    const { hostToken } = await setupRes.json();

    const hostWs = await srv.connectWs();
    hostWs.send({ type: 'auth:host', token: hostToken, filter: 'all', search: '' });
    const initialBoard = await hostWs.waitFor((m) => m.type === 'host:leaderboard');
    assert.equal(initialBoard.payload.gameStatus, 'lobby');
    assert.equal(initialBoard.payload.counts.waiting, 0);

    // Host cannot start game with 0 waiting participants
    const emptyStartRes = await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal(emptyStartRes.status, 400);

    // Reject whitespace name
    const badReg = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' })
    });
    assert.equal(badReg.status, 400);

    // Register Participant 1 -> enters waiting lobby with ZERO questions leaked
    const reg1Res = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: "O'Brien <Dev>" })
    });
    assert.equal(reg1Res.status, 201);
    const reg1 = await reg1Res.json();
    assert.equal(reg1.status, 'waiting');
    assert.equal(reg1.question, undefined);
    assert.equal(reg1.questions, undefined);

    // Public and Host sockets receive real-time push immediately
    const pubAfterReg1 = await publicWs.waitFor((m) => m.type === 'lobby:update' && m.payload.waitingCount === 1);
    assert.equal(pubAfterReg1.payload.waitingParticipants[0].name, "O'Brien <Dev>");
    const hostAfterReg1 = await hostWs.waitFor((m) => m.type === 'host:leaderboard' && m.payload.counts.waiting === 1);
    assert.equal(hostAfterReg1.payload.participants[0].status, 'waiting');

    // Participant 1 connects WebSocket and authenticates -> synced in waiting state (still no questions)
    const p1Ws = await srv.connectWs();
    p1Ws.send({ type: 'auth:participant', token: reg1.sessionToken });
    const p1Sync = await p1Ws.waitFor((m) => m.type === 'participant:sync');
    assert.equal(p1Sync.payload.status, 'waiting');
    assert.equal(p1Sync.payload.question, undefined);

    // Answering while still waiting in lobby is rejected (409)
    const earlyAns = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg1.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 0, selectedIndex: 1 })
    });
    assert.equal(earlyAns.status, 409);

    // Register Participant 2 -> unique questions via avoidStems, P1's lobby updates in real time!
    const reg2Res = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Priya Nair' })
    });
    assert.equal(reg2Res.status, 201);
    const reg2 = await reg2Res.json();
    assert.equal(seenAvoidCalls.length, 2);
    assert.equal(seenAvoidCalls[1].length, 2);

    const p1LobbyUpdate = await p1Ws.waitFor((m) => m.type === 'lobby:update' && m.payload.waitingCount === 2);
    assert.equal(p1LobbyUpdate.payload.waitingParticipants.length, 2);

    const p2Ws = await srv.connectWs();
    p2Ws.send({ type: 'auth:participant', token: reg2.sessionToken });
    await p2Ws.waitFor((m) => m.type === 'participant:sync' && m.payload.status === 'waiting');

    // Host starts the game -> synchronized real-time push to ALL clients
    const startGameRes = await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal(startGameRes.status, 200);
    const startGameBody = await startGameRes.json();
    assert.equal(startGameBody.gameStatus, 'running');
    assert.equal(startGameBody.startedCount, 2);

    // Both participants immediately receive game:started with DIFFERENT unique Q1 and NO correct index
    const [p1Start, p2Start, pubRunning, hostRunning] = await Promise.all([
      p1Ws.waitFor((m) => m.type === 'game:started'),
      p2Ws.waitFor((m) => m.type === 'game:started'),
      publicWs.waitFor((m) => m.type === 'lobby:update' && m.payload.gameStatus === 'running'),
      hostWs.waitFor((m) => m.type === 'host:leaderboard' && m.payload.gameStatus === 'running')
    ]);

    assert.equal(p1Start.payload.question.correct, undefined);
    assert.equal(p1Start.payload.question.explanation, undefined);
    assert.equal(p2Start.payload.question.correct, undefined);
    assert.notEqual(p1Start.payload.question.q, p2Start.payload.question.q);
    assert.equal(pubRunning.payload.registrationOpen, false);
    assert.equal(hostRunning.payload.counts.active, 2);
    assert.equal(hostRunning.payload.counts.waiting, 0);

    // New registration while game is running is blocked (403)
    const blockedWhileRunning = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Late Devotee' })
    });
    assert.equal(blockedWhileRunning.status, 403);

    // P1 answers Q1 correctly after 5s -> 100 + 15*5 = 175 pts, host receives instant score update!
    fakeNow += 5000;
    const ans1Res = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg1.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 0, selectedIndex: 1 })
    });
    assert.equal(ans1Res.status, 200);
    const ans1 = await ans1Res.json();
    assert.equal(ans1.isCorrect, true);
    assert.equal(ans1.pointsEarned, 175);
    assert.equal(ans1.nextQuestion.correct, undefined);

    const hostScorePush = await hostWs.waitFor(
      (m) => m.type === 'host:leaderboard' && m.payload.participants.some((p) => p.id === reg1.participantId && p.score === 175)
    );
    assert.equal(hostScorePush.payload.top3[0].id, reg1.participantId);

    // Replay Q1 -> 409
    const replayRes = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg1.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 0, selectedIndex: 1 })
    });
    assert.equal(replayRes.status, 409);

    // P1 finishes Q2 -> still running because P2 is playing
    fakeNow += 3000;
    const ans2Res = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg1.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 1, selectedIndex: 0 })
    });
    const ans2 = await ans2Res.json();
    assert.equal(ans2.finished, true);
    assert.equal(ans2.gameStatus, 'running');

    // P2 finishes Q1 and Q2 -> gameStatus automatically transitions to 'finished' (Game Over)!
    fakeNow += 2000;
    await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg2.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 0, selectedIndex: 1 })
    });
    fakeNow += 2000;
    const p2FinishRes = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg2.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 1, selectedIndex: 1 })
    });
    const p2Finish = await p2FinishRes.json();
    assert.equal(p2Finish.finished, true);
    assert.equal(p2Finish.gameStatus, 'finished');

    const [pubFinished, hostFinished] = await Promise.all([
      publicWs.waitFor((m) => m.type === 'lobby:update' && m.payload.gameStatus === 'finished'),
      hostWs.waitFor((m) => m.type === 'host:leaderboard' && m.payload.gameStatus === 'finished')
    ]);
    assert.equal(pubFinished.payload.registrationOpen, false);
    assert.equal(hostFinished.payload.counts.completed, 2);

    // Registration STILL blocked after Game Over until Host clicks Stop Game!
    const blockedAfterFinish = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Round 2 Devotee' })
    });
    assert.equal(blockedAfterFinish.status, 403);

    // Host cannot start another game while finished without stopping first
    const startWhileFinished = await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal(startWhileFinished.status, 409);

    // Host stops the game -> reopens lobby for Round 2 in real time while preserving completed standings
    const stopRes = await fetch(`${srv.baseUrl}/api/host/stop-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal(stopRes.status, 200);
    const stopBody = await stopRes.json();
    assert.equal(stopBody.gameStatus, 'lobby');
    assert.equal(stopBody.roundNumber, 2);

    const [pubReopened, hostReopened] = await Promise.all([
      publicWs.waitFor((m) => m.type === 'lobby:update' && m.payload.gameStatus === 'lobby' && m.payload.roundNumber === 2),
      hostWs.waitFor((m) => m.type === 'host:leaderboard' && m.payload.gameStatus === 'lobby' && m.payload.roundNumber === 2)
    ]);
    assert.equal(pubReopened.payload.registrationOpen, true);
    assert.equal(hostReopened.payload.counts.completed, 2);

    // New participant can now register for Round 2!
    const reg3Res = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Round 2 Devotee' })
    });
    assert.equal(reg3Res.status, 201);
  } finally {
    await srv.close();
  }
});

test('host auth guards, remove from lobby, mid-game stop, and board reset push real-time notifications', async () => {
  const { generator } = makeFakeGenerator();
  const srv = await startTestServer({
    questionGenerator: generator,
    getEnvHostPin: () => '',
    quizLength: 3
  });

  try {
    // Unauthenticated host endpoints rejected
    assert.equal((await fetch(`${srv.baseUrl}/api/host/leaderboard`)).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/api/host/start-game`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/api/host/stop-game`, { method: 'POST' })).status, 401);

    // Auth status -> unconfigured, reject short PIN, claim PIN, block second setup, reject wrong login
    const status1 = await (await fetch(`${srv.baseUrl}/api/host/auth-status`)).json();
    assert.equal(status1.configured, false);

    assert.equal((await fetch(`${srv.baseUrl}/api/host/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12' })
    })).status, 400);

    const { hostToken } = await (await fetch(`${srv.baseUrl}/api/host/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '787898' })
    })).json();

    assert.equal((await fetch(`${srv.baseUrl}/api/host/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '999999' })
    })).status, 409);

    assert.equal((await fetch(`${srv.baseUrl}/api/host/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '000000' })
    })).status, 401);

    // Register 2 players into lobby
    const p1 = await (await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Aarav Sharma' })
    })).json();
    const p2 = await (await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Meera Joshi' })
    })).json();

    const p1Ws = await srv.connectWs();
    p1Ws.send({ type: 'auth:participant', token: p1.sessionToken });
    await p1Ws.waitFor((m) => m.type === 'participant:sync');

    const p2Ws = await srv.connectWs();
    p2Ws.send({ type: 'auth:participant', token: p2.sessionToken });
    await p2Ws.waitFor((m) => m.type === 'participant:sync');

    // Host removes P1 from waiting lobby -> P1 immediately receives participant:ended over WebSocket
    const removeRes = await fetch(`${srv.baseUrl}/api/host/end-session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`
      },
      body: JSON.stringify({ participantId: p1.participantId })
    });
    assert.equal(removeRes.status, 200);
    const removeBody = await removeRes.json();
    assert.equal(removeBody.removedFromLobby, true);

    const p1EndedMsg = await p1Ws.waitFor((m) => m.type === 'participant:ended');
    assert.equal(p1EndedMsg.payload.removedFromLobby, true);

    // Host starts game -> only P2 begins
    const startRes = await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal((await startRes.json()).startedCount, 1);
    await p2Ws.waitFor((m) => m.type === 'game:started');

    // Host stops live game mid-round -> P2 immediately receives participant:ended over WebSocket
    const stopMidRes = await fetch(`${srv.baseUrl}/api/host/stop-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal(stopMidRes.status, 200);
    assert.equal((await stopMidRes.json()).stoppedActiveCount, 1);

    const p2StoppedMsg = await p2Ws.waitFor((m) => m.type === 'participant:ended');
    assert.match(p2StoppedMsg.payload.reason, /stopped the game/i);

    // P2 cannot answer after host stopped the game
    const blockedAns = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${p2.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 0, selectedIndex: 1 })
    });
    assert.equal(blockedAns.status, 409);

    // Host clears board -> counts reset to 0 and pushed over WS
    const hostWs = await srv.connectWs();
    hostWs.send({ type: 'auth:host', token: hostToken, filter: 'all', search: '' });
    await hostWs.waitFor((m) => m.type === 'host:leaderboard' && m.payload.counts.all === 1);

    const resetRes = await fetch(`${srv.baseUrl}/api/host/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    assert.equal(resetRes.status, 200);

    const hostAfterReset = await hostWs.waitFor((m) => m.type === 'host:leaderboard' && m.payload.counts.all === 0);
    assert.equal(hostAfterReset.payload.gameStatus, 'lobby');
  } finally {
    await srv.close();
  }
});

test('host live board reflects real-time disconnect/reconnect, round elapsed timer, and immediate leaderboard on host actions', async () => {
  let fakeNow = 500000;
  const { generator } = makeFakeGenerator();
  const srv = await startTestServer({
    questionGenerator: generator,
    getEnvHostPin: () => '',
    quizLength: 2,
    now: () => fakeNow
  });

  try {
    const { hostToken } = await (await fetch(`${srv.baseUrl}/api/host/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '445566' })
    })).json();

    const hostWs = await srv.connectWs();
    hostWs.send({ type: 'auth:host', token: hostToken, filter: 'all', search: '' });
    await hostWs.waitFor((m) => m.type === 'host:leaderboard');

    const reg = await (await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Rohan Kulkarni' })
    })).json();

    const pWs = await srv.connectWs();
    pWs.send({ type: 'auth:participant', token: reg.sessionToken });
    await pWs.waitFor((m) => m.type === 'participant:sync' && m.payload.status === 'waiting');

    // Start game -> returns immediate leaderboard snapshot with rank #1 and gameStatus running
    const startRes = await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`
      },
      body: JSON.stringify({ filter: 'all', search: '' })
    });
    const startBody = await startRes.json();
    assert.equal(startBody.leaderboard.gameStatus, 'running');
    assert.equal(startBody.leaderboard.counts.active, 1);
    assert.equal(startBody.leaderboard.participants[0].rank, 1);

    await pWs.waitFor((m) => m.type === 'game:started');

    // Advance time 12s and disconnect player's WS -> Host live board immediately receives inactive status + 12s elapsed!
    fakeNow += 12000;
    pWs.close();

    const hostSeesDisconnect = await hostWs.waitFor(
      (m) => m.type === 'host:leaderboard' && m.payload.participants[0]?.status === 'inactive'
    );
    assert.equal(hostSeesDisconnect.payload.roundElapsedSec, 12);
    assert.equal(hostSeesDisconnect.payload.participants[0].timeTaken, 12);

    // Player reconnects -> Host live board immediately flips back to playing!
    const pWs2 = await srv.connectWs();
    pWs2.send({ type: 'auth:participant', token: reg.sessionToken });
    const resync = await pWs2.waitFor((m) => m.type === 'participant:sync' && m.payload.status === 'playing');
    assert.ok(resync.payload.question);
    assert.equal(resync.payload.question.correct, undefined);

    const hostSeesReconnect = await hostWs.waitFor(
      (m) => m.type === 'host:leaderboard' && m.payload.participants[0]?.status === 'playing'
    );
    assert.equal(hostSeesReconnect.payload.counts.active, 1);

    // Stop game -> returns immediate leaderboard snapshot with lobby reopened & round 2
    const stopRes = await fetch(`${srv.baseUrl}/api/host/stop-game`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`
      },
      body: JSON.stringify({ filter: 'all', search: '' })
    });
    const stopBody = await stopRes.json();
    assert.equal(stopBody.leaderboard.gameStatus, 'lobby');
    assert.equal(stopBody.leaderboard.roundNumber, 2);
    assert.equal(stopBody.leaderboard.counts.completed, 1);
  } finally {
    await srv.close();
  }
});

test('server propagates AI generator errors cleanly without hardcoded fallback', async () => {
  const failingGenerator = async () => {
    const err = new Error('AI service temporarily unavailable');
    err.statusCode = 503;
    throw err;
  };
  const srv = await startTestServer({ questionGenerator: failingGenerator, quizLength: 2 });
  try {
    const res = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Devotee' })
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /temporarily unavailable/i);
  } finally {
    await srv.close();
  }
});

test('GET /api/qr serves valid SVG QR code for the quiz share URL and host admin streams live scores', async () => {
  const QRCode = require('qrcode');
  const { generator } = makeFakeGenerator();
  const srv = await startTestServer({
    questionGenerator: generator,
    getEnvHostPin: () => '',
    quizLength: 2
  });

  try {
    // 1. Verify QR SVG endpoint matches exact target URL
    const qrRes = await fetch(`${srv.baseUrl}/api/qr`);
    assert.equal(qrRes.status, 200);
    assert.match(qrRes.headers.get('content-type') || '', /image\/svg\+xml/i);
    const qrSvg = await qrRes.text();
    const expectedSvg = await QRCode.toString('https://ganesh-chaturthi-live-quiz.onrender.com/', {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      color: { dark: '#250807', light: '#ffffff' }
    });
    assert.equal(qrSvg, expectedSvg);

    // 2. Verify Host Admin receives real-time liveScoreStats and recentScoreEvents as players score
    const { hostToken } = await (await fetch(`${srv.baseUrl}/api/host/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '654321' })
    })).json();

    const hostWs = await srv.connectWs();
    hostWs.send({ type: 'auth:host', token: hostToken, filter: 'all', search: '' });
    await hostWs.waitFor((m) => m.type === 'host:leaderboard');

    const p1 = await (await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Priya Deshmukh' })
    })).json();

    await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });

    const ansRes = await fetch(`${srv.baseUrl}/api/quiz/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${p1.sessionToken}`
      },
      body: JSON.stringify({ questionIndex: 0, selectedIndex: 1 })
    });
    assert.equal(ansRes.status, 200);
    const ansBody = await ansRes.json();
    assert.equal(ansBody.isCorrect, true);

    const hostLivePush = await hostWs.waitFor(
      (m) => m.type === 'host:leaderboard' && m.payload.recentScoreEvents?.length === 1
    );
    assert.equal(hostLivePush.payload.liveScoreStats.topScore, ansBody.totalScore);
    assert.equal(hostLivePush.payload.liveScoreStats.leaderName, 'Priya Deshmukh');
    assert.equal(hostLivePush.payload.liveScoreStats.totalCorrect, 1);
    assert.equal(hostLivePush.payload.liveScoreStats.totalAnswered, 1);
    assert.equal(hostLivePush.payload.liveScoreStats.averageAccuracy, 100);
    assert.equal(hostLivePush.payload.recentScoreEvents[0].name, 'Priya Deshmukh');
    assert.equal(hostLivePush.payload.recentScoreEvents[0].pointsEarned, ansBody.pointsEarned);
    assert.equal(hostLivePush.payload.participants[0].lastPointsEarned, ansBody.pointsEarned);

    // Clear board clears recentScoreEvents as well
    const resetRes = await fetch(`${srv.baseUrl}/api/host/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` }
    });
    const resetBody = await resetRes.json();
    assert.equal(resetBody.leaderboard.recentScoreEvents.length, 0);
    assert.equal(resetBody.leaderboard.liveScoreStats.topScore, 0);

    // Verify index.html uses inline SVG QR code (no /api/qr img tag) and relative ./quiz-logic.js for static subpath hosting
    const html = await (await fetch(`${srv.baseUrl}/`)).text();
    assert.match(html, /<svg id="homeQrCode"/);
    assert.match(html, /<svg id="modalQrCode"/);
    assert.doesNotMatch(html, /src="\/api\/qr"/);
    assert.match(html, /<script src="\.\/quiz-logic\.js"><\/script>/);

    // Verify CORS preflight & response headers for https://vikasuikey.github.io
    const corsPre = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://vikasuikey.github.io' }
    });
    assert.equal(corsPre.status, 204);
    assert.equal(corsPre.headers.get('access-control-allow-origin'), 'https://vikasuikey.github.io');
  } finally {
    await srv.close();
  }
});

test('UAT edge cases: reconnect restores exact timeRemaining, lobby disconnects flag inactive on start, and host login rate limits brute force', async () => {
  let fakeNow = 900000;
  const { generator } = makeFakeGenerator();
  const srv = await startTestServer({
    questionGenerator: generator,
    getEnvHostPin: () => '998877',
    quizLength: 2,
    maxLoginAttempts: 3,
    now: () => fakeNow
  });

  try {
    // 1. Host login rate limiting: 3 failed attempts -> 4th attempt returns 429
    for (let i = 0; i < 3; i++) {
      const bad = await fetch(`${srv.baseUrl}/api/host/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '000000' })
      });
      assert.equal(bad.status, 401);
    }
    const locked = await fetch(`${srv.baseUrl}/api/host/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '998877' })
    });
    assert.equal(locked.status, 429);

    // Advance clock past 5-minute window -> valid login succeeds
    fakeNow += 5 * 60 * 1000 + 1000;
    const goodLogin = await fetch(`${srv.baseUrl}/api/host/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '998877' })
    });
    assert.equal(goodLogin.status, 200);
    const { hostToken } = await goodLogin.json();

    // 2. Register 2 devotees: P1 stays connected, P2 disconnects while waiting in lobby
    const p1 = await (await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Connected Devotee' })
    })).json();
    const p2 = await (await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Dropped Lobby Devotee' })
    })).json();

    const p1Ws = await srv.connectWs();
    p1Ws.send({ type: 'auth:participant', token: p1.sessionToken });
    await p1Ws.waitFor((m) => m.type === 'participant:sync' && m.payload.status === 'waiting');

    const p2Ws = await srv.connectWs();
    p2Ws.send({ type: 'auth:participant', token: p2.sessionToken });
    await p2Ws.waitFor((m) => m.type === 'participant:sync' && m.payload.status === 'waiting');
    p2Ws.close();
    await new Promise((r) => setTimeout(r, 40));

    // Start game -> P1 is playing, P2 (dropped in lobby) is immediately flagged inactive
    const startRes = await fetch(`${srv.baseUrl}/api/host/start-game`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`
      },
      body: JSON.stringify({ filter: 'all', search: '' })
    });
    const startBody = await startRes.json();
    const p1Row = startBody.leaderboard.participants.find((p) => p.id === p1.participantId);
    const p2Row = startBody.leaderboard.participants.find((p) => p.id === p2.participantId);
    assert.equal(p1Row.status, 'playing');
    assert.equal(p2Row.status, 'inactive');

    // 3. Advance 12s -> P2 reconnects mid-question and receives exact server timeRemaining === 8
    fakeNow += 12000;
    const p2WsReconnect = await srv.connectWs();
    p2WsReconnect.send({ type: 'auth:participant', token: p2.sessionToken });
    const syncMsg = await p2WsReconnect.waitFor((m) => m.type === 'participant:sync' && m.payload.status === 'playing');
    assert.equal(syncMsg.payload.timeRemaining, 8);
  } finally {
    await srv.close();
  }
});

test('dynamic live-URL share info, /api/qr?live=1 sanitization, and Live Score Monitor Top 3 Leading markup', async () => {
  const { generator } = makeFakeGenerator();
  const srv = await startTestServer({
    questionGenerator: generator,
    getEnvHostPin: () => '454545',
    quizLength: 2
  });

  try {
    // Localhost default reports isLocalhost = true
    const localInfo = await (await fetch(`${srv.baseUrl}/api/share-info`)).json();
    assert.equal(localInfo.isLocalhost, true);
    assert.equal(localInfo.defaultUrl, 'https://ganesh-chaturthi-live-quiz.onrender.com/');

    // Public forwarded HTTPS host reports liveUrl & isLocalhost = false
    const pubInfo = await (await fetch(`${srv.baseUrl}/api/share-info`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'quiz-live.example.com'
      }
    })).json();
    assert.equal(pubInfo.isLocalhost, false);
    assert.equal(pubInfo.liveUrl, 'https://quiz-live.example.com/');

    // /api/qr?live=1 generates SVG targeting the public live URL
    const liveQrRes = await fetch(`${srv.baseUrl}/api/qr?live=1`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'quiz-live.example.com'
      }
    });
    assert.equal(liveQrRes.status, 200);
    assert.match(liveQrRes.headers.get('content-type') || '', /image\/svg\+xml/);
    assert.equal(liveQrRes.headers.get('x-qr-target-url'), 'https://quiz-live.example.com/');
    const liveQrSvg = await liveQrRes.text();
    assert.match(liveQrSvg, /<svg[\s>]/);

    // Malicious forwarded host header is rejected and falls back cleanly to default share URL
    const badHostInfo = await (await fetch(`${srv.baseUrl}/api/share-info`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.com/phish?x=1'
      }
    })).json();
    assert.equal(badHostInfo.liveUrl, null);
    assert.equal(badHostInfo.isLocalhost, true);

    const badHostQr = await fetch(`${srv.baseUrl}/api/qr?live=1`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.com/phish?x=1'
      }
    });
    assert.equal(badHostQr.status, 200);
    assert.equal(badHostQr.headers.get('x-qr-target-url'), 'https://ganesh-chaturthi-live-quiz.onrender.com/');

    // Verify Top 3 Leading panel lives inside Live Score Monitor, duplicate hostPodiumContainer is removed,
    // and QR + share links point to https://ganesh-chaturthi-live-quiz.onrender.com/
    const html = await (await fetch(`${srv.baseUrl}/`)).text();
    assert.match(html, /id="hostLiveScorePanel"[\s\S]*id="hostLiveTop3Container"/);
    assert.doesNotMatch(html, /id="hostPodiumContainer"/);
    assert.match(html, /<script src="\.\/config\.js"><\/script>/);
    assert.match(html, /window\.QUIZ_CONFIG/);
    assert.doesNotMatch(html, /syncLiveShareQr/);
    assert.match(html, /https:\/\/ganesh-chaturthi-live-quiz\.onrender\.com\//);

    const configRes = await fetch(`${srv.baseUrl}/config.js`);
    assert.equal(configRes.status, 200);
    assert.match(configRes.headers.get('content-type') || '', /javascript/);
    const configBody = await configRes.text();
    assert.match(configBody, /API_BASE_URL:\s*'https:\/\/ganesh-chaturthi-live-quiz\.onrender\.com'/);

    // /health sends CORS headers for GitHub Pages wake-up ping
    const healthCors = await fetch(`${srv.baseUrl}/health`, {
      headers: { Origin: 'https://vikasuikey.github.io' }
    });
    assert.equal(healthCors.status, 200);
    assert.equal(healthCors.headers.get('access-control-allow-origin'), 'https://vikasuikey.github.io');

    // Malformed JSON payload on /api returns JSON 400 (never HTML) with CORS header
    const badJsonRes = await fetch(`${srv.baseUrl}/api/quiz/register`, {
      method: 'POST',
      headers: {
        Origin: 'https://vikasuikey.github.io',
        'Content-Type': 'application/json'
      },
      body: '{invalid-json'
    });
    assert.equal(badJsonRes.status, 400);
    assert.match(badJsonRes.headers.get('content-type') || '', /application\/json/);
    assert.equal(badJsonRes.headers.get('access-control-allow-origin'), 'https://vikasuikey.github.io');
    const badJsonBody = await badJsonRes.json();
    assert.match(badJsonBody.error, /Invalid JSON/i);
  } finally {
    await srv.close();
  }
});




