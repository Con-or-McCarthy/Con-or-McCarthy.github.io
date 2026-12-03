/* app.js — screens, turns and rendering.

   One state object drives both modes. Solo keeps it in memory; multiplayer
   keeps it in a Firebase room and every device renders the same thing. All
   the rules live in core.js so the two can never drift apart. */

import * as C from "./core.js";

const $ = id => document.getElementById(id);
const el = (tag, cls, txt) => { const n = document.createElement(tag);
  if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
const esc = s => String(s).replace(/[&<>"]/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const vals = o => Object.values(o || {});
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Selects can hand back "" (and so NaN) if their value was set out of range;
 *  a NaN target would silently mean "no win condition". */
const intOr = (v, fallback) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : fallback; };
const numOr = (v, fallback) => { const n = parseFloat(v); return Number.isFinite(n) ? n : fallback; };

/* ─────────────────────────── songs ───────────────────────────
   The data file holds several decks — English-language hits, Spanish-language
   hits, the two mixed together, and Christmas songs — and a game plays
   whichever its settings name. Cards are looked up across all of them, so a
   game already under way still renders if the setting changes underneath it. */
const ALL_SONGS = (window.SONG_DATA || []).filter(s => s && s.year && (s.preview || s.dz));
const BY_ID = new Map(ALL_SONGS.map(s => [s.id, s]));

const BANK_LABELS = {
  en: "English-language hits",
  es: "Spanish-language hits",
  spanglish: "Spanglish hits, half in each language",
  xmas: "Christmas songs",
};
const DEFAULT_BANK = "en";

/** Whether a card belongs to a deck. A song can be in more than one: the
 *  Spanglish deck is built out of cards the English and Spanish decks already
 *  hold, so the data file stores each one once and lists the decks that borrow
 *  it in 'also'. */
const inBank = (s, id) => (s.bank || DEFAULT_BANK) === id
                       || (s.also || []).indexOf(id) >= 0;
/** Six faces fit the introduction screen two rows at a time; net.js keeps the
 *  same number, and is the one that actually turns a seventh person away. */
const MAX_PLAYERS = 6;

/** Every deck there are songs for, in a fixed order, with a line about each. */
const BANKS = Object.keys(BANK_LABELS)
  .map(id => {
    const songs = ALL_SONGS.filter(s => inBank(s, id));
    if (!songs.length) return null;
    const years = songs.map(s => s.year);
    return { id, label: BANK_LABELS[id], songs,
             min: Math.min(...years), max: Math.max(...years),
             years: new Set(years).size };
  })
  .filter(Boolean);

const NO_BANK = { id: DEFAULT_BANK, label: BANK_LABELS[DEFAULT_BANK], songs: [],
                  min: 0, max: 0, years: 0 };
const bankOr = id => BANKS.find(b => b.id === id)
                  || BANKS.find(b => b.id === DEFAULT_BANK) || BANKS[0] || NO_BANK;
/** The deck this game is playing. */
const songsFor = id => bankOr(id).songs;
const gameBank = () => (G && G.settings && G.settings.bank) || DEFAULT_BANK;

/** Fill a <select> with the decks on offer, starting from the last choice. */
function fillBankSelect(sel, chosen) {
  if (!sel) return;
  const want = BANKS.map(b => b.id).join(",");
  if (sel.dataset.banks !== want) {
    sel.dataset.banks = want;
    sel.innerHTML = "";
    for (const b of BANKS) {
      const o = document.createElement("option");
      o.value = b.id;
      o.textContent = `${b.label} — ${b.songs.length} songs, ${b.min}–${b.max}`;
      sel.appendChild(o);
    }
  }
  sel.value = chosen || P.bank || DEFAULT_BANK;
  if (!sel.value) sel.value = (BANKS[0] || {}).id || DEFAULT_BANK;
  sel.parentElement.hidden = BANKS.length < 2;
}

/* ──────────────── this device's own preferences ──────────────── */
const PREFS_KEY = "timeline.prefs.v1";
const P = Object.assign({ previewLen: 0, volume: 0.8, strict: 0.82, bank: DEFAULT_BANK }, (() => {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (_) { return {}; }
})());
const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(P)); } catch (_) {} };

/* Wordings a player asked to have counted are no longer kept: "close enough"
   is a one-off kindness now, not a permanent change to what the song is
   called. Only whatever a room record already carries is still read. */
let aliases = {};

/* ─────────────────────────── state ─────────────────────────── */
let G = null;            // the game, identical in shape for solo and multiplayer
let room = null;         // a net.Room when multiplayer, else null
let myId = "solo";
let myName = "You";
let net = null;          // the lazily imported net.js module
let deckCache = { seed: null, bank: null, deck: [] };
let lastDeckIdx = -1;
let endShownFor = null;
let freshId = null;                 // card to animate in, once
let seen = { phase: null, placed: null, owner: null };
let endStage = "win";               // the winner alone, then the table

const multiplayer = () => !!room;
const isMine = () => !G || G.turn === myId;
const isHost = () => !G || G.hostId === myId || !multiplayer();
/** Stealing by naming needs naming switched on and a mode chosen. */
const pvpMode = () => (multiplayer() && G && G.settings && G.settings.naming !== false
                       && G.settings.pvp) || "off";
const pvpOn = () => pvpMode() !== "off";
const noLimit = () => !intOr(G && G.settings && G.settings.target, 10);
const isFinalRound = () => !!(G && G.finalRound && (G.round || 1) >= G.finalRound);
/** Who may move the game on from a popup everyone is looking at. */
const canAdvance = () => !multiplayer() || isHost() ||
  (G && G.result && G.result.by === myId) ||
  (G && G.steal && G.steal.byId === myId);

function deck() {
  const bank = gameBank();
  if (deckCache.seed !== G.seed || deckCache.bank !== bank) {
    deckCache = { seed: G.seed, bank, deck: C.seededShuffle(songsFor(bank), G.seed) };
  }
  return deckCache.deck;
}
const songAt = i => deck()[i % deck().length];
const currentSong = () => (G && G.deckIdx != null ? songAt(G.deckIdx) : null);

const playerList = () => vals(G && G.players).sort((a, b) => a.order - b.order);
const player = id => (G && G.players && G.players[id]) || null;
const cardIds = p => vals(p && p.cards);
const cardsOf = p => cardIds(p).map(id => BY_ID.get(id)).filter(Boolean);
const placedCount = p => Math.max(0, cardIds(p).length - 1);
/** Whose board is on screen: the player taking their turn. */
const focusPlayer = () => player(G && G.turn) || player(myId);

/* ──────────────────── faces ────────────────────
   The record a player is dealt at the start is their picture for the rest of
   the match. It is kept in its own field rather than read off cards[0],
   because cards change hands once stealing is on and a face should not
   travel with them. */
const avatarSong = p => (p && p.avatar) ? BY_ID.get(p.avatar) : null;

function fillAvatar(node, p, turn) {
  if (!node) return node;
  node.classList.toggle("is-turn", !!turn);
  const song = avatarSong(p);
  const name = (p && p.name) || "?";
  const letter = () => el("span", "av-letter", name.slice(0, 1).toUpperCase());
  node.title = song ? `${name} — ${song.title}, ${song.artist} (${song.year})` : name;
  node.innerHTML = "";
  if (song && song.art) {
    const img = el("img");
    img.src = song.art; img.alt = ""; img.loading = "lazy";
    img.addEventListener("error", () => {
      img.remove();
      if (!node.firstChild) node.appendChild(letter());
    });
    node.appendChild(img);
  } else {
    node.appendChild(letter());
  }
  return node;
}

const avatarNode = (p, size, turn) =>
  fillAvatar(el("div", `avatar avatar-${size}`), p, turn);

/** Answers this room has agreed to accept, plus this device's own. */
function aliasFor(songId) {
  const mine = C.aliasesFor(aliases, songId);
  const shared = (G && G.aliases && G.aliases[songId]) || {};
  return { t: mine.t.concat(vals(shared.t)), a: mine.a.concat(vals(shared.a)) };
}

/* ──────────────────── changing the game ────────────────────
   Solo edits the object in place. Multiplayer runs the same function
   inside a transaction, so two devices acting at once cannot clobber
   each other and every device gets the result through onValue. */
async function mutate(fn) {
  if (multiplayer()) {
    await room.transact(cur => { const out = fn(cur); return out === undefined ? cur : out; });
  } else {
    fn(G);
    render();
  }
}

/* ─────────────────────────── screens ─────────────────────────── */
const SCREENS = ["screen-mode", "screen-join", "screen-rejoin", "screen-lobby",
                 "screen-intro", "screen-setup", "screen-game"];
function show(id) {
  for (const s of SCREENS) $(s).hidden = s !== id;
  $("stats").hidden = id !== "screen-game";
  $("room-pill").hidden = !multiplayer();
  $("btn-restart").textContent = multiplayer() ? "Leave" : "New game";
  const preGame = ["screen-mode", "screen-join", "screen-rejoin"].includes(id);
  $("btn-restart").hidden = preGame;
  $("btn-settings").hidden = preGame;
}

/* ═══════════════════════════ SOLO ═══════════════════════════ */
function soloSetup() {
  room = null; myId = "solo"; G = null;
  resetDealStage();
  fillBankSelect($("opt-bank-solo"));
  $("btn-start").disabled = !BANKS.length;
  show("screen-setup");
}

function resetDealStage() {
  const stage = $("deal-stage");
  stage.innerHTML = "";
  const ph = el("div", "deal-placeholder");
  ph.appendChild(el("span", "deal-note", "?"));
  stage.appendChild(ph);
}

