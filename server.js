const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 5;
const COUNTDOWN_MS = 3500;
const MIN_FINISH_MS = 30000; // nobody can honestly climb 500m faster than this
const PODIUM_DELAY_MS = 4000;

const app = express();
// Open CORS and no frame-blocking headers so the game can sit inside an iframe.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});
// The game lives in public/index.html. A copy next to server.js also works.
const INDEX = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));
if (!INDEX) console.error('index.html was not found. Put it at public/index.html');
app.use(express.static(path.join(__dirname, 'public')));
app.get(['/', '/index.html'], (req, res) => {
  if (!INDEX) return res.status(500).send('index.html is missing. Put it at public/index.html');
  res.sendFile(INDEX);
});
// Three.js comes from our own server, so no outside CDN is needed.
const threeFile = path.join(path.dirname(require.resolve('three')), 'three.module.js');
app.get('/vendor/three.module.js', (req, res) => res.sendFile(threeFile));
app.get('/health', (req, res) => res.send('ok'));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e5 });

const rooms = new Map(); // code -> room

function makeCode() {
  let code;
  do code = String(Math.floor(100000 + Math.random() * 900000));
  while (rooms.has(code));
  return code;
}

const cleanText = (v, max) =>
  String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

function cleanLook(l) {
  l = l && typeof l === 'object' ? l : {};
  const n = (v, max) => (Number.isInteger(v) && v >= 0 && v < max ? v : 0);
  return {
    skin: n(l.skin, 6), hair: n(l.hair, 6), hairColor: n(l.hairColor, 8),
    shirt: n(l.shirt, 8), pants: n(l.pants, 8), hat: n(l.hat, 5), pack: !!l.pack
  };
}

function lobbyData(room) {
  return {
    code: room.code,
    difficulty: room.difficulty,
    hostId: room.hostId,
    state: room.state,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, look: p.look }))
  };
}

const sendLobby = room => io.to(room.code).emit('lobby', lobbyData(room));

function resultsOf(room) {
  const racers = [...room.players.values()].filter(p => p.racing);
  const done = room.finishers.slice();
  const rest = racers
    .filter(p => !done.some(f => f.id === p.id))
    .sort((a, b) => b.best - a.best)
    .map(p => ({ id: p.id, name: p.name, look: p.look, height: Math.floor(p.best), time: null }));
  return done.concat(rest).map((r, i) => Object.assign({}, r, { place: i + 1 }));
}

function checkRaceEnd(room) {
  if (room.state !== 'racing' || room.podiumTimer) return;
  const racers = [...room.players.values()].filter(p => p.racing);
  if (!racers.length) return;
  const allDone = racers.every(p => p.finished);
  if (room.finishers.length < 3 && !allDone) return;
  const raceId = room.raceId;
  room.podiumTimer = setTimeout(() => {
    room.podiumTimer = null;
    if (room.raceId !== raceId || room.state !== 'racing') return;
    room.state = 'podium';
    io.to(room.code).emit('podium', { raceId, results: resultsOf(room) });
  }, PODIUM_DELAY_MS);
}

