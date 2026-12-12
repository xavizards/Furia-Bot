import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import express from 'express';
import QRCode from 'qrcode';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { Worker } from 'node:worker_threads';

// FURIA BOT v3.1.1 — DRAFT5, sem Cito API
const app = express();
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD;
const DATA = process.env.RAILWAY_VOLUME_MOUNT_PATH || './data';
const stateFile = path.join(DATA, 'furia-bot.json');
const teamUrl = 'https://draft5.gg/equipe/330-FURIA';

// A partida é selecionada pelo calendário ou pelo comando /partida.
let saved = {};
try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
const emptyMatch = () => ({ id: 0, event: 'CS2', opponent: 'A DEFINIR', furiaIsTeamA: true, maps: [], furiaPlayers: [], enemyPlayers: [], bestOf: 0, startsAt: 0 });
let match = emptyMatch();
if (saved.match && Number.isSafeInteger(saved.match.id) && saved.match.id > 0) match = { ...emptyMatch(), ...saved.match };
else if (saved.matchId === 47830) match = { ...emptyMatch(), id:47830, event:'PGL MAJOOOR', opponent:'THE ONE', maps:['CACHE','DUST2','MIRAGE'], bestOf:3, startsAt:Date.parse('2026-12-12T09:00:00-03:00'), furiaPlayers:['FalleN','KSCERATO','yuurih','YEKINDAR','molodoy'], enemyPlayers:['BELCHONOKK','ArtFr0st','fame','Ax1Le','nafany'] };
let matchUrl = match.id ? 'https://draft5.gg/partida/' + match.id : teamUrl;
const sameMatch = match.id > 0 && saved.matchId === match.id;
let matchConfirmed = false;
let autoMode = saved.autoMode !== false;
let seriesEnded = sameMatch && saved.seriesEnded === true;
let manualMatch = sameMatch && saved.manualMatch === true;
let gridBinding = sameMatch ? String(saved.gridBinding || '') : '';
let upcoming = [];
let discoveryBusy = false, lastDiscovery = 0, discoveryRetryAt = 0;
const alerts = new Set(Array.isArray(saved.alerts) ? saved.alerts.slice(-200) : []);
let groupId = typeof saved.groupId === 'string' && saved.groupId.endsWith('@g.us') ? saved.groupId : '';
let sock, qrCode = '', connected = false, monitoring = saved.monitoring === true, groups = [];
let status = 'Aguardando conexão...';
let lastMessage = sameMatch ? withoutSource(saved.lastMessage) : '';
let snapshot = sameMatch ? saved.snapshot || null : null;
const scores = new Map(sameMatch ? Object.entries(saved.scores || {}) : []);
let sentKey = sameMatch ? String(saved.sentKey || '') : '';
let lastRound = sameMatch ? saved.lastRound || null : null;
if (lastRound) delete lastRound.commentary;
let lastNotice = sameMatch ? saved.lastNotice || null : null;
if (lastNotice) lastNotice.text = withoutSource(lastNotice.text);
let narration = saved.narration !== false;
const noticeKeys = new Set(sameMatch && Array.isArray(saved.noticeKeys) ? saved.noticeKeys.slice(-200) : []);
let ws = null, wsReady = false, retryAt = 0, watchdog = null;
let roundQueue = Promise.resolve();
let reconnectTimer = null;
const handled = new Set();
const pageCache = new Map(), pending = new Map();