function startSolo() {
  const seed = C.newSeed();
  G = {
    phase: "playing", seed, hostId: "solo", turn: "solo", round: 1,
    settings: { target: intOr($("opt-target-solo").value, 10),
                naming: $("opt-naming-solo").value === "on",
                bank: bankOr($("opt-bank-solo").value).id },
    players: { solo: { id: "solo", name: "You", order: 0, cards: [], tokens: 0,
                       nameHits: 0, rounds: 0, streak: 0, best: 0, online: true,
                       avatar: null } },
    deckIdx: 0, pick: null, result: null, aliases: {},
  };
  P.bank = G.settings.bank;
  savePrefs();
  const first = deck()[0];
  G.players.solo.cards = [first.id];
  G.players.solo.avatar = first.id;
  G.deckIdx = 1;
  endShownFor = null;

  $("btn-start").disabled = true;
  dealAnimation(first, () => setTimeout(() => {
    $("btn-start").disabled = false;
    show("screen-game");
    render();
  }, 1250));
}

function dealAnimation(song, done) {
  const stage = $("deal-stage");
  stage.innerHTML = "";
  const ph = el("div", "deal-placeholder dealing");
  ph.appendChild(el("span", "deal-note", "♪"));
  stage.appendChild(ph);
  setTimeout(() => {
    stage.innerHTML = "";
    const card = cardNode(song, true, false);
    card.classList.add("fresh");
    stage.appendChild(card);
    done && done();
  }, 620);
}

/* ═══════════════════════ MULTIPLAYER ═══════════════════════ */
async function needNet() {
  // window.__NET__ lets the test harness swap in a local transport so the
  // multiplayer logic can be exercised without a Firebase project.
  if (window.__NET__) return (net = window.__NET__);
  if (!net) net = await import("./net.js");
  return net;
}

function joinError(msg) {
  const e = $("join-error");
  e.hidden = !msg;
  e.textContent = msg || "";
}

async function createRoom() {
  const name = $("in-name").value.trim();
  if (!name) return joinError("Put a name in first.");
  joinError("");
  setBusy(true);
  try {
    const n = await needNet();
    myId = n.makePlayerId(); myName = name;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = n.makeCode(4);
      const r = new n.Room(code, myId);
      try {
        await r.create(name, { target: 10, naming: true,
                               bank: bankOr(P.bank).id, seed: C.newSeed() });
        attachRoom(r);
        return;
      } catch (err) {
        if (attempt === 4) throw err;
      }
    }
  } catch (err) {
    joinError(friendly(err));
  } finally {
    setBusy(false);
  }
}

async function joinRoom() {
  const name = $("in-name").value.trim();
  const code = $("in-code").value.trim().toUpperCase();
  if (!name) return joinError("Put a name in first.");
  if (code.length < 4) return joinError("Room codes are four characters.");
  joinError("");
  setBusy(true);
  try {
    const n = await needNet();
    myId = n.makePlayerId(); myName = name;
    const r = new n.Room(code, myId);

    // Look at the room before announcing ourselves, so a game already running
    // can offer the choice of coming in fresh or taking over a dropped player.
    const state = await r.inspect();
    if (!state) throw new Error(`No room called ${code}.`);
    if (r.stale(state)) throw new Error(`Room ${code} has expired.`);

    if (state.phase === "lobby" || (state.players || {})[myId]) {
      await r.join(name);          // the lobby, or simply us reconnecting
      attachRoom(r);
      return;
    }
    pendingJoin = { room: r, state, name };
    showRejoinChoice();
  } catch (err) {
    joinError(friendly(err));
  } finally {
    setBusy(false);
  }
}

/* ───────── coming into a game that has already started ───────── */
let pendingJoin = null;
let rejoinPoll = null;

const droppedPlayers = state =>
  vals(state && state.players).filter(p => !p.online).sort((a, b) => a.order - b.order);

function rejoinError(msg) {
  const e = $("rejoin-error");
  e.hidden = !msg;
  e.textContent = msg || "";
}

function showRejoinChoice() {
  const { room: r } = pendingJoin;
  $("rejoin-code").textContent = r.code;
  $("rejoin-list-wrap").hidden = true;
  $("rejoin-choice").hidden = false;
  rejoinError("");
  paintRejoinCount();
  show("screen-rejoin");
  startRejoinPoll();
}

function paintRejoinCount() {
  const dropped = droppedPlayers(pendingJoin.state);
  $("btn-rejoin-pick").disabled = dropped.length === 0;
  $("rejoin-count").textContent = dropped.length
    ? `${dropped.length} player${dropped.length > 1 ? "s" : ""} dropped out — continue as one of them`
    : "Nobody has dropped out — waiting…";
}

/** Keep the screen live: a player who has just refreshed takes a second or two
 *  to show as offline, so poll rather than freezing a stale snapshot. */
function startRejoinPoll() {
  stopRejoinPoll();
  rejoinPoll = setInterval(async () => {
    if (!pendingJoin || $("screen-rejoin").hidden) return stopRejoinPoll();
    try {
      const fresh = await pendingJoin.room.inspect();
      if (!fresh || !pendingJoin) return;
      pendingJoin.state = fresh;
      if (fresh.phase === "lobby") {        // they went back to the lobby
        const r = pendingJoin.room;
        stopRejoinPoll(); pendingJoin = null;
        await r.join($("in-name").value.trim() || "Player");
        attachRoom(r);
        return;
      }
      if ($("rejoin-list-wrap").hidden) paintRejoinCount();
      else paintRejoinList();
    } catch (_) {}
  }, 2500);
}

function stopRejoinPoll() {
  if (rejoinPoll) { clearInterval(rejoinPoll); rejoinPoll = null; }
}

function showRejoinList() {
  paintRejoinList();
  $("rejoin-choice").hidden = true;
  $("rejoin-list-wrap").hidden = false;
  startRejoinPoll();
}

function paintRejoinList() {
  const { state } = pendingJoin;
  const stored = (() => { try { return localStorage.getItem("timeline.playerId"); } catch (_) { return null; } })();
  const ul = $("rejoin-list");
  const dropped = droppedPlayers(state);
  ul.innerHTML = "";
  for (const p of dropped) {
    const li = el("li", "lobby-player rejoin-option");
    const btn = el("button", "rejoin-btn");
    btn.type = "button";
    btn.appendChild(el("span", "lp-name", p.name + (p.id === stored ? " (you)" : "")));
    const nc = Math.max(0, vals(p.cards).length - 1), nt = p.tokens || 0;
    btn.appendChild(el("span", "lp-state",
      `${nc} card${nc === 1 ? "" : "s"} · ${nt} token${nt === 1 ? "" : "s"}`));
    btn.addEventListener("click", () => rejoinAs(p.id));
    li.appendChild(btn);
    ul.appendChild(li);
  }
  $("rejoin-empty").hidden = dropped.length > 0;
}

/** Take over a player who dropped out, keeping their cards and tokens. */
async function rejoinAs(playerId) {
  const { room: r } = pendingJoin;
  rejoinError("");
  try {
    const fresh = await r.inspect();
    const p = (fresh && fresh.players && fresh.players[playerId]) || null;
    if (!p) throw new Error("That player is no longer in the game.");
    if (p.online) throw new Error(`${p.name} has already come back — pick someone else.`);
    stopRejoinPoll();
    r.setIdentity(playerId);
    myId = playerId;
    myName = p.name;
    await r.attach();
    pendingJoin = null;
    attachRoom(r, { skipLobbyScreen: true });
  } catch (err) {
    rejoinError(friendly(err));
    pendingJoin.state = await pendingJoin.room.inspect();
    showRejoinList();
  }
}

/** Come in as somebody new, mid-game: dealt a card and added to the rotation. */
async function joinAsNewPlayer() {
  const { room: r, name } = pendingJoin;
  rejoinError("");
  try {
    await r.transact(cur => {
      if (!cur) return cur;
      const players = cur.players || (cur.players = {});
      // Read the deck off the room rather than off whatever was inspected a
      // moment ago, so the card dealt comes from the deck being played.
      const songs = songsFor(cur.settings && cur.settings.bank);
      if (Object.values(players).some(
            q => (q.name || "").toLowerCase() === name.toLowerCase() && q.id !== myId)) {
        throw new Error("Someone in this room is already using that name.");
      }
      if (!players[myId] && Object.keys(players).length >= MAX_PLAYERS) {
        throw new Error(`This room is full — ${MAX_PLAYERS} players is the most it takes.`);
      }
      // Deal from the far end of the deck, so the song currently being played
      // and the ones queued behind it are left alone.
      const d = C.seededShuffle(songs, cur.seed);
      const held = new Set();
      for (const q of Object.values(players)) for (const id of vals(q.cards)) held.add(id);
      cur.extraDeals = (cur.extraDeals || 0) + 1;
      let card = null;
      for (let k = cur.extraDeals; k <= d.length; k++) {
        const cand = d[d.length - k];
        if (cand && !held.has(cand.id)) { card = cand; cur.extraDeals = k; break; }
      }
      const order = Math.max(-1, ...Object.values(players).map(q => q.order || 0)) + 1;
      players[myId] = {
        id: myId, name, order, ready: true, avatar: card ? card.id : null,
        cards: card ? [card.id] : [], tokens: 0, nameHits: 0, rounds: 0, online: true,
      };
      return cur;
    });
    stopRejoinPoll();
    await r.attach();
    pendingJoin = null;
    attachRoom(r, { skipLobbyScreen: true });
  } catch (err) {
    rejoinError(friendly(err));
  }
}

