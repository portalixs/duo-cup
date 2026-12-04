import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyState, resolveMatches } from './dist/model.mjs';
import { createObserverHud } from './hud-data.mjs';
import { createSteamAvatarLookup } from './steam-avatars.mjs';
import { error, updateMatch } from './tournament-control.mjs';
import { observerUpdate, organizerView, spectatorView } from './observer-bridge.mjs';
import { createObsReplay } from './obs-replay.mjs';
import { createReplayTrimmer } from './replay-trim.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const dist = join(root, 'dist');
const event = JSON.parse(readFileSync(join(dist, 'event.json'), 'utf8'));
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';
const isServer = process.env.TOURNAMENT_SERVER === '1';
const runtime = resolve(process.env.TOURNAMENT_DATA_DIR || join(root, 'runtime'));
const statePath = join(runtime, 'state.json');
const secretPath = join(runtime, 'keys.json');
mkdirSync(runtime, { recursive: true });

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

const makeKey = () => randomBytes(24).toString('hex');
const keys = readJson(secretPath, { admin: makeKey(), gsi: makeKey(), ...(isServer && { publish: makeKey() }) });
if (!/^[a-f0-9]{48}$/.test(keys.admin) || !/^[a-f0-9]{48}$/.test(keys.gsi)) {
  throw new Error('Повреждён файл ключей runtime/keys.json');
}
if (isServer && keys.publish == null) {
  keys.publish = makeKey();
  const temporary = `${secretPath}.tmp`;
  writeFileSync(temporary, JSON.stringify(keys, null, 2), { mode: 0o600 });
  renameSync(temporary, secretPath);
} else {
  try { writeFileSync(secretPath, JSON.stringify(keys, null, 2), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}
if (isServer && !/^[a-f0-9]{48}$/.test(keys.publish)) throw new Error('Повреждён ключ publish');

const cfg = `"DUO CUP observer"
{
    "uri" "http://127.0.0.1:${port}/api/gsi"
    "timeout" "2.0"
    "buffer" "0.05"
    "throttle" "0.1"
    "heartbeat" "5.0"
    "auth" { "token" "${keys.gsi}" }
    "data"
    {
        "provider" "1"
        "map" "1"
        "round" "1"
        "allplayers_id" "1"
        "allplayers_state" "1"
        "allplayers_weapons" "1"
        "allplayers_match_stats" "1"
        "allplayers_position" "1"
        "player_id" "1"
        "phase_countdowns" "1"
        "bomb" "1"
        "allgrenades" "1"
    }
}
`;
if (!isServer) writeFileSync(join(runtime, 'gamestate_integration_duocup.cfg'), cfg, { mode: 0o600 });

let state = readJson(statePath, emptyState);
let game = null;
let lastGsi = 0;
const steamAvatar = createSteamAvatarLookup();
let observerHud = createObserverHud(steamAvatar);
const staleAfter = 15_000;
const resultsStaleAfter = 90_000;
let lastFinish = null;
function observerConfig(name, variable) {
  return Object.hasOwn(process.env, variable) ? JSON.parse(process.env[variable]) : readJson(join(runtime, name), null);
}

const publication = isServer ? null : observerConfig('publish.json', 'DUOCUP_PUBLICATION');
let publicationUrl;
if (publication) {
  const url = new URL(publication.url);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) ||
      !/^[a-f0-9]{48,64}$/.test(publication.key)) {
    throw new Error('Некорректный publish.json. Укажите HTTPS или локальный HTTP и ключ сервера.');
  }
  publicationUrl = new URL('/api/bridge', url);
}
let publishStatus = publication ? 'Ожидается синхронизация' : 'Публикация не настроена';
let lastSiteSync = 0;
let revision = -1;
let completedMap = null;
let incomingBridge = null;
let serverRevision = Date.now();
let knifePrompt = null;
let knifeInProgress = false;
let obsReplay = null;
if (!isServer) {
  try {
    const settings = observerConfig('obs.json', 'DUOCUP_OBS');
    if (settings) {
      if ((settings.port != null && (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535))
          || (settings.password != null && typeof settings.password !== 'string')) {
        throw new Error('Проверьте порт и пароль в runtime/obs.json');
      }
      const localTool = join(runtime, 'tools', 'ffmpeg.exe');
      const bundledTool = join(root, 'tools', 'ffmpeg.exe');
      const executable = process.env.DUOCUP_REPLAY_FFMPEG
        || [bundledTool, localTool].find(path => existsSync(path));
      const trimClip = executable && createReplayTrimmer({ executable, directory: join(runtime, 'replay-preview') });
      obsReplay = createObsReplay(settings, undefined, trimClip);
    }
  } catch (cause) { console.warn(`Повтор OBS: ${cause.message}`); }
}

