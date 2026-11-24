import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyActivationError,
  classifyActivationResult,
  classifyActiveLookup,
  classifyDeviceReport,
  scopeDeviceReports,
  selectLatestDeviceReport,
  validateStoredRelease,
} from './workflow.js'

test('activation result has a strict success whitelist and release matching', () => {
  assert.equal(classifyActivationResult({ status: 'activated', release_id: 'rel-a' }, 'rel-a'), 'activated')
  assert.equal(classifyActivationResult({ status: 'already_active', release_id: 'rel-a' }, 'rel-a'), 'activated')
  assert.equal(classifyActivationResult({ status: 'queued', release_id: 'rel-a' }, 'rel-a'), 'unknown')
  assert.equal(classifyActivationResult({ status: 'activated', release_id: 'rel-b' }, 'rel-a'), 'conflict')
})

test('activation and active lookup errors use structured codes and status', () => {
  assert.equal(classifyActivationError({ code: 'ACTIVATION_VERSION_CONFLICT' }), 'conflict')
  assert.equal(classifyActivationError({ status: 409 }), 'conflict')
  assert.equal(classifyActivationError({ message: 'timeout text' }), 'unknown')
  assert.equal(classifyActiveLookup({ code: 'ACTIVE_NOT_FOUND' }), 'first')
  assert.equal(classifyActiveLookup({ status: 503 }), 'unknown')
  assert.equal(classifyActiveLookup({ status: 404, code: 'NOT_FOUND' }), 'unknown')
})

test('latest device report is explicit or timestamp-selected, not array position', () => {
  const reports = [
    { status: 'applied', observed_at_ms: 3000 },
    { status: 'failed', observed_at_ms: 5000 },
    { status: 'downloading', observed_at_ms: 4000 },
  ]
  assert.equal(selectLatestDeviceReport({ reports }).status, 'failed')
  assert.equal(selectLatestDeviceReport({ reports: [], latest: { status: 'applied' } }).status, 'applied')
  assert.equal(selectLatestDeviceReport({ reports: [] }), null)
  assert.equal(selectLatestDeviceReport({ reports: [{ status: 'applied' }] }), undefined)
  assert.equal(selectLatestDeviceReport({ reports: [
    { status: 'pending_verify', timestamp_ms: 9000, received_at_ms: 4500 },
    { status: 'applied', timestamp_ms: 1000, received_at_ms: 5000 },
  ] }).status, 'applied')
  assert.equal(selectLatestDeviceReport({ reports: [
    { status: 'applied', received_at_ms: 6000 },
    { status: 'failed', received_at_ms: 6000 },
  ] }), undefined)
})

test('scoped device acceptance ignores unrelated reports from an older backend', () => {
  const reports = [
    { device_id: 'other-device', status: 'applied', received_at_ms: 1500 },
    { device_id: 'target-device', status: 'failed', received_at_ms: 500 },
  ]
  const payload = { release_id: 'rel-a', reports, latest: reports[0] }
  assert.equal(scopeDeviceReports(payload, 'rel-b', 'target-device'), null)
  const scoped = scopeDeviceReports(payload, 'rel-a', 'target-device')
  assert.deepEqual(scoped.reports, [reports[1]])
  assert.equal(selectLatestDeviceReport(scoped).status, 'failed')
})

test('only a known applied report completes the device stage', () => {
  assert.equal(classifyDeviceReport({ status: 'applied' }), 'applied')
  assert.equal(classifyDeviceReport({ status: 'rolled_back' }), 'rolled_back')
  assert.equal(classifyDeviceReport({ status: 'unexpected' }), 'unobservable')
  assert.equal(classifyDeviceReport(null), 'unobservable')
})

test('publish attestation requires matching release and stored state', () => {
  assert.equal(validateStoredRelease({ release_id: 'rel-a', stored: true }, 'rel-a'), true)
  assert.equal(validateStoredRelease({ release_id: 'rel-b', stored: true }, 'rel-a'), false)
  assert.equal(validateStoredRelease({ release_id: 'rel-a', stored: false }, 'rel-a'), false)
})