function persist() {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify({
      groupId, matchId: match.id, match, snapshot, monitoring, autoMode, seriesEnded, manualMatch, gridBinding, alerts: [...alerts].slice(-200),
      scores: Object.fromEntries(scores), sentKey, lastMessage,
      lastRound, lastNotice, narration, noticeKeys: [...noticeKeys].slice(-200)
    }), { mode: 0o600 });
    fs.renameSync(stateFile + '.tmp', stateFile);
  } catch { console.warn('Não foi possível salvar o estado do bot.'); }
}
function withoutSource(text) { return String(text || '').replace(/(?:^|\r?\n)[ \t]*Fonte:[ \t]*DRAFT5[ \t]*(?=\r?\n|$)/gi, '').trim(); }
function sup(n) { return String(n).replace(/\d/g, d => '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(d)]); }
function normalize(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
function age(s) { return Math.max(0, Math.floor((Date.now() - s.receivedAt) / 1000)); }
function ageText(s) {
  const n = age(s);
  return n < 60 ? n + 's' : Math.floor(n / 60) + 'min ' + n % 60 + 's';
}
// Não usa placares fictícios nem referências antigas de prints.
function lastKnownText() { return snapshot?.text || 'Nenhum placar recebido nesta partida.'; }
function currentNotice() {
  return lastNotice && (!snapshot || (lastNotice.stamp && snapshot.stamp
    ? lastNotice.stamp >= snapshot.stamp : lastNotice.receivedAt >= snapshot.receivedAt))
    ? lastNotice : null;
}
function scoreReply(forceUntil = false) {
  const notice = currentNotice();
  if (!snapshot) return 'Até então: nenhum placar recebido nesta partida.\n' + matchUrl;
  const stale = forceUntil || snapshot.fromPage || seriesEnded || !monitoring || !wsReady || age(snapshot) > 180 || !!notice;
  return (stale ? 'Até então: ' : '') + snapshot.text +
    (stale ? '\nÚltimo placar registrado há ' + ageText(snapshot) + (seriesEnded ? '. Série encerrada.' : '. Aguardando nova atualização.') : '') +
    (notice ? '\nÚltimo aviso recebido: ' + notice.type : '');
}
function setMonitoring(on) {
  monitoring = on;
  if (on) { retryAt = 0; if (autoMode && !manualMatch) discover(true).catch(() => {}); else connectDraft5(); }
  else { closeDraft5(); status = 'Monitoramento pausado'; }
  persist();
}
function closeDraft5() {
  const old = ws; ws = null; wsReady = false;
  clearTimeout(watchdog); watchdog = null;
  if (old) { try { old.close(); } catch {} }
}
function watchSocket(client, delay = 45000) {
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    if (ws !== client) return;
    closeDraft5(); retryAt = Date.now() + 15000;
    status = 'DRAFT5 sem resposta. Reconectando...';
  }, delay);
}
function finalMap(s) {
  if (!s) return false;
  const hi = Math.max(s.furia, s.enemy), lo = Math.min(s.furia, s.enemy);
  if (hi === 13 && lo <= 11) return true;
  // MR3 overtime: 16, 19, 22... com diferença de 2 ou 3.
  return hi >= 16 && (hi - 16) % 3 === 0 && hi - lo >= 2 && hi - lo <= 3;
}
// Eventos editoriais: não exigem mapa nem placar.
function cleanFeed(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}
function classifyNotice(data) {
  const label = normalize([cleanFeed(data?.customLabel), cleanFeed(data?.title)].join(' '));
  const description = normalize(cleanFeed(data?.description));
  const hasScore = data?.scoreA != null && data?.scoreB != null &&
    /^\d+$/.test(String(data.scoreA)) && /^\d+$/.test(String(data.scoreB));
  const explicit = label + ' ' + (!hasScore || !data?.map?.name || data?.hasCustomLabel ? description : '');
  if (/\b(?:pause|pausa|timeout|time out)\b.*\btecnic[oa]\b|\btecnic[oa]\b.*\b(?:pause|pausa|timeout)\b|\b(?:jogo|partida)\b.*\bparalisad[oa]\b.*\btecnic[oa]s?\b/.test(explicit)) return 'PAUSA TÉCNICA';
  if (/\b(?:pause|pausa|timeout|time out)\b.*\btatic[oa]\b/.test(explicit)) return 'PAUSA TÁTICA';
  if (/\b(?:jogo|partida)\b.*\b(?:retomad[oa]|reiniciad[oa])\b|\b(?:fim|termino)\b.*\bpausa\b/.test(explicit)) return 'JOGO RETOMADO';
  if (data?.hasCustomLabel && cleanFeed(data.customLabel) && !hasScore) return cleanFeed(data.customLabel).toUpperCase();
  return '';
}
async function processFeed(data, client) {
  if (!data || typeof data !== 'object') return;
  const type = classifyNotice(data);
  if (!type) return processRound(data, client);
  const stamp = Number(data.eventDate) || 0;
  if (stamp && match.startsAt && stamp < match.startsAt/1000-1800) return;
  if (stamp && snapshot?.stamp && stamp < snapshot.stamp) return;
  if (stamp && lastNotice?.stamp && stamp < lastNotice.stamp) return;
  const description = cleanFeed(data.description);
  const team = cleanFeed(data.featuredTeam?.teamName);
  const text = [type + (team ? ' | ' + team : ''), description,
    'Até então: ' + lastKnownText()].filter(Boolean).join('\n');
  const target = groupId;
  const key = target + ':' + match.id + ':notice:' + (data.id ?? (stamp + ':' + type + ':' + description));
  if (noticeKeys.has(key)) return;
  lastNotice = { type, text, stamp, receivedAt: Date.now() };
  persist();
  if (!monitoring || !connected || !target || ws !== client) return;
  if (stamp && Date.now()/1000-stamp > 300) return;
  await sock.sendMessage(target, { text });
  noticeKeys.add(key);
  if (noticeKeys.size > 200) noticeKeys.delete(noticeKeys.values().next().value);
  lastMessage = text; persist();
  status = 'DRAFT5 | ' + type;
}
function roundReply() {
  const lines = [scoreReply()];
  if (lastRound?.description) lines.push('Último comentário: ' + lastRound.description);
  if (lastNotice && (!lastRound || (lastNotice.stamp && lastRound.stamp ? lastNotice.stamp >= lastRound.stamp : lastNotice.receivedAt >= lastRound.receivedAt))) {
    lines.push('Último aviso recebido: ' + lastNotice.type, lastNotice.text);
  }
  return lines.join('\n\n');
}
async function processRound(data, client) {
  if (!data?.map?.name || data.scoreA == null || data.scoreB == null) return;
  if (!/^\d+$/.test(String(data.scoreA)) || !/^\d+$/.test(String(data.scoreB))) return;
  const a = Number(data.scoreA), b = Number(data.scoreB);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return;
  const map = String(data.map.name).replace(/^de_/, '').toUpperCase();
  if (!match.maps.includes(map)) {
    // Ordem provisória somente quando não há vetos publicados.
    if (lastDetails?.details?.maps?.length) return;
    match.maps.push(map);
  }
  const index = match.maps.indexOf(map);
  const stamp = Number(data.eventDate) || 0;
  if (stamp && match.startsAt && stamp < match.startsAt/1000-1800) return;
  if (snapshot && (index < snapshot.index || (stamp && snapshot.stamp && stamp < snapshot.stamp))) return;
  const furia = match.furiaIsTeamA ? a : b, enemy = match.furiaIsTeamA ? b : a;
  const prev = scores.get(map);
  if (prev && (furia < prev.furia || enemy < prev.enemy)) return;
  scores.set(map, { furia, enemy });
  let f = 0, e = 0, known = true;
  for (const m of match.maps.slice(0, index)) {
    const s = scores.get(m);
    if (!finalMap(s)) { known = false; continue; }
    if (s.furia > s.enemy) f++; else e++;
  }
  const text = `${match.event} | ${known ? sup(f) : '?'}FURIA ${furia} x ${enemy} ${match.opponent}${known ? sup(e) : '?'} | ${map}`;
  const newScore = snapshot?.text !== text;
  if (newScore || !snapshot || snapshot.fromPage) {
    lastRound = { description: cleanFeed(data.description), stamp, receivedAt: Date.now() };
    snapshot = { text, map, index, stamp, receivedAt: Date.now() };
    persist();
  }
  status = 'DRAFT5 conectado | ' + map;
  const target = groupId, key = target + ':' + match.id + ':' + text;
  if (!monitoring || !connected || !target || ws !== client || key === sentKey) return;
  if (stamp && Date.now()/1000-stamp > 300) return; // Replay antigo: guarda placar, não dispara spam.
  const outgoing = narration && lastRound?.description ? text + '\n\n' + lastRound.description : text;
  await sock.sendMessage(target, { text: outgoing });
  sentKey = key; lastMessage = outgoing; persist();
  if (newScore && known && ws===client) await roundAlerts({ furia, enemy, f, e, map, index, client });
}
function connectDraft5() {
  if (!monitoring || !connected || !groupId || !match.id || seriesEnded || ws || Date.now() < retryAt || (autoMode && !manualMatch && !matchConfirmed)) return;
  status = 'Conectando ao DRAFT5...';
  const client = new WebSocket(`wss://api.draft5.gg/socket.io/?id=${match.id}&EIO=4&transport=websocket`);
  ws = client; wsReady = false; watchSocket(client, 30000);
  client.addEventListener('message', event => {
    if (ws !== client) return;
    const raw = String(event.data);
    if (raw.startsWith('0')) {
      try {
        const info = JSON.parse(raw.slice(1));
        client._timeout = (Number(info.pingInterval) || 25000) + (Number(info.pingTimeout) || 20000) + 5000;
        client.send('40'); watchSocket(client, client._timeout);
      } catch { closeDraft5(); retryAt = Date.now() + 15000; }
      return;
    }
    if (raw === '2') { client.send('3'); watchSocket(client, client._timeout || 50000); return; }
    if (raw.startsWith('40')) { wsReady = true; status = 'DRAFT5 conectado. Aguardando rounds.'; return; }
    if (raw.startsWith('44')) { closeDraft5(); retryAt = Date.now() + 60000; status = 'DRAFT5 recusou a conexão.'; return; }
    if (!raw.startsWith('42')) return;
    roundQueue = roundQueue.then(async () => {
      if (ws !== client || !monitoring || !connected) return;
      const [type, data] = JSON.parse(raw.slice(2));
      if (type === 'update') await processFeed(data, client);
    }).catch(() => { status = 'Erro ao processar ou enviar round do DRAFT5.'; });
  });
  function disconnected() {
    if (ws !== client) return;
    closeDraft5(); retryAt = Date.now() + 15000;
    status = 'DRAFT5 desconectado. Reconectando...';
  }
  client.addEventListener('error', disconnected);
  client.addEventListener('close', disconnected);
}

// Consulta HTML somente quando um comando precisa. Cache compartilhado.
function htmlText(html) {
  return html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|quot|apos|lt|gt);|&#(?:x[0-9a-f]+|\d+);/gi, x => {
      const named = { '&nbsp;': ' ', '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
      if (named[x]) return named[x];
      const n = x[1] === '#' ? (x[2].toLowerCase() === 'x' ? parseInt(x.slice(3,-1),16) : Number(x.slice(2,-1))) : NaN;
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }).replace(/\s+/g, ' ').trim();
}
async function readPage(url, ttl = 30000, raw = false) {
  if (raw) return readRaw(url, ttl);
  const cached = pageCache.get(url);
  if (cached && Date.now() - cached.at < ttl) return cached.text;
  if (pending.has(url)) return pending.get(url);
  const job = (async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { accept: 'text/html' } });
    if (!r.ok) throw Error('DRAFT5 HTTP ' + r.status);
    const text = htmlText(await r.text());
    pageCache.set(url, { at: Date.now(), text });
    return text;
  })();
  pending.set(url, job);
  try { return await job; } finally { pending.delete(url); }
}
// Mapas, vetos e informações da partida — HTML público do DRAFT5.
// Os rounds continuam vindo do WebSocket, não da tabela HTML desatualizada.
const mapLabel = name => String(name || '').replace(/^de_/i, '').toUpperCase();
const mapDisplay = name => name === 'DUST2' ? 'Dust2' : name.charAt(0) + name.slice(1).toLowerCase();
function escapeRegex(text) { return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function parseMatchDetails(text) {
  const result = { format: '', type: '', stage: '', note: '', maps: [], vetos: [] };
  if (/Nenhuma partida encontrada|Partida não encontrada/i.test(text)) return result;
  const info = text.match(/\bInformações\s+Formato\s+(MD\s*\d+)\s+Tipo\s+(LAN|Online)\s*(.*?)(?=\s+(?:Mapas|Informações\s+Formato|Vetos|Highlights|Line Up|Confrontos diretos|Resultados recentes)\b|$)/i);
  if (info) {
    result.format = info[1].replace(/\s/g, '').toUpperCase();
    result.type = /^lan$/i.test(info[2]) ? 'LAN' : 'Online';
    const detail = info[3].trim().slice(0, 220);
    const stage = detail.match(/^((?:Semifinal|Final|Quartas(?: de final)?|Oitavas(?: de final)?|Grande final|Round|Rodada|Fase|Grupo|Playoffs)[^.!?]*?)(?=\s+(?:Perdedor|Vencedor|Ganhador|Quem)\b|[.!?]|$)/i);
    result.stage = stage ? stage[1].trim() : '';
    result.note = (stage ? detail.slice(stage[0].length) : detail).replace(/^[.\s]+/, '').trim();
  }
  // A página pode repetir as seções para desktop e mobile.
  for (const block of text.matchAll(/\bMapas\s+(.*?)(?=\s+(?:Informações\s+Formato|Vetos|Highlights|Line Up|Confrontos diretos|Resultados recentes)\b|$)/gi)) {
    for (const item of block[1].matchAll(/\b(de_[a-z0-9_]+)\s+(?:PICK\s+)?(\d{1,2})\s*x\s*(?:PICK\s+)?(\d{1,2})\b/gi)) {
      const name = mapLabel(item[1]);
      if (!result.maps.some(m => m.name === name)) result.maps.push({ name, a: Number(item[2]), b: Number(item[3]) });
    }
  }
  const veto = text.match(/\bVetos\s+(.*?)(?=\s+(?:Highlights|Line Up|Confrontos diretos|Resultados recentes|Informações\s+Formato|Mapas\s+de_)\b|$)/i);
  if (veto) {
    const teams = ['FURIA', match.opponent].map(escapeRegex).join('|');
    const rx = new RegExp('(?:\\b(' + teams + ')\\s+(vetou|escolheu)\\s+|\\b(Restou)\\s+)(de_[a-z0-9_]+)\\b', 'gi');
    for (const v of veto[1].matchAll(rx)) {
      const item = { team: v[1]?.toUpperCase() || '', action: v[3] ? 'restou' : v[2].toLowerCase(), name: mapLabel(v[4]) };
      if (!result.vetos.some(x => x.team === item.team && x.action === item.action && x.name === item.name)) result.vetos.push(item);
    }
  }
  return result;
}
let lastDetails = null;
async function getMatchDetails() {
  try {
    const parsed = parseMatchDetails(await readPage(matchUrl));
    if (parsed.format || parsed.maps.length || parsed.vetos.length) {
      const old = lastDetails?.details;
      // Se o HTML vier parcial, preserve apenas os metadados estáveis já conhecidos.
      if (old) {
        for (const key of ['format','type','stage','note']) if (!parsed[key]) parsed[key] = old[key];
        if (!parsed.vetos.length) parsed.vetos = old.vetos;
      }
      lastDetails = { details: parsed, stale: false };
      return lastDetails;
    }
  } catch { /* conserva a última leitura, se houver */ }
  if (lastDetails) return { ...lastDetails, stale: true };
  return { details: { format:'', type:'', stage:'', note:'', maps:[], vetos:[] }, stale: true };
}
function formatMaps(details) {
  const order = details.maps.length ? details.maps.map(m => m.name) : match.maps;
  const lines = ['🗺️ *MAPAS DA PARTIDA*'];
  if (!details.maps.length) lines.push(order.length ? 'Ordem observada; aguardando confirmação na página.' : 'Mapas ainda não confirmados.');
  for (const [i, name] of order.entries()) {
    const page = details.maps.find(m => m.name === name);
    const pick = details.vetos.find(v => v.name === name && v.action === 'escolheu');
    const decider = details.vetos.some(v => v.name === name && v.action === 'restou');
    let score = scores.get(name), source = 'último round recebido';
    const pageScore = page && (page.a > 0 || page.b > 0) ? { furia: match.furiaIsTeamA ? page.a : page.b, enemy: match.furiaIsTeamA ? page.b : page.a } : null;
    // Preferir a leitura mais avançada quando os dois lados são compatíveis.
    if (pageScore && (!score || (pageScore.furia >= score.furia && pageScore.enemy >= score.enemy && pageScore.furia + pageScore.enemy > score.furia + score.enemy))) {
      score = pageScore; source = 'placar publicado na página';
    }
    const isFinal = finalMap(score);
    const summary = score ? `FURIA ${score.furia} x ${score.enemy} ${match.opponent}` : 'Sem placar confirmado';
    lines.push(`${i+1}. *${mapDisplay(name)}*${pick ? ' — escolha: ' + pick.team : decider ? ' — decisivo' : ''}`,
      '   ' + summary + (score ? ` (${isFinal ? 'encerrado; ' : ''}${source})` : ''));
  }
  return lines.join('\n');
}
function formatVetos(details) {
  const lines = ['🚫 *VETOS E ESCOLHAS*'];
  if (!details.vetos.length) lines.push('O DRAFT5 ainda não disponibilizou vetos legíveis nesta consulta.');
  for (const [i, v] of details.vetos.entries()) {
    const name = mapDisplay(v.name);
    lines.push(`${i+1}. ${v.action === 'restou' ? '🔹 Restou ' + name : (v.action === 'vetou' ? '❌ ' : '✅ ') + v.team + ' ' + v.action + ' ' + name}`);
  }
  return lines.join('\n');
}
function formatMatchInfo(details) {
  const lines = ['ℹ️ *INFORMAÇÕES DA PARTIDA*'];
  lines.push('Formato: ' + (details.format || 'Não confirmado'), 'Tipo: ' + (details.type || 'Não confirmado'));
  if (details.stage) lines.push('Fase: ' + details.stage);
  if (details.note) lines.push(details.note);
  return lines.join('\n');
}
async function matchDetailsReply(command) {
  const { details, stale } = await getMatchDetails();
  const parts = command === '/mapas' ? [formatMaps(details)] : command === '/vetos' ? [formatVetos(details)] : [
    `🐆 *FURIA BOT*\n${match.event}\nFURIA x ${match.opponent}`,
    roundReply(), formatMatchInfo(details), formatMaps(details), formatVetos(details),
    '*ESCALAÇÕES*\nFURIA: ' + (match.furiaPlayers.join(', ') || 'Não confirmada') + '\n' + match.opponent + ': ' + (match.enemyPlayers.join(', ') || 'Não confirmada')
  ];
  if (stale) parts.push('Informações da página indisponíveis ou da última consulta bem-sucedida.');
  parts.push(matchUrl);
  return parts.join('\n\n');
}

function parseKD(text, names) {
  const start = text.search(/Estatísticas da partida/i);
  if (start < 0) return [];
  let part = text.slice(start);
  const end = part.search(/\b(?:O jogo|Round a Round|Line Up|Confrontos diretos|Resultados recentes|Vetos|Highlights|Informações Formato)\b/i);
  if (end > 0) part = part.slice(0, end);
  const out = [];
  for (const name of names) {
    const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Nome entre aspas, seguido do sobrenome e da coluna K/D.
    const quoted = new RegExp('["“]' + n + '["”]\\s*[^"“”\\d/]{0,80}?(\\d{1,3})\\s*/\\s*(\\d{1,3})\\b', 'i');
    // Alternativa para tabelas que mostram só o nickname.
    const simple = new RegExp('(?:^|\\s)' + n + '\\s+(\\d{1,3})\\s*/\\s*(\\d{1,3})\\b', 'i');
    const m = part.match(quoted) || part.match(simple);
    if (m) out.push({ name, kills: Number(m[1]), deaths: Number(m[2]) });
  }
  return out;
}
async function draftKDReply(filter = '') {
  const all = [...match.furiaPlayers, ...match.enemyPlayers];
  const f = normalize(filter);
  if (f && f !== 'furia' && f !== normalize(match.opponent) && !all.some(n => normalize(n) === f)) {
    return 'Jogador não identificado na escalação disponível. Use /adr sem filtro.';
  }
  let rows;
  try { rows = parseKD(await readPage(matchUrl), all); }
  catch { return '📊 Não foi possível consultar o K/D agora.\n\n' + scoreReply(true); }
  if (!rows.length) return '📊 Ainda não há K/D publicado para esta partida.\n\n' + scoreReply(true);
  const chosenNames = all.filter(n => !f || f === normalize(n) || (f === 'furia' && match.furiaPlayers.includes(n)) || (f === normalize(match.opponent) && match.enemyPlayers.includes(n)));
  if (!rows.some(r => chosenNames.includes(r.name))) return '📊 Ainda não há K/D publicado para esse jogador.\n\n' + scoreReply(true);
  const lines = ['📊 *K/D — ESTATÍSTICAS DA PARTIDA*', match.event, ''];
  for (const [team, roster] of [['FURIA', match.furiaPlayers], [match.opponent, match.enemyPlayers]]) {
    const chosen = roster.filter(n => !f || f === normalize(team) || f === normalize(n));
    if (!chosen.length) continue;
    lines.push('*' + team + '*');
    for (const name of chosen) {
      const r = rows.find(x => x.name === name);
      lines.push(name + ' ' + (r ? r.kills + '/' + r.deaths : '— sem dados'));
    }
    lines.push('');
  }
  lines.push('K/D = eliminações/mortes. Total da tabela publicada; pode não estar ao vivo.', scoreReply(true), matchUrl);
  return lines.join('\n');
}
async function recentReply() {
  const url = teamUrl + '/resultados';
  const text = await readPage(url, 120000);
  const section = text.slice(Math.max(0, text.lastIndexOf('Próximas partidas Resultados Campeonatos')));
  const m = section.match(/\bMD\s*[1357]\s+(\d{2}\/\d{2}\s+\d{2}:\d{2})\s+([^\d]{1,65}?)\s+(\d{1,2})\s+(.{1,65}?)\s+(\d{1,2})\s+Ver mais/i);
  if (m && [normalize(m[2]), normalize(m[4])].includes('furia')) {
    return `🏆 *ÚLTIMO RESULTADO*\n${m[2].trim()} ${m[3]} x ${m[5]} ${m[4].trim()}\n${m[1]}\n${url}`;
  }
  return '🏆 Confira os resultados da FURIA:\n' + url;
}

// V3 — descoberta de partidas e integração GRID opcional.
const rawCache = new Map(), rawPending = new Map();
let gridCache = null, gridPending = null, gridRetryAt = 0;
const GRID_KEY = process.env.GRID_API_KEY;
const months = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
async function readRaw(url, ttl = 60000) {
  const c = rawCache.get(url);
  if (c && Date.now()-c.at < ttl) return c.html;
  if (rawPending.has(url)) return rawPending.get(url);
  const job = (async () => {
    const r = await fetch(url,{signal:AbortSignal.timeout(12000),headers:{accept:'text/html'}});
    if (!r.ok) { if ([403,429].includes(r.status)) discoveryRetryAt = Date.now()+600000; throw Error('HTTP '+r.status); }
    const html = await r.text();
    rawCache.set(url,{html,at:Date.now()});
    if(rawCache.size>40) rawCache.delete(rawCache.keys().next().value);
    return html;
  })();
  rawPending.set(url,job);
  try { return await job; } finally { rawPending.delete(url); }
}
function extractId(input) {
  const t=String(input||'');
  if (/^\d{1,9}$/.test(t)) return Number(t);
  try { const u=new URL(t); if(u.hostname!=='draft5.gg') return 0; return Number(u.pathname.match(/^\/partida\/(\d{1,9})(?:-|\/|$)/)?.[1]||0); } catch {return 0;}
}
function extractLinks(html) {
  const out=new Set();
  for(const m of html.matchAll(/href=["'](?:https:\/\/draft5\.gg)?\/partida\/(\d{1,9})(-[^"'?#]*)?["']/gi)) {
    // Somente links de confrontos do elenco principal, sem FURIA Academy/feminino.
    if(!m[2] || /(?:^|-)FURIA(?:-|$)/i.test(m[2])) out.add(Number(m[1]));
  }
  return [...out].slice(0,12);
}
function parseCandidate(html,id) {
  const title=htmlText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]||'');
  const parts=title.match(/^(.+?)\s+vs\.?\s+(.+?)\s+-\s+(.+?)\s*\|\s*DRAFT5/i);
  if(!parts) return null;
  const a=parts[1].trim(), b=parts[2].trim();
  if(normalize(a)!=='furia' && normalize(b)!=='furia') return null;
  const text=htmlText(html), opponent=(normalize(a)==='furia'?b:a).toUpperCase();
  const date=text.match(/(\d{1,2}) de ([a-zç]+) de (\d{4})\s*[•·]\s*(\d{2}:\d{2})\s*[•·]\s*MD\s*(\d+)/i);
  let startsAt=0;
  if(date) { const month=months.findIndex(m=>normalize(m)===normalize(date[2])); if(month>=0) startsAt=Date.parse(`${date[3]}-${String(month+1).padStart(2,'0')}-${date[1].padStart(2,'0')}T${date[4]}:00-03:00`)||0; }
  const event=parts[3].trim();
  const header=text.match(new RegExp('(?:^|\\s)'+escapeRegex(a)+'\\s+(\\d{1,2})\\s*x\\s*(\\d{1,2})\\s+'+escapeRegex(b)+'(?:\\s|$)','i'));
  // Se o cabeçalho inverte a ordem do título, não assuma o lado A.
  const reverse=text.match(new RegExp('(?:^|\\s)'+escapeRegex(b)+'\\s+(\\d{1,2})\\s*x\\s*(\\d{1,2})\\s+'+escapeRegex(a)+'(?:\\s|$)','i'));
  const first=header?a:reverse?b:null;
  const bestOf=Number(date?.[5]||text.match(/Formato\s+MD\s*(\d+)/i)?.[1]||0);
  const maps=[], pageScores={};
  for(const m of text.matchAll(/\b(de_[a-z0-9_]+)\s+(?:PICK\s+)?(\d{1,2})\s*x\s*(?:PICK\s+)?(\d{1,2})\b/gi)) { const name=mapLabel(m[1]); if(!maps.includes(name)) {maps.push(name); const aScore=Number(m[2]),bScore=Number(m[3]); if(aScore||bScore) pageScores[name]=normalize(first||a)==='furia'?{furia:aScore,enemy:bScore}:{furia:bScore,enemy:aScore};} }
  const target=Math.floor(bestOf/2)+1, h=header||reverse;
  const finished=!!(bestOf&&h&&Math.max(Number(h[1]),Number(h[2]))>=target);
  const live=/Round a Round\s+AO VIVO|\bPARTIDA AO VIVO\b/i.test(text)&&!finished;
  const line=text.match(/\bLine Up\s+(.+?)(?=\s+(?:Confrontos diretos|Resultados recentes|Contato|Highlights)\b|$)/i)?.[1]?.trim().split(/\s+/)||[];
  const names=line.length===10&&line.every(n=>/^[\w.\-]+$/u.test(n))?line:[];
  const m={...emptyMatch(),id,event:/\bPGL\b.*\bMajor\b/i.test(event)?'PGL MAJOOOR':event.toUpperCase(),opponent,furiaIsTeamA:normalize(first||a)==='furia',sideConfirmed:!!first,maps,pageScores,bestOf,startsAt,finished,live,furiaPlayers:names.length?(normalize(first||a)==='furia'?names.slice(0,5):names.slice(5)):[],enemyPlayers:names.length?(normalize(first||a)==='furia'?names.slice(5):names.slice(0,5)):[]};
  return m;
}
async function loadMatch(id) { return parseCandidate(await readRaw('https://draft5.gg/partida/'+id,60000),id); }
function adoptMatch(m,manual=false) {
  if(!m?.id || !m.sideConfirmed || m.finished) return false;
  if(match.id!==m.id) {
    closeDraft5(); scores.clear(); noticeKeys.clear(); snapshot=null; lastRound=null; lastNotice=null; lastMessage=''; sentKey=''; lastDetails=null; gridCache=null; gridBinding=''; gridRetryAt=0; seriesEnded=false;
    match={...m}; matchUrl='https://draft5.gg/partida/'+m.id;
  } else {
    if(snapshot && match.furiaIsTeamA!==m.furiaIsTeamA) return false;
    const oldMaps=match.maps; const oldFuria=match.furiaPlayers, oldEnemy=match.enemyPlayers;
    match={...match,...m,maps:m.maps.length?m.maps:oldMaps,furiaPlayers:m.furiaPlayers.length?m.furiaPlayers:oldFuria,enemyPlayers:m.enemyPlayers.length?m.enemyPlayers:oldEnemy};
    if(snapshot) snapshot.index=match.maps.indexOf(snapshot.map);
  }
  // Recupera mapas anteriores confirmados no HTML, sem fabricar rounds.
  for(const [name,x] of Object.entries(m.pageScores||{})) {
    const old=scores.get(name);
    if(!old || (x.furia>=old.furia&&x.enemy>=old.enemy)) scores.set(name,x);
  }
  if(!snapshot && scores.size) {
    const map=[...match.maps].reverse().find(n=>scores.has(n));
    if(map) {const x=scores.get(map),index=match.maps.indexOf(map);let f=0,e=0,known=true;for(const n of match.maps.slice(0,index)){const old=scores.get(n);if(!finalMap(old)){known=false;continue;}if(old.furia>old.enemy)f++;else e++;}snapshot={text:`${match.event} | ${known?sup(f):'?'}FURIA ${x.furia} x ${x.enemy} ${match.opponent}${known?sup(e):'?'} | ${map}`,map,index,stamp:0,receivedAt:Date.now(),fromPage:true};}
  }
  matchConfirmed=true; manualMatch=manual; retryAt=0; persist(); return true;
}
async function sendAlert(key,text,client=null) {
  const target=groupId, full=target+':'+match.id+':'+key;
  if(!monitoring||!connected||!target||alerts.has(full)||(client&&client!==ws)) return;
  try { await sock.sendMessage(target,{text}); alerts.add(full); if(alerts.size>200) alerts.delete(alerts.values().next().value); persist(); } catch {console.warn('Falha ao enviar alerta.');}
}
async function discover(force=false) {
  if(!monitoring||!connected||!groupId||!autoMode||manualMatch||discoveryBusy||Date.now()<discoveryRetryAt||(!force&&Date.now()-lastDiscovery<120000)) return;
  discoveryBusy=true; lastDiscovery=Date.now();
  try {
    const list=await Promise.allSettled([readRaw(teamUrl+'/proximas-partidas',120000),readRaw('https://draft5.gg/proximas-partidas',120000)]);
    if(!list.some(x=>x.status==='fulfilled')) throw Error('Calendário indisponível');
    const ids=[...new Set(list.filter(x=>x.status==='fulfilled').flatMap(x=>extractLinks(x.value)))].slice(0,12);
    const found=[];
    if(match.id && !seriesEnded && !ids.includes(match.id)) ids.push(match.id);
    for(const id of ids) { try { const m=await loadMatch(id); if(m) found.push(m); } catch {} }
    if(!monitoring||!autoMode||manualMatch) return;
    const now=Date.now();
    upcoming=found.filter(m=>!m.finished&&m.startsAt>now).sort((a,b)=>a.startsAt-b.startsAt);
    const live=found.find(m=>m.live&&m.sideConfirmed&&!m.finished&&m.startsAt&&Math.abs(now-m.startsAt)<8*3600000&&!(m.id===match.id&&seriesEnded));
    const ended=found.find(m=>m.id===match.id&&m.finished);
    if(ended && !seriesEnded){seriesEnded=true;matchConfirmed=false;closeDraft5();persist();status='Série encerrada. Aguardando próximo jogo.';}
    if(live) {
      if(adoptMatch(live)) {
        connectDraft5();
        await sendAlert('start',`🐆 FURIA AO VIVO!\n${match.event}\nFURIA x ${match.opponent}\n${matchUrl}`);
        const d=(await getMatchDetails()).details;
        if(d.vetos.length) await sendAlert('vetos',formatVetos(d));
      }
    } else if(!ws && !matchConfirmed && !seriesEnded) status='Modo automático: aguardando partida da FURIA.';
    else if(!ws && seriesEnded) status='Série encerrada. Aguardando o próximo jogo.';
    // Pré-jogo é associado ao ID futuro, não ao jogo que está no socket.
    for(const next of upcoming.filter(m=>m.startsAt-now<=1800000)) {
      const key=groupId+':'+next.id+':pre';
      if(!alerts.has(key)&&monitoring&&connected) { try {await sock.sendMessage(groupId,{text:`🐆 HOJE TEM FURIA!\n${next.event}\nFURIA x ${next.opponent}\n${formatDate(next.startsAt)} (Brasília)\nhttps://draft5.gg/partida/${next.id}`}); alerts.add(key);persist();} catch {} }
    }
  } catch { if(!ws) status='Calendário indisponível. Nova tentativa automática.'; }
  finally { discoveryBusy=false; }
}
function formatDate(ms) {return ms?new Date(ms).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'short'}):'Data a confirmar';}
async function agendaReply(one=false) {
  let items=upcoming.filter(m=>m.startsAt>Date.now());
  if(!items.length) { try {const html=await readRaw(teamUrl+'/proximas-partidas',120000); const list=[];for(const id of extractLinks(html).slice(0,6)){try {const m=await loadMatch(id);if(m&&!m.finished&&m.startsAt>Date.now())list.push(m);}catch{}} items=list.sort((a,b)=>a.startsAt-b.startsAt);}catch{} }
  return ['📅 *PRÓXIMOS JOGOS*',...items.slice(0,one?1:5).map(m=>`${formatDate(m.startsAt)} | FURIA x ${m.opponent}\n${m.event}`),...(!items.length?['Nenhum horário confirmado na consulta.']:[]),teamUrl+'/proximas-partidas'].join('\n\n');
}
async function roundAlerts({furia,enemy,f,e,map,index,client}) {
  if(furia+enemy===12) await sendAlert(map+':half',`INTERVALO | ${map}\nFURIA ${furia} x ${enemy} ${match.opponent}`,client);
  if(furia===12&&enemy===12) await sendAlert(map+':ot','OVERTIME! '+map,client);
  const required=match.bestOf?Math.floor(match.bestOf/2)+1:0;
  const point=furia===12&&enemy<=11 || furia>=15&&(furia-15)%3===0&&furia>enemy;
  if(point&&!finalMap({furia,enemy})) await sendAlert(map+':point:'+furia,`${required&&f===required-1?'MATCH':'MAP'} POINT!\n${snapshot.text}`,client);
  if(finalMap({furia,enemy})) {
    const F=f+Number(furia>enemy), E=e+Number(enemy>furia);
    await sendAlert(map+':end',`${furia>enemy?'MAPA GARANTIDO!':'MAPA ENCERRADO'}\n${map}: FURIA ${furia} x ${enemy} ${match.opponent}\nSérie: ${F} x ${E}`,client);
    if(required&&(F>=required||E>=required)&&ws===client) {
      seriesEnded=true; persist();
      await sendAlert('end',`${F>E?'🏆 VITÓRIA DA FURIA!':'SÉRIE ENCERRADA'}\nFURIA ${F} x ${E} ${match.opponent}\n${[...scores].map(([name,x])=>`${name}: ${x.furia} x ${x.enemy}`).join('\n')}`,client);
      closeDraft5(); status='Série encerrada. '+(autoMode?'Aguardando próximo jogo.':'Selecione a próxima partida.');
    }
  }
}
async function lineupReply() {
  if(!match.id) return 'Nenhuma partida selecionada. Use /proximo.';
  return ['*ESCALAÇÕES*','FURIA',match.furiaPlayers.join('\n')||'Não confirmada',match.opponent,match.enemyPlayers.join('\n')||'Não confirmada',matchUrl].join('\n');
}
// Um único comando de torcida, com a frase original e complementos variados.
const torcidaFrases = [
  '',
  'Respira, torcedor. Um round de cada vez.',
  'A fé na pantera é maior que o desespero.',
  'O professor ainda tem aula para dar.',
  'O coração do torcedor merece um pause técnico.',
  'Confia no plano e não olha o placar por cinco segundos.',
  'Ser FURIOSO é um exercício de paciência.',
  'Acreditar até o GG faz parte do contrato.'
];
let ultimaFraseTorcida = -1;
function socorroReply(nome) {
  const choices = torcidaFrases.map((_,i)=>i).filter(i=>i!==ultimaFraseTorcida);
  const index = choices[Math.floor(Math.random()*choices.length)];
  ultimaFraseTorcida = index;
  return `Calma ${nome}, o fallen não vai aposentar esse ano` +
    (torcidaFrases[index] ? '\n' + torcidaFrases[index] : '');
}
function helpReply() {
  return [
    '🐆 *FURIA BOT v3.1.1*', '',
    '*AO VIVO*',
    '/placar — último placar',
    '/furia — informações completas do jogo',
    '/round — último comentário ou aviso',
    '/mapas — mapas e placares',
    '/vetos — vetos e escolhas',
    '/adr — estatísticas dos jogadores',
    '   Ex.: /adr fallen ou /adr furia',
    '/live — onde assistir', '',
    '*FURIA*',
    '/proximo — próximos jogos',
    '/resultado — último resultado e histórico',
    '/socorro — apoio emocional com menção', '',
    '/admin — controles do responsável',
    '/ajuda — este menu'
  ].join('\n');
}
function adminReply() {
  return [
    '⚙️ *CONTROLES DO BOT*', '',
    '/status — estado das conexões',
    '/iniciar — iniciar monitoramento',
    '/parar — pausar monitoramento',
    '/auto on/off — descoberta de jogos',
    '/narracao on/off — comentários dos rounds',
    '/partida ID ou LINK — seleção manual',
    '/grid ID ou auto — vínculo de estatísticas', '',
    'Os comandos de alteração são exclusivos do responsável.'
  ].join('\n');
}
// GRID: consulta oficial, somente com credencial autorizada. Sem chave, mantém DRAFT5.
async function gridQuery(endpoint,query,variables={}) {
  const response=await fetch('https://api-op.grid.gg/'+endpoint+'/graphql',{method:'POST',headers:{'content-type':'application/json','x-api-key':GRID_KEY},body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(10000)});
  if(!response.ok) throw Error('GRID HTTP '+response.status);
  const json=await response.json();
  if(json.errors?.length||!json.data) throw Error('GRID query indisponível');
  return json.data;
}
async function findGridSeries(m) {
  if(gridBinding) return gridBinding;
  if(!m.startsAt) return '';
  const gte=new Date(m.startsAt-3*3600000).toISOString(),lte=new Date(m.startsAt+3*3600000).toISOString();
  const q=`query { allSeries(filter:{startTimeScheduled:{gte:"${gte}",lte:"${lte}"}},orderBy:StartTimeScheduled){edges{node{id startTimeScheduled teams{baseInfo{id name}} tournament{name}}} pageInfo{hasNextPage}} }`;
  const d=await gridQuery('central-data',q);
  const candidates=(d.allSeries?.edges||[]).map(x=>x.node).filter(x=>{const names=x.teams.map(t=>normalize(t.baseInfo.name));return names.length===2&&names.includes('furia')&&names.includes(normalize(m.opponent));});
  if(d.allSeries?.pageInfo?.hasNextPage||candidates.length!==1) return '';
  return String(candidates[0].id);
}
function gridRows(state,m) {
  if(!state?.started||!Array.isArray(state.games)) return null;
  const teams=new Map((state.teams||[]).map(t=>[String(t.id),t.name]));
  const names=[...teams.values()].map(normalize);
  if(names.length!==2||!names.includes('furia')||!names.includes(normalize(m.opponent))) return null;
  // A última entrada representa o mapa mais recente entregue pelo serviço.
  const game=state.games.at(-1);
  if(!game?.teams?.length) return null;
  const rounds=game.teams.every(t=>Number.isInteger(t.score)&&t.score>=0)?game.teams.reduce((sum,t)=>sum+t.score,0):0;
  const rows=game.teams.flatMap(t=>(t.players||[]).filter(p=>p.name&&Number.isInteger(p.kills)&&Number.isInteger(p.deaths)).map(p=>({team:teams.get(String(t.id)),name:p.name,kills:p.kills,deaths:p.deaths,adr:rounds>0&&typeof p.damageDealt==='number'&&p.damageDealt>=0?p.damageDealt/rounds:null})));
  return rows.length?{rows,rounds,mapNumber:state.games.length,finished:state.finished}:null;
}
async function getGridStats() {
  if(!GRID_KEY||!match.id||Date.now()<gridRetryAt)return null;
  const m={...match};
  if(gridCache?.matchId===m.id&&Date.now()-gridCache.at<30000)return gridCache.data;
  if(gridPending)return gridPending.matchId===m.id?gridPending.promise:null;
  const job=(async()=>{
    try {
      const id=await findGridSeries(m);if(!id){gridRetryAt=Date.now()+120000;return null;}
      const query=(extended)=>`query SeriesState{seriesState(id:${JSON.stringify(id)}){id started finished teams{id name} games{teams{id ${extended?'score':''} players{id name kills deaths ${extended?'damageDealt':''}}}}}}`;
      let d;
      try {d=await gridQuery('live-data-feed/series-state',query(true));} catch (err) {if(/HTTP (?:401|403|429)/.test(err.message))throw err;d=await gridQuery('live-data-feed/series-state',query(false));}
      const stats=gridRows(d.seriesState,m);
      if(match.id!==m.id)return null;
      if(!stats){gridRetryAt=Date.now()+120000;return null;}
      gridCache={matchId:m.id,at:Date.now(),data:stats};return stats;
    } catch {gridRetryAt=Date.now()+120000;return null;}
  })();
  gridPending={matchId:m.id,promise:job};try{return await job;}finally{if(gridPending?.promise===job)gridPending=null;}
}
// CSTV: captura sob demanda em worker separado, sem travar a narração.
const CSTV_URLS = ['https://cstv.fragnet.net/a/','https://cstv.fragnet.net/b/'];
let cstvCache=null, cstvPending=null, cstvAttempt=null;
async function getCstvStats() {
  if (!match.id || seriesEnded || !match.startsAt || Math.abs(Date.now()-match.startsAt)>8*3600000 || match.furiaPlayers.length!==5 || match.enemyPlayers.length!==5) return null;
  const m={...match}, currentMap=snapshot?.map || '';
  if(cstvCache?.matchId===m.id && Date.now()-cstvCache.data.at<20000 && (!currentMap || cstvCache.expectedMap===currentMap)) return cstvCache.data;
  if(cstvPending) return cstvPending.matchId===m.id?cstvPending.promise:null;
  if(cstvAttempt?.matchId===m.id && Date.now()-cstvAttempt.at<20000) return null;
  cstvAttempt={matchId:m.id,at:Date.now()};
  const job=new Promise(resolve=>{
    let worker, timer, done=false;
    const finish=data=>{if(done)return;done=true;clearTimeout(timer);if(worker)worker.terminate().catch(()=>{});resolve(data);};
    try {
      worker=new Worker(new URL('./cstv-worker.js',import.meta.url),{workerData:{urls:CSTV_URLS,match:m,currentMap},resourceLimits:{maxOldGenerationSizeMb:192}});
      worker.once('message',finish);worker.once('error',()=>finish(null));worker.once('exit',()=>finish(null));
      timer=setTimeout(()=>finish(null),20000);
    } catch {finish(null);}
  });
  cstvPending={matchId:m.id,promise:job};
  try {const data=await job;if(match.id!==m.id||!data)return null;cstvCache={matchId:m.id,expectedMap:currentMap,data};return data;}
  finally{if(cstvPending?.promise===job)cstvPending=null;}
}
async function kdReply(filter='',top=false) {
  const mId=match.id;
  let stats=await getCstvStats();
  if(!stats && match.id===mId) stats=await getGridStats();
  if(match.id!==mId)return 'Partida alterada. Consulte novamente.';
  if(!stats) {
    if(top)return 'Ainda não há estatísticas confiáveis para indicar o líder em eliminações.\n'+scoreReply(true);
    return draftKDReply(filter);
  }
  const f=normalize(filter), rows=stats.rows.filter(p=>!f||normalize(p.team)===f||normalize(p.name)===f);
  if(!rows.length)return 'Jogador não encontrado na tabela disponível.';
  if(top){const p=[...rows].sort((a,b)=>b.kills-a.kills||a.deaths-b.deaths)[0];return `🔥 Líder em eliminações (${stats.map || 'mapa '+stats.mapNumber}): ${p.name} ${p.kills}/${p.deaths}\nNão representa MVP oficial.${stats.cstv?'\nCSTV com atraso da transmissão.':''}`;}
  const lines=['📊 *K/D — ESTATÍSTICAS*',`${stats.map || 'Mapa '+stats.mapNumber} (última atualização disponível)`];
  for(const team of ['FURIA',match.opponent]) {const group=rows.filter(p=>normalize(p.team)===normalize(team));if(!group.length)continue;lines.push('',`*${team}*`,...group.map(p=>`${p.name} ${p.kills}/${p.deaths}${p.adr!==null?' | ADR aprox. '+p.adr.toFixed(1):''}`));}
  lines.push('',stats.cstv?'K/D da transmissão CSTV, sujeita ao atraso oficial. ADR indisponível.':'K/D = eliminações/mortes. ADR aproximado quando há dano e rounds disponíveis.',scoreReply(true));return lines.join('\n');
}

