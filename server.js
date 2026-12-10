// SOVEREIGN CHESS - serveur d'échecs en ligne (WebSocket)
// Variables d'environnement (Render > Environment) :
//   AUTH_SECRET    : le MÊME secret que le serveur de jeu (table auth_config de Supabase)
//   SUPABASE_URL   : https://xxxx.supabase.co
//   SUPABASE_KEY   : la clé publique "anon"
//   PORT           : fourni par Render
// Sans SUPABASE_URL, le serveur tourne en mémoire (mode test, rien n'est sauvegardé).
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Chess: ChessBase } = require('chess.js');
class Chess extends ChessBase { load(f, o) { return super.load(f, Object.assign({}, o, { skipValidation: true })); } }

const PORT = parseInt(process.env.PORT || '8080', 10);
const AUTH_SECRET = process.env.AUTH_SECRET || '';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const START_MS = parseInt(process.env.CLOCK_MS || String(10 * 60 * 1000), 10); // 10 minutes
const MODES = { bullet: { ms: 60000, label: 'Bullet' }, blitz: { ms: 180000, label: 'Blitz' }, rapid: { ms: START_MS, label: 'Rapide' }, random: { ms: START_MS, label: 'Aléatoire' }, bot: { ms: 0, label: 'Ordinateur' } };
const modeOf = (m) => (typeof m === 'string' && MODES[m] ? m : 'rapid');
function randomFen() {
  const bag = ['k', 'q', 'r', 'r', 'b', 'b', 'n', 'n', 'p', 'p', 'p', 'p', 'p', 'p', 'p', 'p'];
  for (let t = 0; t < 500; t++) {
    const s = bag.slice();
    for (let i = s.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [s[i], s[j]] = [s[j], s[i]]; }
    const r1 = s.slice(0, 8), r2 = s.slice(8); // r1 = rangée 1 (blancs), r2 = rangée 2
    const row = (x, up) => x.map((p) => (up ? p.toUpperCase() : p)).join('').replace(/1+/g, (m) => m.length);
    const wh = (r) => r.map((p) => p.toUpperCase()).join('');
    const bl = (r) => r.join('');
    const mk = (turn) => `${bl(r1)}/${bl(r2)}/8/8/8/8/${wh(r2)}/${wh(r1)} ${turn} - - 0 1`;
    try {
      const a = new Chess(mk('w')), b = new Chess(mk('b'));
      if (a.inCheck() || b.inCheck() || a.moves().length === 0 || b.moves().length === 0) continue;
      return mk('w');
    } catch (e) { /* retry */ }
  }
  return undefined;
}
const ABORT_MS = parseInt(process.env.ABORT_MS || '30000', 10);                // 30 s pour jouer son 1er coup
const RECONNECT_MS = parseInt(process.env.RECONNECT_MS || '60000', 10);       // 60 s pour revenir
const CHALLENGE_MS = 60000;
const START_ELO = 1000;

// ---------------------------------------------------------------- Elo (copie du SQL, pour le mode mémoire)
function eloUpdate(w, b, result) {
  const k = (p) => (p.games < 20 ? 40 : p.elo >= 2400 ? 10 : 20);
  const ew = 1 / (1 + Math.pow(10, (b.elo - w.elo) / 400));
  const sw = result === '1-0' ? 1 : result === '0-1' ? 0 : 0.5;
  return {
    w: Math.max(100, w.elo + Math.round(k(w) * (sw - ew))),
    b: Math.max(100, b.elo + Math.round(k(b) * ((1 - sw) - (1 - ew)))),
  };
}