function friendly(err) {
  const m = (err && err.message) || String(err);
  if (/not configured/i.test(m)) {
    return "Multiplayer is not set up on this copy yet — see app/firebase-config.js.";
  }
  if (/permission|PERMISSION_DENIED/i.test(m)) {
    return "The database rejected that. Check the Realtime Database rules from the README.";
  }
  if (/Failed to fetch|NetworkError|offline/i.test(m)) return "Can't reach the server — check your connection.";
  return m;
}

function setBusy(on) {
  for (const id of ["btn-create", "btn-join"]) $(id).disabled = on;
  $("btn-create").textContent = on ? "Working…" : "Start a new room";
}

function attachRoom(r, opts = {}) {
  room = r;
  $("room-pill-code").textContent = r.code;
  $("lobby-code").textContent = r.code;
  r.onChange(state => {
    if (!state) {              // room vanished
      leaveRoom("The room was closed.");
      return;
    }
    G = state;
    render();
  });
  if (!opts.skipLobbyScreen) show("screen-lobby");
}

async function leaveRoom(msg) {
  if (room) { try { await room.leave(); } catch (_) {} }
  room = null; G = null; myId = "solo";
  stopAudio();
  $("overlay").hidden = $("overlay-end").hidden = true;
  show("screen-mode");
  if (msg) joinError(msg);
}

const lobbySettings = () => ({
  target: intOr($("opt-target").value, 10),
  naming: $("opt-naming").value === "on",
  pvp: $("opt-pvp").value || "off",
  bank: bankOr($("opt-bank").value).id,
});

function renderLobby() {
  const ps = playerList();
  const list = $("lobby-players");
  list.innerHTML = "";
  for (const p of ps) {
    const li = el("li", "lobby-player" + (p.id === myId ? " is-me" : ""));
    li.appendChild(el("span", "dot" + (p.online ? " on" : "")));
    if (p.avatar) li.appendChild(avatarNode(p, "sm"));
    li.appendChild(el("span", "lp-name", p.name + (p.id === G.hostId ? " (host)" : "")));
    li.appendChild(el("span", "lp-state" + (p.ready ? " ready" : ""), p.ready ? "ready" : "not ready"));
    list.appendChild(li);
  }

  const mine = player(myId);
  $("btn-ready").textContent = mine && mine.ready ? "Not ready" : "I'm ready";
  $("btn-ready").classList.toggle("btn-primary", !(mine && mine.ready));

  const host = isHost();
  $("lobby-settings").style.display = host ? "" : "none";
  if (host) {
    $("opt-target").value = String((G.settings && G.settings.target) ?? 10);
    $("opt-naming").value = (G.settings && G.settings.naming) === false ? "off" : "on";
    $("opt-pvp").value = (G.settings && G.settings.pvp) || "off";
    $("opt-pvp").parentElement.hidden = (G.settings && G.settings.naming) === false;
    fillBankSelect($("opt-bank"), G.settings && G.settings.bank);
  }
  // everyone else is told which deck they are in for
  const lb = bankOr(G.settings && G.settings.bank);
  $("lobby-bank").hidden = host || BANKS.length < 2;
  if (!$("lobby-bank").hidden) $("lobby-bank").textContent = `Playing the ${lb.label.toLowerCase()}.`;

  const online = ps.filter(p => p.online);
  const allReady = online.length > 0 && online.every(p => p.ready);
  $("btn-begin").hidden = !host;
  $("btn-begin").disabled = !allReady || online.length < 1;
  const full = ps.length >= MAX_PLAYERS ? ` Room full — ${MAX_PLAYERS} is the most it takes.` : "";
  $("lobby-note").textContent = (!host
    ? (allReady ? `Waiting for ${player(G.hostId) ? player(G.hostId).name : "the host"} to begin…`
                : "Waiting for everyone to be ready…")
    : allReady ? `${online.length} player${online.length > 1 ? "s" : ""} ready — press Begin.`
               : "Everyone needs to tap “I'm ready”.") + full;
}

async function toggleReady() {
  if (!room) return;
  const mine = player(myId);
  await room.updatePlayer(myId, { ready: !(mine && mine.ready) });
}

async function beginGame() {
  const set = lobbySettings();
  P.bank = set.bank;
  savePrefs();
  await mutate(cur => {
    const ps = vals(cur.players).filter(p => p.online)
      .sort((a, b) => a.order - b.order).slice(0, MAX_PLAYERS);
    if (!ps.length) return cur;
    const d = C.seededShuffle(songsFor(set.bank), cur.seed);
    ps.forEach((p, i) => {
      cur.players[p.id].order = i;
      cur.players[p.id].cards = [d[i].id];
      cur.players[p.id].avatar = d[i].id;
      cur.players[p.id].tokens = 0;
      cur.players[p.id].nameHits = 0;
      cur.players[p.id].rounds = 0;
      cur.players[p.id].streak = 0;
    });
    const keep = new Set(ps.map(p => p.id));
    for (const p of vals(cur.players)) if (!keep.has(p.id)) delete cur.players[p.id];
    cur.settings = Object.assign({}, cur.settings, set);
    cur.deckIdx = ps.length;
    cur.turn = ps[0].id;
    cur.round = 1;
    // Everybody looks at who they are before the first clip plays.
    cur.phase = "intro";
    cur.pick = null;
    cur.result = null;
    cur.guesses = null;
    cur.guessSeq = 0;
    cur.steal = null;
    cur.tokenSteal = null;
    cur.vote = null;
    cur.voteRound = null;
    cur.finalRound = null;
    cur.winnerId = null;
    return cur;
  });
}

/** The introduction screen: everyone's name beside the record they were dealt. */
function renderIntro() {
  const ps = playerList();
  const ul = $("intro-grid");
  ul.innerHTML = "";
  for (const p of ps) {
    const li = el("li", (p.id === myId ? "is-me " : "") + (p.order === 0 ? "is-first" : ""));
    li.appendChild(avatarNode(p, "lg"));
    li.appendChild(el("div", "intro-name", p.name + (p.id === myId ? " (you)" : "")));
    const song = avatarSong(p);
    li.appendChild(el("div", "intro-song", song ? `${song.title} — ${song.artist}` : "no card"));
    if (p.order === 0) li.appendChild(el("div", "intro-tag", "plays first"));
    ul.appendChild(li);
  }
  ul.className = "intro-grid cols-" + Math.min(3, Math.max(1, ps.length));
  const host = isHost();
  $("btn-intro-go").hidden = !host;
  const names = ps.length === 1 ? "" : ` ${ps[0].name} plays first.`;
  $("intro-note").textContent = host
    ? `Everyone is looking at this.${names} Start when they have all had a look.`
    : `Waiting for ${(player(G.hostId) || {}).name || "the host"} to start the first round.${names}`;
}

async function startFirstRound() {
  await mutate(cur => {
    if (cur.phase !== "intro") return cur;
    cur.phase = "playing";
    return cur;
  });
}

/* ═════════════════════════ THE ROUND ═════════════════════════ */
function boardOf(p) { return C.sortBoard(cardsOf(p)); }

function clearAnswers() {
  $("in-title").value = "";
  $("in-artist").value = "";
}

async function chooseSlot(i) {
  if (!isMine() || G.phase !== "playing") return;
  await mutate(cur => { cur.pick = i; return cur; });
}

async function submit() {
  if (!isMine() || G.phase !== "playing" || G.pick == null) return;
  const song = currentSong();
  const titleIn = $("in-title").value.trim();
  const artistIn = $("in-artist").value.trim();
  clearAnswers();                  // don't carry a guess into the next round
  const naming = G.settings.naming !== false;
  const result = C.judge({
    song, board: boardOf(player(myId)), slot: G.pick,
    titleIn, artistIn, naming, strict: P.strict, alias: aliasFor(song.id),
  });
  result.by = myId;
  stopAudio();

  await mutate(cur => {
    if (cur.phase !== "playing") return cur;
    const p = cur.players[result.by];
    p.rounds = (p.rounds || 0) + 1;
    if (result.yearOk) {
      p.cards = cardIds(p).concat([song.id]);
      p.streak = (p.streak || 0) + 1;
      p.best = Math.max(p.best || 0, p.streak);
    } else {
      p.streak = 0;
    }
    if (result.named) p.nameHits = (p.nameHits || 0) + 1;
    if (result.tokenWon) p.tokens = (p.tokens || 0) + 1;
    cur.result = result;
    cur.phase = "revealed";
    return cur;
  });
}

/* ──────────────────── stealing by naming ────────────────────
   While a round is live, everybody else can try to name the song as well.
   Nothing is said about whether they were right until the reveal, and the
   order the database accepted the guesses in decides who was first — a clock
   reading would differ from device to device. */
const guessTyped = () => !!($("in-title").value.trim() || $("in-artist").value.trim());

async function submitGuess() {
  if (!G || G.phase !== "playing" || isMine() || !pvpOn()) return;
  const song = currentSong();
  if (!song || !player(myId)) return;
  const titleIn = $("in-title").value.trim();
  const artistIn = $("in-artist").value.trim();
  if (!titleIn && !artistIn) return;
  const v = C.judgeName({ song, titleIn, artistIn, strict: P.strict, alias: aliasFor(song.id) });
  const idx = G.deckIdx;
  await mutate(cur => {
    if (cur.phase !== "playing" || cur.turn === myId) return cur;
    if ((cur.deckIdx | 0) !== (idx | 0)) return cur;       // the round moved on
    const g = cur.guesses || (cur.guesses = {});
    const prev = g[myId];
    if (prev && prev.ok) return cur;                        // already home
    cur.guessSeq = (cur.guessSeq || 0) + 1;
    g[myId] = { id: myId, ok: v.ok, order: cur.guessSeq,
                tries: ((prev && prev.tries) || 0) + 1 };
    return cur;
  });
}

