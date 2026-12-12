
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

import express from 'express';
import QRCode from 'qrcode';
import pino from 'pino';
import path from 'node:path';

const app = express();
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD;
const API_KEY = process.env.CITO_API_KEY;

const DATA = process.env.RAILWAY_VOLUME_MOUNT_PATH || './data';

let sock;
let qrCode = '';
let connected = false;
let monitoring = false;
let groupId = '';
let groups = [];
let lastMessage = '';
let status = 'Aguardando conexão...';
let busy = false;

const sent = new Set();
const superscript = ['⁰','¹','²','³','⁴','⁵','⁶','⁷','⁸','⁹'];

function sup(n) {
  return String(n).split('').map(x => superscript[x] || x).join('');
}

app.use(express.json());

app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');

  if (!PASSWORD) {
    return res.status(503).send('Configure ADMIN_PASSWORD no Railway.');
  }

  const expected = 'Basic ' +
    Buffer.from('admin:' + PASSWORD).toString('base64');

  if (req.headers.authorization !== expected) {
    res.set('WWW-Authenticate', 'Basic realm="FURIA Bot"');
    return res.status(401).send('Acesso restrito');
  }

  if (req.method === 'POST' &&
      req.headers['x-bot-panel'] !== '1') {
    return res.sendStatus(403);
  }

  next();
});

async function connectWhatsApp() {
  const { state, saveCreds } =
    await useMultiFileAuthState(path.join(DATA, 'auth'));

  sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.upsert', receberComandos);

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCode = await QRCode.toDataURL(qr);
      status = 'Escaneie o QR Code';
    }

    if (connection === 'open') {
      connected = true;
      qrCode = '';
      status = 'WhatsApp conectado!';
    }

    if (connection === 'close') {
      connected = false;
      qrCode = '';

      const code = lastDisconnect?.error?.output?.statusCode;

      if (code === DisconnectReason.loggedOut ||
          code === DisconnectReason.connectionReplaced) {
        monitoring = false;
        status = 'Sessão encerrada. É necessário reconectar.';
      } else {
        status = 'Reconectando WhatsApp...';
        setTimeout(() => {
          connectWhatsApp().catch(console.error);
        }, 5000);
      }
    }
  });
}

