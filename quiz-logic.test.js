const test = require('node:test');
const assert = require('node:assert/strict');
const logic = require('./quiz-logic.js');

test('quiz-logic contains no hardcoded question pool', () => {
  assert.equal(logic.MASTER_QUESTION_POOL, undefined);
});

test('extractJsonFromModelText parses plain JSON and fenced JSON', () => {
  const plain = logic.extractJsonFromModelText('{"questions":[{"q":"Test?"}]}');
  assert.equal(plain.questions.length, 1);

  const fenced = logic.extractJsonFromModelText('Here you go:\n```json\n{"questions":[{"q":"Fenced?"}]}\n```');
  assert.equal(fenced.questions[0].q, 'Fenced?');
});

test('normalizeAndValidateQuestions deduplicates, avoids prior stems, and preserves correct answer after shuffle', () => {
  const raw = {
    questions: [
      {
        q: 'Which sacred river is associated with the Ashtavinayak temple at Ranjangaon?',
        options: ['Godavari', 'Ghod River', 'Kaveri', 'Narmada'],
        correct: 1,
        explanation: 'Ranjangaon Mahaganapati lies near the Ghod river basin.'
      },
      {
        // Duplicate of question 1
        q: 'Which sacred river is associated with the Ashtavinayak temple at Ranjangaon?',
        options: ['A', 'B', 'C', 'D'],
        correct: 0
      },
      {
        // Already asked to another participant
        q: 'Which sage dictated the Mahabharata to Lord Ganesha?',
        options: ['Valmiki', 'Vyasa', 'Vashishta', 'Narada'],
        correct: 1
      },
      {
        // Invalid (duplicate options)
        q: 'Invalid duplicate option question test case?',
        options: ['Same', 'same', 'Other', 'Another'],
        correct: 0
      },
      {
        // Invalid correct index
        q: 'Invalid correct index question test case?',
        options: ['One', 'Two', 'Three', 'Four'],
        correct: 4
      }
    ]
  };

  let seed = 0.25;
  const rng = () => {
    seed = (seed + 0.37) % 1;
    return seed;
  };

  const result = logic.normalizeAndValidateQuestions(raw, {
    avoidStems: ['Which sage dictated the Mahabharata to Lord Ganesha?'],
    rng
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].options[result[0].correct], 'Ghod River');
  assert.equal(result[0].explanation, 'Ranjangaon Mahaganapati lies near the Ghod river basin.');
});

test('sanitizeGroundingSources permits only http/https URLs and deduplicates', () => {
  const chunks = [
    { web: { uri: 'https://en.wikipedia.org/wiki/Ganesha', title: 'Ganesha - Wikipedia' } },
    { web: { uri: 'https://en.wikipedia.org/wiki/Ganesha', title: 'Duplicate' } },
    { web: { uri: 'javascript:alert(1)', title: 'Malicious' } },
    { web: { uri: 'data:text/html,bad', title: 'Bad Data URI' } }
  ];
  const sources = logic.sanitizeGroundingSources(chunks);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].uri, 'https://en.wikipedia.org/wiki/Ganesha');
});

test('scoring and server timer calculations clamp bounds accurately', () => {
  assert.equal(logic.calculateQuestionScore(true, 20), 200);
  assert.equal(logic.calculateQuestionScore(true, 0), 100);
  assert.equal(logic.calculateQuestionScore(true, 99), 200);
  assert.equal(logic.calculateQuestionScore(false, 20), 0);

  assert.equal(logic.calculateServerTimeLeft(1000, 1000, 20), 20);
  assert.equal(logic.calculateServerTimeLeft(1000, 6000, 20), 15);
  assert.equal(logic.calculateServerTimeLeft(1000, 50000, 20), 0);
});

test('getParticipantProgress clamps completed progress at 30/30 and 100%', () => {
  const completed = logic.getParticipantProgress({ answeredCount: 30, totalQuestions: 30, status: 'completed' });
  assert.equal(completed.label, '30/30');
  assert.equal(completed.percent, 100);
  assert.equal(completed.currentQuestion, 30);

  const playingFirst = logic.getParticipantProgress({ answeredCount: 0, totalQuestions: 30, status: 'playing' });
  assert.equal(playingFirst.label, '0/30');
  assert.equal(playingFirst.percent, 0);
  assert.equal(playingFirst.activeQuestionLabel, 'Q 1/30');
});