function commit(next) {
  const temporary = `${statePath}.tmp`;
  writeFileSync(temporary, JSON.stringify(next, null, 2));
  renameSync(temporary, statePath);
  state = next;
}

function commitServer(next) {
  if (next === state) return;
  commit(next);
  serverRevision = Math.max(serverRevision + 1, Date.now());
}

function equalKey(value, key) {
  return typeof value === 'string' && value.length === key.length &&
    Buffer.byteLength(value) === key.length && timingSafeEqual(Buffer.from(value), Buffer.from(key));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 96 * 1024) throw error(413, 'Слишком большой запрос');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch { throw error(400, 'Ожидается объект JSON'); }
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function publicState(organizer = false) {
  const now = Date.now();
  const fresh = now - lastGsi < staleAfter;
  const showGame = game?.phase === 'gameover' ? now - lastFinish.at < resultsStaleAfter : fresh;
  return {
    results: state.results,
    lastInterviewMatchId: state.lastInterviewMatchId ?? null,
    active: state.active,
    game: showGame ? game : null,
    gsi: fresh,
    rounds: state.rounds,
    broadcast: state.broadcast ?? {},
    started: state.started,
    streamUrl: state.streamUrl || event.streamUrl,
    caseForgePromo: (organizer || !publication || now - lastSiteSync < staleAfter) ? state.caseForgePromo ?? null : null,
    service: true,
    publishStatus,
    ...(knifePrompt?.until > now && { knifePrompt }),
    ...(obsReplay?.current() && { replay: obsReplay.current() }),
    ...(obsReplay?.pending() && { replayPending: true }),
    ...(organizer && { obs: obsReplay?.status() ?? null, localGraphics: true }),
  };
}

function updateActiveMatch(next) {
  const clearedResult = lastFinish?.matchId && state.results[lastFinish.matchId] && !next.results[lastFinish.matchId];
  if ((state.started && !next.started) || clearedResult) {
    game = null;
    completedMap = null;
    obsReplay?.stop();
    knifePrompt = null;
    knifeInProgress = false;
    observerHud = createObserverHud(steamAvatar);
  }
  if (state.active === next.active) return;
  const confirmed = next.active == null && state.active && next.results[state.active] && !state.results[state.active];
  if (!confirmed || game?.phase !== 'gameover') {
    game = null;
    obsReplay?.stop();
  }
  knifePrompt = null;
  knifeInProgress = false;
  completedMap = null;
}