/* ──────────────────── stealing with a token ────────────────────
   Spending a token interrupts whoever is playing: everybody sees the popup,
   and the thief picks which card to lift off their timeline. */
async function startTokenSteal() {
  if (!G || G.phase !== "playing" || isMine() || !multiplayer()) return;
  await mutate(cur => {
    if (cur.phase !== "playing" || cur.tokenSteal) return cur;
    const me = cur.players[myId], victim = cur.players[cur.turn];
    if (!me || !victim || me.id === victim.id) return cur;
    if ((me.tokens || 0) < 1 || !vals(victim.cards).length) return cur;
    me.tokens = (me.tokens || 0) - 1;
    cur.tokenSteal = { byId: myId, fromId: victim.id, songId: null };
    return cur;
  });
}

async function takeCard(songId) {
  await mutate(cur => {
    const ts = cur.tokenSteal;
    if (!ts || ts.byId !== myId || ts.songId) return cur;
    const victim = cur.players[ts.fromId], thief = cur.players[ts.byId];
    if (!victim || !thief || !vals(victim.cards).includes(songId)) return cur;
    victim.cards = vals(victim.cards).filter(id => id !== songId);
    thief.cards = vals(thief.cards).concat([songId]);
    ts.songId = songId;
    return cur;
  });
}

async function endTokenSteal() {
  await mutate(cur => {
    if (cur.tokenSteal && !cur.tokenSteal.songId && cur.tokenSteal.byId !== myId) return cur;
    cur.tokenSteal = null;
    return cur;
  });
}

/* ──────────────────── calling a final round ────────────────────
   Only for a game with no card target. Two thirds of the room has to agree,
   and the round that agreement lands in is not the one that ends it — the
   next one is, so everybody gets the same number of turns. */
function tallyVote(cur) {
  const v = cur.vote;
  if (!v || v.result) return cur;
  const online = vals(cur.players).filter(p => p.online !== false).length;
  const need = C.votesNeeded(online);
  const cast = vals(v.votes);
  const yes = cast.filter(Boolean).length;
  const no = cast.length - yes;
  v.need = need;
  if (yes >= need) {
    v.result = "passed";
    cur.finalRound = (cur.round || 1) + 1;
  } else if (no > online - need) {
    v.result = "failed";
  }
  return cur;
}

async function callFinalVote() {
  await mutate(cur => {
    if (cur.phase !== "playing" || cur.finalRound) return cur;
    if (intOr(cur.settings && cur.settings.target, 10)) return cur;
    if (!cur.players[myId]) return cur;
    if (cur.voteRound === (cur.round || 1)) return cur;      // one call a round
    cur.voteRound = cur.round || 1;
    cur.vote = { by: myId, round: cur.round || 1, votes: { [myId]: true }, result: null };
    return tallyVote(cur);
  });
}

async function castVote(yes) {
  await mutate(cur => {
    const v = cur.vote;
    if (!v || v.result || !cur.players[myId]) return cur;
    if (v.votes && v.votes[myId] != null) return cur;
    (v.votes = v.votes || {})[myId] = !!yes;
    return tallyVote(cur);
  });
}

async function countAsCorrect() {
  if (!G || G.phase !== "revealed") return;
  const r = G.result;
  if (!r || r.by !== myId || !C.hasNearMiss(r, G.settings.naming !== false)) return;

  // Nothing is written down: being lenient once does not change the game for
  // every round afterwards, which is the point of the button.
  await mutate(cur => {
    const res = cur.result;
    if (!res || res.overridden) return cur;
    if (res.titleIn && !res.titleOk) { res.titleOk = true; res.overrodeTitle = true; }
    if (res.artistIn && !res.artistOk) { res.artistOk = true; res.overrodeArtist = true; }
    res.overridden = true;
    if (res.titleOk && res.artistOk && !res.named) {
      res.named = true;
      const p = cur.players[res.by];
      p.nameHits = (p.nameHits || 0) + 1;
      if (res.yearOk && !res.tokenWon) { p.tokens = (p.tokens || 0) + 1; res.tokenWon = true; }
    }
    return cur;
  });
}

/** Most cards, then most tokens — used when a final round runs out rather
 *  than somebody reaching a target. */
const byScore = (a, b) => Math.max(0, vals(b.cards).length - 1) - Math.max(0, vals(a.cards).length - 1)
  || (b.tokens || 0) - (a.tokens || 0) || (a.order || 0) - (b.order || 0);

async function nextTurn() {
  await mutate(cur => {
    if (cur.phase === "revealed") {
      // Settled here rather than at submit time, so a "close enough" the turn
      // player has just pressed counts before the card is taken off them.
      const w = C.stealWinner({ result: cur.result, guesses: cur.guesses,
                                mode: (cur.settings && cur.settings.pvp) || "off" });
      const r = cur.result;
      if (w && r && cur.players[w.id] && cur.players[r.by]) {
        const victim = cur.players[r.by], thief = cur.players[w.id];
        if (r.yearOk) victim.cards = vals(victim.cards).filter(id => id !== r.songId);
        thief.cards = vals(thief.cards).concat([r.songId]);
        cur.steal = { kind: "name", byId: w.id, fromId: r.by,
                      songId: r.songId, hadIt: !!r.yearOk };
        cur.phase = "stolen";
        return cur;
      }
    } else if (cur.phase !== "stolen") return cur;

    const ps = vals(cur.players).filter(p => p.online !== false).sort((a, b) => a.order - b.order);
    if (!ps.length) return cur;
    const target = intOr(cur.settings && cur.settings.target, 10);
    const done = target ? ps.slice().sort(byScore)
      .find(p => Math.max(0, vals(p.cards).length - 1) >= target) : null;
    cur.result = null;
    cur.pick = null;
    cur.steal = null;
    cur.guesses = null;
    cur.deckIdx = (cur.deckIdx || 0) + 1;
    if (done) {
      cur.phase = "finished";
      cur.winnerId = done.id;
      return cur;
    }
    const i = ps.findIndex(p => p.id === cur.turn);
    const nextP = ps[(i + 1) % ps.length];
    cur.turn = nextP.id;
    if (i + 1 >= ps.length) {
      cur.round = (cur.round || 1) + 1;
      if (cur.finalRound && cur.round > cur.finalRound) {
        cur.phase = "finished";
        cur.winnerId = (ps.slice().sort(byScore)[0] || {}).id || null;
        return cur;
      }
    }
    // A vote that was settled, or one the round has moved past because
    // somebody never answered it, comes off the screen.
    if (cur.vote && (cur.vote.result || (cur.vote.round || 0) < (cur.round || 1))) cur.vote = null;
    cur.phase = "playing";
    return cur;
  });
}

/** Anyone may move a dropped-out player along so the game is not stuck. */
async function skipTurn() {
  await mutate(cur => {
    if (cur.phase !== "playing") return cur;
    const ps = vals(cur.players).filter(p => p.online !== false).sort((a, b) => a.order - b.order);
    if (!ps.length) return cur;
    const i = ps.findIndex(p => p.id === cur.turn);
    cur.turn = ps[(i + 1) % ps.length].id;
    cur.pick = null;
    cur.guesses = null;
    cur.tokenSteal = null;
    cur.deckIdx = (cur.deckIdx || 0) + 1;
    if (i + 1 >= ps.length) {
      cur.round = (cur.round || 1) + 1;
      if (cur.finalRound && cur.round > cur.finalRound) {
        cur.phase = "finished";
        cur.winnerId = (ps.slice().sort(byScore)[0] || {}).id || null;
      }
    }
    return cur;
  });
}

/* ═══════════════════════ RENDERING ═══════════════════════ */
function render() {
  if (!G) return;
  if (G.phase === "lobby") {
    lastDeckIdx = -1;
    show("screen-lobby"); renderLobby();
    $("overlay").hidden = $("overlay-end").hidden = $("overlay-steal").hidden = true;
    return;
  }
  if (G.phase === "intro") {
    lastDeckIdx = -1;
    show("screen-intro"); renderIntro();
    $("overlay").hidden = $("overlay-end").hidden = $("overlay-steal").hidden = true;
    return;
  }
  if ($("screen-game").hidden) show("screen-game");

  // A card drops in on the render right after it is placed — which only
  // reads as a placement while the same timeline is still on screen, so in
  // multiplayer (where focus moves to the next player) it correctly skips.
  if (seen.phase === "revealed" && G.phase === "playing" &&
      seen.placed && seen.owner === (G.turn || null)) {
    freshId = seen.placed;
  }
  seen = {
    phase: G.phase,
    placed: (G.phase === "revealed" && G.result && G.result.yearOk) ? G.result.songId : null,
    owner: (G.phase === "revealed" && G.result) ? G.result.by : null,
  };

  renderLeaderboard();
  renderTurnBanner();
  renderVoteBar();
  renderTimeline();
  renderRoundPanel();
  renderStats();
  renderStealOverlay();

  if (G.phase === "revealed" && G.result) showReveal(G.result);
  else $("overlay").hidden = true;

  if (G.phase === "finished") showEnd();
  else { $("overlay-end").hidden = true; endShownFor = null; }

  if (G.phase === "playing") armForRound();
}

function renderStats() {
  const p = player(myId) || focusPlayer();
  $("stat-cards").textContent = p ? placedCount(p) : 0;
  $("stat-tokens").textContent = (p && p.tokens) || 0;
  $("stat-round").textContent = G.round || 0;
  $("stat-streak").textContent = (p && p.streak) || 0;
}

