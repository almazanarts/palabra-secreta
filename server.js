'use strict';
/*
 * Palabra Secreta — servidor del prototipo multijugador.
 * Node.js sin dependencias externas (solo módulos nativos).
 * Salas en memoria, estado por polling. Puerto: process.env.PORT || 3000.
 *
 * Variable opcional de prueba: FORCE_WORD=PAYASO hace que todas las rondas
 * usen esa palabra del banco (útil para verificar la evaluación de pistas).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PLAYERS = 12;
const MAX_CLUES = 8;
const OFF_BANK_PCT = 40;
const FIXED_THRESHOLD = 90;
const ROOM_IDLE_MS = 60 * 60 * 1000; // limpieza: salas sin actividad por 1 h

// ---------------------------------------------------------------- banco
const rawBank = JSON.parse(fs.readFileSync(path.join(__dirname, 'bank.json'), 'utf8'));

function normalize(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // quita acentos
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 99;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[a.length][b.length];
}

const BANK = {};
for (const [word, data] of Object.entries(rawBank)) {
  const normWord = normalize(word);
  BANK[word] = {
    word,
    normWord,
    components: normWord.split(' ').filter((t) => t.length > 0),
    asociaciones: data.asociaciones.map((a) => ({
      pista: a.pista,
      pct: a.pct,
      norm: normalize(a.pista),
      normNoSpaces: normalize(a.pista).replace(/ /g, ''),
    })),
    bloqueadasNorm: data.bloqueadas.map((b) => normalize(b)),
    maxPct: Math.max(...data.asociaciones.map((a) => a.pct)),
  };
}
const WORDS = Object.keys(BANK);
const WORDS_WITHOUT_90 = WORDS.filter((w) => BANK[w].maxPct < 90).length;

// ------------------------------------------------------------- evaluación
function evaluateClue(entry, rawClue) {
  const norm = normalize(rawClue);
  if (!norm) return { ok: false, motivo: 'La pista está vacía.' };

  const tokens = norm.split(' ');

  // Bloqueos: la palabra misma, sus componentes y la lista de bloqueadas.
  if (norm === entry.normWord) {
    return { ok: false, motivo: 'Esa es la palabra secreta: está bloqueada.' };
  }
  if (entry.components.length > 1) {
    if (norm.includes(entry.normWord)) {
      return { ok: false, motivo: 'La pista contiene la palabra secreta.' };
    }
    const comp = entry.components.find((c) => tokens.includes(c));
    if (comp) {
      return {
        ok: false,
        motivo: `La pista contiene «${comp}», un componente de la palabra secreta.`,
      };
    }
  } else if (tokens.includes(entry.normWord)) {
    return { ok: false, motivo: 'La pista contiene la palabra secreta.' };
  }
  if (entry.bloqueadasNorm.includes(norm)) {
    return {
      ok: false,
      motivo: 'Esa pista está bloqueada para esta palabra (traducción o forma no permitida).',
    };
  }

  // Coincidencia exacta (con o sin espacios/guiones).
  const noSpaces = norm.replace(/ /g, '');
  for (const a of entry.asociaciones) {
    if (a.norm === norm || a.normNoSpaces === noSpaces) {
      return { ok: true, pct: a.pct, offBank: false, matched: a.pista };
    }
  }
  // Tolerancia a errores de dedo: distancia de edición <= 1 (pistas de 4+ letras).
  if (norm.length >= 4) {
    let best = null;
    for (const a of entry.asociaciones) {
      if (levenshtein(norm, a.norm) <= 1 && (!best || a.pct > best.pct)) best = a;
    }
    if (best) return { ok: true, pct: best.pct, offBank: false, matched: best.pista, fuzzy: true };
  }
  // Fuera del banco.
  return { ok: true, pct: OFF_BANK_PCT, offBank: true };
}

// ---------------------------------------------------------------- salas
const rooms = new Map();
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () =>
      CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
    ).join('');
  } while (rooms.has(code));
  return code;
}

function newRoom(hostName) {
  const code = newCode();
  const host = {
    id: crypto.randomUUID(),
    token: crypto.randomBytes(16).toString('hex'),
    name: hostName,
    score: 0,
  };
  const room = {
    code,
    players: [host],
    hostId: host.id,
    thresholdMode: 'techo', // 'techo' | 'fijo90'
    phase: 'lobby', // 'lobby' | 'clues' | 'guessing' | 'revealed'
    round: 0,
    giverIndex: 0,
    giverId: null,
    word: null,
    clues: [], // {text, pct, offBank, byId, norm}
    guesses: {}, // playerId -> [{text, correct}]
    winnerId: null,
    endReason: null, // 'acierto' | 'sin_apertura' | 'sin_acierto'
    lastWord: null,
    lastActivity: Date.now(),
  };
  rooms.set(code, room);
  return { room, player: host };
}

function findPlayer(room, playerId, token) {
  const p = room.players.find((pl) => pl.id === playerId);
  if (!p || p.token !== token) return null;
  return p;
}

function currentThreshold(room) {
  if (!room.word) return null;
  return room.thresholdMode === 'fijo90' ? FIXED_THRESHOLD : BANK[room.word].maxPct;
}

function pickWord(room) {
  const forced = process.env.FORCE_WORD;
  if (forced && BANK[forced]) return forced;
  let w;
  do {
    w = WORDS[crypto.randomInt(WORDS.length)];
  } while (WORDS.length > 1 && w === room.lastWord);
  return w;
}

function startRound(room) {
  room.round += 1;
  const giver = room.players[room.giverIndex % room.players.length];
  room.giverIndex += 1;
  room.giverId = giver.id;
  room.word = pickWord(room);
  room.lastWord = room.word;
  room.clues = [];
  room.guesses = {};
  room.winnerId = null;
  room.endReason = null;
  room.phase = 'clues';
}

function publicState(room, viewer) {
  const isGiver = viewer && viewer.id === room.giverId;
  const revealed = room.phase === 'revealed';
  const giver = room.players.find((p) => p.id === room.giverId) || null;
  const winner = room.players.find((p) => p.id === room.winnerId) || null;
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    thresholdMode: room.thresholdMode,
    umbral: room.word ? currentThreshold(room) : null,
    wordsWithout90: WORDS_WITHOUT_90,
    totalWords: WORDS.length,
    maxClues: MAX_CLUES,
    cluesUsed: room.clues.length,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      isHost: p.id === room.hostId,
      isGiver: p.id === room.giverId,
    })),
    giverName: giver ? giver.name : null,
    youAreGiver: !!isGiver,
    youAreHost: !!viewer && viewer.id === room.hostId,
    // La palabra secreta SOLO la recibe el dador durante la ronda;
    // al revelarse la ronda, la reciben todos.
    secretWord: room.word && (revealed || isGiver) ? room.word : null,
    clues: room.clues.map((c) => ({
      text: c.text,
      pct: c.pct,
      offBank: c.offBank,
      byName: (room.players.find((p) => p.id === c.byId) || {}).name || '',
    })),
    guessingOpen: room.phase === 'guessing',
    myGuesses: viewer ? room.guesses[viewer.id] || [] : [],
    winnerName: winner ? winner.name : null,
    endReason: room.endReason,
  };
}

// ------------------------------------------------------------------ http
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, parts) {
  // POST /api/rooms  {name}
  if (req.method === 'POST' && parts.length === 2) {
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 24);
    if (!name) return sendJson(res, 400, { error: 'Escribe tu nombre.' });
    const { room, player } = newRoom(name);
    return sendJson(res, 201, {
      code: room.code,
      playerId: player.id,
      token: player.token,
      state: publicState(room, player),
    });
  }

  const code = (parts[2] || '').toUpperCase();
  const room = rooms.get(code);
  if (!room) return sendJson(res, 404, { error: 'Esa sala no existe.' });
  room.lastActivity = Date.now();
  const action = parts[3];

  // POST /api/rooms/:code/join {name}  (recupera el asiento si el nombre ya existe)
  if (req.method === 'POST' && action === 'join') {
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 24);
    if (!name) return sendJson(res, 400, { error: 'Escribe tu nombre.' });
    const existing = room.players.find(
      (p) => normalize(p.name) === normalize(name)
    );
    if (existing) {
      return sendJson(res, 200, {
        code,
        playerId: existing.id,
        token: existing.token,
        recovered: true,
        state: publicState(room, existing),
      });
    }
    if (room.players.length >= MAX_PLAYERS) {
      return sendJson(res, 403, { error: 'La sala está llena (máximo 12 jugadores).' });
    }
    const player = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name,
      score: 0,
    };
    room.players.push(player);
    return sendJson(res, 201, {
      code,
      playerId: player.id,
      token: player.token,
      recovered: false,
      state: publicState(room, player),
    });
  }

  // GET /api/rooms/:code?playerId=&token=
  if (req.method === 'GET' && parts.length === 3) {
    const url = new URL(req.url, 'http://localhost');
    const player = findPlayer(room, url.searchParams.get('playerId'), url.searchParams.get('token'));
    if (!player) return sendJson(res, 401, { error: 'Sesión no válida para esta sala.' });
    return sendJson(res, 200, { state: publicState(room, player) });
  }

  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
  const body = await readBody(req);
  const player = findPlayer(room, body.playerId, body.token);
  if (!player) return sendJson(res, 401, { error: 'Sesión no válida para esta sala.' });

  // POST .../mode {mode} — solo anfitrión, en el lobby
  if (action === 'mode') {
    if (player.id !== room.hostId) return sendJson(res, 403, { error: 'Solo el anfitrión cambia el modo de umbral.' });
    if (room.phase !== 'lobby' && room.phase !== 'revealed') {
      return sendJson(res, 409, { error: 'El modo se cambia entre rondas.' });
    }
    if (body.mode !== 'techo' && body.mode !== 'fijo90') {
      return sendJson(res, 400, { error: 'Modo inválido.' });
    }
    room.thresholdMode = body.mode;
    return sendJson(res, 200, { state: publicState(room, player) });
  }

  // POST .../start — anfitrión: inicia la primera ronda o la siguiente
  if (action === 'start') {
    if (player.id !== room.hostId) return sendJson(res, 403, { error: 'Solo el anfitrión inicia las rondas.' });
    if (room.phase !== 'lobby' && room.phase !== 'revealed') {
      return sendJson(res, 409, { error: 'Ya hay una ronda en curso.' });
    }
    if (room.players.length < 2) {
      return sendJson(res, 409, { error: 'Se necesitan al menos 2 jugadores.' });
    }
    startRound(room);
    return sendJson(res, 200, { state: publicState(room, player) });
  }

  // POST .../clue {clue} — solo el dador, fase de pistas
  if (action === 'clue') {
    if (room.phase !== 'clues') return sendJson(res, 409, { error: 'No es la fase de pistas.' });
    if (player.id !== room.giverId) return sendJson(res, 403, { error: 'Solo quien da las pistas puede enviar pistas.' });
    const entry = BANK[room.word];
    const norm = normalize(body.clue);
    if (room.clues.some((c) => c.norm === norm)) {
      return sendJson(res, 200, {
        ok: false,
        motivo: 'Esa pista ya se dio en esta ronda.',
        state: publicState(room, player),
      });
    }
    const result = evaluateClue(entry, body.clue);
    if (!result.ok) {
      return sendJson(res, 200, { ok: false, motivo: result.motivo, state: publicState(room, player) });
    }
    room.clues.push({
      text: String(body.clue).trim(),
      pct: result.pct,
      offBank: result.offBank,
      byId: player.id,
      norm,
    });
    let opened = false;
    if (result.pct >= currentThreshold(room)) {
      room.phase = 'guessing';
      opened = true;
    } else if (room.clues.length >= MAX_CLUES) {
      room.phase = 'revealed';
      room.endReason = 'sin_apertura';
    }
    return sendJson(res, 200, {
      ok: true,
      pct: result.pct,
      offBank: result.offBank,
      opened,
      state: publicState(room, player),
    });
  }

  // POST .../guess {guess} — los demás jugadores, con la adivinanza abierta
  if (action === 'guess') {
    if (room.phase !== 'guessing') return sendJson(res, 409, { error: 'La adivinanza aún no está abierta.' });
    if (player.id === room.giverId) return sendJson(res, 403, { error: 'Quien da las pistas no adivina.' });
    const guessText = String(body.guess || '').trim();
    if (!guessText) return sendJson(res, 400, { error: 'Escribe tu intento.' });
    const correct = normalize(guessText) === BANK[room.word].normWord;
    (room.guesses[player.id] = room.guesses[player.id] || []).push({
      text: guessText,
      correct,
    });
    if (correct) {
      player.score += 3;
      const giver = room.players.find((p) => p.id === room.giverId);
      if (giver) giver.score += 1;
      room.winnerId = player.id;
      room.endReason = 'acierto';
      room.phase = 'revealed';
    }
    return sendJson(res, 200, { correct, state: publicState(room, player) });
  }

  // POST .../end — anfitrión: termina la ronda de adivinanza sin acierto
  if (action === 'end') {
    if (player.id !== room.hostId) return sendJson(res, 403, { error: 'Solo el anfitrión termina la ronda.' });
    if (room.phase !== 'guessing') return sendJson(res, 409, { error: 'No hay adivinanza abierta.' });
    room.phase = 'revealed';
    room.endReason = 'sin_acierto';
    return sendJson(res, 200, { state: publicState(room, player) });
  }

  return sendJson(res, 404, { error: 'Acción no encontrada.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'api' && parts[1] === 'rooms') {
      return await handleApi(req, res, parts);
    }
    // Estáticos desde public/
    let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Prohibido');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('No encontrado');
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      });
      res.end(data);
    });
  } catch (err) {
    sendJson(res, 500, { error: 'Error del servidor: ' + err.message });
  }
});

// Limpieza simple de salas inactivas
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActivity > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 5 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(
    `Palabra Secreta escuchando en http://localhost:${PORT} ` +
      `(banco: ${WORDS.length} palabras, ${WORDS_WITHOUT_90} sin pista de 90+)`
  );
});
