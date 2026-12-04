import assert from 'node:assert/strict';
import test from 'node:test';
import { createObserverHud } from '../hud-data.mjs';

const match = { id: 'G1.1' };
const mapId = 'de_mirage';

const player = (name, team, slot, health = 100, roundKills = 0, kills = 0) => ({
  name, team, observer_slot: slot,
  state: { health, round_kills: roundKills },
  match_stats: { kills },
});

function snapshot(spectarget, allplayers, phase = 'live', score = 0, mapPhase = 'live') {
  return {
    player: { spectarget }, allplayers,
    phase_countdowns: { phase }, map: { phase: mapPhase, team_ct: { score }, team_t: { score: 0 } },
    round: phase === 'live' ? { phase: 'live' } : { phase: 'over', win_team: 'CT' },
  };
}

test('captures the watched victim at the final shot even if CS2 switches cameras', () => {
  const hud = createObserverHud();
  const roster = { ct: player('Attacker', 'CT', 1), t: player('Watched', 'T', 2) };
  hud(snapshot('t', roster), match, null, mapId, 1000);
  const final = { ct: player('Attacker', 'CT', 1, 100, 1, 1), t: player('Watched', 'T', 2, 0) };
  const state = hud(snapshot('ct', final, 'halftime', 1), match, null, mapId, 1130);
  assert.equal(state.frags.length, 1);
  assert.equal(state.frags[0].perspective, 'victim');
  assert.equal(state.frags[0].name, 'Attacker');
  assert.equal(state.frags[0].victim, 'Watched');
});

test('ignores an off-camera frag and an ambiguous death of the observed player', () => {
  const roster = { ct: player('Attacker', 'CT', 1), ct2: player('Ally', 'CT', 2), t: player('Victim', 'T', 3), watched: player('Watched', 'T', 4) };
  const hud = createObserverHud();
  hud(snapshot('watched', roster), match, null, mapId, 1000);
  const first = { ...roster, ct: player('Attacker', 'CT', 1, 100, 1, 1), t: player('Victim', 'T', 3, 0) };
  assert.equal(hud(snapshot('watched', first), match, null, mapId, 1110).frags.length, 0);
  const ambiguous = { ...first, ct: player('Attacker', 'CT', 1, 100, 2, 2), ct2: player('Ally', 'CT', 2, 100, 1, 1), watched: player('Watched', 'T', 4, 0) };
  assert.equal(hud(snapshot('ct', ambiguous), match, null, mapId, 1210).frags.length, 0);
});

test('accepts a cumulative kill at intermission and deduplicates the delayed round counter', () => {
  const hud = createObserverHud();
  const roster = { ct: player('Attacker', 'CT', 1), t: player('Victim', 'T', 2) };
  hud(snapshot('ct', roster), match, null, mapId, 1000);
  const first = { ct: player('Attacker', 'CT', 1, 100, 0, 1), t: player('Victim', 'T', 2, 0) };
  const state = hud(snapshot('ct', first, 'over', 1, 'intermission'), match, null, mapId, 1110);
  assert.equal(state.frags.length, 1);
  assert.equal(state.frags[0].perspective, undefined);
  assert.equal(state.frags[0].victim, 'Victim');
  const updated = { ...first, ct: player('Attacker', 'CT', 1, 100, 1, 1) };
  assert.deepEqual(hud(snapshot('ct', updated, 'over', 1, 'intermission'), match, null, mapId, 1210).frags, state.frags);
});