async function pollMatchesCito() {
if (!monitoring || !connected || !groupId || busy) return;

  busy = true;

  try {
    const response = await fetch(
      'https://api.citoapi.com/api/v1/cs2/live',
      {
        headers: { 'x-api-key': API_KEY },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      status = 'Erro na API: ' + response.status;

      if ([401, 403, 429].includes(response.status)) {
        monitoring = false;
      }

      return;
    }

    const result = await response.json();

    if (!Array.isArray(result.data)) {
      throw new Error('Resposta inesperada da API');
    }

    const matches = result.data.filter(m =>
      /(^|\s)furia(\s|$)/i.test(m.team1Name || '') ||
      /(^|\s)furia(\s|$)/i.test(m.team2Name || '')
    );

    if (!matches.length) {
      status = 'Nenhuma partida da FURIA ao vivo.';
      return;
    }

    for (const match of matches) {
      if (!match.currentMap || !match.currentMapScore) continue;

      const a = match.currentMapScore.team1;
      const b = match.currentMapScore.team2;

      if (!Number.isInteger(a) || !Number.isInteger(b)) continue;

      const furiaFirst = /furia/i.test(match.team1Name);
      const opponent = furiaFirst ? match.team2Name : match.team1Name;
      const score = match.score || {};
      const map = match.currentMap.replace(/^de_/, '').toUpperCase();
      const event = (match.eventName || 'CS2').toUpperCase();

      const message =
        event + ' | ' +
        sup((furiaFirst ? score.team1 : score.team2) ?? 0) +
        'FURIA ' + (furiaFirst ? a : b) +
        ' x ' + (furiaFirst ? b : a) +
        ' ' + opponent.toUpperCase() +
        sup((furiaFirst ? score.team2 : score.team1) ?? 0) +
        ' | ' + map;

      const key = [
        groupId, match.id, map, score.team1,
        score.team2, a, b
      ].join(':');

      if (!sent.has(key) && monitoring && connected) {
        await sock.sendMessage(groupId, { text: message });
        sent.add(key);
        lastMessage = message;
      }

      status = 'Monitorando FURIA ao vivo';
    }
  } catch (error) {
    status = 'Erro: ' + error.message;
  } finally {
    busy = false;
  }
}

setInterval(pollMatches, 15000);

app.get('/status', (req, res) => {
  res.json({
    connected,
    monitoring,
    qrCode,
    status,
    lastMessage,
    groupId
  });
});

app.get('/groups', async (req, res) => {
  if (!connected) {
    return res.status(400).json({ error: 'WhatsApp desconectado' });
  }

  const all = await sock.groupFetchAllParticipating();

  groups = Object.values(all).map(g => ({
    id: g.id,
    name: g.subject
  }));

  res.json(groups);
});

app.post('/group', (req, res) => {
  if (monitoring) {
    return res.status(400).json({ error: 'Pause o monitoramento primeiro' });
  }

  if (!groups.some(g => g.id === req.body.id)) {
    return res.status(400).json({ error: 'Grupo inválido' });
  }

  groupId = req.body.id;
  res.json({ ok: true });
});

app.post('/test', async (req, res) => {
  if (!connected || !groupId) {
    return res.status(400).json({ error: 'Conecte e selecione um grupo' });
  }

  await sock.sendMessage(groupId, {
    text: '[TESTE] PGL MAJOOOR | ⁰FURIA 7 x 7 SPIRIT⁰ | ANCIENT'
  });

  res.json({ ok: true });
});

app.post('/start', (req, res) => {
  if (!connected || !groupId || !API_KEY) {
    return res.status(400).json({
      error: 'Configure o WhatsApp, o grupo e a chave da API.'
    });
  }

  monitoring = true;
  pollMatches();
  res.json({ ok: true });
});

app.post('/stop', (req, res) => {
  monitoring = false;
  status = 'Monitoramento pausado';
  res.json({ ok: true });
});

app.use((error, req, res, next) => {
  res.status(500).json({ error: 'Não foi possível concluir a operação.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('FURIA Bot iniciado na porta ' + PORT);
});

if (PASSWORD) {
  connectWhatsApp().catch(error => {
    status = 'Falha ao conectar WhatsApp';
    console.error(error.message);
  });
}
app.get('/', (req, res) => {
  res.sendFile(path.resolve('panel.html'));
});

// ===== COMANDOS DO WHATSAPP =====

const cacheComandos = new Map();
const consultasPendentes = new Map();

async function consultarCito(endpoint, ttl = 60000) {
  const salvo = cacheComandos.get(endpoint);

  if (salvo && Date.now() - salvo.hora < ttl) {
    return salvo.dados;
  }

  if (consultasPendentes.has(endpoint)) {
    return consultasPendentes.get(endpoint);
  }

  const consulta = (async () => {
    if (!API_KEY || !/^cito_[a-zA-Z0-9_-]+$/.test(API_KEY)) {
      throw new Error('Chave da API inválida.');
    }

    const response = await fetch(
      'https://api.citoapi.com/api/v1/cs2' + endpoint,
      {
        headers: { 'x-api-key': API_KEY },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      throw new Error('API indisponível: ' + response.status);
    }

    const json = await response.json();

    if (!Array.isArray(json.data)) {
      throw new Error('Resposta inesperada da API.');
    }

    cacheComandos.set(endpoint, {
      hora: Date.now(),
      dados: json.data
    });

    return json.data;
  })();

  consultasPendentes.set(endpoint, consulta);

  try {
    return await consulta;
  } finally {
    consultasPendentes.delete(endpoint);
  }
}

function nomeTime(partida, lado) {
  return String(
    partida[lado + 'Name'] ||
    partida[lado]?.name ||
    'A DEFINIR'
  ).toUpperCase();
}

function campeonato(partida) {
  return String(
    partida.eventName ||
    partida.event?.name ||
    'CS2'
  ).toUpperCase();
}

function furiaPrimeiro(partida) {
  return nomeTime(partida, 'team1') === 'FURIA';
}

function adversario(partida) {
  return nomeTime(
    partida,
    furiaPrimeiro(partida) ? 'team2' : 'team1'
  );
}

function dataPartida(data) {
  if (!data || !Number.isFinite(Date.parse(data))) {
    return 'Data a definir';
  }

  return new Date(data).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short'
  });
}

async function placarFuria(detalhado = false) {
const partidas = await consultarCito('/live', 5000);
  
  const partida = partidas.find(m =>
    nomeTime(m, 'team1') === 'FURIA' ||
    nomeTime(m, 'team2') === 'FURIA'
  );

  if (!partida) {
    return '🐆 Nenhuma partida da FURIA ao vivo no momento.';
  }

  const primeiro = furiaPrimeiro(partida);
  const lado = primeiro ? 'team1' : 'team2';
  const outro = primeiro ? 'team2' : 'team1';

  const mapas = partida.score || {
    team1: partida.team1Score,
    team2: partida.team2Score
  };

  const rounds = partida.currentMapScore || {};

  const mapa = String(
    partida.currentMap || 'A DEFINIR'
  ).replace(/^de_/, '').toUpperCase();

  const placar =
    campeonato(partida) + ' | ' +
    sup(mapas[lado] ?? 0) +
    'FURIA ' + (rounds[lado] ?? '?') +
    ' x ' + (rounds[outro] ?? '?') +
    ' ' + adversario(partida) +
    sup(mapas[outro] ?? 0) +
    ' | ' + mapa;

  if (!detalhado) return placar;

  return [
    '🐆 *FURIA AO VIVO*',
    '',
    '🏆 ' + campeonato(partida),
    '⚔️ FURIA x ' + adversario(partida),
    '🗺️ Mapa: ' + mapa,
    '🎯 Round: ' + (partida.currentRound ?? '?'),
    '',
    placar
  ].join('\n');
}

async function proximoJogoFuria() {
  const partidas = await consultarCito(
    '/teams/furia/upcoming?limit=1',
    600000
  );

  const partida = partidas[0];

  if (!partida) {
    return '🐆 Nenhum próximo jogo da FURIA confirmado.';
  }

  return [
    '🐆 *PRÓXIMO JOGO DA FURIA*',
    '',
    '🏆 ' + campeonato(partida),
    '⚔️ FURIA x ' + adversario(partida),
    '📅 ' + dataPartida(partida.startsAt),
    '🎮 MD' + (partida.bestOf || '?'),
    '',
    'Horário de Brasília.'
  ].join('\n');
}

async function ultimoResultadoFuria() {
  const partidas = await consultarCito(
    '/teams/furia/results?limit=1',
    300000
  );

  const partida = partidas[0];

  if (!partida) {
    return 'Nenhum resultado encontrado.';
  }

  const primeiro = furiaPrimeiro(partida);

  const a = primeiro
    ? partida.team1Score ?? partida.score?.team1
    : partida.team2Score ?? partida.score?.team2;

  const b = primeiro
    ? partida.team2Score ?? partida.score?.team2
    : partida.team1Score ?? partida.score?.team1;

  const resultado =
    typeof a !== 'number' || typeof b !== 'number'
      ? 'Resultado indisponível'
      : a > b
        ? '✅ VITÓRIA'
        : a < b
          ? '❌ DERROTA'
          : '🤝 EMPATE';

  return [
    '🐆 *ÚLTIMO RESULTADO*',
    '',
    '🏆 ' + campeonato(partida),
    'FURIA ' + (a ?? '?') + ' x ' +
      (b ?? '?') + ' ' + adversario(partida),
    '',
    resultado,
    '📅 ' + dataPartida(partida.startsAt)
  ].join('\n');
}

async function receberComandos(evento) {
  if (evento.type !== 'notify') return;

  for (const msg of evento.messages) {
    const jid = msg.key.remoteJid;

    if (!jid || jid !== groupId || !connected) continue;

    const conteudo =
      msg.message?.ephemeralMessage?.message ||
      msg.message;

    const texto = (
      conteudo?.conversation ||
      conteudo?.extendedTextMessage?.text ||
      ''
    ).trim().toLowerCase();

    const comandos = [
      '/placar', '/furia', '/proximo',
      '/resultado', '/iniciar', '/parar',
      '/status', '/ajuda'
    ];

    if (!comandos.includes(texto)) continue;

    let resposta = '';

    try {
      switch (texto) {

        case '/placar':
          resposta = await placarFuria();
          break;

        case '/furia':
          resposta = await placarFuria(true);
          break;

        case '/proximo':
          resposta = await proximoJogoFuria();
          break;

        case '/resultado':
          resposta = await ultimoResultadoFuria();
          break;

        case '/iniciar':
          if (!msg.key.fromMe) {
            resposta = '🔒 Comando exclusivo do responsável pelo bot.';
            break;
          }

          if (!API_KEY || !/^cito_[a-zA-Z0-9_-]+$/.test(API_KEY)) {
            resposta = '⚠️ Configure a chave da API primeiro.';
            break;
          }

          monitoring = true;
          resposta = '🟢 Monitoramento da FURIA ativado!';
          break;

        case '/parar':
          if (!msg.key.fromMe) {
            resposta = '🔒 Comando exclusivo do responsável pelo bot.';
            break;
          }

          monitoring = false;
          status = 'Monitoramento pausado';
          resposta = '🔴 Monitoramento da FURIA pausado!';
          break;

        case '/status':
          resposta = [
            '🐆 *STATUS DO FURIA BOT*',
            '',
            '✅ WhatsApp conectado',
            monitoring
              ? '🟢 Monitoramento ativo'
              : '🔴 Monitoramento pausado',
            '',
            'FURIA BOT v1.1'
          ].join('\n');
          break;

        case '/ajuda':
          resposta = [
            '🐆 *FURIA BOT — COMANDOS*',
            '',
            '/placar - Placar ao vivo',
            '/furia - Detalhes da partida',
            '/proximo - Próximo jogo',
            '/resultado - Último resultado',
            '/iniciar - Ativar monitoramento',
            '/parar - Pausar monitoramento',
            '/status - Status do bot',
            '/ajuda - Lista de comandos',
            '',
            'FURIA BOT | CS2'
          ].join('\n');
          break;
      }

    } catch {
      resposta = '⚠️ Não foi possível consultar os dados. Tente novamente mais tarde.';
    }

    if (resposta) {
      try {
        await sock.sendMessage(jid, {
          text: resposta
        }, { quoted: msg });
      } catch {
        console.error('Falha ao responder comando.');
      }
    }
  }
}

// ===== FIM DOS COMANDOS =====


app.get('/testar-fontes', async (req, res) => {
  const fontes = {
    DRAFT5: 'https://draft5.gg/',
    BO3: 'https://api.bo3.gg/api/v1/matches?scope=widget-matches&page%5Boffset%5D=0&page%5Blimit%5D=10&filter%5Bmatches.status%5D%5Bin%5D=current&filter%5Bmatches.discipline_id%5D%5Beq%5D=1&with=teams,tournament,games'
  };

  const resultados = {};

  for (const [nome, url] of Object.entries(fontes)) {
    try {
      const resposta = await fetch(url, {
        signal: AbortSignal.timeout(10000)
      });

      const dados = await resposta.text();

      resultados[nome] = {
        status: resposta.status,
        acessivel: resposta.ok,
        tipo: resposta.headers.get('content-type'),
        amostra: dados.slice(0, 1500)
      };
    } catch (erro) {
      resultados[nome] = {
        acessivel: false,
        erro: erro.message
      };
    }
  }

  res.json(resultados);
});


app.get('/testar-draft5', async (req, res) => {
  const paginas = {
    atual: 'https://draft5.gg/partida/47830',
    anterior: 'https://draft5.gg/partida/47835'
  };

  const resultado = {};

  for (const [nome, url] of Object.entries(paginas)) {
    try {
      const resposta = await fetch(url, {
        signal: AbortSignal.timeout(15000)
      });

      const html = await resposta.text();

      const texto = html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ');

      const mapas = [...texto.matchAll(
        /\b(?:de_)?(?:ancient|anubis|cache|dust2|inferno|mirage|nuke|overpass|train|vertigo)\b/gi
      )].slice(0, 25).map(m =>
        texto.slice(
          Math.max(0, m.index - 30),
          m.index + 120
        )
      );

      resultado[nome] = {
        status: resposta.status,
        url: resposta.url,
        placares: texto.match(/\b\d{1,2}\s*x\s*\d{1,2}\b/gi) || [],
        mapas,
        aoVivo: /ao vivo/i.test(texto),
        trecho: texto.slice(0, 3500)
      };

    } catch {
      resultado[nome] = {
        erro: 'Nao foi possivel consultar a partida'
      };
    }
  }

  res.json(resultado);
});


app.get('/testar-socket', async (req, res) => {
  const url =
    'wss://api.draft5.gg/socket.io/?id=47830&EIO=4&transport=websocket';

  const resultado = {
    conectado: false,
    socketIO: false,
    fonte: 'DRAFT5',
    partida: 47830,
    eventos: [],
    erros: []
  };

  const ws = new WebSocket(url);
  let finalizado = false;

  function finalizar() {
    if (finalizado) return;
    finalizado = true;

    clearTimeout(timer);

    if (ws.readyState === WebSocket.OPEN) {
      ws.close();
    }

    res.json(resultado);
  }

  const timer = setTimeout(finalizar, 30000);

  ws.addEventListener('open', () => {
    resultado.conectado = true;
  });

  ws.addEventListener('message', event => {
    const dados = String(event.data);

    if (dados.startsWith('0')) {
      ws.send('40');
      return;
    }

    if (dados === '2') {
      ws.send('3');
      return;
    }

    if (dados.startsWith('40')) {
      resultado.socketIO = true;
      return;
    }

    if (dados.startsWith('42')) {
      if (resultado.eventos.length < 10) {
        resultado.eventos.push(dados);
      }
    }

    if (dados.startsWith('44')) {
      resultado.erros.push('Conexao Socket.IO recusada');
    }
  });

  ws.addEventListener('error', () => {
    resultado.erros.push('Erro na conexao WebSocket');
    finalizar();
  });

  ws.addEventListener('close', event => {
    resultado.codigoFechamento = event.code;
    finalizar();
  });
});


// ===== DRAFT5 LIVE =====

const draft5Match = {
  id: 47830,
  event: 'PGL MAJOOOR',
  opponent: 'THE ONE',
  furiaIsTeamA: true,
  maps: ['CACHE', 'DUST2', 'MIRAGE']
};

let draft5Socket = null;
let draft5LastScore = '';
let draft5LastEvent = 0;
let draft5Scores = new Map();

async function pollMatches() {
  if (!monitoring || !connected || !groupId) {
    if (draft5Socket) {
      draft5Socket.close();
      draft5Socket = null;
    }
    return;
  }

  if (draft5Socket) return;

  status = 'Conectando ao DRAFT5...';

  const ws = new WebSocket(
    'wss://api.draft5.gg/socket.io/?id=' +
    draft5Match.id +
    '&EIO=4&transport=websocket'
  );

  draft5Socket = ws;
  let queue = Promise.resolve();

  ws.addEventListener('message', event => {
    const raw = String(event.data);

    if (raw.startsWith('0')) {
      ws.send('40');
      return;
    }

    if (raw === '2') {
      ws.send('3');
      return;
    }

    if (raw.startsWith('40')) {
      status = 'DRAFT5 conectado. Aguardando rounds.';
      return;
    }

    if (!raw.startsWith('42')) return;

    queue = queue.then(async () => {
      if (!monitoring || !connected ||
          !groupId || draft5Socket !== ws) return;

      const [type, data] = JSON.parse(raw.slice(2));

      if (type !== 'update' || !data?.map?.name) return;

      if (data.scoreA == null || data.scoreB == null) return;

      const a = Number(data.scoreA);
      const b = Number(data.scoreB);

      if (!Number.isInteger(a) ||
          !Number.isInteger(b) ||
          a < 0 || b < 0) return;

      const timestamp = Number(data.eventDate || 0);

      if (timestamp && timestamp < draft5LastEvent) return;

      const map = data.map.name
        .replace(/^de_/, '')
        .toUpperCase();

      const mapIndex = draft5Match.maps.indexOf(map);

      if (mapIndex < 0) return;

      const furia = draft5Match.furiaIsTeamA ? a : b;
      const enemy = draft5Match.furiaIsTeamA ? b : a;

      const previous = draft5Scores.get(map);

      if (previous &&
          (furia < previous.furia ||
           enemy < previous.enemy)) return;

      draft5Scores.set(map, { furia, enemy });
      draft5LastEvent = Math.max(draft5LastEvent, timestamp);

      let mapsFuria = 0;
      let mapsEnemy = 0;
      let known = true;

      for (const previousMap of
           draft5Match.maps.slice(0, mapIndex)) {

        const score = draft5Scores.get(previousMap);

        if (!score ||
            Math.max(score.furia, score.enemy) < 13 ||
            Math.abs(score.furia - score.enemy) < 2) {
          known = false;
          continue;
        }

        if (score.furia > score.enemy) mapsFuria++;
        else mapsEnemy++;
      }

      const message =
        draft5Match.event + ' | ' +
        (known ? sup(mapsFuria) : '?') +
        'FURIA ' + furia +
        ' x ' + enemy + ' ' +
        draft5Match.opponent +
        (known ? sup(mapsEnemy) : '?') +
        ' | ' + map;

      if (message === draft5LastScore) return;

      draft5LastScore = message;

      await sock.sendMessage(groupId, {
        text: message
      });

      lastMessage = message;
      status = 'DRAFT5 AO VIVO | ' + map;

    }).catch(() => {
      status = 'Erro ao processar evento DRAFT5.';
    });
  });

  ws.addEventListener('error', () => {
    status = 'Erro na conexão DRAFT5.';
  });

  ws.addEventListener('close', () => {
    if (draft5Socket === ws) {
      draft5Socket = null;
      status = 'DRAFT5 desconectado.';
    }
  });
}

// ===== FIM DRAFT5 LIVE =====




