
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

async function pollMatches() {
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