function leaveRoom(socket) {
  const room = rooms.get(socket.data.code);
  socket.data.code = null;
  if (!room) return;
  const player = room.players.get(socket.id);
  room.players.delete(socket.id);
  socket.leave(room.code);
  if (!room.players.size) {
    clearTimeout(room.podiumTimer);
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
  if (player) io.to(room.code).emit('left', { id: socket.id, name: player.name });
  sendLobby(room);
  checkRaceEnd(room);
}

function addPlayer(socket, room, data) {
  room.players.set(socket.id, {
    id: socket.id,
    name: cleanText(data.name, 14) || 'Player',
    look: cleanLook(data.look),
    best: 0, y: 0, racing: false, finished: false
  });
  socket.join(room.code);
  socket.data.code = room.code;
}

io.on('connection', socket => {
  const reply = (ack, value) => { if (typeof ack === 'function') ack(value); };
  const current = () => rooms.get(socket.data.code);

  socket.on('create', (data, ack) => {
    data = data || {};
    leaveRoom(socket);
    const difficulty = ['easy', 'medium', 'hard'].includes(data.difficulty) ? data.difficulty : 'medium';
    const room = {
      code: makeCode(), difficulty, hostId: socket.id, state: 'lobby',
      players: new Map(), finishers: [], raceId: 0, startAt: 0, podiumTimer: null
    };
    rooms.set(room.code, room);
    addPlayer(socket, room, data);
    reply(ack, { ok: true, id: socket.id, lobby: lobbyData(room) });
    sendLobby(room);
  });

  socket.on('join', (data, ack) => {
    data = data || {};
    const code = cleanText(data.code, 6);
    const room = rooms.get(code);
    if (!room) return reply(ack, { ok: false, error: 'No room with code ' + code + '. Check the 6 digits.' });
    if (socket.data.code === code) return reply(ack, { ok: true, id: socket.id, lobby: lobbyData(room) });
    if (room.players.size >= MAX_PLAYERS) return reply(ack, { ok: false, error: 'That room is full (5 of 5 players).' });
    if (room.state === 'racing') return reply(ack, { ok: false, error: 'That game has already started.' });
    leaveRoom(socket);
    addPlayer(socket, room, data);
    reply(ack, { ok: true, id: socket.id, lobby: lobbyData(room) });
    sendLobby(room);
  });

  socket.on('start', (data, ack) => {
    const room = current();
    if (!room) return reply(ack, { ok: false, error: 'This room no longer exists.' });
    if (room.hostId !== socket.id) return reply(ack, { ok: false, error: 'Only the host can start.' });
    if (room.state === 'racing') return reply(ack, { ok: false, error: 'The race is already running.' });
    clearTimeout(room.podiumTimer);
    room.podiumTimer = null;
    room.state = 'racing';
    room.raceId += 1;
    room.finishers = [];
    room.startAt = Date.now() + COUNTDOWN_MS;
    for (const p of room.players.values()) Object.assign(p, { racing: true, finished: false, best: 0, y: 0 });
    io.to(room.code).emit('start', Object.assign(lobbyData(room), { raceId: room.raceId, delay: COUNTDOWN_MS }));
    reply(ack, { ok: true });
  });

  socket.on('state', s => {
    const room = current();
    if (!room || room.state !== 'racing' || !Array.isArray(s) || s.length < 7 || !s.every(Number.isFinite)) return;
    const p = room.players.get(socket.id);
    if (!p || !p.racing) return;
    p.y = Math.max(-50, Math.min(510, s[1]));
    p.best = Math.max(p.best, Math.min(500, p.y));
    socket.to(room.code).volatile.emit('state', { id: socket.id, s: s.slice(0, 7) });
  });

  socket.on('finish', () => {
    const room = current();
    if (!room || room.state !== 'racing') return;
    const p = room.players.get(socket.id);
    const time = Date.now() - room.startAt;
    if (!p || !p.racing || p.finished || p.y < 499 || time < MIN_FINISH_MS) return;
    p.finished = true;
    p.best = 500;
    const entry = { id: p.id, name: p.name, look: p.look, height: 500, time: time / 1000, place: room.finishers.length + 1 };
    room.finishers.push(entry);
    io.to(room.code).emit('finished', { id: p.id, name: p.name, place: entry.place, time: entry.time });
    checkRaceEnd(room);
  });

  socket.on('again', (data, ack) => {
    const room = current();
    if (!room) return reply(ack, { ok: false, error: 'This room no longer exists.' });
    if (room.state === 'podium') {
      room.state = 'lobby';
      for (const p of room.players.values()) p.racing = false;
    }
    reply(ack, { ok: true, lobby: lobbyData(room) });
    sendLobby(room);
  });

  let lastChat = 0;
  socket.on('chat', text => {
    const room = current();
    const msg = cleanText(text, 120);
    if (!room || !msg || Date.now() - lastChat < 400) return;
    lastChat = Date.now();
    const p = room.players.get(socket.id);
    if (p) io.to(room.code).emit('chat', { name: p.name, text: msg });
  });

  socket.on('leave', () => leaveRoom(socket));
  socket.on('disconnect', () => leaveRoom(socket));
});

server.listen(PORT, () => console.log('Impossible Climb 3D listening on port ' + PORT));