function renderLeaderboard() {
  const wrap = $("leaderboard-wrap");
  wrap.hidden = !multiplayer();
  if (!multiplayer()) return;
  const ol = $("leaderboard");
  ol.innerHTML = "";
  const ps = playerList().slice().sort((a, b) =>
    placedCount(b) - placedCount(a) || (b.tokens || 0) - (a.tokens || 0) ||
    a.order - b.order);
  for (const p of ps) {
    const li = el("li", "lb" + (p.id === G.turn ? " lb-turn" : "") +
                        (p.id === myId ? " lb-me" : "") + (p.online ? "" : " lb-off"));
    const nm = el("span", "lb-name", p.name);
    nm.prepend(avatarNode(p, "xs", p.id === G.turn));
    if (p.id === G.turn) nm.prepend(Object.assign(el("span", "lb-arrow", "▶"), {}));
    li.appendChild(nm);
    const sc = el("span", "lb-score");
    sc.appendChild(el("b", "lb-cards", String(placedCount(p))));
    sc.appendChild(el("span", "lb-sep", "·"));
    sc.appendChild(el("b", "lb-tok", String(p.tokens || 0)));
    li.appendChild(sc);
    ol.appendChild(li);
  }
}

function renderTurnBanner() {
  const b = $("turn-banner");
  b.hidden = !multiplayer();
  if (b.hidden) return;
  const owner = focusPlayer();
  fillAvatar($("turn-avatar"), owner, true);
  $("turn-name").textContent = !owner ? ""
    : owner.id === myId ? "Your turn" : `${owner.name}'s turn`;
  const bits = [`Round ${G.round || 1}`];
  if (owner) bits.push(plural(placedCount(owner), "card"), plural(owner.tokens || 0, "token"));
  if (owner && !owner.online) bits.push("dropped out");
  $("turn-sub").textContent = bits.join(" · ");
  $("final-flag").hidden = !isFinalRound();
}

/** The standing of a final-round vote, for everybody. */
function renderVoteBar() {
  const bar = $("vote-bar");
  const v = G.vote;
  if (!multiplayer() || !v) {
    bar.hidden = !(multiplayer() && G.finalRound);
    if (!bar.hidden) {
      bar.className = "vote-bar passed";
      bar.innerHTML = "";
      bar.appendChild(el("span", "vote-text", isFinalRound()
        ? "This is the final round — most cards wins."
        : `Carried by vote: round ${G.finalRound} is the last one.`));
    }
    return;
  }
  bar.hidden = false;
  bar.className = "vote-bar" + (v.result ? " " + v.result : "");
  bar.innerHTML = "";
  const caller = player(v.by);
  const votes = v.votes || {};
  const cast = vals(votes);
  const yes = cast.filter(Boolean).length;
  const online = playerList().filter(p => p.online !== false).length;
  const need = v.need || C.votesNeeded(online);
  const txt = el("span", "vote-text");
  if (v.result === "passed") {
    txt.innerHTML = `Carried — <b>round ${esc(String(G.finalRound || ""))}</b> is the last one.`;
  } else if (v.result === "failed") {
    txt.textContent = "Not carried — the game goes on.";
  } else {
    txt.innerHTML = `<b>${esc(caller ? caller.name : "Someone")}</b> wants the next round to be the last.`;
  }
  bar.appendChild(txt);
  bar.appendChild(el("span", "vote-tally", `${yes} of ${need} needed · ${cast.length}/${online} voted`));
  if (!v.result && player(myId) && votes[myId] == null) {
    const yesB = el("button", "btn btn-sm btn-primary", "Yes");
    yesB.type = "button";
    yesB.addEventListener("click", () => castVote(true));
    const noB = el("button", "btn btn-sm", "No");
    noB.type = "button";
    noB.addEventListener("click", () => castVote(false));
    bar.append(yesB, noB);
  } else if (!v.result) {
    bar.appendChild(el("span", "vote-tally", votes[myId] ? "you said yes" : "you said no"));
  }
}

function renderTimeline() {
  const owner = focusPlayer();
  const tl = $("timeline");
  tl.innerHTML = "";
  if (!owner) return;
  const board = boardOf(owner);
  const starterId = owner.avatar || cardIds(owner)[0];
  const mine = isMine() && G.phase === "playing";
  tl.classList.toggle("disabled", !mine);

  $("timeline-owner").textContent = multiplayer()
    ? (owner.id === myId ? "Your timeline" : `${owner.name}'s timeline`)
    : "Your timeline";

  for (let i = 0; i <= board.length; i++) {
    const slot = el("button", "slot");
    slot.type = "button";
    slot.appendChild(el("div", "slot-inner"));
    slot.appendChild(el("span", "slot-label", C.slotLabel(board, i)));
    slot.setAttribute("aria-label", `Place song ${C.slotLabel(board, i)}`);
    if (G.pick === i) slot.classList.add("chosen");
    if (!mine) slot.classList.add("locked");
    else slot.addEventListener("click", () => chooseSlot(i));
    tl.appendChild(slot);
    if (i < board.length) {
      tl.appendChild(cardNode(board[i], board[i].id === starterId, board[i].id === freshId));
    }
  }
  freshId = null;             // the animation is on the node now; play it once
  const focus = tl.querySelector(".card.fresh") || tl.querySelector(".slot.chosen");
  if (focus) requestAnimationFrame(() => focus.scrollIntoView({ inline: "center", block: "nearest" }));
}

function cardNode(c, isStarter, fresh) {
  const n = el("div", "card" + (isStarter ? " starter" : "") + (fresh ? " fresh" : ""));
  if (isStarter) n.appendChild(el("div", "card-tag", "Dealt"));
  if (c.art) {
    const img = el("img", "card-art");
    img.src = c.art; img.alt = ""; img.loading = "lazy"; img.width = 134; img.height = 134;
    img.addEventListener("error", () => img.remove());
    n.appendChild(img);
  }
  n.appendChild(el("div", "card-year", String(c.year)));
  n.appendChild(el("div", "card-title", c.title));
  n.appendChild(el("div", "card-artist", c.artist));
  return n;
}

function renderRoundPanel() {
  const naming = G.settings.naming !== false;
  const owner = focusPlayer();
  const mine = isMine();
  const playing = G.phase === "playing";
  const me = player(myId);
  const pvp = pvpOn();
  /* Everyone who is not playing may type the song in, and takes the card off
     the player whose turn it is if they fumble it. */
  const canGuess = pvp && playing && !mine && !!me;
  const myGuess = (G.guesses || {})[myId];

  $("naming").hidden = !naming || (!mine && !canGuess);
  $("in-title").disabled = $("in-artist").disabled = !(mine || canGuess);
  $("lab-title").innerHTML = mine
    ? "Song title <em>(optional — earns a token)</em>"
    : "Song title <em>(to steal the card)</em>";
  $("lab-artist").innerHTML = mine ? "Artist <em>(optional)</em>"
                                   : "Artist <em>(both have to be right)</em>";
  $("btn-submit").hidden = !mine;
  $("btn-submit").disabled = !playing || G.pick == null;
  $("btn-guess").hidden = !canGuess;
  $("btn-guess").disabled = !!(myGuess && myGuess.ok) || !guessTyped();
  $("btn-guess").textContent = !myGuess ? "Lock in my guess"
    : myGuess.ok ? "Locked in ✓" : "That wasn't it — try again";
  $("btn-guess").classList.toggle("btn-primary", !(myGuess && myGuess.ok));

  $("btn-token-steal").hidden = !(multiplayer() && playing && !mine && me &&
    (me.tokens || 0) > 0 && owner && cardIds(owner).length && !G.tokenSteal);
  $("btn-call-final").hidden = !(multiplayer() && playing && noLimit() && me &&
    !G.finalRound && G.voteRound !== (G.round || 1));
  $("btn-skip").hidden = !(multiplayer() && playing && !mine && owner && !owner.online);

  const guessCount = vals(G.guesses).length;
  const st = $("slot-status");
  if (!playing) {
    st.className = "slot-status";
    st.textContent = "Revealed — see the card.";
  } else if (canGuess) {
    st.className = "slot-status" + (myGuess && myGuess.ok ? " set" : "");
    st.textContent = myGuess && myGuess.ok
      ? `You have named it. If ${owner ? owner.name : "they"} ${
          pvpMode() === "hard" ? "puts it in the wrong gap" : "cannot name it"}, the card is yours.`
      : `Name it before ${owner ? owner.name + " submits" : "they submit"} — if they ${
          pvpMode() === "hard" ? "misplace it" : "cannot name it"}, you take the card.`;
  } else if (G.pick != null) {
    st.className = "slot-status set";
    st.innerHTML = "";
    const who = mine ? "Placing this song " : `${esc(owner.name)} is placing it `;
    st.append(who, Object.assign(el("strong"), { textContent: C.slotLabel(boardOf(owner), G.pick) }));
  } else {
    st.className = "slot-status";
    st.textContent = mine ? "Press play, then click a gap on the timeline"
                          : `Waiting for ${owner ? owner.name : "the next player"}…`;
  }

  const cards = owner ? boardOf(owner).length : 0;
  $("timeline-hint").innerHTML = !mine
    ? (pvp ? "Name the song yourself and the card can be yours." : "Everyone watches.")
    : cards > 1
      ? `Pick the gap where this song belongs — <strong>${cards}</strong> cards on the board.`
      : "Listen, then choose: <strong>before</strong> or <strong>after</strong> the song you were dealt.";

  $("round-fineprint").innerHTML = !multiplayer()
    ? "Tip: <kbd>Space</kbd> play/pause &middot; <kbd>Enter</kbd> submit"
    : guessCount && playing
      ? `The clip plays on your own device. <strong>${guessCount}</strong> ${
          guessCount === 1 ? "player has" : "players have"} locked in a guess.`
      : "The clip plays on your own device — press play whenever you like.";
}

