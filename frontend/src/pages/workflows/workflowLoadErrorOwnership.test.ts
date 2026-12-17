// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { i18n } from '@/i18n'
import { useFileStore } from '@/stores/fileStore'
import { useProjectStore } from '@/stores/projectStore'
import { useRunStore } from '@/stores/runStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import type { ProjectSummary } from '@/types/project'
import { nodeTemplates } from '@/services/mock/workflowMock'

import WorkflowPage from './WorkflowPage.vue'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }))
vi.mock('@/api/client/apiClient', () => ({
  apiClient: http,
  setUnauthorizedSessionRefresher: vi.fn(),
  setUnauthorizedHandler: vi.fn(),
}))
vi.mock('@/services/realtime/realtimeClient', () => ({ realtimeClient: { subscribeRun: vi.fn(() => vi.fn()) } }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function project(id: string, workflowIds: string[] = []): ProjectSummary {
  return {
    id, name: `项目${id}`, description: '', owner: 'tester', environment: 'dev', health: 'idle',
    scenario: 'media', slaTarget: '', queueDepth: 0, knowledgeCount: 0, lastRunStatus: 'success',
    workflowCount: workflowIds.length, activeRunCount: 0, fileCount: 0, updatedAt: '',
    workflows: workflowIds.map((workflowId) => ({
      id: workflowId, name: `工作流${workflowId}`, status: 'draft', updatedAt: '',
    })),
  }
}

function definition(id: string, projectId?: number) {
  return {
    id: Number(id), name: `工作流${id}`, ...(projectId !== undefined ? { projectId } : {}), version: 1,
    definitionJson: JSON.stringify({ nodes: [], edges: [] }),
  }
}

function defaultResponse(url: string) {
  if (url === '/projects') return Promise.resolve({ records: [project('11', ['101']), project('22', ['202'])], total: 2 })
  if (url === '/workflows/definitions') return Promise.resolve([])
  const workflowMatch = /\/workflows\/definitions\/(\d+)$/.exec(url)
  if (workflowMatch) return Promise.resolve(definition(workflowMatch[1]!, workflowMatch[1] === '202' ? 22 : 11))
  return Promise.reject(new Error(`Unexpected GET ${url}`))
}

let wrapper: ReturnType<typeof mount> | undefined
let router: ReturnType<typeof createRouter> | undefined

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  http.get.mockImplementation((url: string) => defaultResponse(url))
  http.post.mockReset()
  http.put.mockReset()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  router = undefined
  vi.restoreAllMocks()
})

async function setup(
  initialPath = '/workflows/101?projectId=11',
  initialProjects = [project('11', ['101']), project('22', ['202'])],
  pendingResources: { catalog?: Promise<boolean>; history?: Promise<void>; runSelection?: Promise<null> } = {},
) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const workflowStore = useWorkflowStore()
  vi.spyOn(workflowStore, 'loadNodeTemplates').mockImplementation(() => pendingResources.catalog ?? Promise.resolve(true))
  const projectStore = useProjectStore()
  projectStore.projects = initialProjects
  projectStore.currentProjectId = initialPath.includes('projectId=22') ? '22' : initialPath.includes('projectId=11') ? '11' : ''
  const runStore = useRunStore()
  vi.spyOn(runStore, 'loadRuns').mockImplementation(() => pendingResources.history ?? Promise.resolve())
  vi.spyOn(runStore, 'selectRunForWorkflow').mockImplementation(() => pendingResources.runSelection ?? Promise.resolve(null))
  vi.spyOn(runStore, 'subscribeCurrentRun').mockImplementation(() => undefined)
  vi.spyOn(runStore, 'clearCurrentRun').mockImplementation(() => undefined)
  vi.spyOn(useFileStore(), 'loadFiles').mockResolvedValue(undefined)

  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/workflows/:id', component: WorkflowPage },
      { path: '/projects', component: { template: '<p data-testid="projects-route">项目</p>' } },
      { path: '/other', component: { template: '<p>其他页面</p>' } },
    ],
  })
  await router.push(initialPath)
  await router.isReady()
  wrapper = mount(RouterView, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      stubs: { teleport: true, WorkflowCanvas: true, NodeInspector: true, RunConsole: true, AICopilotPanel: true },
    },
  })
  await flushPromises()
  return { workflowStore, projectStore, runStore, router }
}

