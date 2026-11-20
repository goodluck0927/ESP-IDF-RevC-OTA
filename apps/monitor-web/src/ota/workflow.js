const ACTIVATION_SUCCESS = new Set(['activated', 'already_active'])
const DEVICE_REPORT_STATES = new Set([
  'pending',
  'downloading',
  'pending_verify',
  'applied',
  'failed',
  'rolled_back',
])

function timestampOf(report) {
  const keys = ['observed_at_ms', 'reported_at_ms', 'created_at_ms', 'timestamp_ms', 'observed_at', 'reported_at']
  for (const key of keys) {
    const value = report?.[key]
    const timestamp = typeof value === 'number' ? value : Date.parse(value)
    if (Number.isFinite(timestamp)) return timestamp
  }
  return null
}

export function classifyActivationResult(result, expectedReleaseId) {
  if (!result || typeof result !== 'object') return 'unknown'
  if (expectedReleaseId && result.release_id && result.release_id !== expectedReleaseId) return 'conflict'
  return ACTIVATION_SUCCESS.has(result.status) ? 'activated' : 'unknown'
}

export function classifyActivationError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const status = Number(error?.status || 0)
  if (code === 'ACTIVATION_ID_CONFLICT' || code === 'ACTIVATION_VERSION_CONFLICT') return 'conflict'
  if (status === 409) return 'conflict'
  return 'unknown'
}

export function classifyActiveLookup(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const status = Number(error?.status || 0)
  return code === 'ACTIVE_NOT_FOUND' || status === 404 ? 'first' : 'unknown'
}

export function selectLatestDeviceReport(payload) {
  const reports = Array.isArray(payload?.reports) ? payload.reports : []
  if (payload?.latest && typeof payload.latest === 'object') return payload.latest
  if (reports.length === 0) return null
  const timestamped = reports.map((report, index) => ({ report, index, timestamp: timestampOf(report) }))
  if (timestamped.every(item => item.timestamp === null)) return undefined
  return timestamped
    .filter(item => item.timestamp !== null)
    .sort((left, right) => right.timestamp - left.timestamp || right.index - left.index)[0]?.report || null
}

export function classifyDeviceReport(report) {
  const status = typeof report?.status === 'string' ? report.status : ''
  return DEVICE_REPORT_STATES.has(status) ? status : 'unobservable'
}

export function validateStoredRelease(result, expectedReleaseId) {
  return Boolean(
    result
    && typeof result === 'object'
    && result.release_id === expectedReleaseId
    && (result.stored === true || result.stored === undefined),
  )
}
