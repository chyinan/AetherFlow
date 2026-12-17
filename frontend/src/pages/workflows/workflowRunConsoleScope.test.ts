// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { axiosInstance } from '@/api/client/apiClient'
import RunConsole from '@/components/workflow/RunConsole.vue'
import { i18n } from '@/i18n'
import { useDifyStore } from '@/stores/difyStore'
import { useFileStore } from '@/stores/fileStore'
import { useModelStore } from '@/stores/modelStore'
import { useProjectStore } from '@/stores/projectStore'
import { useRunStore } from '@/stores/runStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import WorkflowPage from './WorkflowPage.vue'

vi.mock('@/services/realtime/realtimeClient', () => ({ realtimeClient: { subscribeRun: vi.fn(() => vi.fn()) } }))
const oldAdapter = axiosInstance.defaults.adapter
const occurredAt = '2026-11-20T10:00:00Z'
const warning = '[data-testid="run-console-saved-logs-unavailable"]'
const historyLink = '[data-testid="run-console-log-history"]'
const retry = '[data-testid="run-console-retry-runs"]'
const setupResources: { wrapper?: ReturnType<typeof mount> } = {}
let failList: Set<number>
let failLogs: Set<number>
let emptyList: Set<number>
let pending: Map<number, Promise<void>>
let pendingArchive: Map<number, Promise<void>>
let calls: Array<{ url: string; method: string; definitionId?: number; workflowId?: string }>
let runStatus: string
let rejectStart: boolean
let failStartList: boolean
let resultVariant: 'old' | 'new' | null

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { resolve, promise }
}

function unavailable(config: InternalAxiosRequestConfig) {
  return new AxiosError('受控请求暂时失败', 'ERR_BAD_RESPONSE', config, undefined, {
    config, data: { code: 503, message: '受控请求暂时失败' }, status: 503, statusText: 'Service Unavailable', headers: {},
  })
}

function run(definitionId: number) {
  const custom = definitionId === 102 ? resultVariant : null
  const nodes = custom === null ? [] : [{
    nodeId: 'start', status: 'SUCCESS', durationMs: custom === 'old' ? 21 : 46,
    attributes: { result: custom === 'old' ? '上次的运行结果' : '新确认的运行结果' },
  }]
  return {
    id: definitionId + (custom === 'new' ? 802 : 800), definitionId, workflowId: String(definitionId), workflowName: `工作流 ${definitionId}`,
    status: definitionId === 101 ? 'FAILED' : runStatus, nodes, startedAt: occurredAt,
  }
}

