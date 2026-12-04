import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { interviewGuest } from '../dist/interview.mjs';
import { emptyState, nextRound, resolveMatches } from '../dist/model.mjs';
import { updateMatch } from '../tournament-control.mjs';
import setup from '../desktop/commentator-setup.cjs';

const load = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const event = await load('../dist/event.json');
const round = nextRound(event, emptyState);
const [first, second] = round;
const initial = { ...emptyState, started: true, rounds: [round], active: first.id };
const guest = state => interviewGuest(state, resolveMatches(event, state));

test('only announces the on-air winner, even after a manual score for a different pair or a restart', () => {
  assert.equal(guest(initial), null);
  const result = updateMatch(event, initial, { action: 'result', match: first.id, score: [0, 2] });
  assert.equal(result.active, null);
  assert.equal(result.lastInterviewMatchId, first.id);
  const next = updateMatch(event, result, { action: 'result', match: second.id, score: [2, 0] });
  const winner = guest(JSON.parse(JSON.stringify(next)));
  assert.equal(winner.team.id, first.slots[1]);
  assert.match(winner.detail, /2 : 0/);
  const cleared = updateMatch(event, next, { action: 'match-reset', match: first.id, confirm: true });
  assert.equal(guest(cleared), null);
});

test('resolves the side for a finished map and rejects stale data and a tied score', () => {
  const game = { phase: 'gameover', matchId: first.id, ctTeam: first.slots[1], map: 'Mirage', ct: 9, t: 13 };
  assert.equal(guest({ ...initial, game }).team.id, first.slots[0]);
  assert.equal(guest({ ...initial, game: { ...game, ct: 13 } }), null);
  assert.equal(guest({ ...initial, game: { ...game, phase: 'live' } }), null);
  assert.equal(guest({ ...initial, active: second.id, game }), null);
});

for (const file of ['DUO-CUP.json', 'DUO-CUP-4K.json']) {
  test(`upgrades a customized five-scene ${file} once and preserves microphone routing`, async () => {
    const template = await load('../obs/'+file);
    const collection = structuredClone(template);
    const sceneName = '06 · Интервью с победителем';
    const added = new Set([sceneName, 'DUO CUP · графика интервью', 'Интервью · окно звонка', 'Интервью · звук звонка']);
    collection.sources = collection.sources.filter(item => !added.has(item.name));
    collection.scene_order = collection.scene_order.filter(item => !added.has(item.name));
    const mic = collection.sources.find(source => source.id === 'wasapi_input_capture');
    for (const source of collection.sources.filter(item => item.id === 'scene')) {
      for (const item of source.settings.items.filter(item => item.source_uuid === mic.uuid)) {
        item.name = 'Микрофон студии'; item.source_uuid = 'custom-mic';
      }
    }
    Object.assign(mic, { uuid: 'custom-mic', name: 'Микрофон студии', volume: .65 });
    const before = structuredClone(collection);
    assert.ok(setup.addInterviewScene(collection, template));
    assert.deepEqual(collection.sources.slice(0, before.sources.length), before.sources);
    assert.equal(collection.current_program_scene, before.current_program_scene);
    assert.deepEqual(collection.scene_order, [...before.scene_order, { name: sceneName }]);
    const { items } = collection.sources.find(s => s.name === sceneName).settings;
    assert.ok(items.some(i => i.source_uuid === mic.uuid && i.visible && i.name === mic.name));
    const call = items.find(i => i.name === 'Интервью · окно звонка');
    assert.equal(call.bounds.x, template.resolution.x * .45);
    assert.equal(call.visible, false);
    assert.equal(items.find(i => i.name === 'Интервью · звук звонка').visible, false);
    const after = structuredClone(collection);
    assert.equal(setup.addInterviewScene(collection, template), false);
    assert.deepEqual(collection, after);
  });
}