/* ─────────────────────── reveal ─────────────────────── */
function verdict(cls, ico, html) {
  const li = el("li", cls);
  li.appendChild(el("span", "vd-ico", ico));
  const d = el("div"); d.innerHTML = html; li.appendChild(d);
  return li;
}

function showReveal(r) {
  const song = BY_ID.get(r.songId);
  if (!song) return;
  const who = player(r.by);
  const art = $("rv-art");
  if (song.art) { art.src = song.art; art.style.visibility = "visible"; }
  else art.style.visibility = "hidden";
  art.onerror = () => { art.style.visibility = "hidden"; };

  $("rv-who").hidden = !multiplayer();
  if (multiplayer()) {
    fillAvatar($("rv-who-avatar"), who);
    $("rv-who-name").textContent = who ? (who.id === myId ? "Your guess" : `${who.name}'s guess`) : "";
  }
  $("rv-year").textContent = song.year;
  $("rv-title").textContent = song.title;
  $("rv-artist").textContent = song.artist;
  $("rv-album").textContent = song.album ? `from ${song.album}` : "";

  renderVerdicts(r, song, who);
  // How many were naming along is worth saying; who got it right is not, or
  // the steal popup would have nothing left to announce.
  const others = vals(G.guesses).filter(g => g.id !== r.by).length;
  $("rv-guesses").hidden = !others;
  $("rv-guesses").textContent = others
    ? `${plural(others, "other player")} had a go at naming it.`
    : "";
  $("btn-next").hidden = !canAdvance();
  $("btn-next").textContent = "Next song";
  $("overlay").hidden = false;
  if (!$("btn-next").hidden) $("btn-next").focus();
}

function renderVerdicts(r, song, who) {
  const naming = G.settings.naming !== false;
  const board = C.sortBoard(cardsOf(player(r.by)).filter(c => c.id !== r.songId || !r.yearOk));
  const v = $("verdicts");
  v.innerHTML = "";

  v.appendChild(r.yearOk
    ? verdict("ok", "✓", `Correct spot — <strong>${esc(C.slotLabel(board, r.slot))}</strong>. Card placed.`)
    : verdict("no", "✕", `Wrong gap. ${song.year} belongs <strong>${
        vals(r.correct).map(i => esc(C.slotLabel(board, i))).join(" or ")}</strong>, not ${
        esc(C.slotLabel(board, r.slot))}. No card.`));

  if (naming) {
    v.appendChild(r.titleOk ? verdict("ok", "✓", `Title: right.${r.overrodeTitle ? " <em>(counted)</em>" : ""}`)
      : r.titleIn ? verdict("no", "✕", `Title: “${esc(r.titleIn)}”.`)
                  : verdict("skip", "–", "Title: left blank."));
    v.appendChild(r.artistOk ? verdict("ok", "✓", `Artist: right.${r.overrodeArtist ? " <em>(counted)</em>" : ""}`)
      : r.artistIn ? verdict("no", "✕", `Artist: “${esc(r.artistIn)}”.`)
                   : verdict("skip", "–", "Artist: left blank."));
    if (r.tokenWon) {
      v.appendChild(verdict("tok", "★", `<strong>Token!</strong> ${
        who ? esc(who.name) + " now has" : "You have"} ${(who && who.tokens) || 0}.`));
    } else if (r.named && !r.yearOk) {
      v.appendChild(verdict("skip", "–", "Named it, but the year was wrong — no token."));
    }
    if (r.overridden) v.appendChild(verdict("skip", "✎", "Counted for this round only — nothing is written down."));
  }
  if (song.chartYear && song.chartYear !== song.year) {
    v.appendChild(verdict("skip", "ⓘ", `Released ${song.year}; peaked on the ${song.chartYear} year-end chart.`));
  }
  $("btn-count").hidden = !(r.by === myId && C.hasNearMiss(r, naming));
}

/* ─────────────────── a card changes hands ───────────────────
   One popup covers both ways it happens: named off somebody, or lifted with
   a token. The thief picks the card in the token case, so the same dialog is
   the picker as well. */
function renderStealOverlay() {
  const ts = G.tokenSteal || null;
  const st = G.phase === "stolen" ? G.steal : null;
  const show = !!(ts || st);
  $("overlay-steal").hidden = !show;
  if (!show) return;

  const kind = ts ? "token" : "name";
  const thief = player(ts ? ts.byId : st.byId);
  const victim = player(ts ? ts.fromId : st.fromId);
  const songId = ts ? ts.songId : st.songId;
  const song = songId ? BY_ID.get(songId) : null;
  const meThief = thief && thief.id === myId;

  fillAvatar($("steal-thief-av"), thief, true);
  fillAvatar($("steal-victim-av"), victim);
  $("steal-thief-name").textContent = thief ? (meThief ? "You" : thief.name) : "";
  $("steal-victim-name").textContent = victim ? (victim.id === myId ? "You" : victim.name) : "";

  const them = victim ? (victim.id === myId ? "your" : `${victim.name}'s`) : "their";
  const they = thief ? (meThief ? "You" : thief.name) : "Someone";
  if (kind === "name") {
    $("steal-title").textContent = `${they} stole ${them} card by guessing the song`;
    $("steal-sub").textContent = st.hadIt
      ? "It was placed right, and then taken straight off the timeline."
      : "They could not place it, so the card goes to whoever named it first.";
  } else if (!songId) {
    $("steal-title").textContent = `${they} ${meThief ? "are" : "is"} stealing ${them} card using a token`;
    $("steal-sub").textContent = meThief
      ? "A token buys you one card off their timeline."
      : `Waiting for ${thief ? thief.name : "them"} to choose.`;
  } else {
    $("steal-title").textContent = `${they} took ${them} card`;
    $("steal-sub").textContent = "A token well spent.";
  }

  const cardWrap = $("steal-card");
  cardWrap.innerHTML = "";
  if (song) cardWrap.appendChild(cardNode(song, false, true));

  const picking = kind === "token" && !songId;
  $("steal-pick-wrap").hidden = !picking;
  if (picking) {
    const pick = $("steal-pick");
    pick.innerHTML = "";
    for (const c of boardOf(victim)) {
      const b = el("button", "pick-card");
      b.type = "button";
      b.appendChild(cardNode(c, c.id === (victim.avatar || ""), false));
      b.disabled = !meThief;
      if (meThief) b.addEventListener("click", () => takeCard(c.id));
      pick.appendChild(b);
    }
    $("steal-pick-prompt").textContent = meThief
      ? "Tap the card you are taking."
      : `${victim ? victim.name : "Their"} timeline, waiting to be raided.`;
  }

  const ok = $("btn-steal-ok");
  ok.hidden = picking || (kind === "name" && !canAdvance());
  ok.textContent = kind === "name" ? "Next song" : "Carry on";
  if (!ok.hidden) ok.focus();
}

function rankedPlayers() {
  return playerList().slice().sort(byScore);
}

/* ─────────────────── the ending, in two parts ───────────────────
   The winner on their own first, then the table. */
function showEnd() {
  const fresh = endShownFor !== (G.winnerId || "done");
  if (fresh) {
    endShownFor = G.winnerId || "done";
    endStage = "win";
    stopAudio();
  }
  const ps = rankedPlayers();
  const win = player(G.winnerId) || ps[0];
  $("overlay-end").hidden = false;
  $("end-victory").hidden = endStage !== "win";
  $("end-ranks").hidden = endStage !== "ranks";

  if (endStage === "win") {
    fillAvatar($("win-avatar"), win);
    $("win-kicker").textContent = multiplayer() ? "Winner" : "Timeline complete";
    $("end-title").textContent = !multiplayer() ? "You filled your timeline"
      : win ? (win.id === myId ? "You win!" : `${win.name} wins!`) : "Game over";
    const song = avatarSong(win);
    const tail = song ? ` Still carrying ${song.title}.` : "";
    $("win-sub").textContent = win
      ? `${plural(placedCount(win), "card")} placed${
          win.tokens ? `, ${plural(win.tokens, "token")} left over` : ""}.${
          multiplayer() ? tail : ""}`
      : "";
    $("btn-see-ranks").textContent = multiplayer() ? "Final rankings" : "How you did";
    $("btn-see-ranks").focus();
    return;
  }

  const box = $("end-stats");
  box.innerHTML = "";
  if (multiplayer()) {
    box.className = "end-stats end-table";
    ps.forEach((p, i) => {
      const row = el("div", "end-row" + (p.id === myId ? " is-me" : ""));
      row.appendChild(el("span", "er-rank", `${i + 1}.`));
      row.appendChild(Object.assign(avatarNode(p, "sm"), { className: "avatar avatar-sm er-face" }));
      row.appendChild(el("span", "er-name", p.name));
      row.appendChild(el("span", "er-val", plural(placedCount(p), "card")));
      row.appendChild(el("span", "er-val er-tok", plural(p.tokens || 0, "token")));
      box.appendChild(row);
    });
  } else {
    box.className = "end-stats";
    const p = player("solo");
    const acc = p.rounds ? Math.round((placedCount(p) / p.rounds) * 100) : 0;
    [["Cards placed", placedCount(p)], ["Tokens", p.tokens || 0],
     ["Year accuracy", acc + "%"], ["Best streak", p.best || 0],
     ["Songs named", p.nameHits || 0], ["Rounds", p.rounds || 0]].forEach(([lab, val]) => {
      const d = el("div", "end-stat");
      d.appendChild(el("b", null, String(val)));
      d.appendChild(el("span", null, lab));
      box.appendChild(d);
    });
  }
  $("ranks-title").textContent = multiplayer() ? "Final rankings" : "How you did";
  $("btn-again").textContent = multiplayer() ? (isHost() ? "Back to the lobby" : "Close") : "Play again";
  $("btn-again").focus();
}