beforeEach(() => {
  localStorage.clear()
  i18n.global.locale.value = 'zh-CN'
  runStatus = 'SUCCESS'
  failList = new Set()
  failLogs = new Set()
  emptyList = new Set()
  pending = new Map()
  pendingArchive = new Map()
  calls = []
  rejectStart = false
  failStartList = false
  resultVariant = null
  // 保留实际请求 mapper、Axios 重试、Pinia、Router 和页面，只控制普通读取响应。
  axiosInstance.defaults.adapter = async config => {
    const url = config.url ?? ''
    const method = config.method ?? ''
    const definitionId = config.params?.definitionId
    const workflowId = config.params?.workflowId
    calls.push({ url, method, definitionId, workflowId })
    if (rejectStart && method === 'post' && url === '/workflows/definitions/102/instances') {
      throw new AxiosError('运行未启动', 'ERR_BAD_REQUEST', config, undefined, {
        config, data: { code: 422, message: '运行未启动' }, status: 422, statusText: 'Unprocessable Content', headers: {},
      })
    }
    if (method !== 'get' && !(rejectStart && method === 'put' && url === '/workflows/definitions/102')) {
      throw new Error(`不应发送写请求：${method} ${url}`)
    }
    let data: unknown
    const definition = /^\/workflows\/definitions\/(101|102|103)$/.exec(url)
    const logs = /^\/workflow-instances\/(901|902|903|904)\/logs$/.exec(url)
    if (definition) data = {
      id: Number(definition[1]), name: `工作流 ${definition[1]}`, version: method === 'put' ? 2 : 1,
      definitionJson: JSON.stringify({ nodes: [
        { nodeId: 'start', nodeType: 'START', config: { nextNodes: ['end'] } },
        { nodeId: 'end', nodeType: 'END', config: {} },
      ] }),
    }
    else if (url === '/workflow-instances') {
      if (workflowId === '102' && failStartList) throw unavailable(config)
      if (pending.has(definitionId)) await pending.get(definitionId)
      if (failList.has(definitionId)) throw unavailable(config)
      const items = !definitionId || emptyList.has(definitionId) ? [] : [run(definitionId)]
      data = { items, total: items.length }
    } else if (logs) {
      const id = Number(logs[1])
      if (pendingArchive.has(id)) await pendingArchive.get(id)
      if (failLogs.has(id)) throw unavailable(config)
      data = [{ id: `saved-${id}`, message: `运行 ${id} 的专属归档日志`, level: 'info', occurredAt }]
    } else if (/^\/workflow\/runtime\/(observability|events)\/(901|902|903|904)$/.test(url)) data = url.includes('/events/') ? [] : {}
    else if (url === '/workflows/node-catalog') data = []
    else throw new Error(`未预期的读取 ${url}`)
    return { config, data: { code: 0, success: true, data }, status: 200, statusText: 'OK', headers: {} }
  }
})
afterEach(() => {
  setupResources.wrapper?.unmount()
  setupResources.wrapper = undefined
  useRunStore().stopRunRealtime()
  axiosInstance.defaults.adapter = oldAdapter
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function requestsFor(definitionId: number) {
  return calls.filter(call => call.url === '/workflow-instances' && call.definitionId === definitionId)
}

async function setup(path = '/workflows/101', openConsole = true) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const workflow = useWorkflowStore()
  const runs = useRunStore()
  vi.spyOn(workflow, 'loadNodeTemplates').mockResolvedValue(true)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  vi.spyOn(useFileStore(), 'loadFiles').mockResolvedValue(undefined)
  vi.spyOn(useProjectStore(), 'loadProjects').mockResolvedValue(undefined)
  const blank = { template: '<div />' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/workflows/:id', component: WorkflowPage }, { path: '/runs/:id', name: 'run-detail', component: blank }, { path: '/projects', component: blank }],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(RouterView, {
    attachTo: document.body,
    global: { plugins: [pinia, router, i18n], stubs: { WorkflowCanvas: true, AICopilotPanel: true } },
  })
  setupResources.wrapper = wrapper
  const openLogs = async () => {
    await vi.waitFor(() => expect(wrapper.find('[data-testid="workflow-editor"]').exists()).toBe(true))
    await wrapper.get(`button[aria-label="${i18n.global.t('workflow.openLogs')}"]`).trigger('click')
  }
  if (openConsole) await openLogs()
  return { wrapper, router, runs, workflow, openLogs, panel: () => wrapper.getComponent(RunConsole) }
}