async function syncSite(action) {
  const { active, gsi, game: current } = publicState();
  const completed = completedMap;
  const telemetry = { active, gsi, game: current && {
    mapId: current.mapId, ctTeam: current.ctTeam, matchId: current.matchId,
    ct: current.ct, t: current.t, round: current.round, phase: current.phase, clockEnd: current.clockEnd,
  }, completed };
  const response = await fetch(publicationUrl, {
    method: 'POST', headers: { Authorization: `Bearer ${publication.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, telemetry }), signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  const data = await response.json();
  if (!response.ok) throw error(response.status, data.error || 'Сайт недоступен');
  if (!data.state || !Number.isSafeInteger(data.revision)) throw new Error('Некорректный ответ сайта');
  if (data.revision > revision) {
    // Keep the on-air result when syncing with a tournament server predating interviews.
    if (!Object.hasOwn(data.state, 'lastInterviewMatchId')) {
      const justFinished = !data.state.active && state.active && data.state.results?.[state.active] && !state.results?.[state.active];
      const previous = state.lastInterviewMatchId;
      data.state.lastInterviewMatchId = justFinished ? state.active : data.state.results?.[previous] ? previous : null;
    }
    updateActiveMatch(data.state);
    if (JSON.stringify(state) !== JSON.stringify(data.state)) commit(data.state);
    revision = data.revision;
  }
  lastSiteSync = Date.now();
  if (completedMap === completed && (!completed || data.state.broadcast?.[completed.match]?.mapWinners?.[completed.mapId] === completed.winner)) completedMap = null;
  publishStatus = 'Сайт синхронизирован';
}

async function publish() {
  try {
    await syncSite();
  } catch (cause) { publishStatus = `Сайт недоступен (${cause.message})`; }
  setTimeout(publish, 2500).unref();
}

function applyServerAction(body) {
  const mapId = incomingBridge?.active === state.active && Date.now() - incomingBridge.seen < staleAfter
    ? incomingBridge.game?.mapId : null;
  commitServer(updateMatch(event, state, body, mapId));
  if (body.action === 'reset') incomingBridge = null;
}

function receiveGame(payload) {
  if (!equalKey(payload.auth?.token, keys.gsi)) throw error(401, 'Неверный ключ GSI');
  if (payload.provider?.appid !== 730) throw error(400, 'Ожидаются данные CS2');
  const now = Date.now();
  lastGsi = now;
  const map = payload.map;
  const ct = map?.team_ct?.score;
  const t = map?.team_t?.score;
  if (!Number.isSafeInteger(ct) || ct < 0 || !Number.isSafeInteger(t) || t < 0 ||
      typeof map.name !== 'string' || !/^[a-z0-9_/-]{1,128}$/i.test(map.name)) {
    if (game?.phase !== 'gameover') game = null;
    if (!game) obsReplay?.ingest(null);
    return;
  }
  const mapId = map.name.split('/').at(-1).toLowerCase();
  const mapName = mapId.replace(/^(de|cs|ar|dz)_/i, '').replaceAll('_', ' ');
  const isFinal = map.phase === 'gameover' || payload.phase_countdowns?.phase === 'gameover';
  if (lastFinish?.mapId === mapId) {
    if (isFinal && (game?.phase !== 'gameover' || ct + t < lastFinish.rounds)) return;
    if (!isFinal) {
      const restarted = map.phase === 'warmup' || (map.phase === 'live' && ct + t < lastFinish.rounds);
      if (!restarted) return;
      lastFinish = null;
    }
  } else if (lastFinish) {
    if (!isFinal && !['live', 'warmup'].includes(map.phase)) return;
    lastFinish = null;
  }
  const matchId = lastFinish ? lastFinish.matchId : state.active;
  const match = resolveMatches(event, state).find(item => item.id === matchId);
  const options = state.broadcast?.[matchId];
  const hud = observerHud(payload, match, options, mapId, now);
  const phase = isFinal ? 'gameover' : ['warmup', 'intermission'].includes(map.phase) ? map.phase : (hud.phase ?? 'live');
  const round = phase === 'warmup' ? null : Math.max(1,
    ['over', 'gameover'].includes(phase) ? (hud.roundResult?.round ?? ct + t) : ct + t + 1);
  const ctTeam = hud.ctTeam ?? (isFinal && game?.mapId === mapId && game.matchId === matchId ? game.ctTeam : null);
  if (isFinal && matchId === state.active && ct !== t && ctTeam && match?.teams.every(Boolean)) {
    const winner = ct > t ? ctTeam : match.teams.find(team => team.id !== ctTeam).id;
    if (options?.mapWinners?.[mapId] !== winner) {
      if (publication) {
        if (completedMap?.match !== match.id || completedMap.mapId !== mapId || completedMap.winner !== winner) {
          completedMap = { match: match.id, mapId, winner };
        }
      }
      else {
        const mapWinners = { ...options?.mapWinners, [mapId]: winner };
        commit({ ...state, broadcast: { ...state.broadcast, [match.id]: { ...options, mapWinners } } });
      }
    }
  }
  if (isFinal) lastFinish = { mapId, matchId, rounds: ct + t, at: now };
  if (knifeInProgress && ['live', 'over'].includes(game?.phase) && ['warmup', 'freezetime'].includes(phase)) knifeInProgress = false;
  game = {
    map: mapName.charAt(0).toUpperCase() + mapName.slice(1),
    mapId, matchId, ct, t, round,
    ...hud,
    ctTeam,
    phase,
    buying: phase === 'freezetime',
    clockEnd: isFinal ? null : hud.clockEnd,
  };
  const plannedMap = options?.maps?.[options.mapResults?.length ?? 0];
  // Confirmation advances the organizer's map pointer independently of the CS2 session.
  const belongsToSeries = !plannedMap || mapId === plannedMap || options?.mapResults?.some(result => result.mapId === mapId);
  obsReplay?.ingest(matchId && (belongsToSeries || isFinal) && !knifeInProgress ? game : null);
}

async function applyLocalGraphics(body) {
  if (body.action === 'obs-replay') {
    if (!obsReplay || typeof body.enabled !== 'boolean') throw error(400, 'Настройте runtime/obs.json на ПК наблюдателя');
    try { await obsReplay.setEnabled(body.enabled); }
    catch (cause) { throw error(409, cause.message); }
  } else {
    if (!state.active || obsReplay?.current() || (game && (game.phase === 'gameover' || game.ct + game.t > 0))) {
      throw error(409, 'Выведите матч в эфир и покажите ножевой до первого раунда');
    }
    const now = Date.now();
    knifePrompt = { id: randomBytes(8).toString('hex'), match: state.active, until: now + 3500 };
    knifeInProgress = true;
  }
}

const publicFiles = new Map([
  ['/', 'index.html'], ['/obs', 'obs.html'], ['/control', 'control.html'],
  ...['index.html', 'obs.html', 'control.html', 'event.json', 'style.css', 'control.css', 'obs.css', 'hud.css', 'hud-results.css', 'obs-transitions.css', 'art.svg',
    'arena.webp', 'archivo-black.woff2', 'archivo-black-license.txt',
    'cup-arena.webp', 'case-forge-qr.svg', 'case-forge-code-qr.svg',
    'app.mjs', 'model.mjs', 'interview.mjs', 'obs.mjs', 'hud-results.mjs', 'obs-transitions.mjs', 'hud-mvp.mjs', 'hud-mvp.css', 'control.mjs'].map(file => [`/${file}`, file]),
]);
const mime = { html: 'text/html', css: 'text/css', mjs: 'text/javascript', json: 'application/json', svg: 'image/svg+xml',
  woff2: 'font/woff2', txt: 'text/plain; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/api/state') return json(res, 200, isServer ? spectatorView(event, state) : publicState());
    if (!isServer && req.method === 'GET' && path === '/api/observer-info') {
      return json(res, 200, { app: 'DUO CUP', instance: process.env.DUOCUP_INSTANCE ?? null });
    }
    if (!isServer && req.method === 'GET' && path === '/api/hud-media') return json(res, 200, readJson(join(runtime, 'hud-media.json'), {}));
    if (!isServer && req.method === 'POST' && path === '/api/gsi') {
      receiveGame(await readBody(req));
      res.writeHead(204).end();
      return;
    }
    if (isServer && ['GET', 'POST'].includes(req.method) && path === '/api/bridge') {
      if (!equalKey(req.headers.authorization, `Bearer ${keys.publish}`)) throw error(401, 'Неверный ключ наблюдателя');
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (body.action) applyServerAction(body.action);
        if (body.telemetry && body.action?.action !== 'reset') {
          const next = observerUpdate(event, state, body.telemetry);
          commitServer(next.state);
          incomingBridge = next.bridge;
        }
      }
      return json(res, 200, { state, revision: serverRevision });
    }
    if (['GET', 'POST'].includes(req.method) && path === '/api/control') {
      if (!equalKey(req.headers.authorization, `Bearer ${keys.admin}`)) throw error(401, 'Неверный ключ организатора');
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (isServer) applyServerAction(body);
        else if (['obs-replay', 'obs-knife'].includes(body.action)) await applyLocalGraphics(body);
        else if (publication) await syncSite(body);
        else {
          const next = updateMatch(event, state, body, game?.mapId ?? null);
          updateActiveMatch(next);
          if (next !== state) commit(next);
        }
      }
      return json(res, 200, isServer ? organizerView(event, state, incomingBridge) : publicState(true));
    }
    const hudAsset = /^\/hud\/(assets\.json|(radar\/[a-z0-9_]+\.png)|(weapons\/[a-z0-9_]+\.svg))$/.test(path);
    const media = !isServer && /^\/hud-media\/[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp)$/.test(path);
    if (isServer && ['/obs', '/obs.html'].includes(path)) throw error(404, 'Оверлей открывается на ПК наблюдателя');
    const file = req.method === 'GET' && (publicFiles.get(path) || (hudAsset || media ? path.slice(1) : null));
    if (!file) throw error(404, 'Страница не найдена');
    let content;
    try { content = readFileSync(join(media ? runtime : dist, file)); }
    catch (cause) { if (cause.code === 'ENOENT') throw error(404, 'Файл не найден'); throw cause; }
    const type = mime[file.split('.').at(-1)];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': hudAsset ? 'public, max-age=300' : 'no-cache' });
    res.end(content);
  } catch (cause) {
    if (!cause.status) console.error(cause);
    if (!res.writableEnded) json(res, cause.status || 500, cause.status ? { error: cause.message } : { error: 'Ошибка сервера' });
  }
}

const server = createServer(handle);
server.listen(port, host, () => {
  const listeningPort = server.address().port;
  console.log(`Сайт          http://${host}:${listeningPort}/`);
  console.log(`Организатор   http://${host}:${listeningPort}/control`);
  console.log(`Ключ          ${secretPath}`);
  if (!isServer) console.log(`CS2           ${join(runtime, 'gamestate_integration_duocup.cfg')}`);
});
if (publication) publish();