/* ─────────────────── the playlist ───────────────────
   Every record that came up: the ones dealt out at the start and every one
   played since, in the order the deck gave them, plus anything a mid-game
   joiner was dealt off the far end. */
function gameSongs() {
  const out = [], have = new Set();
  const add = sg => { if (sg && !have.has(sg.id)) { have.add(sg.id); out.push(sg); } };
  const d = deck();
  const upto = Math.min(d.length, Math.max(0, G.deckIdx | 0));
  for (let i = 0; i < upto; i++) add(d[i]);
  for (const p of playerList()) for (const id of cardIds(p)) add(BY_ID.get(id));
  return out;
}

let playlist = null;          // the lazily imported playlist.js
let exportSongs = [];

async function openExport() {
  exportSongs = gameSongs();
  if (!playlist) playlist = await import("./playlist.js");
  const spotify = await playlist.spotifyConfigured();
  $("exp-count").textContent = `${plural(exportSongs.length, "song")} came up, oldest first.`;
  renderExportList();
  $("btn-exp-spotify").hidden = !spotify;
  $("btn-exp-spotify").disabled = false;
  $("btn-exp-spotify").textContent = "Make a Spotify playlist";
  $("exp-note").innerHTML = spotify
    ? "Each button opens that song in a new tab. Or let Spotify build the whole "
      + "playlist — it will ask you to sign in first."
    : "Each button opens that song in a new tab. To have Spotify build the whole "
      + "playlist instead, put a client id in <code>app/playlist-config.js</code> "
      + "and register this exact redirect URI with it:<br><code class=\"exp-uri\">"
      + esc(playlist.redirectUri()) + "</code>";
  $("overlay-export").hidden = false;
  $("btn-close-export").focus();
}

/** Every song, each with a way straight into either app. Real links rather
 *  than buttons that call window.open: a pop-up blocker never sees them, and
 *  they can be middle-clicked or copied like any other link. */
