/**
 * T4 M0 contract parity, v2 semantics (contract-alignment-v2 §5).
 *
 * @revc/contracts is the single semantic source of truth; the server validates
 * through the REAL production entry apps/monitor-server/src/contracts-api.ts
 * (T1-R3, delivered 2026-11-16; the old contracts-impl.ts mirror is deleted).
 * Every AGREEMENT case must therefore show BOTH layers producing the shared
 * verdict against the delivered source. A shared failure means the frozen
 * contract itself changed; a live failure means a NEW divergence appeared in
 * the production entry — report it, do not weaken the expectation.
 *
 * Run from the repository root:
 *   node --import tsx --test "tests/m0/*.test.ts"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AGREEMENT_CASES } from './support/corpus.ts';
import { probeSharedManifest, probeSharedActivation, probeSharedReport } from './support/layers.ts';
import { probeLiveManifest, probeLiveActivation, probeLiveReport } from './support/layers.ts';

function probeShared(layer: 'manifest' | 'activation' | 'report', input: unknown) {
  return layer === 'manifest'
    ? probeSharedManifest(input)
    : layer === 'activation'
      ? probeSharedActivation(input)
      : probeSharedReport(input);
}

function probeLive(layer: 'manifest' | 'activation' | 'report', input: unknown) {
  return layer === 'manifest'
    ? probeLiveManifest(input)
    : layer === 'activation'
      ? probeLiveActivation(input)
      : probeLiveReport(input);
}

test('contract parity: both layers produce the shared verdict for every agreement case', () => {
  for (const tc of AGREEMENT_CASES) {
    const expected = tc.shared === 'accept'; // CORRECT verdict per the frozen shared contract
    const shared = probeShared(tc.layer, tc.input());
    assert.equal(
      shared.ok,
      expected,
      `[${tc.id}] shared @revc/contracts verdict ${shared.ok ? 'accept' : `reject(${shared.code})`} but corpus expects ${tc.shared}; the frozen contract itself changed — re-audit before touching this ledger`,
    );
    const live = probeLive(tc.layer, tc.input());
    assert.equal(
      live.ok,
      expected,
      `[${tc.id}] production entry (contracts-api.ts) verdict ${live.ok ? 'accept' : `reject(${live.code})`} but shared verdict is ${tc.shared} — NEW divergence appeared, report it; do not weaken the expectation`,
    );
  }
});
