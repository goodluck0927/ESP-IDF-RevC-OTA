import assert from "node:assert/strict";
import { ContractError } from "../src/index.ts";
import type { ContractErrorCode } from "../src/index.ts";

/**
 * Synthetic SHA-256 placeholder used across fixtures. All hashes in this test
 * suite are synthetic test data — they are NOT hashes of genuine ESP-IDF
 * firmware images.
 */
export const VALID_SHA256 = "ab".repeat(32);

/**
 * Assert that `fn` throws a ContractError with the expected code (and field,
 * when given). Returns the error so callers can assert on the message.
 */
export function assertThrowsCode(fn: () => unknown, code: ContractErrorCode, field?: string): ContractError {
  let captured: unknown;
  let returned = false;
  try {
    fn();
    returned = true;
  } catch (err) {
    captured = err;
  }
  assert.ok(!returned, "expected function to throw, but it returned normally");
  assert.ok(captured instanceof ContractError, `expected ContractError, got ${String(captured)}`);
  assert.equal(captured.code, code, `expected code ${code}, got ${String(captured.code)}: ${captured.message}`);
  if (field !== undefined) {
    assert.equal(captured.field, field, `expected field ${field}, got ${String(captured.field)}`);
  }
  return captured;
}
