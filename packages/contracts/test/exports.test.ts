import assert from "node:assert/strict";
import { test } from "node:test";
import * as contracts from "../src/index.ts";

test("the required @revc/contracts API surface is exported", () => {
  assert.equal(typeof contracts.parseApplicationManifest, "function");
  assert.equal(typeof contracts.parseActivationRequest, "function");
  assert.equal(typeof contracts.parseOtaReport, "function");
  assert.equal(typeof contracts.compatibilityKey, "function");
  assert.equal(typeof contracts.compareSemVer, "function");
  assert.equal(typeof contracts.parseCompatibilityTarget, "function");
  assert.equal(typeof contracts.ContractError, "function");
});

test("supporting constants expose the frozen M0 scope", () => {
  assert.deepEqual([...contracts.OTA_REPORT_STATUSES], ["downloading", "pending_verify", "applied", "failed", "rolled_back"]);
  assert.deepEqual(Object.keys(contracts.PARTITION_LAYOUTS).sort(), ["legacy-c3-4m-v1", "revc-4m-v1"]);
  assert.deepEqual([...contracts.SUPPORTED_CHIPS], ["esp32c3"]);
  assert.deepEqual([...contracts.SUPPORTED_ARTIFACT_TYPES], ["application"]);
  assert.equal(contracts.PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES, 0);
});

test("ContractError carries a stable code and optional field", () => {
  const withField = new contracts.ContractError("invalid_field", "boom", "version");
  assert.equal(withField.code, "invalid_field");
  assert.equal(withField.field, "version");
  assert.equal(withField.name, "ContractError");
  assert.ok(withField instanceof Error);
  const withoutField = new contracts.ContractError("invalid_json", "bad");
  assert.equal(withoutField.field, undefined);
});

test("parseSemVer is part of the surface and validates", () => {
  assert.equal(typeof contracts.parseSemVer, "function");
  assert.equal(contracts.parseSemVer("1.2.3").minor, 2);
});
