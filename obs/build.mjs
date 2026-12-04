import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const use4k = process.argv.includes('--4k');
const browserSize = { x: 1920, y: 1080 };
const canvas = use4k ? { x: 3840, y: 2160 } : browserSize;
const noBounds = 0;
const scaleInner = 2;
const port = Number(process.env.PORT || 8787);
const filename = use4k ? 'DUO-CUP-4K.json' : 'DUO-CUP.json';
const output = new URL(filename, import.meta.url);
const previousUuids = new Map();
try {
  const previous = JSON.parse(readFileSync(output, 'utf8'));
  for (const { name, uuid } of previous.sources) previousUuids.set(name, uuid);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const browser = (query, refreshOnActivation = false) => ({
  is_local_file: false,
  url: `http://127.0.0.1:${port}/obs${query}`,
  width: browserSize.x,
  height: browserSize.y,
  fps_custom: true,
  fps: 60,
  shutdown: false,
  restart_when_active: refreshOnActivation,
});
const source = (name, id, settings) => ({ name, uuid: previousUuids.get(name) ?? randomUUID(), id, versioned_id: id, settings, enabled: true, muted: false, volume: 1, mixers: 255 });
const capture = source('CS2 · окно наблюдателя', 'window_capture', { window: 'Counter-Strike 2:SDL_app:cs2.exe', priority: 2, method: 2, cursor: false, client_area: true, capture_audio: true });
const overlay = source('DUO CUP · графика матча', 'browser_source', browser(''));
const standby = source('DUO CUP · заставка', 'browser_source', browser('?scene=standby'));
const matchWait = source('DUO CUP · ожидание матча', 'browser_source', browser('?scene=match-wait', true));
const mapChange = source('DUO CUP · смена карты', 'browser_source', browser('?scene=map-change', true));
const replayClip = source('DUO CUP · клип повтора', 'ffmpeg_source', {
  is_local_file: true,
  local_file: '',
  restart_on_activate: true,
  close_when_inactive: true,
  looping: false,
});
const replayOverlay = source('DUO CUP · плашка повтора', 'browser_source', browser('?scene=replay'));
const interview = source('DUO CUP · графика интервью', 'browser_source', browser('?scene=interview', true));
const guestCall = source('Интервью · окно звонка', 'window_capture', {
  window: '', priority: 0, method: 2, cursor: false, client_area: true, capture_audio: false,
});
const guestVoice = source('Интервью · звук звонка', 'wasapi_process_output_capture', { window: '', priority: 0 });
const microphone = source('Комментатор · микрофон', 'wasapi_input_capture', { device_id: 'default' });

function scene(name, sources) {
  const items = sources.map((input, index) => ({
    name: input.name, source_uuid: input.uuid, id: index + 1, visible: input !== guestCall && input !== guestVoice, locked: false,
    pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rot: 0, align: 5, bounds_align: 0,
    bounds_type: input === microphone || input === guestVoice ? noBounds : scaleInner, bounds: canvas,
    // Guest video sits over the browser frame at the same normalized position on both canvases.
    ...(input === guestCall && { pos: { x: canvas.x * 948 / 1920, y: canvas.y * 250 / 1080 },
      bounds: { x: canvas.x * 864 / 1920, y: canvas.y * 486 / 1080 } }),
  }));
  return source(name, 'scene', { id_counter: items.length, custom_size: false, items });
}

const start = scene('01 · Ожидание и перерыв', [standby, microphone]);
const match = scene('02 · Матч CS2', [capture, overlay, microphone]);
const scenes = [
  start,
  match,
  scene('03 · Ожидание матча', [matchWait, microphone]),
  scene('04 · Смена карты', [mapChange, microphone]),
  scene('05 · Повтор', [replayClip, replayOverlay, microphone]),
  scene('06 · Интервью с победителем', [interview, guestCall, guestVoice, microphone]),
];
const collection = {
  name: use4k ? 'DUO CUP · CS2 4K' : 'DUO CUP · CS2', resolution: canvas, current_scene: start.name, current_program_scene: start.name,
  scene_order: scenes.map(({ name }) => ({ name })),
  sources: [capture, overlay, standby, microphone, matchWait, mapChange, replayClip, replayOverlay, interview, guestCall, guestVoice, ...scenes],
  groups: [], transitions: [], quick_transitions: [], transition_duration: 250,
};
writeFileSync(output, `${JSON.stringify(collection, null, 2)}\n`);