function renderExportList() {
  const ol = $("exp-songs");
  ol.innerHTML = "";
  const link = (song, href, label, cls) => {
    const a = el("a", "exp-link " + cls, label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.setAttribute("aria-label", `Find ${song.title} by ${song.artist} on ${label}`);
    return a;
  };
  for (const song of exportSongs) {
    const li = el("li", "exp-song");
    li.appendChild(el("b", "exp-year", String(song.year)));
    const text = el("div", "exp-text");
    text.appendChild(el("span", "exp-t", song.title));
    text.appendChild(el("span", "exp-a", song.artist));
    li.appendChild(text);
    const links = el("div", "exp-links");
    links.appendChild(link(song, playlist.spotifySearch(song), "Spotify", "exp-sp"));
    links.appendChild(link(song, playlist.ytmSearch(song), "YT Music", "exp-yt"));
    li.appendChild(links);
    ol.appendChild(li);
  }
}

async function makeSpotifyPlaylist() {
  if (!playlist || !playlist.spotifyReady()) return;
  const btn = $("btn-exp-spotify");
  btn.disabled = true;
  const name = multiplayer() ? `Timeline — room ${room.code}` : "Timeline";
  try {
    const url = await playlist.toSpotify(exportSongs, name, msg => {
      $("exp-note").textContent = msg;
    });
    $("exp-note").innerHTML = `Playlist made. <a href="${esc(url)}" target="_blank" rel="noopener">Open it in Spotify</a>.`;
    btn.textContent = "Done";
  } catch (err) {
    $("exp-note").textContent = "Spotify said no: " + ((err && err.message) || err);
    btn.disabled = false;
  }
}

/* ═══════════════════════ AUDIO ═══════════════════════ */
const audio = $("audio");
let clipTimer = null, srcP = null, jsonpSeq = 0;
const srcCache = new Map();

function jsonp(url, timeoutMs = 9000) {
  return new Promise((resolve, reject) => {
    const cb = "__dzcb" + (++jsonpSeq);
    const tag = document.createElement("script");
    let timer;
    const finish = fn => { clearTimeout(timer); delete window[cb]; tag.remove(); fn(); };
    timer = setTimeout(() => finish(() => reject(new Error("timed out"))), timeoutMs);
    window[cb] = data => finish(() => resolve(data));
    tag.onerror = () => finish(() => reject(new Error("network error")));
    tag.src = url + (url.includes("?") ? "&" : "?") + "output=jsonp&callback=" + cb;
    document.head.appendChild(tag);
  });
}

/** iTunes URLs are stable and baked in; Deezer's are signed and expire within
 *  the hour, so those are fetched when needed — by JSONP, because the Deezer
 *  API sends no CORS header. */
function resolveSrc(song) {
  if (!song) return Promise.reject(new Error("no song"));
  if (song.preview) return Promise.resolve(song.preview);
  if (!song.dz) return Promise.reject(new Error("no audio source"));
  const hit = srcCache.get(song.id);
  if (hit && hit.until > Date.now()) return Promise.resolve(hit.url);
  return jsonp("https://api.deezer.com/track/" + song.dz).then(d => {
    if (!d || !d.preview) throw new Error("no preview for this track");
    srcCache.set(song.id, { url: d.preview, until: Date.now() + 20 * 60 * 1000 });
    return d.preview;
  });
}

function armForRound() {
  if (G.deckIdx === lastDeckIdx) return;
  lastDeckIdx = G.deckIdx;
  stopAudio();
  audio.removeAttribute("src");
  audio.volume = P.volume;
  $("scrub-fill").style.width = "0%";
  $("player-label").textContent = `Round ${G.round} — press play`;
  $("player-sub").textContent = P.previewLen ? `${P.previewLen}-second clip` : "30-second preview";
  clearAnswers();
  armAudio(currentSong());
  const nxt = songAt(G.deckIdx + 1);
  if (nxt) resolveSrc(nxt).catch(() => {});
}

function armAudio(song) {
  srcP = resolveSrc(song).then(url => {
    if (currentSong() === song) { audio.src = url; audio.volume = P.volume; }
    return url;
  });
  srcP.catch(() => {});
  return srcP;
}

function stopAudio() {
  clearTimeout(clipTimer);
  audio.pause();
  try { audio.currentTime = 0; } catch (_) {}
  $("btn-play").classList.remove("playing", "loading");
}

function togglePlay() {
  if (!G || !currentSong()) return;
  if (!audio.paused) { audio.pause(); $("btn-play").classList.remove("playing"); return; }
  playFromStart(audio.currentTime > 0.05 && audio.currentTime < (P.previewLen || 30));
}

function playFromStart(resume) {
  const btn = $("btn-play");
  btn.classList.add("loading");
  const song = currentSong();
  const ready = audio.getAttribute("src") ? Promise.resolve() : (srcP || armAudio(song));
  ready.then(() => {
    if (currentSong() !== song) return;
    if (!resume) { try { audio.currentTime = 0; } catch (_) {} }
    return audio.play();
  }).then(() => {
    btn.classList.remove("loading");
    btn.classList.add("playing");
    $("player-label").textContent = `Round ${G.round} — playing…`;
    if (P.previewLen) {
      clearTimeout(clipTimer);
      clipTimer = setTimeout(() => { audio.pause(); btn.classList.remove("playing"); },
                             Math.max(300, (P.previewLen - audio.currentTime) * 1000));
    }
  }).catch(err => {
    btn.classList.remove("loading", "playing");
    $("player-label").textContent = "Could not play this clip";
    $("player-sub").textContent = "Check your connection, then press Replay — or submit to reveal it.";
    console.warn("playback failed:", err && err.message);
  });
}

audio.addEventListener("timeupdate", () => {
  const span = P.previewLen || audio.duration || 30;
  $("scrub-fill").style.width = Math.min(100, (audio.currentTime / span) * 100) + "%";
});
audio.addEventListener("ended", () => {
  $("btn-play").classList.remove("playing");
  if (G && G.phase === "playing") $("player-label").textContent = `Round ${G.round} — clip finished`;
});
audio.addEventListener("error", () => {
  if (!audio.getAttribute("src")) return;
  $("player-label").textContent = "This clip would not load";
  $("btn-play").classList.remove("loading", "playing");
});

/* ═══════════════════════ WIRING ═══════════════════════ */
$("btn-solo").addEventListener("click", soloSetup);
$("btn-multi").addEventListener("click", () => { joinError(""); show("screen-join"); $("in-name").focus(); });
$("btn-back-mode").addEventListener("click", () => show("screen-mode"));
$("btn-back-mode2").addEventListener("click", () => show("screen-mode"));
$("btn-create").addEventListener("click", createRoom);
$("btn-join").addEventListener("click", joinRoom);
$("in-code").addEventListener("input", e => { e.target.value = e.target.value.toUpperCase(); });
$("btn-ready").addEventListener("click", () => toggleReady());
$("btn-begin").addEventListener("click", beginGame);
$("btn-leave-lobby").addEventListener("click", () => leaveRoom());
$("btn-join-new").addEventListener("click", joinAsNewPlayer);
$("btn-rejoin-pick").addEventListener("click", showRejoinList);
$("btn-rejoin-back").addEventListener("click", showRejoinChoice);
$("btn-rejoin-cancel").addEventListener("click", () => {
  stopRejoinPoll();
  pendingJoin = null;
  show("screen-join");
});
$("btn-copy-link").addEventListener("click", async () => {
  const url = location.href.split("#")[0];
  try { await navigator.clipboard.writeText(url); $("btn-copy-link").textContent = "Link copied"; }
  catch (_) { $("btn-copy-link").textContent = url; }
  setTimeout(() => { $("btn-copy-link").textContent = "Copy the link"; }, 2500);
});
for (const id of ["opt-target", "opt-naming", "opt-pvp", "opt-bank"]) {
  $(id).addEventListener("change", () => {
    // Lobby only: changing the deck once the cards are dealt would reshuffle
    // the running order underneath a game in progress.
    if (multiplayer() && isHost() && G && G.phase === "lobby") {
      room.update({ settings: Object.assign(lobbySettings(), { seed: G.settings.seed }) });
    }
  });
}
$("btn-intro-go").addEventListener("click", startFirstRound);
$("btn-guess").addEventListener("click", submitGuess);
for (const id of ["in-title", "in-artist"]) {
  $(id).addEventListener("input", () => {
    if (!$("btn-guess").hidden) {
      const mine = (G && G.guesses && G.guesses[myId]) || null;
      $("btn-guess").disabled = !!(mine && mine.ok) || !guessTyped();
    }
  });
}
$("btn-token-steal").addEventListener("click", startTokenSteal);
$("btn-call-final").addEventListener("click", callFinalVote);
$("btn-steal-ok").addEventListener("click", () => {
  if (G && G.tokenSteal) endTokenSteal(); else nextTurn();
});
$("btn-see-ranks").addEventListener("click", () => { endStage = "ranks"; render(); });
$("btn-export").addEventListener("click", () => openExport().catch(err => {
  $("exp-note").textContent = "Could not build the list: " + ((err && err.message) || err);
  $("overlay-export").hidden = false;
}));
$("btn-close-export").addEventListener("click", () => { $("overlay-export").hidden = true; });
$("btn-exp-spotify").addEventListener("click", makeSpotifyPlaylist);
$("btn-exp-copy").addEventListener("click", async () => {
  const b = $("btn-exp-copy");
  const text = playlist ? playlist.lines(exportSongs) : "";
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch (_) {
    // no clipboard permission (or no https): the old way still works
    const ta = el("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand("copy"); } catch (_2) {}
    ta.remove();
  }
  b.textContent = ok ? "Copied" : "Could not copy";
  setTimeout(() => { b.textContent = "Copy the list"; }, 2500);
});
$("btn-exp-csv").addEventListener("click", () => {
  if (playlist) playlist.download("timeline-songs.csv", playlist.csv(exportSongs), "text/csv");
});

$("btn-start").addEventListener("click", startSolo);
$("btn-play").addEventListener("click", togglePlay);
$("btn-replay").addEventListener("click", () => playFromStart(false));
$("btn-submit").addEventListener("click", submit);
$("btn-count").addEventListener("click", countAsCorrect);
$("btn-next").addEventListener("click", nextTurn);
$("btn-skip").addEventListener("click", skipTurn);
$("btn-again").addEventListener("click", async () => {
  $("overlay-export").hidden = true;
  if (!multiplayer()) { $("overlay-end").hidden = true; soloSetup(); return; }
  if (isHost()) {
    await mutate(cur => {
      cur.phase = "lobby"; cur.result = null; cur.pick = null;
      cur.winnerId = null; cur.seed = C.newSeed();
      cur.guesses = null; cur.steal = null; cur.tokenSteal = null;
      cur.vote = null; cur.voteRound = null; cur.finalRound = null;
      for (const p of vals(cur.players)) { cur.players[p.id].ready = false; }
      return cur;
    });
  } else {
    $("overlay-end").hidden = true;
  }
});
$("btn-restart").addEventListener("click", () => {
  if (multiplayer()) leaveRoom(); else { stopAudio(); G = null; show("screen-mode"); }
});
$("btn-settings").addEventListener("click", () => {
  // The room code lives here too, for when somebody asks mid-game.
  $("set-room").hidden = !multiplayer();
  if (multiplayer()) $("set-room-code").textContent = room.code;
  $("opt-preview-len").value = String(P.previewLen);
  $("opt-volume").value = String(P.volume);
  $("opt-strict").value = String(P.strict);
  $("overlay-settings").hidden = false;
});
$("btn-close-settings").addEventListener("click", () => {
  $("overlay-settings").hidden = true;
  P.previewLen = intOr($("opt-preview-len").value, 0);
  P.strict = numOr($("opt-strict").value, 0.82);
  P.volume = numOr($("opt-volume").value, 0.8);
  audio.volume = P.volume;
  savePrefs();
});
$("btn-copy-room").addEventListener("click", async () => {
  const b = $("btn-copy-room");
  const url = location.href.split("#")[0].split("?")[0] + "?room=" + (room ? room.code : "");
  try { await navigator.clipboard.writeText(url); b.textContent = "Link copied"; }
  catch (_) { b.textContent = "Copy failed"; }
  setTimeout(() => { b.textContent = "Copy the link"; }, 2500);
});
$("opt-volume").addEventListener("input", e => {
  P.volume = numOr(e.target.value, 0.8); audio.volume = P.volume; savePrefs();
});

document.addEventListener("keydown", e => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
  if (!$("overlay-settings").hidden || !$("overlay-export").hidden) return;
  if (!$("overlay-steal").hidden) {
    if ((e.key === "Enter" || e.key === " ") && !$("btn-steal-ok").hidden) {
      e.preventDefault();
      if (G && G.tokenSteal) endTokenSteal(); else nextTurn();
    }
    return;
  }
  if (!$("overlay").hidden) {
    if ((e.key === "Enter" || e.key === " ") && !$("btn-next").hidden) { e.preventDefault(); nextTurn(); }
    if (e.key.toLowerCase() === "c" && !$("btn-count").hidden) { e.preventDefault(); countAsCorrect(); }
    return;
  }
  if (!$("overlay-end").hidden) return;
  if (!$("screen-setup").hidden) { if (e.key === "Enter") { e.preventDefault(); startSolo(); } return; }
  if (!$("screen-join").hidden) { if (e.key === "Enter") { e.preventDefault(); joinRoom(); } return; }
  if (!$("screen-intro").hidden) {
    if (e.key === "Enter" && !$("btn-intro-go").hidden) { e.preventDefault(); startFirstRound(); }
    return;
  }
  if ($("screen-game").hidden) return;
  // Enter in the naming boxes sends whichever submission is yours to send.
  if (e.key === "Enter" && typing && /^in-(title|artist)$/.test(e.target.id)) {
    e.preventDefault();
    if (isMine()) { if (!$("btn-submit").disabled) submit(); }
    else if (!$("btn-guess").hidden && !$("btn-guess").disabled) submitGuess();
    return;
  }
  if (e.key === " " && !typing) { e.preventDefault(); togglePlay(); }
  if (e.key === "Enter" && !typing && !$("btn-submit").disabled) { e.preventDefault(); submit(); }
  if (e.key >= "1" && e.key <= "9" && !typing && isMine()) {
    const i = parseInt(e.key, 10) - 1;
    const owner = focusPlayer();
    if (owner && i <= boardOf(owner).length) chooseSlot(i);
  }
});
// Keep the disconnect handler armed on teardown; it is what marks us offline.
window.addEventListener("pagehide", () => { if (room) room.detach(); });

/* ═══════════════════════ BOOT ═══════════════════════ */
(function boot() {
  document.body.dataset.booted = "1";
  const fp = $("setup-fineprint");
  if (!BANKS.length) {
    fp.innerHTML = "<strong>No song data found.</strong> Run the build scripts in <code>build/</code>.";
    $("btn-solo").disabled = $("btn-multi").disabled = true;
  } else {
    fp.textContent = BANKS.map(b =>
        `${b.label}: ${b.songs.length} songs, ${b.min}–${b.max} (${b.years} years)`).join(". ")
      + ". Clips are 30-second previews streamed from Apple and Deezer.";
  }
  const code = new URLSearchParams(location.search).get("room");
  if (code) { show("screen-join"); $("in-code").value = code.toUpperCase(); }
  else show("screen-mode");

  if (location.search.includes("test")) {
    const hook = Object.assign({}, C, {
      aliasesFor: id => C.aliasesFor(aliases, id),
      aliases: () => aliases,
      clearAliases: () => { aliases = {}; C.saveAliases(aliases); },
      countAsCorrect, submit, nextTurn, skipTurn, chooseSlot, render, startSolo,
      submitGuess, startTokenSteal, takeCard, endTokenSteal, startFirstRound,
      callFinalVote, castVote, beginGame, gameSongs,
      avatarSong, setMe: id => { myId = id; },
      hasNearMiss: r => C.hasNearMiss(r, G && G.settings.naming !== false),
      currentSong, boardOf, player, placedCount, playerList, focusPlayer,
      isMine: () => isMine(), isHost: () => isHost(), myId: () => myId,
      // force the audio for this round to be set up again from scratch
      rearm: () => { lastDeckIdx = -1; stopAudio(); audio.removeAttribute("src");
                     srcP = null; armForRound(); },
    });
    // defineProperty, not a literal getter in Object.assign — assign would
    // call the getter once and copy the value instead of the accessor.
    Object.defineProperty(hook, "G", { get: () => G, set: v => { G = v; } });
    Object.defineProperty(hook, "S", { get() {
      const p = player(myId) || focusPlayer();
      return {
        get cards() { return cardsOf(p); },
        get current() { return currentSong(); },
        get tokens() { return (p && p.tokens) || 0; },
        get nameHits() { return (p && p.nameHits) || 0; },
        get streak() { return (p && p.streak) || 0; },
        get round() { return G && G.round; },
        get strict() { return P.strict; }, set strict(v) { P.strict = v; },
      };
    } });
    window.__RULES__ = hook;
  }
})();
