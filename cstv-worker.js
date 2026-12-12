
import { parentPort, workerData } from 'node:worker_threads';
import { DemoReader, EntityMode } from 'cs2parser';

const norm = s => String(s || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .trim();

const mapName = s => String(s || '')
  .replace(/^de_/i, '')
  .toUpperCase();

const { urls, match, currentMap } = workerData;

const rosters = [
  ['FURIA', match.furiaPlayers],
  [match.opponent, match.enemyPlayers]
];

const expected = new Map(
  rosters.flatMap(([team, names]) =>
    names.map(name => [
      norm(name), { team, name }
    ])
  )
);

function readRows(parser) {
  if (
    expected.size !== 10 ||
    rosters.some(([, names]) => names.length !== 5)
  ) return null;

  const players = parser.playerControllers.filter(
    p => p.name && !p.isHLTV &&
      [2, 3].includes(p.teamNumber)
  );

  const rows = new Map();

  for (const p of players) {
    const id = norm(p.name);
    const who = expected.get(id);

    if (!who || rows.has(id)) continue;

    if (![p.kills, p.deaths].every(
      n => Number.isSafeInteger(n) && n >= 0
    )) continue;

    rows.set(id, {
      ...who,
      kills: p.kills,
      deaths: p.deaths,
      adr: null
    });
  }

  if (
    rows.size !== 10 ||
    ![...rows.values()].some(p => p.kills || p.deaths)
  ) return null;

  return [...rows.values()];
}

async function probe(url) {
  try {
    const res = await fetch(new URL('sync', url), {
      signal: AbortSignal.timeout(4000)
    });

    if (!res.ok) return null;

    const s = await res.json();
    const map = mapName(s.map);

    if (
      !Number.isFinite(s.rcvage) ||
      s.rcvage < 0 ||
      s.rcvage > 30 ||
      !match.maps.includes(map)
    ) return null;

    return { url, map };
  } catch {
    return null;
  }
}

async function sample(candidate) {
  const parser = new DemoReader({
    entities: EntityMode.GAMEPLAY
  });

  const ctrl = new AbortController();

  let actualMap = '';
  let result = null;
  let previous = '';
  let repeats = 0;

  parser.on('broadcastsync', s => {
    actualMap = mapName(s.map);

    if (actualMap !== candidate.map) {
      ctrl.abort();
    }
  });

  const timer = setTimeout(
    () => ctrl.abort(), 13000
  );

  const check = setInterval(() => {
    try {
      if (actualMap !== candidate.map) return;

      const rows = readRows(parser);

      if (!rows) return;

      const key = JSON.stringify(
        rows.map(p => [
          p.name, p.kills, p.deaths
        ]).sort()
      );

      repeats = key === previous ? repeats + 1 : 0;
      previous = key;

      if (repeats >= 1) {
        result = {
          rows,
          map: actualMap,
          mapNumber: match.maps.indexOf(actualMap) + 1,
          at: Date.now(),
          cstv: true
        };

        ctrl.abort();
      }
    } catch {
      // Aguarda dados completos.
    }
  }, 500);

  try {
    await parser.parseHttpBroadcast(candidate.url, {
      signal: ctrl.signal
    });
  } catch {
    // O bot principal utiliza a fonte alternativa.
  } finally {
    clearInterval(check);
    clearTimeout(timer);
  }

  return result;
}

try {
  const candidates = (
    await Promise.all(urls.map(probe))
  ).filter(Boolean).sort(
    (a, b) =>
      Number(b.map === currentMap) -
      Number(a.map === currentMap)
  );

  let result = null;

  if (candidates.length) {
    result = await sample(candidates[0]);
  }

  parentPort.postMessage(result);

} catch {
  parentPort.postMessage(null);
}