describe('编辑器控制台只显示当前工作流的运行', () => {
  it('同一路由切换期间不把上一工作流的日志和状态当成现在的结果，随后显示真实目标', async () => {
    const { router, runs, workflow, panel } = await setup()
    await vi.waitFor(() => expect(panel().text()).toContain('运行 901 的专属归档日志'))
    const list = deferred()
    pending.set(102, list.promise)
    await router.push('/workflows/102')
    await vi.waitFor(() => expect(workflow.workflowId).toBe('102'))
    await flushPromises()

    expect(runs.currentRun?.id).toBe('run-901')
    expect.soft(panel().text()).not.toContain('run-901')
    expect.soft(panel().text()).not.toContain('运行 901 的专属归档日志')
    expect.soft(panel().text()).toContain('正在查找当前工作流的运行')
    expect.soft(panel().text()).not.toContain('暂无运行日志')
    list.resolve()
    await vi.waitFor(() => expect(panel().text()).toContain('运行 902 的专属归档日志'))
    expect(panel().text()).not.toContain('run-901')
    expect(requestsFor(102)).toHaveLength(1)
  })

  it('目标列表持续 503 时不显示旧运行的归档重试链接；原地重试只读取目标工作流', async () => {
    failLogs.add(901)
    const { router, runs, workflow, panel } = await setup()
    await vi.waitFor(() => expect(panel().find(warning).exists()).toBe(true), { timeout: 2000 })
    expect(panel().get(historyLink).attributes('href')).toBe('/runs/run-901')
    failList.add(102)
    await router.push('/workflows/102')
    await vi.waitFor(() => expect(runs.error).toContain('受控请求暂时失败'))
    await vi.waitFor(() => expect(requestsFor(102)).toHaveLength(3))
    await flushPromises()

    expect(runs.currentRun?.id).toBe('run-901')
    expect.soft(panel().text()).not.toContain('run-901')
    expect.soft(panel().find(historyLink).exists()).toBe(false)
    expect.soft(panel().text()).toContain('暂时无法读取当前工作流的运行记录')
    expect.soft(panel().text()).not.toContain('暂无运行日志')
    const revision = workflow.editRevision
    failList.delete(102)
    const button = panel().get<HTMLButtonElement>(retry)
    button.element.focus()
    await button.trigger('click')
    await vi.waitFor(() => expect(panel().text()).toContain('运行 902 的专属归档日志'))
    expect(requestsFor(102)).toHaveLength(4)
    expect(panel().find(historyLink).exists()).toBe(false)
    expect(router.currentRoute.value.path).toBe('/workflows/102')
    expect(workflow.editRevision).toBe(revision)
    expect(calls.filter(call => call.url === '/workflows/definitions/102')).toHaveLength(1)
    expect(calls.every(call => call.method === 'get')).toBe(true)
    expect(document.activeElement).toBe(panel().get('[tabindex="-1"]').element)
  })

  it('手动重试等待中不重复查询，读失败后保持按钮焦点，再读到空列表才恢复空状态', async () => {
    failList.add(102)
    const { panel } = await setup('/workflows/102')
    const button = panel().get<HTMLButtonElement>(retry)
    const next = deferred()
    pending.set(102, next.promise)
    button.element.focus()
    button.element.click()
    button.element.click()
    await flushPromises()
    expect(requestsFor(102)).toHaveLength(4)
    expect(panel().get(retry).attributes('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(button.element)
    expect(panel().text()).not.toContain(i18n.global.t('runs.noLogs'))
    next.resolve()
    await vi.waitFor(() => expect(panel().get(retry).attributes('aria-disabled')).toBeUndefined())
    expect(requestsFor(102)).toHaveLength(6)
    expect(document.activeElement).toBe(button.element)

    failList.delete(102)
    emptyList.add(102)
    await button.trigger('click')
    await vi.waitFor(() => expect(panel().text()).toContain(i18n.global.t('runs.noLogs')))
    expect(requestsFor(102)).toHaveLength(7)
    expect(panel().find(retry).exists()).toBe(false)
    expect(document.activeElement).toBe(panel().get('[tabindex="-1"]').element)
  })

  it('在手动重试中换到第三个工作流，迟到的目标读取不能重新选旧运行', async () => {
    failList.add(102)
    const { panel, router, runs } = await setup('/workflows/102')
    const next = deferred()
    pending.set(102, next.promise)
    failList.delete(102)
    await panel().get(retry).trigger('click')
    await flushPromises()
    await router.push('/workflows/103')
    await vi.waitFor(() => expect(panel().text()).toContain('运行 903 的专属归档日志'))

    next.resolve()
    await flushPromises()
    expect(runs.currentRun?.id).toBe('run-903')
    expect(panel().text()).not.toContain('run-902')
    expect(panel().find(retry).exists()).toBe(false)
    expect(calls.filter(call => call.url.includes('/902/'))).toHaveLength(0)
  })

  it.each([200, 503])('启动前查询返回 %s 但启动被拒绝时，不把未知状态误显示为没有运行', async prefetchStatus => {
    const { router, runs, wrapper, panel } = await setup()
    const list = deferred()
    pending.set(102, list.promise)
    failList.add(102)
    await router.push('/workflows/102')
    await vi.waitFor(() => expect(requestsFor(102)).toHaveLength(1))

    rejectStart = true
    failStartList = prefetchStatus === 503
    const start = wrapper.findAll('header button').find(button => button.text() === i18n.global.t('workflow.run'))
    expect(start).toBeDefined()
    await start!.trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('运行未启动'))
    expect(calls.filter(call => call.url === '/workflow-instances' && call.workflowId === '102')).toHaveLength(prefetchStatus === 503 ? 3 : 1)
    expect(calls.filter(call => call.method === 'post')).toHaveLength(1)

    list.resolve()
    await vi.waitFor(() => expect(requestsFor(102)).toHaveLength(3))
    await flushPromises()
    expect(runs.currentRun?.id).toBe('run-901')
    expect.soft(panel().text()).not.toContain('run-901')
    expect.soft(panel().text()).not.toContain(i18n.global.t('runs.noLogs'))
    expect(panel().find(retry).exists()).toBe(true)
    failList.delete(102)
    await panel().get(retry).trigger('click')
    await vi.waitFor(() => expect(panel().text()).toContain('运行 902 的专属归档日志'))
  })

  it('真正没有运行时仍显示原空状态，不加失败提示或发起额外查询', async () => {
    emptyList.add(102)
    const { router, runs, panel } = await setup()
    await router.push('/workflows/102')
    await vi.waitFor(() => expect(runs.currentRun).toBeNull())
    expect(panel().text()).toContain(i18n.global.t('workflow.noRunSelected'))
    expect(panel().text()).toContain(i18n.global.t('runs.noLogs'))
    expect(panel().find(retry).exists()).toBe(false)
    expect(requestsFor(102)).toHaveLength(1)
  })
})


it('重开同一画布查询失败时保留缓存并明确重试，读到终态后解除启动阻塞', async () => {
  runStatus = 'RUNNING'
  const { wrapper, router, runs, workflow, panel } = await setup('/workflows/102')
  await vi.waitFor(() => expect(panel().text()).toContain('运行 902 的专属归档日志'))
  await router.push('/projects')
  await flushPromises()
  runStatus = 'SUCCESS'
  failList.add(102)
  await router.push('/workflows/102')
  await vi.waitFor(() => expect(runs.workflowRunLookup?.loading).toBe(false))
  await wrapper.get(`button[aria-label="${i18n.global.t('workflow.openLogs')}"]`).trigger('click')

  expect(panel().text()).toContain('run-902')
  expect(panel().text()).toContain('运行 902 的专属归档日志')
  expect(panel().text()).toContain('上次读取的结果')
  expect(runs.currentRun?.backendStatus).toBe('RUNNING')
  const button = panel().get<HTMLButtonElement>(retry)
  const resumed = deferred()
  pending.set(102, resumed.promise)
  failList.delete(102)
  button.element.focus()
  const revision = workflow.editRevision
  const readsBeforeRetry = requestsFor(102).length
  await button.trigger('click')
  await button.trigger('click')
  await flushPromises()
  expect(requestsFor(102)).toHaveLength(readsBeforeRetry + 1)
  expect(panel().get(retry).attributes('aria-disabled')).toBe('true')
  expect(panel().text()).toContain('run-902')
  expect(panel().text()).toContain('运行 902 的专属归档日志')
  resumed.resolve()
  await vi.waitFor(() => expect(runs.currentRun?.backendStatus).toBe('SUCCESS'))
  await flushPromises()
  expect(panel().find(retry).exists()).toBe(false)
  expect(panel().text()).not.toContain('上次读取的结果')
  const start = wrapper.findAll('header button').find(button => button.text() === i18n.global.t('workflow.run'))
  expect(start).toBeDefined()
  expect(start!.attributes('disabled')).toBeUndefined()
  expect(workflow.editRevision).toBe(revision)
  expect(router.currentRoute.value.path).toBe('/workflows/102')
  expect(calls.every(call => call.method === 'get')).toBe(true)
  expect(document.activeElement).toBe(panel().get('[tabindex="-1"]').element)
})

it('缓存运行重试中切换工作流，迟到结果不更新新画布的运行', async () => {
  runStatus = 'RUNNING'
  const { wrapper, router, runs, panel } = await setup('/workflows/102')
  await router.push('/projects')
  await flushPromises()
  failList.add(102)
  await router.push('/workflows/102')
  await vi.waitFor(() => expect(runs.workflowRunLookup?.loading).toBe(false))
  await wrapper.get(`button[aria-label="${i18n.global.t('workflow.openLogs')}"]`).trigger('click')
  const response = deferred()
  pending.set(102, response.promise)
  failList.delete(102)
  await panel().get(retry).trigger('click')
  await flushPromises()
  await router.push('/workflows/103')
  await vi.waitFor(() => expect(panel().text()).toContain('run-903'))
  response.resolve()
  await flushPromises()
  expect(runs.currentRun?.id).toBe('run-903')
  expect(panel().text()).not.toContain('run-902')
  expect(panel().find(retry).exists()).toBe(false)
})

it.each([
  ['zh-CN', '正在读取最近运行，暂时显示上次取得的结果。', '无法确认最近运行。下方的节点状态、耗时和结果可能已过期。'],
  ['en-US', 'Checking for the latest run. Showing the last loaded result for now.', 'Could not confirm the latest run. The node status, duration and result below may be out of date.'],
  ['ja-JP', '最新の実行を確認中です。前回取得した結果を表示しています。', '最新の実行を確認できませんでした。下記のノード状態、所要時間、結果は古い可能性があります。'],
] as const)('%s：重开同一工作流的检查器不会把未确认的缓存当成最新结果，显式重试后更新', async (locale, loadingMessage, failureMessage) => {
  i18n.global.locale.value = locale
  resultVariant = 'old'
  const { wrapper, router, runs, workflow, panel } = await setup('/workflows/102')
  await router.push('/projects')
  await flushPromises()
  expect(runs.currentRun?.id).toBe('run-902')
  failList.add(102)
  resultVariant = 'new'
  await router.push('/workflows/102')
  await vi.waitFor(() => expect(runs.workflowRunLookup?.loading).toBe(false))

  const inspector = () => wrapper.get('[data-node-inspector="start"]')
  const notice = '[data-testid="inspector-run-lookup"]'
  expect(inspector().text()).toContain('上次的运行结果')
  expect(inspector().text()).toContain('21ms')
  expect.soft(inspector().text()).toContain(failureMessage)
  expect.soft(inspector().find(notice).exists()).toBe(true)
  const lastRun = inspector().findAll('button').find(button => button.text() === i18n.global.t('workflow.inspector.lastRun'))!
  await lastRun.trigger('click')
  expect.soft(inspector().text()).toContain(failureMessage)
  expect(inspector().text()).toContain('上次的运行结果')

  // 打开既有运行控制台本身不请求；在控制台显式重试才重新读取同一工作流。
  const checksBefore = requestsFor(102).length
  const recovery = inspector().find('[data-testid="inspector-open-run-lookup"]')
  expect.soft(recovery.exists()).toBe(true)
  if (recovery.exists()) await recovery.trigger('click')
  else await inspector().get(`button[aria-label="${i18n.global.t('workflow.openLogs')}"]`).trigger('click')
  expect(requestsFor(102)).toHaveLength(checksBefore)
  const resumed = deferred()
  pending.set(102, resumed.promise)
  failList.delete(102)
  const revision = workflow.editRevision
  try {
    await panel().get(retry).trigger('click')
    await flushPromises()
    expect(requestsFor(102)).toHaveLength(checksBefore + 1)
    expect.soft(inspector().text()).toContain(loadingMessage)
    expect(inspector().text()).toContain('上次的运行结果')
  } finally { resumed.resolve() }
  await vi.waitFor(() => expect(runs.currentRun?.id).toBe('run-904'))
  expect(inspector().text()).toContain('新确认的运行结果')
  expect(inspector().text()).toContain('46ms')
  expect(inspector().text()).not.toContain('上次的运行结果')
  expect(inspector().find(notice).exists()).toBe(false)
  expect(calls.every(call => call.method === 'get')).toBe(true)
  expect(workflow.editRevision).toBe(revision)
  expect(router.currentRoute.value.path).toBe('/workflows/102')
})

describe('首次打开画布时独立读取归档日志', () => {
  const archiveCalls = (instanceId: number) => calls.filter(call => call.url === `/workflow-instances/${instanceId}/logs`)

  it('归档日志未返回时可编辑、看运行状态；迟到日志不改用户选择', async () => {
    const archive = deferred()
    pendingArchive.set(902, archive.promise)
    try {
      const { wrapper, runs, workflow, openLogs, panel } = await setup('/workflows/102', false)
      await vi.waitFor(() => expect(archiveCalls(902)).toHaveLength(1))
      await flushPromises()
      expect(workflow.loading).toBe(false)
      expect(wrapper.find('[data-testid="workflow-editor"]').exists()).toBe(true)
      expect(runs.currentRun?.backendStatus).toBe('SUCCESS')
      expect(useUiStore().selectedNodeId).toBe('start')

      await openLogs()
      expect(panel().text()).toContain('run-902')
      expect(panel().text()).toContain(i18n.global.t('runs.loading'))
      expect(panel().text()).not.toContain('运行 902 的专属归档日志')
      useUiStore().setSelectedNode('end')

      archive.resolve()
      await vi.waitFor(() => expect(panel().text()).toContain('运行 902 的专属归档日志'))
      expect(useUiStore().selectedNodeId).toBe('end')
      expect(workflow.dirty).toBe(false)
      expect(calls.filter(call => call.url === '/workflows/definitions/102')).toHaveLength(1)
      expect(calls.every(call => call.method === 'get')).toBe(true)
    } finally {
      archive.resolve()
    }
  })

  it('已有运行时禁止重复启动；切换后不接收迟到的旧归档', async () => {
    runStatus = 'RUNNING'
    const archive = deferred()
    pendingArchive.set(902, archive.promise)
    try {
      const { wrapper, router, runs, workflow, openLogs, panel } = await setup('/workflows/102', false)
      await vi.waitFor(() => expect(archiveCalls(902)).toHaveLength(1))
      await flushPromises()
      expect(wrapper.find('[data-testid="workflow-editor"]').exists()).toBe(true)
      const runButton = wrapper.get<HTMLButtonElement>(`header button[title="${i18n.global.t('status.running')}"]`)
      expect(runButton.element.disabled).toBe(true)
      runButton.element.click()

      runStatus = 'SUCCESS'
      await router.push('/workflows/103')
      await openLogs()
      await vi.waitFor(() => expect(panel().text()).toContain('运行 903 的专属归档日志'))
      archive.resolve()
      await flushPromises()

      expect(workflow.workflowId).toBe('103')
      expect(runs.currentRun?.id).toBe('run-903')
      expect(panel().text()).not.toContain('运行 902 的专属归档日志')
      expect(calls.every(call => call.method === 'get')).toBe(true)
    } finally {
      archive.resolve()
    }
  })

  it('归档读取失败不隐藏画布；只有明确点击运行才尝试派发', async () => {
    const archive = deferred()
    pendingArchive.set(902, archive.promise)
    failLogs.add(902)
    try {
      const { wrapper, openLogs, panel } = await setup('/workflows/102', false)
      await vi.waitFor(() => expect(archiveCalls(902)).toHaveLength(1))
      await flushPromises()
      expect(wrapper.find('[data-testid="workflow-editor"]').exists()).toBe(true)
      expect(calls.every(call => call.method === 'get')).toBe(true)
      await openLogs()

      rejectStart = true
      const start = wrapper.findAll('header button').find(button => button.text() === i18n.global.t('workflow.run'))
      expect(start).toBeDefined()
      await start!.trigger('click')
      await vi.waitFor(() => expect(wrapper.text()).toContain('运行未启动'))
      expect(calls.filter(call => call.method === 'post')).toHaveLength(1)
      expect(archiveCalls(902)).toHaveLength(1)

      archive.resolve()
      await vi.waitFor(() => expect(panel().find(warning).exists()).toBe(true), { timeout: 2000 })
      expect(archiveCalls(902)).toHaveLength(3)
      expect(panel().get(historyLink).attributes('href')).toBe('/runs/run-902')
      expect(wrapper.find('[data-testid="workflow-editor"]').exists()).toBe(true)
    } finally {
      archive.resolve()
    }
  })
})
