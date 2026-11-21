import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'

const BASE = Date.now()

const DASHBOARD = {
  now: BASE,
  sensorLink: true,
  sensorsConfigured: true,
  events: [],
  rules: [],
  devices: [
    {
      role: 'relay-1',
      name: '排风扇',
      kind: 'relay',
      state: 'on',
      seen: BASE - 1000,
      connected: true,
      configured: true,
      fresh: true,
      timing: { p95GapMs: 1000, failures: 0, samples: 12 },
    },
  ],
  sensors: [
    {
      id: 'air-1',
      connector: 'esp32',
      address: '10.0.0.5',
      seen: BASE - 1000,
      readings: { temperature: 26.2, humidity: 55 },
      series: {
        temperature: [[BASE - 120000, 25.1], [BASE - 60000, 25.8], [BASE - 30000, 26.2]],
        humidity: [[BASE - 120000, 54], [BASE - 60000, 54.5], [BASE - 30000, 55]],
      },
      timing: { p95GapMs: 15000 },
    },
  ],
}

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
  }
}

async function loadViews() {
  const server = await createServer({
    root: new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    configFile: new URL('../../vite.config.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
  })
  const AnalysisView = (await server.ssrLoadModule('/src/views/AnalysisView.vue')).default
  const ReportView = (await server.ssrLoadModule('/src/views/ReportView.vue')).default
  return { server, AnalysisView, ReportView }
}

async function render(Component, props) {
  const app = createSSRApp(Component, props)
  return renderToString(app)
}

test('分析视图可渲染摘要、异常统计与报表入口', async () => {
  const { server, AnalysisView } = await loadViews()
  try {
    const html = await render(AnalysisView, { dashboard: DASHBOARD, devices: DASHBOARD.devices, now: BASE })
    assert.match(html, /趋势分析/, '应包含趋势分析标题')
    assert.match(html, /智能摘要/, '应包含智能摘要区块')
    assert.match(html, /异常统计/, '应包含异常统计区块')
    assert.match(html, /设备健康度/, '应包含设备健康度区块')
    assert.match(html, /报表中心/, '应提供报表中心入口')
    assert.doesNotMatch(html, /undefined/, '模板不应输出 undefined')
    assert.doesNotMatch(html, /\[object Object\]/, '模板不应输出 [object Object]')
  } finally {
    await server.close()
  }
})

test('报表视图可渲染导出动作与定时报表区块', async () => {
  const { server, ReportView } = await loadViews()
  try {
    const html = await render(ReportView, { dashboard: DASHBOARD, devices: DASHBOARD.devices, now: BASE })
    assert.match(html, /导出 CSV/, '应提供 CSV 导出')
    assert.match(html, /导出 Excel/, '应提供 Excel 导出')
    assert.match(html, /导出 PDF/, '应提供 PDF 导出')
    assert.match(html, /定时报表/, '应包含定时报表区块')
    assert.doesNotMatch(html, /undefined/, '模板不应输出 undefined')
  } finally {
    await server.close()
  }
})