async function receberComandos(evento) {
  if (evento.type !== 'notify') return;
  for (const msg of evento.messages || []) {
    const jid = msg.key.remoteJid;
    if (!jid || jid !== groupId || !connected) continue;
    const conteudo = msg.message?.ephemeralMessage?.message || msg.message;
    const text = (conteudo?.conversation || conteudo?.extendedTextMessage?.text || '').trim();
    const [rawCmd, ...args] = normalize(text).split(/\s+/);
    const aliases = {'/calma':'/socorro','/desespero':'/socorro','/confianca':'/socorro','/kd':'/adr','/stats':'/adr','/agenda':'/proximo','/historico':'/resultado','/resumo':'/furia','/campeonato':'/furia','/comandos':'/ajuda'};
    const cmd = Object.hasOwn(aliases, rawCmd) ? aliases[rawCmd] : rawCmd;
    if (!['/placar','/furia','/proximo','/resultado','/iniciar','/parar','/status','/ajuda','/socorro','/adr','/round','/narracao','/mapas','/vetos','/auto','/partida','/grid','/lineup','/live','/mvp','/admin'].includes(cmd)) continue;
    const key = jid + ':' + msg.key.id;
    if (msg.key.id && handled.has(key)) continue;
    if (msg.key.id) { handled.add(key); if (handled.size > 1000) handled.delete(handled.values().next().value); }
    let resposta = '', mentions = [];
    try {
      switch (cmd) {
        case '/socorro': {
          const autor = msg.key.participant || (msg.key.fromMe ? sock.user?.id : '');
          if (autor) { const id = autor.replace(/:\d+@/, '@'); mentions = [id]; resposta = socorroReply('@' + id.split('@')[0]); }
          else resposta = socorroReply(msg.pushName || 'torcedor');
          break;
        }
        case '/adr': resposta = args.join(' ') === 'top' ? await kdReply('', true) : await kdReply(args.join(' ')); break;
        case '/placar': resposta = scoreReply(); break;
        case '/round': resposta = roundReply(); break;
        case '/narracao': {
          if (!msg.key.fromMe) { resposta = '🔒 Comando exclusivo do responsável pelo bot.'; break; }
          const option = args.join(' ');
          if (!['on', 'off'].includes(option)) { resposta = 'Narração ' + (narration ? 'ligada' : 'desligada') + '. Use /narracao on ou /narracao off.'; break; }
          narration = option === 'on'; persist();
          resposta = 'Narração ' + (narration ? 'ativada.' : 'desativada.'); break;
        }
        case '/furia': case '/mapas': case '/vetos': resposta = await matchDetailsReply(cmd); break;
        case '/proximo': resposta = await agendaReply(false); break;
        case '/resultado': resposta = await recentReply(); break;
        case '/iniciar':
        case '/parar':
          if (!msg.key.fromMe) { resposta = '🔒 Comando exclusivo do responsável pelo bot.'; break; }
          setMonitoring(cmd === '/iniciar');
          resposta = monitoring ? '🟢 Monitoramento da FURIA ativado!' : '🔴 Monitoramento da FURIA pausado!'; break;
        case '/status': resposta = `🐆 *FURIA BOT v3.1.1*\nWhatsApp conectado\n${status}\n${monitoring ? 'Monitoramento ativo' : 'Monitoramento pausado'}\nModo automático: ${autoMode ? 'on' : 'off'}\nCSTV: ${cstvCache?.matchId===match.id ? 'última captura '+cstvCache.data.map+' há '+Math.floor((Date.now()-cstvCache.data.at)/1000)+'s' : 'aguardando consulta /adr'}\nGRID: ${process.env.GRID_API_KEY ? 'chave configurada; acesso não confirmado' : 'sem chave'}`; break;
        case '/auto': case '/partida': case '/grid': {
          if (!msg.key.fromMe) { resposta = '🔒 Comando exclusivo do responsável pelo bot.'; break; }
          if (cmd === '/auto') {
            if (!['on','off'].includes(args[0])) { resposta = 'Use /auto on ou /auto off.'; break; }
            autoMode = args[0] === 'on'; manualMatch = !autoMode; persist();
            if (autoMode && monitoring) await discover(true);
            resposta = 'Modo automático ' + (autoMode ? 'ativado.' : 'desativado.'); break;
          }
          if (cmd === '/partida') {
            const id = extractId(args[0]);
            if (!id) { resposta = 'Use /partida ID ou /partida LINK do DRAFT5.'; break; }
            const m = await loadMatch(id);
            if (!m) { resposta = 'Não consegui confirmar uma partida da FURIA nesse endereço.'; break; }
            if (!adoptMatch(m, true)) { resposta = 'Seleção em processamento. Tente novamente.'; break; }
            manualMatch = true; autoMode = false; seriesEnded = false; persist();
            if (monitoring) connectDraft5();
            resposta = 'Partida selecionada: FURIA x ' + match.opponent + '\n' + matchUrl; break;
          }
          if (!match.id) { resposta = 'Selecione uma partida primeiro.'; break; }
          if (args[0] === 'auto') gridBinding = '';
          else if (/^\d{1,20}$/.test(args[0] || '')) gridBinding = args[0];
          else { resposta = 'Use /grid ID_DA_SERIE ou /grid auto.'; break; }
          gridCache = null; gridRetryAt=0; persist(); resposta = 'Configuração GRID salva para esta partida.'; break;
        }
        case '/lineup': resposta = await lineupReply(); break;
        case '/live': resposta = '📺 Transmissões disponíveis na página da partida:\n' + matchUrl; break;
        case '/mvp': resposta = await kdReply('', true); break;
        case '/admin': resposta = msg.key.fromMe ? adminReply() : '🔒 Comando exclusivo do responsável pelo bot.'; break;
        case '/ajuda': resposta = helpReply(); break;
      }
    } catch { resposta = '⚠️ Não foi possível consultar o DRAFT5 agora.\n' + (['/adr','/kd','/placar','/furia','/round'].includes(cmd) ? scoreReply(true) : matchUrl); }
    if (resposta && connected && jid === groupId) {
      try { await sock.sendMessage(jid, { text: resposta, ...(mentions.length ? { mentions } : {}) }, { quoted: msg }); }
      catch { console.warn('Falha ao responder comando.'); }
    }
  }
}
async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(DATA, 'auth'));
  const client = makeWASocket({ auth: state, logger: pino({ level: 'silent' }), syncFullHistory: false });
  sock = client;
  client.ev.on('creds.update', saveCreds);
  client.ev.on('messages.upsert', event => { if (sock === client) receberComandos(event).catch(() => {}); });
  client.ev.on('connection.update', async update => {
    if (sock !== client) return;
    const { connection, lastDisconnect, qr } = update;
    if (qr) { const img = await QRCode.toDataURL(qr); if (sock === client && !connected) { qrCode = img; status = 'Escaneie o QR Code'; } }
    if (connection === 'open') { connected = true; qrCode = ''; status = 'WhatsApp conectado!'; if (monitoring) { if (autoMode && !manualMatch) discover(true).catch(() => {}); else connectDraft5(); } }
    if (connection === 'close') {
      connected = false; qrCode = ''; closeDraft5();
      const code = lastDisconnect?.error?.output?.statusCode;
      if ([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced].includes(code)) {
        monitoring = false; persist(); status = 'Sessão encerrada. É necessário reconectar.'; return;
      }
      status = 'Reconectando WhatsApp...'; scheduleReconnect();
    }
  });
}
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connectWhatsApp().catch(() => { status = 'Falha ao conectar WhatsApp'; scheduleReconnect(); }); }, 5000);
}
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!PASSWORD) return res.status(503).send('Configure ADMIN_PASSWORD no Railway.');
  const expected = Buffer.from('Basic ' + Buffer.from('admin:' + PASSWORD).toString('base64'));
  const actual = Buffer.from(req.headers.authorization || '');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    res.set('WWW-Authenticate', 'Basic realm="FURIA Bot"'); return res.status(401).send('Acesso restrito');
  }
  if (req.method === 'POST' && req.headers['x-bot-panel'] !== '1') return res.sendStatus(403);
  next();
});
app.get('/', (req,res) => res.sendFile(path.resolve('panel.html')));
app.get('/status', (req,res) => res.json({ connected, monitoring, qrCode, status, lastMessage, groupId }));
app.get('/groups', async (req,res) => {
  if (!connected) return res.status(400).json({error:'WhatsApp desconectado'});
  groups = Object.values(await sock.groupFetchAllParticipating()).map(g => ({id:g.id,name:g.subject}));
  res.json(groups);
});
app.post('/group', (req,res) => {
  if (monitoring) return res.status(400).json({error:'Pause o monitoramento primeiro'});
  if (!groups.some(g => g.id === req.body?.id)) return res.status(400).json({error:'Grupo inválido'});
  groupId = req.body.id; persist(); res.json({ok:true});
});
app.post('/test', async (req,res) => {
  if (!connected || !groupId) return res.status(400).json({error:'Conecte e selecione um grupo'});
  await sock.sendMessage(groupId,{text:'[TESTE] PGL MAJOOOR | ⁰FURIA 7 x 7 SPIRIT⁰ | ANCIENT'}); res.json({ok:true});
});
app.post('/start', (req,res) => {
  if (!connected || !groupId) return res.status(400).json({error:'Conecte o WhatsApp e selecione um grupo.'});
  setMonitoring(true); res.json({ok:true});
});
app.post('/stop', (req,res) => { setMonitoring(false); res.json({ok:true}); });
app.use((error,req,res,next) => res.status(500).json({error:'Não foi possível concluir a operação.'}));
app.listen(PORT,'0.0.0.0', () => console.log('FURIA Bot iniciado na porta ' + PORT));
setInterval(() => { try { if (autoMode && monitoring && !manualMatch) discover().catch(() => {}); if (manualMatch || !autoMode || match.id && lastDiscovery && !seriesEnded && matchConfirmed) connectDraft5(); } catch { status = 'Falha ao iniciar conexão DRAFT5'; retryAt = Date.now()+15000; } }, 5000);
if (PASSWORD) connectWhatsApp().catch(() => { status = 'Falha ao conectar WhatsApp'; scheduleReconnect(); });
