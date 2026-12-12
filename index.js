import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import express from 'express';
import QRCode from 'qrcode';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';

// FURIA BOT v2.6 — DRAFT5, sem Cito API
const app = express();
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD;
const DATA = process.env.RAILWAY_VOLUME_MOUNT_PATH || './data';
const stateFile = path.join(DATA, 'furia-bot.json');
const teamUrl = 'https://draft5.gg/equipe/330-FURIA';

// Partida atual. Para outro jogo, atualize este bloco inteiro.
const match = {
  id: 47830,
  event: 'PGL MAJOOOR',
  opponent: 'THE ONE',
  furiaIsTeamA: true,
  maps: ['CACHE', 'DUST2', 'MIRAGE'],
  furiaPlayers: ['FalleN', 'KSCERATO', 'yuurih', 'YEKINDAR', 'molodoy'],
  enemyPlayers: ['BELCHONOKK', 'ArtFr0st', 'fame', 'Ax1Le', 'nafany']
};
const matchUrl = 'https://draft5.gg/partida/' + match.id;
let saved = {};
try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
const sameMatch = saved.matchId === match.id;
let groupId = typeof saved.groupId === 'string' && saved.groupId.endsWith('@g.us') ? saved.groupId : '';
let sock, qrCode = '', connected = false, monitoring = false, groups = [];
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
      groupId, matchId: match.id, snapshot,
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
// O print enviado pelo responsável registra 7 x 2 às 09:33 nesta partida.
// É somente uma referência de emergência, nunca uma notificação ao vivo.
const observedFallback = {
  text: `${match.event} | ⁰FURIA 7 x 2 ${match.opponent}⁰ | CACHE`,
  stamp: Date.parse('2026-12-12T09:33:00-03:00') / 1000,
  index: 0, furia: 7, enemy: 2
};
function fallbackNeeded() {
  if (match.id !== 47830) return false;
  return !snapshot || (snapshot.index === 0 && (
    (snapshot.stamp && snapshot.stamp < observedFallback.stamp) ||
    (scores.get('CACHE') && (scores.get('CACHE').furia < 7 || scores.get('CACHE').enemy < 2))
  ));
}
function lastKnownText() {
  return fallbackNeeded() ? observedFallback.text : (snapshot?.text || 'Nenhum placar recebido nesta partida.');
}
function currentNotice() {
  return lastNotice && (!snapshot || (lastNotice.stamp && snapshot.stamp
    ? lastNotice.stamp >= snapshot.stamp : lastNotice.receivedAt >= snapshot.receivedAt))
    ? lastNotice : null;
}
function scoreReply(forceUntil = false) {
  const notice = currentNotice();
  if (fallbackNeeded()) {
    return 'Até então: ' + lastKnownText() + '\nÚltimo placar observado no print das 09:33. Aguardando confirmação do DRAFT5.' +
      (notice ? '\nÚltimo aviso recebido: ' + notice.type : '');
  }
  if (!snapshot) return 'Até então: nenhum placar recebido nesta partida.\n' + matchUrl;
  const stale = forceUntil || !monitoring || !wsReady || age(snapshot) > 180 || !!notice;
  return (stale ? 'Até então: ' : '') + snapshot.text +
    (stale ? '\nÚltimo placar recebido há ' + ageText(snapshot) + '. Aguardando nova atualização.' : '') +
    (notice ? '\nÚltimo aviso recebido: ' + notice.type : '');
}
function setMonitoring(on) {
  monitoring = on;
  if (on) { retryAt = 0; connectDraft5(); }
  else { closeDraft5(); status = 'Monitoramento pausado'; }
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
  if (match.id === 47830 && stamp && stamp < observedFallback.stamp) return;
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
  const index = match.maps.indexOf(map);
  if (index < 0) return;
  const stamp = Number(data.eventDate) || 0;
  if (snapshot && (index < snapshot.index || (stamp && snapshot.stamp && stamp < snapshot.stamp))) return;
  const furia = match.furiaIsTeamA ? a : b, enemy = match.furiaIsTeamA ? b : a;
  // Não envie como novo um evento anterior ao placar já observado.
  if (match.id === 47830 && index === 0 && (furia < 7 || enemy < 2)) return;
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
  if (newScore || !snapshot) {
    lastRound = { description: cleanFeed(data.description), stamp, receivedAt: Date.now() };
    snapshot = { text, map, index, stamp, receivedAt: Date.now() };
    persist();
  }
  status = 'DRAFT5 conectado | ' + map;
  const target = groupId, key = target + ':' + match.id + ':' + text;
  if (!monitoring || !connected || !target || ws !== client || key === sentKey) return;
  const outgoing = narration && lastRound?.description ? text + '\n\n' + lastRound.description : text;
  await sock.sendMessage(target, { text: outgoing });
  sentKey = key; lastMessage = outgoing; persist();
  if (known && finalMap({ furia, enemy }) && (f + Number(furia > enemy) >= 2 || e + Number(enemy > furia) >= 2)) {
    setMonitoring(false); status = 'Série encerrada pelo placar recebido. Monitoramento pausado.';
  }
}
function connectDraft5() {
  if (!monitoring || !connected || !groupId || ws || Date.now() < retryAt) return;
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
async function readPage(url, ttl = 30000) {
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
  if (!details.maps.length) lines.push('Ordem cadastrada no bot; aguardando confirmação na página.');
  for (const [i, name] of order.entries()) {
    const page = details.maps.find(m => m.name === name);
    const pick = details.vetos.find(v => v.name === name && v.action === 'escolheu');
    const decider = details.vetos.some(v => v.name === name && v.action === 'restou');
    let score = scores.get(name), source = 'último round recebido';
    if (!score && name === 'CACHE' && fallbackNeeded() && match.id === 47830) {
      score = { furia: observedFallback.furia, enemy: observedFallback.enemy }; source = 'referência do print';
    }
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
    scoreReply(), formatMatchInfo(details), formatMaps(details), formatVetos(details)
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
async function kdReply(filter = '') {
  const all = [...match.furiaPlayers, ...match.enemyPlayers];
  const f = normalize(filter);
  if (f && f !== 'furia' && f !== normalize(match.opponent) && !all.some(n => normalize(n) === f)) {
    return 'Jogador não encontrado. Use /adr, /adr furia ou /adr fallen.';
  }
  let rows;
  try { rows = parseKD(await readPage(matchUrl), all); }
  catch { return '📊 Não foi possível consultar o K/D agora.\n\n' + scoreReply(true); }
  if (!rows.length) return '📊 O DRAFT5 ainda não publicou o K/D desta partida.\n\n' + scoreReply(true);
  const chosenNames = all.filter(n => !f || f === normalize(n) || (f === 'furia' && match.furiaPlayers.includes(n)) || (f === normalize(match.opponent) && match.enemyPlayers.includes(n)));
  if (!rows.some(r => chosenNames.includes(r.name))) return '📊 O DRAFT5 ainda não publicou o K/D solicitado.\n\n' + scoreReply(true);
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
  lines.push('K/D = eliminações/mortes. Total publicado pelo DRAFT5; pode não estar ao vivo.', scoreReply(true), matchUrl);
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

async function receberComandos(evento) {
  if (evento.type !== 'notify') return;
  for (const msg of evento.messages || []) {
    const jid = msg.key.remoteJid;
    if (!jid || jid !== groupId || !connected) continue;
    const conteudo = msg.message?.ephemeralMessage?.message || msg.message;
    const text = (conteudo?.conversation || conteudo?.extendedTextMessage?.text || '').trim();
    const [cmd, ...args] = normalize(text).split(/\s+/);
    if (!['/placar','/furia','/proximo','/resultado','/iniciar','/parar','/status','/ajuda','/socorro','/adr','/kd','/round','/narracao','/mapas','/vetos'].includes(cmd)) continue;
    const key = jid + ':' + msg.key.id;
    if (msg.key.id && handled.has(key)) continue;
    if (msg.key.id) { handled.add(key); if (handled.size > 1000) handled.delete(handled.values().next().value); }
    let resposta = '', mentions = [];
    try {
      switch (cmd) {
        case '/socorro': {
          const autor = msg.key.participant || (msg.key.fromMe ? sock.user?.id : '');
          if (autor) { const id = autor.replace(/:\d+@/, '@'); mentions = [id]; resposta = `Calma @${id.split('@')[0]}, o fallen não vai aposentar esse ano`; }
          else resposta = `Calma ${msg.pushName || 'torcedor'}, o fallen não vai aposentar esse ano`;
          break;
        }
        case '/adr': case '/kd': resposta = await kdReply(args.join(' ')); break;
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
        case '/proximo': resposta = '📅 *PRÓXIMOS JOGOS DA FURIA*\nConfira o calendário atualizado:\n' + teamUrl + '/proximas-partidas'; break;
        case '/resultado': resposta = await recentReply(); break;
        case '/iniciar':
        case '/parar':
          if (!msg.key.fromMe) { resposta = '🔒 Comando exclusivo do responsável pelo bot.'; break; }
          setMonitoring(cmd === '/iniciar');
          resposta = monitoring ? '🟢 Monitoramento da FURIA ativado!' : '🔴 Monitoramento da FURIA pausado!'; break;
        case '/status': resposta = `🐆 *FURIA BOT v2.6*\nWhatsApp conectado\n${status}\n${monitoring ? 'Monitoramento ativo' : 'Monitoramento pausado'}`; break;
        case '/ajuda': resposta = [ '🐆 *FURIA BOT — COMANDOS*', '', '/placar - Último placar recebido', '/furia - Placar, formato, fase, mapas e vetos', '/mapas - Mapas, escolhas e placares', '/vetos - Ordem dos vetos e escolhas', '/proximo - Calendário', '/resultado - Último resultado', '/adr ou /kd - K/D dos jogadores', '/adr furia - K/D da FURIA', '/adr fallen - K/D do FalleN', '/socorro - Suporte emocional', '/round - Último comentário e aviso recebido', '/narracao on ou off - Comentários junto ao placar (responsável)', '/iniciar - Ativar monitoramento (responsável)', '/parar - Pausar monitoramento (responsável)', '/status - Status do bot', '/ajuda - Lista de comandos' ].join('\n'); break;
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
    if (connection === 'open') { connected = true; qrCode = ''; status = 'WhatsApp conectado!'; if (monitoring) connectDraft5(); }
    if (connection === 'close') {
      connected = false; qrCode = ''; closeDraft5();
      const code = lastDisconnect?.error?.output?.statusCode;
      if ([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced].includes(code)) {
        monitoring = false; status = 'Sessão encerrada. É necessário reconectar.'; return;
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
setInterval(() => { try { connectDraft5(); } catch { status = 'Falha ao iniciar conexão DRAFT5'; retryAt = Date.now()+15000; } }, 5000);
if (PASSWORD) connectWhatsApp().catch(() => { status = 'Falha ao conectar WhatsApp'; scheduleReconnect(); });
