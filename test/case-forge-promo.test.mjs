import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState } from '../dist/model.mjs';
import { organizerView, spectatorView } from '../observer-bridge.mjs';
import { updateMatch } from '../tournament-control.mjs';

const event = { teams: [] };
const setPromo = (state, promo) => updateMatch(event, state, { action: 'case-forge-promo', promo });

test('sets a promo before the tournament starts and exposes it only to the organizer', () => {
  const legacy = { started: false, rounds: [], results: {}, active: null };
  assert.equal(organizerView(event, legacy, null).caseForgePromo, null);

  const saved = setPromo(legacy, { code: ' test-1 ', reward: ' Тестовый предмет ' });
  assert.equal(saved.started, false);
  assert.deepEqual(organizerView(event, saved, null).caseForgePromo, { code: 'TEST-1', reward: 'Тестовый предмет' });
  assert.equal(Object.hasOwn(spectatorView(event, saved), 'caseForgePromo'), false);

  assert.equal(setPromo(saved, null).caseForgePromo, null);
  assert.equal(updateMatch(event, saved, { action: 'reset', confirm: true }).caseForgePromo, null);
});

test('rejects blank and oversized promo fields while accepting their maximum lengths', () => {
  const valid = { code: 'A'.repeat(20), reward: 'Я'.repeat(64) };
  assert.deepEqual(setPromo(emptyState, valid).caseForgePromo, valid);
  for (const invalid of [{ code: ' ' }, { reward: ' ' }, { code: 'A'.repeat(21) }, { reward: 'Я'.repeat(65) }]) {
    assert.throws(() => setPromo(emptyState, { ...valid, ...invalid }), { status: 400 });
  }
});
