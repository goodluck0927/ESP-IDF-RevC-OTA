/**
 * T4 fix-regression suite (v2 semantics, contract-alignment-v2 §5).
 *
 * Every case here was a VERIFIED divergence at the initial T4 audit
 * (2026-11-16): the then-live server mirror (contracts-impl.ts, now deleted)
 * disagreed with the frozen shared contracts (@revc/contracts, which mirror
 * docs/项目设计文档.md §16.2–16.4) on the shared verdict.
 *
 * After T1-R3 the server validates through the REAL production entry
 * (apps/monitor-server/src/contracts-api.ts). This suite asserts the
 * production entry now CONVERGES to the shared verdict for every audited
 * divergence case:
 *
 *   - a shared failure means the frozen contract itself changed — re-audit;
 *   - a live failure means the audited defect (T4 audit id is part of the case
 *     id) is still open in the production entry.
 *
 * The historical live verdict stays recorded in tests/m0/support/corpus.ts so
 * the pre-fix behavior is never lost; these tests never assert it.
 *
 * Owned by T4 (task_8a2a41cf9fca). Run from the repository root:
 *   node --import tsx --test "tests/m0/*.test.ts"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DIVERGENCE_CASES } from './support/corpus.ts';
import {
  probeSharedManifest, probeLiveManifest,
  probeSharedActivation, probeLiveActivation,
  probeSharedReport, probeLiveReport,
} from './support/layers.ts';

for (const tc of DIVERGENCE_CASES) {
  test(`fix-regression ${tc.id}: ${tc.label}`, () => {
    const input = tc.input();
    let shared;
    let live;
    if (tc.layer === 'manifest') {
      shared = probeSharedManifest(input);
      live = probeLiveManifest(input);
    } else if (tc.layer === 'activation') {
      shared = probeSharedActivation(input);
      live = probeLiveActivation(input);
    } else {
      shared = probeSharedReport(input);
      live = probeLiveReport(input);
    }
    const expected = tc.shared === 'accept';
    assert.equal(
      shared.ok,
      expected,
      `[${tc.id}] ledger stale: shared @revc/contracts now ${shared.ok ? 'accepts' : `rejects(${shared.code})`}; recorded ${tc.shared}. The frozen contract itself changed — re-audit before touching this ledger.`,
    );
    assert.equal(
      live.ok,
      expected,
      `[${tc.id}] production entry (contracts-api.ts) ${live.ok ? 'accepts' : `rejects(${live.code})`}, but the shared verdict is ${tc.shared} — audited defect still open in the production entry (initial-audit live verdict was ${tc.live}); report, do not weaken the expectation.`,
    );
  });
}