// ---------------------------------------------------------------- Stockage
function makeSupabaseStore() {
  async function rpc(name, args) {
    const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_KEY };
    if (SUPABASE_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SUPABASE_KEY;
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: 'POST', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`rpc ${name} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
  return {
    name: 'supabase',
    getPlayer: (pseudo) => rpc('chess_get_player', { p_secret: AUTH_SECRET, p_pseudo: pseudo }),
    recordGame: (g) => rpc('chess_record_game', {
      p_secret: AUTH_SECRET, p_white: g.white, p_black: g.black, p_result: g.result,
      p_reason: g.reason, p_pgn: g.pgn, p_moves: g.moves,
    }),
    leaderboard: (n) => rpc('chess_leaderboard', { p_limit: n }),
    history: (pseudo, n) => rpc('chess_history', { p_pseudo: pseudo, p_limit: n }),
  };
}

function makeMemoryStore() {
  const players = new Map();
  const games = [];
  const get = (pseudo) => {
    const key = pseudo.toLowerCase();
    if (!players.has(key)) players.set(key, { pseudo, elo: START_ELO, peak: START_ELO, games: 0, wins: 0, losses: 0, draws: 0 });
    return players.get(key);
  };
  return {
    name: 'memory',
    async getPlayer(pseudo) {
      const p = get(pseudo);
      const rank = [...players.values()].filter((x) => x.games > 0 && x.elo > p.elo).length + 1;
      return { ...p, rank };
    },
    async recordGame(g) {
      const w = get(g.white), b = get(g.black);
      const n = eloUpdate(w, b, g.result);
      const out = { white: { before: w.elo, after: n.w }, black: { before: b.elo, after: n.b } };
      const res = g.result;
      w.elo = n.w; b.elo = n.b; w.peak = Math.max(w.peak, w.elo); b.peak = Math.max(b.peak, b.elo);
      w.games++; b.games++;
      if (res === '1-0') { w.wins++; b.losses++; } else if (res === '0-1') { b.wins++; w.losses++; } else { w.draws++; b.draws++; }
      games.push({ id: games.length + 1, white: w.pseudo, black: b.pseudo, result: res, reason: g.reason, moves: g.moves,
        wb: out.white.before, bb: out.black.before, wa: n.w, ba: n.b, created_at: new Date().toISOString() });
      return out;
    },
    async leaderboard(n) {
      return [...players.values()].filter((p) => p.games > 0).sort((a, b) => b.elo - a.elo || b.games - a.games).slice(0, n)
        .map(({ pseudo, elo, games, wins, losses, draws }) => ({ pseudo, elo, games, wins, losses, draws }));
    },
    async history(pseudo, n) {
      const key = pseudo.toLowerCase();
      return games.filter((g) => g.white.toLowerCase() === key || g.black.toLowerCase() === key).slice(-n).reverse().map((g) => {
        const isW = g.white.toLowerCase() === key;
        const outcome = g.result === '1/2-1/2' ? 'd' : ((g.result === '1-0') === isW ? 'w' : 'l');
        return { id: g.id, opponent: isW ? g.black : g.white, color: isW ? 'w' : 'b', opp_elo: isW ? g.bb : g.wb,
          delta: isW ? g.wa - g.wb : g.ba - g.bb, elo_after: isW ? g.wa : g.ba, outcome, reason: g.reason, moves: g.moves, created_at: g.created_at };
      });
    },
  };
}

const store = SUPABASE_URL && SUPABASE_KEY ? makeSupabaseStore() : makeMemoryStore();

// ---------------------------------------------------------------- Jeton du compte (même format que acct_make_token)
function verifyToken(pseudo, token) {
  if (!AUTH_SECRET || typeof token !== 'string' || typeof pseudo !== 'string') return false;
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token);
  if (!m) return false;
  if (parseInt(m[1], 10) < Math.floor(Date.now() / 1000)) return false;
  const want = crypto.createHmac('sha256', AUTH_SECRET).update(`${pseudo}|${m[1]}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}

// ---------------------------------------------------------------- État
const users = new Map();      // clé pseudo minuscule -> { key, pseudo, ws, elo, game, queuedAt, rate }
const games = new Map();      // id -> game
const challenges = new Map(); // "from>to" -> { from, to, expires }
let nextGameId = 1;

const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const sendUser = (u, obj) => { if (u) send(u.ws, obj); };

function hasMatingMaterial(chess, color) {
  let minors = 0;
  for (const row of chess.board()) for (const sq of row) {
    if (!sq || sq.color !== color) continue;
    if (sq.type === 'p' || sq.type === 'r' || sq.type === 'q') return true;
    if (sq.type === 'n' || sq.type === 'b') minors++;
  }
  return minors >= 2;
}

function clocksNow(g) {
  if (g.bot) return { w: 0, b: 0 };
  const c = { w: g.clocks.w, b: g.clocks.b };
  if (g.status === 'playing' && g.plies >= 2) c[g.chess.turn()] = Math.max(0, c[g.chess.turn()] - (Date.now() - g.lastTick));
  return c;
}

function gameState(g, color) {
  return {
    t: 'game', id: g.id, color, mode: g.mode, bot: !!g.bot, bmode: g.bmode, startFen: g.startFen, startMs: MODES[g.mode].ms, fen: g.chess.fen(),
    white: { pseudo: g.white.pseudo, elo: g.white.elo }, black: { pseudo: g.black.pseudo, elo: g.black.elo },
    moves: g.sans, clocks: clocksNow(g), turn: g.chess.turn(), plies: g.plies,
    last: g.lastMove, bets: betsPub(g), chat: g.chatP.slice(-50), drawOffer: g.drawOffer, abortMs: g.plies < 2 ? Math.max(0, g.abortAt - Date.now()) : 0,
  };
}

function startGame(a, b, mode = 'rapid') {
  const [w, bl] = Math.random() < 0.5 ? [a, b] : [b, a];
  const g = {
    id: nextGameId++, status: 'playing', startFen: mode === 'random' ? randomFen() : undefined, chess: null,
    white: { key: w.key, pseudo: w.pseudo, elo: w.elo }, black: { key: bl.key, pseudo: bl.pseudo, elo: bl.elo },
    mode, clocks: { w: MODES[mode].ms, b: MODES[mode].ms }, lastTick: Date.now(), plies: 0, sans: [], lastMove: null,
    drawOffer: null, specs: new Set(), chatP: [], chatS: [], abortAt: Date.now() + ABORT_MS, disc: { w: 0, b: 0 }, started: new Date(),
  };
  g.chess = g.startFen ? new Chess(g.startFen) : new Chess();
  games.set(g.id, g);
  for (const u of [w, bl]) { leaveWatch(u); u.game = g.id; u.queuedAt = 0; }
  for (const k of [...challenges.keys()]) { const c = challenges.get(k); if (c.from === a.key || c.to === a.key || c.from === b.key || c.to === b.key) challenges.delete(k); }
  sendUser(w, gameState(g, 'w'));
  sendUser(bl, gameState(g, 'b'));
  return g;
}

function specUsers(g) { return [...g.specs].map((k) => users.get(k)).filter(Boolean); }
// ---- Jetons virtuels et paris des spectateurs (ouverts pendant les 4 premiers coups ; en mémoire : repart à zéro si le serveur redémarre)
const tokens = new Map(); // clé du joueur -> jetons
const TOK_START = 100, TOK_MIN = 20;
const tokOf = (k) => (tokens.has(k) ? tokens.get(k) : TOK_START);
const VOTE_BONUS = 10, VOTE_MS = 10000; // +10 jetons si le vote est juste ; 10 s pour voter après avoir commencé à regarder
function betsPub(g) { // votes (gratuits ou accompagnés d'un pari) : visibles par les joueurs et les spectateurs
  const o = { w: { n: 0, amt: 0 }, b: { n: 0, amt: 0 } };
  if (g.votes) for (const s of g.votes.values()) o[s].n++;
  if (g.bets) for (const b of g.bets.values()) o[b.side].amt += b.amt;
  return o;
}
function betsPush(g) {
  const msg = { t: 'bets', id: g.id, ...betsPub(g) };
  for (const k of new Set([g.white.key, g.black.key])) sendUser(users.get(k), msg);
  for (const sp of specUsers(g)) sendUser(sp, msg);
}
function betPayout(g, result) { // vote juste : +10 jetons ; pari juste : on récupère sa mise + autant ; nulle / partie annulée : paris remboursés, pas de bonus
  const win = result === '1-0' ? 'w' : result === '0-1' ? 'b' : null;
  const keys = new Set([...(g.votes ? g.votes.keys() : []), ...(g.bets ? g.bets.keys() : [])]);
  for (const k of keys) {
    const b = g.bets && g.bets.get(k); const side = (g.votes && g.votes.get(k)) || (b && b.side);
    let back = 0, bonus = 0; const refund = !win;
    if (refund) back = b ? b.amt : 0;
    else { if (side === win) bonus = VOTE_BONUS; if (b && b.side === win) back = b.amt * 2; }
    tokens.set(k, tokOf(k) + back + bonus);
    sendUser(users.get(k), { t: 'bet_result', id: g.id, bet: b ? b.amt : 0, back, bonus, refund, right: !!win && side === win, tokens: tokOf(k) });
  }
}
function pushSpecCount(g) { const n = g.specs.size; for (const u of specUsers(g)) sendUser(u, { t: 'spec_count', id: g.id, n }); }
function leaveWatch(u) { if (!u || !u.watch) return; const wg = games.get(u.watch); u.watch = 0; if (wg) { wg.specs.delete(u.key); pushSpecCount(wg); } }
function cleanChat(t) { return typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : ''; }
function addChat(list, msg) { list.push(msg); if (list.length > 100) list.shift(); }
const colorOf = (g, u) => (g.white.key === u.key ? 'w' : g.black.key === u.key ? 'b' : null);

// ---------------------------------------------------------------- Tournois (en mémoire, parties non classées)
const tournaments = new Map(); // id -> tournoi
let nextTourId = 1;
const TOUR_NEXT_MS = 8000; // pause entre deux rondes
let champion = ''; // pseudo du dernier vainqueur de tournoi (en mémoire : repart à zéro si le serveur redémarre)
const REACTS = ['👍', '👏', '😮', '😂', '🔥', '😢', '❤️', '🤯', '🎉', '♟️']; // réactions autorisées des spectateurs
function tourPublic(t) {
  return {
    id: t.id, name: t.name, mode: t.mode, modeLabel: MODES[t.mode].label, host: t.hostName, hostKey: t.host, status: t.status, fmt: t.fmt, round: t.round, rounds: t.rounds, n: t.players.size, winner: t.winner || '',
    players: [...t.players.values()].map((p) => ({ pseudo: p.pseudo, elo: p.elo, pts: p.pts, st: p.st || '' })).sort((a, b) => (t.fmt === 'rondes' ? 0 : ('WL'.includes(a.st) ? 0 : 1) - ('WL'.includes(b.st) ? 0 : 1)) || b.pts - a.pts || b.elo - a.elo),
    phases: (t.phases || []).map((ph) => ({ n: ph.n, matches: ph.matches.map((m) => ({ br: m.br, a: m.a, b: m.b, res: m.result, win: m.win || '', bye: !!m.bye, f: m.f || 0, draws: m.draws || 0 })) })),
    pairings: t.pairings.map((p) => ({ w: p.w, b: p.b, result: p.result, bye: !!p.bye })),
    nextIn: t.nextAt ? Math.max(0, t.nextAt - Date.now()) : 0,
  };
}
const tourRows = () => [...tournaments.values()].filter((t) => t.status === 'open' || t.status === 'running').map((t) => ({ id: t.id, name: t.name, mode: t.mode, modeLabel: MODES[t.mode].label, fmt: t.fmt, host: t.hostName, status: t.status, n: t.players.size }));
function tourPush(t) { const s = { t: 'tour_state', tour: tourPublic(t) }; for (const k of t.players.keys()) sendUser(users.get(k), s); }
function tourOf(key) { // tournoi en cours (ou terminé depuis moins de 10 min) auquel ce joueur participe
  let best = null;
  for (const t of tournaments.values()) {
    if (!t.players.has(key)) continue;
    if (t.status === 'done' && Date.now() - t.doneAt > 600000) continue;
    if (!best || t.id > best.id) best = t;
  }
  return best;
}
const tourBusy = (key) => { const t = tourOf(key); return !!(t && t.status !== 'done'); };
function tourFinish(t) {
  t.status = 'done'; t.doneAt = Date.now(); t.nextAt = 0; tourPush(t);
  const top = t.fmt === 'rondes' ? [...t.players.values()].sort((a, b) => b.pts - a.pts || b.elo - a.elo)[0] : (t.winner ? { pseudo: t.winner, pts: 1 } : null);
  if (top && top.pts > 0) { champion = top.pseudo; for (const u of users.values()) sendUser(u, { t: 'champ', champ: champion }); } // la couronne passe au nouveau vainqueur
}
function tourRound(t) {
  const present = [...t.players.values()].filter((p) => { const u = users.get(p.key); return u && u.ws && u.ws.readyState === 1 && !u.game; });
  if (present.length < 2) { tourFinish(t); return; }
  t.round++; t.pairings = []; t.nextAt = 0;
  const arr = present.map((p) => ({ p, r: Math.random() })).sort((x, y) => y.p.pts - x.p.pts || x.r - y.r).map((x) => x.p);
  if (arr.length % 2) { // nombre impair : le moins bien classé qui n'a pas encore eu de repos passe son tour (1 point)
    let i = arr.length - 1; while (i > 0 && arr[i].bye) i--;
    const [b] = arr.splice(i, 1); b.bye = true; b.pts += 1; t.pairings.push({ w: b.pseudo, b: null, bye: true, result: '1-0' });
  }
  while (arr.length) {
    const a = arr.shift(); let j = arr.findIndex((q) => !a.opps.has(q.key)); if (j < 0) j = 0;
    const [b] = arr.splice(j, 1); a.opps.add(b.key); b.opps.add(a.key);
    const g = startGame(users.get(a.key), users.get(b.key), t.mode); g.tid = t.id;
    t.pairings.push({ w: g.white.pseudo, b: g.black.pseudo, result: null, gid: g.id });
  }
  if (t.pairings.every((p) => p.result)) { tourFinish(t); return; }
  tourPush(t);
}
// ---- Élimination directe / double élimination (« deuxième chance »)
const tourHere = (k) => { const u = users.get(k); return !!(u && u.ws && u.ws.readyState === 1 && !u.game); };
function elimStartMatch(t, m) { // lance (ou relance) la partie d'un match
  const g = startGame(users.get(m.ak), users.get(m.bk), t.mode); g.tid = t.id; m.gid = g.id;
}
function elimWin(t, m, winKey) { // un match est décidé
  const loseKey = winKey === m.ak ? m.bk : m.ak; const W = t.players.get(winKey), Lo = t.players.get(loseKey);
  m.win = W.pseudo; m.result = m.result || (winKey === m.ak ? 'win-a' : 'win-b');
  if (m.br === 'F') {
    if (m.f === 2 || m.ak === winKey) { t.winner = W.pseudo; W.st = 'champ'; Lo.st = 'out'; }
    else t.reset = true; // le joueur « repêché » gagne la 1re finale : finale à rejouer
  } else if (m.br === 'W') Lo.st = t.fmt === 'double' ? 'L' : 'out';
  else Lo.st = 'out';
}
function elimPair(t, ph, keys, br) {
  const arr = keys.map((k) => ({ k, r: Math.random() })).sort((x, y) => x.r - y.r).map((x) => t.players.get(x.k));
  if (arr.length % 2) { // nombre impair : un joueur attend (repos), de préférence quelqu'un qui n'en a pas eu
    let i = arr.findIndex((p) => !p.restOnce); if (i < 0) i = 0;
    const [b] = arr.splice(i, 1); b.restOnce = true; ph.matches.push({ br, a: b.pseudo, b: null, ak: b.key, bye: true, result: 'repos', win: b.pseudo });
  }
  while (arr.length) {
    const a = arr.shift(), b = arr.shift();
    const m = { br, a: a.pseudo, b: b.pseudo, ak: a.key, bk: b.key, result: null, win: '', draws: 0 };
    ph.matches.push(m);
    const ha = tourHere(a.key), hb = tourHere(b.key);
    if (ha && hb) elimStartMatch(t, m);
    else { m.result = 'forfait'; elimWin(t, m, ha ? a.key : hb ? b.key : (Math.random() < 0.5 ? a.key : b.key)); }
  }
}
function elimPhase(t) {
  if (t.status !== 'running') return;
  const st = (c) => [...t.players.values()].filter((p) => p.st === c).map((p) => p.key);
  const wk = st('W'), lk = st('L');
  if (wk.length + lk.length === 0) { t.winner = ''; tourFinish(t); return; }
  if (wk.length === 1 && lk.length === 0) { const p = t.players.get(wk[0]); t.winner = p.pseudo; p.st = 'champ'; tourFinish(t); return; }
  t.round++; t.nextAt = 0; t.pairings = [];
  const ph = { n: t.round, matches: [] }; t.phases.push(ph);
  if (t.fmt === 'double' && wk.length === 1 && lk.length === 1) { // finale : le gagnant du tableau principal contre le meilleur « repêché »
    const a = t.players.get(wk[0]), b = t.players.get(lk[0]);
    const m = { br: 'F', f: t.reset ? 2 : 1, a: a.pseudo, b: b.pseudo, ak: a.key, bk: b.key, result: null, win: '', draws: 0 };
    ph.matches.push(m);
    const ha = tourHere(a.key), hb = tourHere(b.key);
    if (ha && hb) elimStartMatch(t, m); else { m.result = 'forfait'; elimWin(t, m, ha ? a.key : hb ? b.key : a.key); }
  } else {
    if (wk.length >= 2) elimPair(t, ph, wk, 'W');
    if (lk.length >= 2) elimPair(t, ph, lk, 'L');
  }
  elimCheck(t);
}
function elimCheck(t) { // fin de phase ? on enchaîne ; fin du tournoi ? on couronne
  const ph = t.phases[t.phases.length - 1];
  if (ph && ph.matches.every((m) => m.win)) {
    if (t.winner) { tourFinish(t); return; }
    t.nextAt = Date.now() + TOUR_NEXT_MS; setTimeout(() => { if (t.status === 'running') elimPhase(t); }, TOUR_NEXT_MS);
  }
  tourPush(t);
}
function elimEnded(t, g, result) {
  const ph = t.phases[t.phases.length - 1]; const m = ph && ph.matches.find((x) => x.gid === g.id); if (!m || m.win) return;
  if (result === '1-0' || result === '0-1') { m.result = result; elimWin(t, m, result === '1-0' ? g.white.key : g.black.key); elimCheck(t); return; }
  m.draws = (m.draws || 0) + 1; // égalité : on rejoue (après 3 nulles, tirage au sort)
  if (m.draws >= 3) { m.result = 'tirage'; elimWin(t, m, Math.random() < 0.5 ? m.ak : m.bk); elimCheck(t); return; }
  m.result = null; tourPush(t);
  setTimeout(() => { if (t.status !== 'running' || m.win) return; if (tourHere(m.ak) && tourHere(m.bk)) { elimStartMatch(t, m); tourPush(t); } else { elimWin(t, m, tourHere(m.ak) ? m.ak : tourHere(m.bk) ? m.bk : m.ak); elimCheck(t); } }, 4000);
}
function tourGameEnded(g, result) {
  const t0 = tournaments.get(g.tid); if (t0 && t0.status === 'running' && t0.fmt !== 'rondes') return elimEnded(t0, g, result);
  const t = t0; if (!t || t.status !== 'running') return;
  const pr = t.pairings.find((p) => p.gid === g.id); if (!pr || pr.result) return;
  pr.result = result === '*' ? '0-0' : result;
  const pts = result === '1-0' ? [1, 0] : result === '0-1' ? [0, 1] : result === '1/2-1/2' ? [0.5, 0.5] : [0, 0];
  const W = t.players.get(g.white.key), B = t.players.get(g.black.key);
  if (W) W.pts += pts[0];
  if (B) B.pts += pts[1];
  if (t.pairings.every((p) => p.result)) {
    if (t.round >= t.rounds) tourFinish(t);
    else { t.nextAt = Date.now() + TOUR_NEXT_MS; setTimeout(() => { if (t.status === 'running') tourRound(t); }, TOUR_NEXT_MS); }
  }
  tourPush(t);
}
setInterval(() => { // ménage
  const now = Date.now();
  for (const [id, t] of tournaments) {
    if ((t.status === 'open' && now - t.created > 2 * 3600000) || (t.status === 'running' && now - t.created > 5 * 3600000) || (t.status === 'done' && now - t.doneAt > 1800000)) tournaments.delete(id);
  }
}, 60000);

async function endGame(g, result, reason) {
  if (g.status !== 'playing') return;
  g.status = 'over';
  games.delete(g.id);
  const users2 = [users.get(g.white.key), users.get(g.black.key)];
  for (const u of users2) if (u) { u.game = 0; if (u.ws.readyState !== 1) users.delete(u.key); }
  const base = { t: 'over', id: g.id, result, reason, fen: g.chess.fen(), moves: g.sans };
  betPayout(g, result);
  if (g.tid) tourGameEnded(g, result);
  for (const s of specUsers(g)) { s.watch = 0; sendUser(s, { ...base, t: 'spec_over' }); }
  g.specs.clear();
  if (g.tid && result !== '*') { // partie de tournoi : non classée (pas d'Elo)
    for (const u of users2) sendUser(u, { ...base, saved: false, elo: u ? u.elo : 0, delta: 0 });
    return;
  }
  // Abandon avant que chacun ait joué : partie annulée, pas d'Elo
  if (result === '*') {
    for (const u of users2) sendUser(u, { ...base, aborted: true });
    return;
  }
  let rec = null;
  for (let i = 0; i < 3 && !rec; i++) {
    try {
      const gm = g.startFen ? new Chess(g.startFen) : new Chess();
      if (g.startFen) { gm.setHeader('SetUp', '1'); gm.setHeader('FEN', g.startFen); gm.setHeader('Variant', 'Aleatoire'); }
      for (const s of g.sans) gm.move(s);
      gm.setHeader('White', g.white.pseudo); gm.setHeader('Black', g.black.pseudo);
      gm.setHeader('Result', result); gm.setHeader('Date', g.started.toISOString().slice(0, 10).replace(/-/g, '.'));
      gm.setHeader('TimeControl', MODES[g.mode].ms / 1000 + '+0');
      rec = await store.recordGame({ white: g.white.pseudo, black: g.black.pseudo, result, reason, pgn: gm.pgn(), moves: Math.ceil(g.plies / 2) });
    } catch (e) {
      console.error('recordGame échec', i + 1, e.message);
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  for (const [u, side] of [[users2[0], 'white'], [users2[1], 'black']]) {
    if (!u) continue;
    const info = rec ? rec[side] : null;
    if (info) u.elo = info.after;
    sendUser(u, { ...base, saved: !!rec, elo: info ? info.after : u.elo, delta: info ? info.after - info.before : 0 });
  }
  leaderboardCache.at = 0;
}

function finishBot(g, result, reason) {
  if (g.status !== 'playing') return;
  g.status = 'over'; games.delete(g.id);
  const ow = users.get(g.owner); if (ow && ow.botGame === g.id) { ow.botGame = 0; if (!ow.game && (!ow.ws || ow.ws.readyState !== 1)) users.delete(ow.key); }
  const base = { t: 'spec_over', id: g.id, result, reason, fen: g.chess.fen(), moves: g.sans };
  for (const s of specUsers(g)) { s.watch = 0; sendUser(s, base); }
  g.specs.clear();
}
function botResync(g) { for (const s of specUsers(g)) sendUser(s, { ...gameState(g, null), t: 'spec_start', chatS: g.chatS.slice(-50), specs: g.specs.size }); }
function botCheckEnd(g) {
  const c = g.chess;
  if (c.isCheckmate()) finishBot(g, c.turn() === 'w' ? '0-1' : '1-0', 'mat');
  else if (c.isStalemate()) finishBot(g, '1/2-1/2', 'pat');
  else if (c.isThreefoldRepetition()) finishBot(g, '1/2-1/2', 'répétition');
  else if (c.isInsufficientMaterial()) finishBot(g, '1/2-1/2', 'matériel insuffisant');
  else if (c.isDrawByFiftyMoves()) finishBot(g, '1/2-1/2', 'règle des 50 coups');
}
function applyMove(g, u, m) {
  if (g.status !== 'playing') return 'Partie terminée';
  const side = colorOf(g, u);
  if (!side || g.chess.turn() !== side) return 'Pas ton tour';
  if (!m || typeof m.from !== 'string' || typeof m.to !== 'string') return 'Coup invalide';
  const now = Date.now();
  if (g.plies >= 2) {
    g.clocks[side] -= now - g.lastTick;
    if (g.clocks[side] <= 0) { g.clocks[side] = 0; finishTimeout(g, side); return null; }
  }
  let mv;
  try { mv = g.chess.move({ from: m.from, to: m.to, promotion: typeof m.promotion === 'string' ? m.promotion : undefined }); }
  catch (e) { mv = null; }
  if (!mv) { g.lastTick = now; return 'Coup illégal'; }
  g.plies++; g.sans.push(mv.san); g.lastTick = now; g.lastMove = { from: mv.from, to: mv.to };
  g.drawOffer = null;
  if (g.plies < 2) g.abortAt = now + ABORT_MS;
  const payload = { t: 'move', id: g.id, san: mv.san, from: mv.from, to: mv.to, fen: g.chess.fen(), clocks: clocksNow(g), turn: g.chess.turn(), plies: g.plies, flags: mv.flags };
  sendUser(users.get(g.white.key), payload); sendUser(users.get(g.black.key), payload);
  for (const s of specUsers(g)) sendUser(s, { ...payload, t: 'spec_move' });
  if (g.chess.isCheckmate()) endGame(g, side === 'w' ? '1-0' : '0-1', 'mat');
  else if (g.chess.isStalemate()) endGame(g, '1/2-1/2', 'pat');
  else if (g.chess.isThreefoldRepetition()) endGame(g, '1/2-1/2', 'répétition');
  else if (g.chess.isInsufficientMaterial()) endGame(g, '1/2-1/2', 'matériel insuffisant');
  else if (g.chess.isDrawByFiftyMoves()) endGame(g, '1/2-1/2', 'règle des 50 coups');
  return null;
}

function finishTimeout(g, loserSide) {
  const winner = loserSide === 'w' ? 'b' : 'w';
  if (!hasMatingMaterial(g.chess, winner)) endGame(g, '1/2-1/2', 'temps écoulé (matériel insuffisant)');
  else endGame(g, winner === 'w' ? '1-0' : '0-1', 'temps écoulé');
}

// ---------------------------------------------------------------- Boucle (horloges, abandons, matchmaking)
setInterval(() => {
  const now = Date.now();
  for (const g of [...games.values()]) {
    if (g.status !== 'playing') continue;
    if (g.bot) { // partie contre l'ordinateur jouée dans le navigateur : on la relaie aux spectateurs
      const ow = users.get(g.owner); const on = ow && ow.ws && ow.ws.readyState === 1;
      if (on) g.discAt = 0; else if (!g.discAt) g.discAt = now;
      if ((g.discAt && now - g.discAt > 30000) || now - g.lastAct > 3 * 3600 * 1000) finishBot(g, '*', 'abandon');
      continue;
    }
    const turn = g.chess.turn();
    if (g.plies < 2) {
      if (now > g.abortAt) { if (g.tid) endGame(g, g.chess.turn() === 'w' ? '0-1' : '1-0', 'forfait (aucun coup en 30 s)'); else endGame(g, '*', 'aucun coup joué'); }
      continue;
    }
    if (g.clocks[turn] - (now - g.lastTick) <= 0) { g.clocks[turn] = 0; finishTimeout(g, turn); continue; }
    for (const side of ['w', 'b']) {
      const key = side === 'w' ? g.white.key : g.black.key;
      const u = users.get(key);
      if (!u || !u.ws || u.ws.readyState !== 1) {
        if (!g.disc[side]) g.disc[side] = now;
        if (now - g.disc[side] > RECONNECT_MS) { endGame(g, side === 'w' ? '0-1' : '1-0', 'abandon (déconnexion)'); break; }
      } else g.disc[side] = 0;
    }
  }
  for (const [k, c] of challenges) if (c.expires < now) {
    challenges.delete(k);
    sendUser(users.get(c.from), { t: 'challenge_end', to: users.get(c.to)?.pseudo || '', why: 'expiré' });
    sendUser(users.get(c.to), { t: 'challenge_cancel', from: users.get(c.from)?.pseudo || '' });
  }
}, 250);

setInterval(() => {
  // Matchmaking : fenêtre d'Elo de ±100 qui s'élargit de 50 toutes les 5 s
  const q = [...users.values()].filter((u) => u.queuedAt && !u.game && u.ws.readyState === 1).sort((a, b) => a.queuedAt - b.queuedAt);
  const now = Date.now();
  const used = new Set();
  for (const a of q) {
    if (used.has(a.key)) continue;
    const range = 100 + Math.floor((now - a.queuedAt) / 5000) * 50;
    let best = null;
    for (const b of q) {
      if (b === a || used.has(b.key) || b.queueMode !== a.queueMode) continue;
      const rb = 100 + Math.floor((now - b.queuedAt) / 5000) * 50;
      const diff = Math.abs(a.elo - b.elo);
      if (diff <= Math.max(range, rb) && (!best || diff < Math.abs(a.elo - best.elo))) best = b;
    }
    if (best) { used.add(a.key); used.add(best.key); startGame(a, best, a.queueMode); }
    else sendUser(a, { t: 'queue', state: 'searching', mode: a.queueMode, range, waited: Math.floor((now - a.queuedAt) / 1000) });
  }
}, 1000);

setInterval(() => {
  const n = [...users.values()].filter((u) => u.ws.readyState === 1).length;
  const inQ = [...users.values()].filter((u) => u.queuedAt).length;
  for (const u of users.values()) sendUser(u, { t: 'online', n, queue: inQ, games: games.size });
}, 5000);

// ---------------------------------------------------------------- Cache classement
const leaderboardCache = { at: 0, data: [] };
async function getLeaderboard() {
  if (Date.now() - leaderboardCache.at > 15000) {
    try { leaderboardCache.data = await store.leaderboard(50); leaderboardCache.at = Date.now(); } catch (e) { console.error('leaderboard', e.message); }
  }
  return leaderboardCache.data;
}

// ---------------------------------------------------------------- Connexions
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'sovereign-chess', store: store.name, players: users.size, games: games.size }));
  } else { res.writeHead(404); res.end('not found'); }
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  let user = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const timer = setTimeout(() => { if (!user) ws.close(4001, 'auth timeout'); }, 10000);

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;

    if (!user) {
      if (m.t !== 'auth') return;
      if (!verifyToken(m.pseudo, m.token)) { send(ws, { t: 'auth_fail', error: 'Session expirée. Reconnecte-toi.' }); return; }
      let info;
      try { info = await store.getPlayer(m.pseudo); } catch (e) { console.error('getPlayer', e.message); send(ws, { t: 'auth_fail', error: 'Base de données indisponible, réessaie.' }); return; }
      clearTimeout(timer);
      const key = info.pseudo.toLowerCase();
      const old = users.get(key);
      if (old && old.ws !== ws) { send(old.ws, { t: 'replaced' }); try { old.ws.close(4002, 'replaced'); } catch (e) { /* ok */ } }
      if (old && old.watch) leaveWatch(old);
      user = { key, pseudo: info.pseudo, ws, elo: info.elo, game: old ? old.game : 0, queuedAt: 0, bucket: 20, bucketAt: Date.now(), watch: 0, chatAt: 0, queueMode: 'rapid', botGame: old ? old.botGame || 0 : 0 };
      users.set(key, user);
      send(ws, { t: 'auth_ok', me: info });
      if (tokOf(key) < TOK_MIN) tokens.set(key, TOK_MIN); // jamais à sec
      send(ws, { t: 'tokens', tokens: tokOf(key) });
      send(ws, { t: 'champ', champ: champion });
      { const tt = tourOf(key); if (tt) sendUser(user, { t: 'tour_state', tour: tourPublic(tt) }); }
      const g = user.game && games.get(user.game);
      if (g) { sendUser(user, gameState(g, colorOf(g, user))); g.disc[colorOf(g, user)] = 0; } else user.game = 0;
      return;
    }

    // anti-spam : 20 messages d'avance, +10 / seconde
    const now = Date.now();
    user.bucket = Math.min(20, user.bucket + (now - user.bucketAt) / 100); user.bucketAt = now;
    if (user.bucket < 1) return;
    user.bucket -= 1;

    const g = user.game ? games.get(user.game) : null;
    switch (m.t) {
      case 'ping': send(ws, { t: 'pong' }); break;
      case 'queue_join':
        if (g) return send(ws, { t: 'error', error: 'Tu es déjà en partie.' });
        leaveWatch(user); user.queueMode = modeOf(m.mode); user.queuedAt = Date.now(); send(ws, { t: 'queue', state: 'searching', mode: user.queueMode, range: 100, waited: 0 }); break;
      case 'tour_list': { const tt = tourOf(user.key); send(ws, { t: 'tour_list', rows: tourRows(), mine: tt ? tourPublic(tt) : null }); break; }
      case 'tour_create': {
        if (tourBusy(user.key)) return send(ws, { t: 'error', error: 'Tu es déjà inscrit à un tournoi.' });
        const t = { id: nextTourId++, name: cleanChat(m.name).slice(0, 30) || 'Tournoi de ' + user.pseudo, mode: modeOf(m.mode), fmt: ['single', 'double'].includes(m.fmt) ? m.fmt : 'rondes', phases: [], winner: '', reset: false, host: user.key, hostName: user.pseudo, status: 'open', round: 0, rounds: 0, players: new Map(), pairings: [], nextAt: 0, created: Date.now() };
        t.players.set(user.key, { key: user.key, pseudo: user.pseudo, elo: user.elo, pts: 0, bye: false, opps: new Set(), st: '' });
        tournaments.set(t.id, t); tourPush(t); break;
      }
      case 'tour_join': {
        const t = tournaments.get(Number(m.id));
        if (!t || t.status !== 'open') return send(ws, { t: 'error', error: 'Ce tournoi n\'accepte plus d\'inscriptions.' });
        if (tourBusy(user.key)) return send(ws, { t: 'error', error: 'Tu es déjà inscrit à un tournoi.' });
        if (t.players.size >= 64) return send(ws, { t: 'error', error: 'Tournoi complet (64 joueurs).' });
        t.players.set(user.key, { key: user.key, pseudo: user.pseudo, elo: user.elo, pts: 0, bye: false, opps: new Set(), st: '' });
        tourPush(t); break;
      }
      case 'tour_leave': {
        const t = tourOf(user.key); if (!t) { send(ws, { t: 'tour_state', tour: null }); return; }
        if (t.status === 'open') {
          if (t.host === user.key) { const ks = [...t.players.keys()]; tournaments.delete(t.id); for (const k of ks) sendUser(users.get(k), { t: 'tour_state', tour: null, why: 'annulé par l\'organisateur' }); }
          else { t.players.delete(user.key); send(ws, { t: 'tour_state', tour: null }); tourPush(t); }
        } else send(ws, { t: 'tour_state', tour: null });
        break;
      }
      case 'tour_start': {
        const t = tourOf(user.key);
        if (!t || t.host !== user.key || t.status !== 'open') return send(ws, { t: 'error', error: 'Impossible de lancer ce tournoi.' });
        for (const [k] of [...t.players]) { const u = users.get(k); if (!u || !u.ws || u.ws.readyState !== 1 || u.game) t.players.delete(k); } // absents ou déjà en partie : retirés
        const n = t.players.size;
        if (n < 2) { tourPush(t); return send(ws, { t: 'error', error: 'Il faut au moins 2 joueurs connectés (et libres) pour lancer.' }); }
        t.rounds = n <= 2 ? 1 : n <= 4 ? n - 1 : Math.min(6, Math.ceil(Math.log2(n)) + 1);
        t.status = 'running'; t.created = Date.now();
        if (t.fmt !== 'rondes') { t.rounds = 0; for (const p of t.players.values()) p.st = 'W'; elimPhase(t); } else tourRound(t);
        break;
      }
      case 'queue_leave': user.queuedAt = 0; send(ws, { t: 'queue', state: 'idle' }); break;
      case 'challenge': {
        const target = typeof m.to === 'string' ? users.get(m.to.trim().toLowerCase()) : null;
        if (g) return send(ws, { t: 'error', error: 'Tu es déjà en partie.' });
        if (!target || target.ws.readyState !== 1) return send(ws, { t: 'error', error: 'Ce joueur n\'est pas connecté aux échecs.' });
        if (target.key === user.key) return send(ws, { t: 'error', error: 'Tu ne peux pas te défier toi-même.' });
        if (target.game) return send(ws, { t: 'error', error: 'Ce joueur est déjà en partie.' });
        user.queuedAt = 0;
        const cmode = modeOf(m.mode);
        challenges.set(`${user.key}>${target.key}`, { from: user.key, to: target.key, mode: cmode, expires: Date.now() + CHALLENGE_MS });
        send(ws, { t: 'challenge_sent', to: target.pseudo, mode: cmode });
        sendUser(target, { t: 'challenge_in', from: user.pseudo, elo: user.elo, mode: cmode });
        break;
      }
      case 'challenge_cancel': {
        for (const [k, c] of challenges) if (c.from === user.key) { challenges.delete(k); sendUser(users.get(c.to), { t: 'challenge_cancel', from: user.pseudo }); }
        send(ws, { t: 'challenge_end', to: '', why: 'annulé' }); break;
      }
      case 'challenge_accept': case 'challenge_decline': {
        const from = typeof m.from === 'string' ? users.get(m.from.trim().toLowerCase()) : null;
        const c = from && challenges.get(`${from.key}>${user.key}`);
        if (!c) return send(ws, { t: 'error', error: 'Ce défi n\'existe plus.' });
        challenges.delete(`${from.key}>${user.key}`);
        if (m.t === 'challenge_decline') return sendUser(from, { t: 'challenge_end', to: user.pseudo, why: 'refusé' });
        if (g || from.game) return send(ws, { t: 'error', error: 'Impossible : une partie est déjà en cours.' });
        startGame(from, user, c.mode || 'rapid');
        break;
      }
      case 'move': {
        if (!g) return;
        const err = applyMove(g, user, m);
        if (err) send(ws, { t: 'illegal', error: err, fen: g.chess.fen() });
        break;
      }
      case 'resign': {
        if (!g) return;
        const side = colorOf(g, user);
        if (g.plies < 2 && !g.tid) endGame(g, '*', 'partie annulée');
        else endGame(g, side === 'w' ? '0-1' : '1-0', g.plies < 2 ? 'forfait' : 'abandon');
        break;
      }
      case 'draw_offer': {
        if (!g || g.plies < 2) return;
        const side = colorOf(g, user);
        g.drawOffer = side;
        sendUser(users.get(side === 'w' ? g.black.key : g.white.key), { t: 'draw_offer', id: g.id });
        send(ws, { t: 'draw_sent' }); break;
      }
      case 'draw_accept': {
        if (!g || !g.drawOffer || g.drawOffer === colorOf(g, user)) return;
        endGame(g, '1/2-1/2', 'accord mutuel'); break;
      }
      case 'draw_decline': {
        if (!g || !g.drawOffer || g.drawOffer === colorOf(g, user)) return;
        g.drawOffer = null;
        for (const k of [g.white.key, g.black.key]) sendUser(users.get(k), { t: 'draw_declined' });
        break;
      }
      case 'chat': case 'spec_chat': {
        const target = m.t === 'chat' ? g : (user.watch ? games.get(user.watch) : null);
        if (!target) return;
        const text = cleanChat(m.text); if (!text) return;
        if (now - user.chatAt < 200) return send(ws, { t: 'error', error: 'Doucement : un message à la fois.' });
        user.chatAt = now;
        const msg = { t: 'chat', id: target.id, scope: m.t === 'chat' ? 'p' : 's', from: user.pseudo, text, ts: now };
        if (m.t === 'chat') {
          addChat(target.chatP, msg);
          for (const k of [target.white.key, target.black.key]) sendUser(users.get(k), msg);
          for (const s of specUsers(target)) sendUser(s, msg); // les spectateurs lisent, sans pouvoir écrire ici
        } else {
          addChat(target.chatS, msg);
          for (const s of specUsers(target)) sendUser(s, msg); // les joueurs ne voient jamais ce chat
        }
        break;
      }
      case 'react': { // réaction emoji d'un spectateur, visible par les joueurs et tous les spectateurs
        const target = user.watch ? games.get(user.watch) : null;
        if (!target || typeof m.emoji !== 'string' || !REACTS.includes(m.emoji)) return;
        if (now - (user.reactAt || 0) < 120) return;
        user.reactAt = now;
        const rmsg = { t: 'react', id: target.id, from: user.pseudo, emoji: m.emoji };
        for (const k of new Set([target.white.key, target.black.key, target.owner].filter(Boolean))) sendUser(users.get(k), rmsg);
        for (const sp of specUsers(target)) sendUser(sp, rmsg);
        break;
      }
      case 'vote': { // vote gratuit des spectateurs : 10 s après avoir commencé à regarder
        const target = user.watch ? games.get(user.watch) : null;
        if (!target || target.status !== 'playing' || target.bot) return send(ws, { t: 'error', error: 'Aucune partie à voter.' });
        if (Date.now() - (user.watchAt || 0) > VOTE_MS + 2000) return send(ws, { t: 'error', error: 'Trop tard : le vote dure 10 secondes.' });
        if (!target.votes) target.votes = new Map();
        if (target.votes.has(user.key)) return send(ws, { t: 'error', error: 'Tu as déjà voté.' });
        const vs = m.side === 'w' ? 'w' : m.side === 'b' ? 'b' : null; if (!vs) return;
        target.votes.set(user.key, vs); send(ws, { t: 'vote_ok', id: target.id, side: vs }); betsPush(target); break;
      }
      case 'bet': { // pari d'un spectateur : seulement avant que la partie ne démarre vraiment (moins de 2 coups)
        const target = user.watch ? games.get(user.watch) : null;
        if (!target || target.status !== 'playing' || target.bot) return send(ws, { t: 'error', error: 'Aucune partie à parier.' });
        if (target.plies >= 4) return send(ws, { t: 'error', error: 'Paris fermés : la partie a déjà commencé.' });
        if (!target.bets) target.bets = new Map();
        if (target.bets.has(user.key)) return send(ws, { t: 'error', error: 'Tu as déjà parié sur cette partie.' });
        const side = m.side === 'w' ? 'w' : m.side === 'b' ? 'b' : null; const amt = Math.floor(Number(m.amt));
        if (!side || !(amt >= 1)) return send(ws, { t: 'error', error: 'Mise invalide.' });
        if (amt > tokOf(user.key)) return send(ws, { t: 'error', error: 'Pas assez de jetons.' });
        tokens.set(user.key, tokOf(user.key) - amt); target.bets.set(user.key, { side, amt });
        if (!target.votes) target.votes = new Map(); target.votes.set(user.key, side); // parier = voter automatiquement pour ce joueur
        send(ws, { t: 'bet_ok', id: target.id, side, amt, tokens: tokOf(user.key) });
        betsPush(target); break;
      }
      case 'games_list': {
        const rows = [...games.values()].filter((x) => x.status === 'playing').map((x) => ({ id: x.id, white: { pseudo: x.white.pseudo, elo: x.white.elo }, black: { pseudo: x.black.pseudo, elo: x.black.elo }, plies: x.plies, mode: x.mode, bot: !!x.bot, bmode: x.bmode, specs: x.specs.size }));
        rows.sort((p, q) => (q.white.elo + q.black.elo) - (p.white.elo + p.black.elo));
        send(ws, { t: 'games', rows }); break;
      }
      case 'spectate': {
        if (g) return send(ws, { t: 'error', error: 'Tu es en partie : tu ne peux pas en regarder une autre.' });
        const wg = games.get(Number(m.id));
        if (!wg || wg.status !== 'playing') return send(ws, { t: 'error', error: 'Cette partie est terminée.' });
        leaveWatch(user); user.queuedAt = 0; wg.specs.add(user.key); user.watch = wg.id; user.watchAt = Date.now();
        send(ws, { ...gameState(wg, null), t: 'spec_start', chatS: wg.chatS.slice(-50), specs: wg.specs.size, tokens: tokOf(user.key), mybet: (wg.bets && wg.bets.get(user.key)) || null, myvote: (wg.votes && wg.votes.get(user.key)) || null });
        pushSpecCount(wg); break;
      }
      case 'unspectate': leaveWatch(user); break;
      case 'bot_start': {
        if (g) return;
        const cur = user.botGame && games.get(user.botGame);
        if (cur && cur.status === 'playing' && Number(m.id) === cur.id) { cur.lastAct = Date.now(); cur.discAt = 0; send(ws, { t: 'bot_ok', id: cur.id }); break; }
        if (cur) finishBot(cur, '*', 'nouvelle partie');
        leaveWatch(user); user.queuedAt = 0;
        const elo = Math.max(100, Math.min(3200, Math.round(Number(m.elo)) || 1000)); const col = m.color === 'b' ? 'b' : 'w';
        const me = { key: user.key, pseudo: user.pseudo, elo: user.elo }; const id = nextGameId++; const bot = { key: 'bot:' + id, pseudo: 'Ordinateur', elo };
        let sf; if (typeof m.startFen === 'string' && m.startFen.length < 100) { try { new Chess(m.startFen); sf = m.startFen; } catch (e) { sf = undefined; } }
        const bmode = MODES[m.bmode] && m.bmode !== 'bot' ? m.bmode : 'rapid';
        const bg = { id, status: 'playing', bot: true, bmode: m.free ? 'free' : bmode, owner: user.key, startFen: sf, chess: sf ? new Chess(sf) : new Chess(), white: col === 'w' ? me : bot, black: col === 'w' ? bot : me, mode: 'bot', clocks: { w: 0, b: 0 }, lastTick: Date.now(), plies: 0, sans: [], lastMove: null, drawOffer: null, specs: new Set(), chatP: [], chatS: [], abortAt: 0, disc: { w: 0, b: 0 }, started: new Date(), lastAct: Date.now(), discAt: 0 };
        if (Array.isArray(m.moves)) for (const s of m.moves.slice(0, 600)) { try { const mv = bg.chess.move(String(s)); bg.plies++; bg.sans.push(mv.san); bg.lastMove = { from: mv.from, to: mv.to }; } catch (e) { break; } }
        games.set(id, bg); user.botGame = id; send(ws, { t: 'bot_ok', id }); break;
      }
      case 'bot_move': {
        const bg = user.botGame && games.get(user.botGame); if (!bg || bg.status !== 'playing') return;
        let mv; try { mv = bg.chess.move({ from: String(m.from), to: String(m.to), promotion: typeof m.promotion === 'string' ? m.promotion : undefined }); } catch (e) { mv = null; }
        if (!mv) return;
        bg.plies++; bg.sans.push(mv.san); bg.lastMove = { from: mv.from, to: mv.to }; bg.lastAct = Date.now();
        const payload = { t: 'spec_move', id: bg.id, san: mv.san, from: mv.from, to: mv.to, fen: bg.chess.fen(), clocks: { w: 0, b: 0 }, turn: bg.chess.turn(), plies: bg.plies, flags: mv.flags };
        for (const s of specUsers(bg)) sendUser(s, payload);
        botCheckEnd(bg); break;
      }
      case 'bot_undo': {
        const bg = user.botGame && games.get(user.botGame); if (!bg || bg.plies < 2) return;
        try { bg.chess.undo(); bg.chess.undo(); } catch (e) { return; }
        bg.sans.splice(-2); bg.plies -= 2; const h = bg.chess.history({ verbose: true }); bg.lastMove = h.length ? { from: h[h.length - 1].from, to: h[h.length - 1].to } : null; bg.lastAct = Date.now(); botResync(bg); break;
      }
      case 'bot_end': {
        const bg = user.botGame && games.get(user.botGame); if (!bg) return;
        const r = ['1-0', '0-1', '1/2-1/2'].includes(m.result) ? m.result : '*'; finishBot(bg, r, String(m.reason || 'fin').slice(0, 40)); break;
      }
      case 'leaderboard': send(ws, { t: 'leaderboard', rows: await getLeaderboard() }); break;
      case 'history': {
        const who = typeof m.pseudo === 'string' && m.pseudo ? m.pseudo.slice(0, 16) : user.pseudo;
        try { send(ws, { t: 'history', pseudo: who, rows: await store.history(who, 30) }); } catch (e) { send(ws, { t: 'error', error: 'Historique indisponible.' }); }
        break;
      }
      case 'me': {
        try { const info = await store.getPlayer(user.pseudo); user.elo = info.elo; send(ws, { t: 'me', me: info }); } catch (e) { /* ignore */ }
        break;
      }
      default: break;
    }
  });

  ws.on('close', () => {
    clearTimeout(timer);
    if (!user) return;
    const cur = users.get(user.key);
    if (cur && cur.ws === ws) {
      cur.queuedAt = 0; leaveWatch(cur);
      for (const [k, c] of challenges) if (c.from === cur.key || c.to === cur.key) challenges.delete(k);
      if (!cur.game && !cur.botGame) users.delete(cur.key); // en partie : on garde la place pour la reconnexion
    }
  });
});

setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { /* ok */ } } }, 25000);

if (require.main === module) {
  server.listen(PORT, () => console.log(`Sovereign Chess : port ${PORT}, stockage = ${store.name}, secret ${AUTH_SECRET ? 'ok' : 'MANQUANT'}`));
}
module.exports = { server, verifyToken, eloUpdate };