function workflowGetCount() {
  return http.get.mock.calls.filter(([url]) => /^\/workflows\/definitions\/\d+$/.test(url)).length
}

function failFirstDefinitionThen(retryRequest: ReturnType<typeof deferred<unknown>>) {
  let attempts = 0
  http.get.mockImplementation((url: string) => {
    if (url !== '/workflows/definitions/101') return defaultResponse(url)
    attempts += 1
    return attempts === 1 ? Promise.reject(new Error('首次定义读取失败')) : retryRequest.promise
  })
}

describe('定义读取失败后，在重试过程中保留退出入口和键盘焦点', () => {
  it('连续激活仅重读一次，等待和再次失败都保留同一按钮及焦点', async () => {
    const retryRequest = deferred<unknown>()
    failFirstDefinitionThen(retryRequest)
    const { workflowStore } = await setup()
    const button = wrapper!.get<HTMLButtonElement>('[data-testid="retry-workflow-load"]').element
    button.focus()
    button.click()
    button.click()
    await flushPromises()

    expect(workflowGetCount()).toBe(2)
    expect(wrapper!.get('[data-testid="retry-workflow-load"]').element).toBe(button)
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(button)
    expect(wrapper!.find('a[href="/projects"]').exists()).toBe(true)
    expect(wrapper!.text()).not.toContain('首次定义读取失败')
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)

    retryRequest.reject(new Error('第二次定义读取失败'))
    await flushPromises()
    expect(workflowStore.loadingError).toContain('第二次定义读取失败')
    expect(wrapper!.get('[data-testid="retry-workflow-load"]').element).toBe(button)
    expect(button.getAttribute('aria-disabled')).not.toBe('true')
    expect(document.activeElement).toBe(button)
    expect(http.post).not.toHaveBeenCalled()
    expect(http.put).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'] as const)('用户可在等待时返回项目，迟到 %s 回执不带回工作流页', async (result) => {
    const retryRequest = deferred<unknown>()
    failFirstDefinitionThen(retryRequest)
    const { router: testRouter, runStore } = await setup()
    await wrapper!.get('[data-testid="retry-workflow-load"]').trigger('click')
    const link = wrapper!.get<HTMLAnchorElement>('a[href="/projects"]')
    link.element.focus()
    await link.trigger('click')
    await flushPromises()

    expect(testRouter.currentRoute.value.path).toBe('/projects')
    if (result === 'success') retryRequest.resolve(definition('101', 11))
    else retryRequest.reject(new Error('已离开后收到失败'))
    await flushPromises()
    expect(wrapper!.find('[data-testid="projects-route"]').exists()).toBe(true)
    expect(wrapper!.text()).not.toContain('已离开后收到失败')
    expect(runStore.subscribeCurrentRun).not.toHaveBeenCalled()
  })

  it.each([false, true])('成功后只在原按钮仍持有焦点时交给标题（等待辅助资源：%s）', async (withAuxiliary) => {
    const retryRequest = deferred<unknown>()
    const catalog = deferred<boolean>()
    failFirstDefinitionThen(retryRequest)
    const { runStore } = await setup(undefined, undefined, withAuxiliary ? { catalog: catalog.promise } : {})
    const button = wrapper!.get<HTMLButtonElement>('[data-testid="retry-workflow-load"]').element
    button.focus()
    button.click()
    retryRequest.resolve(definition('101', 11))
    await flushPromises()
    if (withAuxiliary) {
      expect(wrapper!.get('[data-testid="retry-workflow-load"]').element).toBe(button)
      expect(document.activeElement).toBe(button)
      expect(wrapper!.find('a[href="/projects"]').exists()).toBe(true)
      expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
      catalog.resolve(true)
      await flushPromises()
    }
    const heading = wrapper!.get('h1').element
    expect(heading.textContent).toBe('工作流101')
    expect(document.activeElement).toBe(heading)
    expect(runStore.subscribeCurrentRun).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('重试读到定义后，不额外等待定向运行读取才显示编辑器（等待辅助资源：%s）', async (withAuxiliary) => {
    const retryRequest = deferred<unknown>()
    const catalog = deferred<boolean>()
    const runSelection = deferred<null>()
    failFirstDefinitionThen(retryRequest)
    const { runStore } = await setup(undefined, undefined, {
      ...(withAuxiliary ? { catalog: catalog.promise } : {}),
      runSelection: runSelection.promise,
    })
    const button = wrapper!.get<HTMLButtonElement>('[data-testid="retry-workflow-load"]').element
    button.focus()
    button.click()
    retryRequest.resolve(definition('101', 11))
    await flushPromises()
    expect(runStore.selectRunForWorkflow).toHaveBeenCalledExactlyOnceWith('101', 101, { onSelectionReady: expect.any(Function) })
    expect(runStore.subscribeCurrentRun).not.toHaveBeenCalled()
    if (withAuxiliary) {
      expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
      catalog.resolve(true)
      await flushPromises()
    }
    const heading = wrapper!.get('h1').element
    expect(heading.textContent).toBe('工作流101')
    runSelection.resolve(null)
    await flushPromises()
    expect(wrapper!.get('h1').element).toBe(heading)
    expect(runStore.subscribeCurrentRun).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('B 已读后不等 A 的定义回执（辅助资源还在等待：%s）', async (withAuxiliary) => {
    const openingA = deferred<unknown>()
    const openingB = deferred<unknown>()
    const catalog = deferred<boolean>()
    http.get.mockImplementation((url: string) => {
      if (url === '/workflows/definitions/101') return openingA.promise
      if (url === '/workflows/definitions/202') return openingB.promise
      return defaultResponse(url)
    })
    const { router: testRouter, runStore, workflowStore } = await setup(undefined, undefined,
      withAuxiliary ? { catalog: catalog.promise } : {})
    await testRouter.push('/workflows/202?projectId=22')
    await flushPromises()
    openingB.resolve(definition('202', 22))
    await flushPromises()
    if (withAuxiliary) {
      expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
      catalog.resolve(true)
      await flushPromises()
    }
    expect(workflowStore.workflowId).toBe('202')
    expect(wrapper!.get('h1').text()).toBe('工作流202')
    openingA.reject(new Error('已离开的 A 读取失败'))
    await flushPromises()
    expect(wrapper!.get('h1').text()).toBe('工作流202')
    expect(wrapper!.text()).not.toContain('已离开的 A 读取失败')
    expect(runStore.selectRunForWorkflow).toHaveBeenCalledExactlyOnceWith('202', 202, { onSelectionReady: expect.any(Function) })
    expect(runStore.subscribeCurrentRun).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'] as const)('离开编辑器后迟到的 %s 定义不能替换最后成功打开的工作流', async (result) => {
    const openingA = deferred<unknown>()
    http.get.mockImplementation((url: string) => url === '/workflows/definitions/101'
      ? openingA.promise
      : defaultResponse(url))
    const { router: testRouter, workflowStore } = await setup('/workflows/202?projectId=22')
    expect(workflowStore.workflowId).toBe('202')

    await testRouter.push('/workflows/101?projectId=11')
    await flushPromises()
    expect(workflowStore.loading).toBe(true)
    await testRouter.push('/projects')
    await flushPromises()
    if (result === 'success') openingA.resolve(definition('101', 11))
    else openingA.reject(new Error('已关闭编辑器后的读取失败'))
    await flushPromises()
    expect(workflowStore.workflowId).toBe('202')
    expect(workflowStore.workflowName).toBe('工作流202')
    expect(workflowStore.loadingError).toBeNull()
    expect(workflowStore.loading).toBe(false)
    expect(wrapper!.find('[data-testid="projects-route"]').exists()).toBe(true)
  })

  it('用户移到外部或已经切换工作流后不抢回焦点', async () => {
    const retryRequest = deferred<unknown>()
    failFirstDefinitionThen(retryRequest)
    const { router: testRouter, runStore } = await setup()
    const external = document.createElement('button')
    document.body.append(external)
    try {
      const retry = wrapper!.get<HTMLButtonElement>('[data-testid="retry-workflow-load"]').element
      retry.focus()
      retry.click()
      external.focus()
      await testRouter.push('/workflows/202?projectId=22')
      await flushPromises()
      retryRequest.resolve(definition('101', 11))
      await flushPromises()
      expect(wrapper!.get('h1').text()).toBe('工作流202')
      expect(document.activeElement).toBe(external)
      expect(runStore.subscribeCurrentRun).not.toHaveBeenCalled()
    } finally {
      external.remove()
    }
  })
})

describe('工作流打开错误与项目目录错误分别归属', () => {
  it('项目目录失败时保留成功加载的画布，并显示独立项目重试', async () => {
    const projectRequest = deferred<unknown>()
    http.get.mockImplementation((url: string) => url === '/projects' ? projectRequest.promise : defaultResponse(url))
    const { workflowStore, projectStore } = await setup()

    expect(workflowStore.workflowName).toBe('工作流101')
    expect(workflowStore.loadingError).toBeFalsy()
    projectRequest.reject(new Error('项目列表暂不可用'))
    await flushPromises()

    expect(workflowStore.workflowId).toBe('101')
    expect(workflowStore.projectId).toBe(11)
    expect(workflowStore.nodes).toEqual([])
    expect(projectStore.currentProjectId).toBe('11')
    expect(workflowStore.loadingError).toBeFalsy()
    expect(projectStore.loadError).toContain('项目列表暂不可用')
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(true)
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(true)
  })

  it('无查询参数的深链接在项目目录仍未载入或失败时保留工作流响应中的项目 ID', async () => {
    const projectRequest = deferred<unknown>()
    http.get.mockImplementation((url: string) => url === '/projects' ? projectRequest.promise : defaultResponse(url))
    const { workflowStore, projectStore } = await setup('/workflows/101', [])

    expect(workflowStore.workflowId).toBe('101')
    expect(workflowStore.projectId).toBe(11)
    expect(projectStore.currentProjectId).toBe('11')
    projectRequest.reject(new Error('项目列表暂不可用'))
    await flushPromises()

    expect(workflowStore.loadingError).toBeFalsy()
    expect(projectStore.currentProjectId).toBe('11')
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(true)
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(true)
  })

  it('详情没有项目 ID 时，目录失败后重试会按现有工作流关联恢复选择', async () => {
    const firstProjectRequest = deferred<unknown>()
    const retryProjectRequest = deferred<unknown>()
    let projectReadCount = 0
    http.get.mockImplementation((url: string) => {
      if (url === '/projects') {
        projectReadCount += 1
        return projectReadCount === 1 ? firstProjectRequest.promise : retryProjectRequest.promise
      }
      if (url === '/workflows/definitions/101') return Promise.resolve(definition('101'))
      return defaultResponse(url)
    })
    const { workflowStore, projectStore } = await setup('/workflows/101', [])

    expect(workflowStore.projectId).toBeNull()
    expect(projectStore.currentProjectId).toBe('')
    firstProjectRequest.reject(new Error('项目目录连接失败'))
    await flushPromises()
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(true)

    await wrapper!.get('[data-testid="retry-project-list"]').trigger('click')
    expect(projectReadCount).toBe(2)
    retryProjectRequest.resolve({ records: [project('22'), project('11', ['101'])], total: 2 })
    await flushPromises()

    expect(workflowStore.loadingError).toBeFalsy()
    expect(workflowStore.workflowId).toBe('101')
    expect(projectStore.currentProjectId).toBe('11')
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(false)
  })

  it('项目重试只重读项目列表，保留画布、未保存编辑和工作流请求次数', async () => {
    const firstProjectRequest = deferred<unknown>()
    const secondProjectRequest = deferred<unknown>()
    let projectReadCount = 0
    http.get.mockImplementation((url: string) => {
      if (url === '/projects') {
        projectReadCount += 1
        return projectReadCount === 1 ? firstProjectRequest.promise : secondProjectRequest.promise
      }
      return defaultResponse(url)
    })
    const { workflowStore, projectStore } = await setup()
    firstProjectRequest.reject(new Error('项目目录连接失败'))
    await flushPromises()

    const startTemplate = nodeTemplates.find((template) => template.kind === 'start')!
    expect(workflowStore.addNodeFromTemplate(startTemplate, { x: 30, y: 40 })).toBeTruthy()
    const beforeRetry = JSON.stringify({
      workflowId: workflowStore.workflowId,
      name: workflowStore.workflowName,
      projectId: workflowStore.projectId,
      nodes: workflowStore.nodes,
      edges: workflowStore.edges,
      dirty: workflowStore.dirty,
      editRevision: workflowStore.editRevision,
      historyPast: workflowStore.historyPast,
      historyFuture: workflowStore.historyFuture,
    })
    const getCountBeforeRetry = workflowGetCount()
    const retry = wrapper!.get('[data-testid="retry-project-list"]')
    await retry.trigger('click')
    expect(projectReadCount).toBe(2)
    expect(retry.attributes('disabled')).toBeDefined()
    await retry.trigger('click')
    expect(projectReadCount).toBe(2)

    secondProjectRequest.resolve({ records: [project('11', ['101']), project('22', ['202'])], total: 2 })
    await flushPromises()

    expect(workflowGetCount()).toBe(getCountBeforeRetry)
    expect(workflowStore.loadingError).toBeFalsy()
    expect(projectStore.loadError).toBeNull()
    expect(projectStore.currentProjectId).toBe('11')
    expect(JSON.stringify({
      workflowId: workflowStore.workflowId,
      name: workflowStore.workflowName,
      projectId: workflowStore.projectId,
      nodes: workflowStore.nodes,
      edges: workflowStore.edges,
      dirty: workflowStore.dirty,
      editRevision: workflowStore.editRevision,
      historyPast: workflowStore.historyPast,
      historyFuture: workflowStore.historyFuture,
    })).toBe(beforeRetry)
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(false)
  })

  it('工作流 GET 失败仍显示工作流错误并由原按钮仅重试工作流', async () => {
    let workflowReadCount = 0
    let projectReadCount = 0
    http.get.mockImplementation((url: string) => {
      if (url === '/projects') {
        projectReadCount += 1
        return defaultResponse(url)
      }
      if (url === '/workflows/definitions/101') {
        workflowReadCount += 1
        return workflowReadCount === 1 ? Promise.reject(new Error('工作流 GET 暂不可用')) : defaultResponse(url)
      }
      return defaultResponse(url)
    })
    const { workflowStore } = await setup()

    expect(workflowStore.loadingError).toContain('工作流 GET 暂不可用')
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(false)
    await wrapper!.get('[data-testid="retry-workflow-load"]').trigger('click')
    await flushPromises()

    expect(workflowReadCount).toBe(2)
    expect(projectReadCount).toBe(1)
    expect(workflowStore.loadingError).toBeNull()
    expect(workflowStore.workflowName).toBe('工作流101')
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(true)
  })

  it.each(['catalog', 'history'] as const)('首次打开失败时不等待 %s，重试仍只读取当前工作流', async (resource) => {
    const catalog = deferred<boolean>()
    const history = deferred<void>()
    const retryRequest = deferred<unknown>()
    let workflowReadCount = 0
    http.get.mockImplementation((url: string) => {
      if (url !== '/workflows/definitions/101') return defaultResponse(url)
      workflowReadCount += 1
      return workflowReadCount === 1
        ? Promise.reject(new Error('当前定义读取失败'))
        : retryRequest.promise
    })
    const { workflowStore, projectStore, runStore } = await setup(undefined, undefined, resource === 'catalog'
      ? { catalog: catalog.promise }
      : { history: history.promise })

    expect(workflowStore.loadingError).toContain('当前定义读取失败')
    expect(wrapper!.text()).toContain('当前定义读取失败')
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
    await wrapper!.get('[data-testid="retry-workflow-load"]').trigger('click')
    expect(workflowReadCount).toBe(2)
    expect(projectStore.loadRequestId).toBe(1)
    expect(workflowStore.loadNodeTemplates).toHaveBeenCalledTimes(1)
    expect(runStore.loadRuns).toHaveBeenCalledTimes(1)
    expect(workflowStore.loading).toBe(true)
    expect(wrapper!.text()).not.toContain('当前定义读取失败')
    expect(wrapper!.get('[data-testid="retry-workflow-load"]').attributes('aria-disabled')).toBe('true')
    expect(wrapper!.find('a[href="/projects"]').exists()).toBe(true)

    retryRequest.resolve(definition('101', 11))
    await flushPromises()
    // 成功时仍按原流程等待首次打开所需的辅助数据。
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
    catalog.resolve(true)
    history.resolve(undefined)
    await flushPromises()
    expect(wrapper!.get('[data-testid="workflow-editor"]').text()).toContain('工作流101')
    expect(runStore.selectRunForWorkflow).toHaveBeenCalledTimes(1)
    expect(runStore.subscribeCurrentRun).toHaveBeenCalledTimes(1)
  })

  it('辅助读取仍在等待时，重新加载再次失败显示当前错误并允许返回项目', async () => {
    const history = deferred<void>()
    let workflowReadCount = 0
    http.get.mockImplementation((url: string) => {
      if (url !== '/workflows/definitions/101') return defaultResponse(url)
      workflowReadCount += 1
      return Promise.reject(new Error(workflowReadCount === 1 ? '首次读取失败' : '重新读取失败'))
    })
    const { router: testRouter, runStore } = await setup(undefined, undefined, { history: history.promise })

    await wrapper!.get('[data-testid="retry-workflow-load"]').trigger('click')
    await flushPromises()
    expect(wrapper!.text()).toContain('重新读取失败')
    expect(wrapper!.text()).not.toContain('首次读取失败')
    expect(runStore.selectRunForWorkflow).not.toHaveBeenCalled()
    await wrapper!.get('a[href="/projects"]').trigger('click')
    await flushPromises()
    expect(testRouter.currentRoute.value.path).toBe('/projects')
    expect(wrapper!.find('[data-testid="projects-route"]').exists()).toBe(true)

    history.resolve(undefined)
    await flushPromises()
    expect(wrapper!.find('[data-testid="projects-route"]').exists()).toBe(true)
    expect(runStore.subscribeCurrentRun).not.toHaveBeenCalled()
  })

  it('定义仍在读取时不显示错误，首次成功仍等待原有加载流程', async () => {
    const catalog = deferred<boolean>()
    const definitionRequest = deferred<unknown>()
    http.get.mockImplementation((url: string) => url === '/workflows/definitions/101'
      ? definitionRequest.promise
      : defaultResponse(url))
    const { workflowStore } = await setup(undefined, undefined, { catalog: catalog.promise })

    expect(workflowStore.loading).toBe(true)
    expect(wrapper!.find('[data-testid="retry-workflow-load"]').exists()).toBe(false)
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
    definitionRequest.resolve(definition('101', 11))
    await flushPromises()
    expect(workflowStore.loading).toBe(false)
    expect(wrapper!.find('[data-testid="retry-workflow-load"]').exists()).toBe(false)
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(false)
    catalog.resolve(true)
    await flushPromises()
    expect(wrapper!.get('[data-testid="workflow-editor"]').text()).toContain('工作流101')
  })

  it('切换工作流后项目目录迟到失败不会覆盖当前工作流或其项目归属', async () => {
    const projectRequest = deferred<unknown>()
    http.get.mockImplementation((url: string) => url === '/projects' ? projectRequest.promise : defaultResponse(url))
    const { workflowStore, projectStore, router: testRouter } = await setup()
    await testRouter.push('/workflows/202?projectId=22')
    await flushPromises()
    projectRequest.reject(new Error('旧项目目录请求失败'))
    await flushPromises()

    expect(workflowStore.workflowId).toBe('202')
    expect(workflowStore.loadingError).toBeFalsy()
    expect(projectStore.currentProjectId).toBe('22')
    expect(workflowStore.projectId).toBe(22)
    expect(wrapper!.find('[data-testid="workflow-editor"]').exists()).toBe(true)
  })

  it('离开后重新打开的当前页不接收旧项目读取，旧失败也不覆盖新列表结果', async () => {
    const oldProjectRequest = deferred<unknown>()
    const currentProjectRequest = deferred<unknown>()
    let projectReadCount = 0
    http.get.mockImplementation((url: string) => {
      if (url === '/projects') {
        projectReadCount += 1
        return projectReadCount === 1 ? oldProjectRequest.promise : currentProjectRequest.promise
      }
      return defaultResponse(url)
    })
    const { workflowStore, projectStore, router: testRouter } = await setup()

    await testRouter.push('/other')
    await flushPromises()
    await testRouter.push('/workflows/202?projectId=22')
    await flushPromises()
    currentProjectRequest.resolve({ records: [project('11', ['101']), project('22', ['202'])], total: 2 })
    await flushPromises()
    oldProjectRequest.reject(new Error('旧页面项目列表失败'))
    await flushPromises()

    expect(workflowStore.workflowId).toBe('202')
    expect(workflowStore.loadingError).toBeFalsy()
    expect(workflowStore.projectId).toBe(22)
    expect(projectStore.currentProjectId).toBe('22')
    expect(projectStore.loadError).toBeNull()
    expect(wrapper!.find('[data-testid="project-list-load-error"]').exists()).toBe(false)
  })

  it('卸载后迟到的项目目录失败不创建工作流错误', async () => {
    const projectRequest = deferred<unknown>()
    http.get.mockImplementation((url: string) => url === '/projects' ? projectRequest.promise : defaultResponse(url))
    const { workflowStore, router: testRouter } = await setup()
    await testRouter.push('/other')
    await flushPromises()
    projectRequest.reject(new Error('卸载后的项目目录失败'))
    await flushPromises()

    expect(workflowStore.loadingError).toBeFalsy()
    expect(wrapper!.text()).toContain('其他页面')
  })

  it('项目目录加载失败时，保存无归属的现有工作流不会使用上次选中的项目', async () => {
    const projectRequest = deferred<unknown>()
    http.get.mockImplementation((url: string) => {
      if (url === '/projects') return projectRequest.promise
      if (url === '/workflows/definitions/303') return Promise.resolve(definition('303'))
      return defaultResponse(url)
    })
    const { workflowStore, projectStore } = await setup('/workflows/303', [project('11', ['101'])])

    // 模拟用户从项目 11 的工作流页直接打开另一个、没有 projectId 的工作流。
    projectStore.currentProjectId = '11'
    projectRequest.reject(new Error('项目目录暂不可用'))
    await flushPromises()

    expect(workflowStore.workflowId).toBe('303')
    expect(workflowStore.projectId).toBeNull()
    expect(projectStore.currentProjectId).toBe('11')

    workflowStore.dirty = true
    await flushPromises()
    const save = vi.spyOn(workflowStore, 'saveCurrentWorkflow').mockResolvedValue({ workflowId: '303' } as never)
    const saveButton = wrapper!.findAll('button').find((button) =>
      button.text().trim() === i18n.global.t('workflow.saveWorkflow'),
    )
    expect(saveButton).toBeDefined()
    await saveButton!.trigger('click')
    await flushPromises()

    expect(save).toHaveBeenCalledWith({ projectId: undefined })
  })

  it('项目列表成功时仍会把已归属工作流保存到匹配项目', async () => {
    http.get.mockImplementation((url: string) => {
      if (url === '/projects') return Promise.resolve({ records: [project('11', ['303'])], total: 1 })
      if (url === '/workflows/definitions/303') return Promise.resolve(definition('303'))
      return defaultResponse(url)
    })
    const { workflowStore, projectStore } = await setup('/workflows/303', [project('11', ['303'])])

    expect(workflowStore.workflowId).toBe('303')
    expect(workflowStore.projectId).toBeNull()
    expect(projectStore.currentProjectId).toBe('11')

    workflowStore.dirty = true
    await flushPromises()
    const save = vi.spyOn(workflowStore, 'saveCurrentWorkflow').mockResolvedValue({ workflowId: '303' } as never)
    const saveButton = wrapper!.findAll('button').find((button) =>
      button.text().trim() === i18n.global.t('workflow.saveWorkflow'),
    )
    expect(saveButton).toBeDefined()
    await saveButton!.trigger('click')
    await flushPromises()

    expect(save).toHaveBeenCalledWith({ projectId: 11 })
  })

  it('新工作流仍可回退到当前选择的项目', async () => {
    const { workflowStore } = await setup('/workflows/new', [project('11', [])])
    workflowStore.dirty = true
    await flushPromises()
    const save = vi.spyOn(workflowStore, 'saveCurrentWorkflow').mockResolvedValue({ workflowId: '303' } as never)
    const saveButton = wrapper!.findAll('button').find((button) =>
      button.text().trim() === i18n.global.t('workflow.saveWorkflow'),
    )
    expect(saveButton).toBeDefined()
    await saveButton!.trigger('click')
    await flushPromises()

    expect(save).toHaveBeenCalledWith({ projectId: 11 })
  })
})