test('prepareLeaderboard sorts, tracks waiting lobby participants, flags inactive/disconnected sessions, filters, and enforces resetTs', () => {
  const now = 120000;
  const map = {
    a: { id: 'a', name: "O'Brien", score: 400, correctCount: 2, answeredCount: 2, totalQuestions: 30, accuracy: 100, timeTaken: 10, status: 'playing', connected: true, startedAt: 115000, lastUpdated: 119000 },
    b: { id: 'b', name: 'Priya', score: 400, correctCount: 2, answeredCount: 30, totalQuestions: 30, accuracy: 100, timeTaken: 8, status: 'completed', startedAt: 111000, lastUpdated: 118000 },
    c: { id: 'c', name: 'Stale Player', score: 900, correctCount: 5, answeredCount: 5, totalQuestions: 30, accuracy: 100, timeTaken: 5, status: 'playing', startedAt: 80000, lastUpdated: 82000 },
    d: { id: 'd', name: 'Inactive Devotee', score: 0, correctCount: 0, answeredCount: 1, totalQuestions: 30, accuracy: 0, timeTaken: 25, status: 'playing', startedAt: 86000, lastUpdated: 90000 },
    e: { id: 'e', name: 'Lobby Devotee', score: 0, correctCount: 0, answeredCount: 0, totalQuestions: 30, accuracy: 0, timeTaken: 0, status: 'waiting', startedAt: 86000, lastUpdated: 86000 },
    f: { id: 'f', name: 'Disconnected Devotee', score: 150, correctCount: 1, answeredCount: 1, totalQuestions: 30, accuracy: 100, timeTaken: 12, status: 'playing', connected: false, startedAt: 115000, lastUpdated: 119500 }
  };

  const board = logic.prepareLeaderboard(map, { now, resetTs: 85000, filter: 'all', searchQuery: '' });
  assert.equal(board.all.length, 5); // Stale Player startedAt <= resetTs is excluded
  assert.equal(board.all[0].name, 'Priya'); // Faster time wins tiebreak
  assert.equal(board.all[0].rank, 1);
  assert.equal(board.all[1].name, "O'Brien");
  assert.equal(board.all[1].rank, 2);
  assert.equal(board.all[2].name, 'Disconnected Devotee');
  assert.equal(board.all[2].status, 'inactive'); // Disconnected immediately flagged inactive
  assert.equal(board.all[3].name, 'Inactive Devotee');
  assert.equal(board.all[3].status, 'inactive'); // Timed out > 20s flagged inactive, still sorted ABOVE waiting!
  assert.equal(board.all[4].name, 'Lobby Devotee');
  assert.equal(board.all[4].status, 'waiting'); // Waiting participant sorts last & never marked inactive
  assert.equal(board.all[4].rank, null);

  // Buckets add up cleanly: All = Waiting + Active (playing+inactive) + Completed
  assert.equal(board.waiting.length, 1);
  assert.equal(board.active.length, 3);
  assert.equal(board.completed.length, 1);
  assert.equal(board.waiting.length + board.active.length + board.completed.length, board.all.length);
  assert.equal(board.top3.some((p) => p.status === 'waiting'), false);

  const waitingOnly = logic.prepareLeaderboard(map, { now, resetTs: 85000, filter: 'waiting', searchQuery: '' });
  assert.equal(waitingOnly.filtered.length, 1);
  assert.equal(waitingOnly.filtered[0].id, 'e');

  const activeOnly = logic.prepareLeaderboard(map, { now, resetTs: 85000, filter: 'active', searchQuery: '' });
  assert.equal(activeOnly.filtered.length, 3);

  const searched = logic.prepareLeaderboard(map, { now, resetTs: 85000, filter: 'all', searchQuery: "o'brien" });
  assert.equal(searched.filtered.length, 1);
  assert.equal(searched.filtered[0].id, 'a');
});

test('escapeHtml neutralizes HTML and quote characters', () => {
  assert.equal(
    logic.escapeHtml(`<script>alert("O'Brien & Co")</script>`),
    '&lt;script&gt;alert(&quot;O&#039;Brien &amp; Co&quot;)&lt;/script&gt;'
  );
});

test('prepareLeaderboard computes liveScoreStats across ranked players only', () => {
  const now = 200000;
  const map = {
    w1: { id: 'w1', name: 'Waiting Devotee', score: 0, correctCount: 0, answeredCount: 0, timeTaken: 0, status: 'waiting', startedAt: 199000, lastUpdated: 199500 },
    p1: { id: 'p1', name: 'Aarav', score: 320, correctCount: 2, answeredCount: 2, timeTaken: 10, status: 'playing', connected: true, startedAt: 190000, lastUpdated: 199000 },
    p2: { id: 'p2', name: 'Meera', score: 160, correctCount: 1, answeredCount: 2, timeTaken: 14, status: 'completed', startedAt: 190000, lastUpdated: 198000 }
  };

  const board = logic.prepareLeaderboard(map, { now, resetTs: 0, filter: 'all', searchQuery: '' });
  assert.equal(board.liveScoreStats.rankedCount, 2);
  assert.equal(board.liveScoreStats.topScore, 320);
  assert.equal(board.liveScoreStats.leaderName, 'Aarav');
  assert.equal(board.liveScoreStats.averageScore, 240);
  assert.equal(board.liveScoreStats.totalScore, 480);
  assert.equal(board.liveScoreStats.totalCorrect, 3);
  assert.equal(board.liveScoreStats.totalAnswered, 4);
  assert.equal(board.liveScoreStats.averageAccuracy, 75);
});

