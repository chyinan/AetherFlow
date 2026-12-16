// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getNodeCatalog } from '@/api/modules/node'
import { mapWorkflowToDefinitionDTO } from '@/api/mappers/workflowMapper'
import { i18n } from '@/i18n'
import { difyApi } from '@/services/api/difyApi'
import { nodeTemplates } from '@/services/mock/workflowMock'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import type { KnowledgeDataset } from '@/types/dify'
import NodeInspector from './NodeInspector.vue'

vi.mock('@/api/modules/node', () => ({ getNodeCatalog: vi.fn() }))
const push = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const existing: KnowledgeDataset = {
  id: '31', name: '项目资料', description: '项目上下文', status: 'ready',
  documentCount: 2, processingDocumentCount: 0, chunkCount: 12,
  failedChunkCount: 0, hitRate: 0, embeddingModel: '', retrievalMode: 'hybrid',
  owner: 'fixture', updatedAt: '', tags: [],
}
let wrapper: VueWrapper
beforeEach(() => {
  vi.mocked(getNodeCatalog).mockResolvedValue([])
  push.mockClear()
})
afterEach(() => {
  wrapper?.unmount()
  vi.restoreAllMocks()
})

function mountRetrieval(cached: KnowledgeDataset[] = []) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const workflow = useWorkflowStore()
  workflow.resetToEmptyWorkflow()
  const node = workflow.addNodeFromTemplate(nodeTemplates.find((item) => item.kind === 'knowledge-retrieval')!, { x: 0, y: 0 })!
  workflow.updateNodeConfigValues(node.id, { queryText: '项目里程碑', datasetId: '31' })
  useUiStore().setSelectedNode(node.id)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  useDifyStore().datasets = cached
  wrapper = mount(NodeInspector, { attachTo: document.body, global: { plugins: [pinia, i18n] } })
  const savedConfig = () => mapWorkflowToDefinitionDTO({
    id: workflow.workflowId, name: workflow.workflowName, nodes: workflow.nodes, edges: workflow.edges,
  }).nodes[0]!.config
  return { savedConfig }
}
const emptyAction = () => wrapper.findAll('button').find((item) => item.text() === i18n.global.t('workflow.inspector.clickAddKnowledge'))
const statusRole = () => {
  const status = wrapper.find('[data-knowledge-dataset-status]')
  return status.exists() ? status.attributes('role') : undefined
}
const button = (key: string) => wrapper.findAll('button').find((item) => item.text() === i18n.global.t(key))!

it('目录加载失败不冒充空列表，切回配置后可在原处重试且保留节点设置', async () => {
  const first = deferred<KnowledgeDataset[]>()
  const second = deferred<KnowledgeDataset[]>()
  const list = vi.spyOn(difyApi, 'listKnowledgeDatasets').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const { savedConfig } = mountRetrieval()
  await flushPromises()
  expect.soft(emptyAction()).toBeUndefined()
  expect.soft(statusRole()).toBe('status')
  await button('workflow.inspector.lastRun').trigger('click')
  first.reject({ status: 503, message: 'temporary outage' })
  await flushPromises()
  await button('workflow.inspector.settings').trigger('click')
  expect.soft(emptyAction()).toBeUndefined()
  expect(statusRole()).toBe('alert')
  expect(savedConfig()?.datasetId).toBe('31')
  const retry = wrapper.get<HTMLButtonElement>('[data-action="retry-knowledge-datasets"]')
  retry.element.focus()
  retry.element.click()
  retry.element.click()
  await flushPromises()
  expect(list).toHaveBeenCalledTimes(2)
  expect(retry.attributes('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(retry.element)
  second.resolve([existing, { ...existing, id: '32', name: '复盘资料' }])
  await flushPromises()
  const select = wrapper.get<HTMLSelectElement>('select[data-knowledge-datasets]')
  expect(select.element.value).toBe('31')
  expect(wrapper.find('[data-knowledge-dataset-status]').exists()).toBe(false)
  expect(document.activeElement).toBe(wrapper.get('[data-knowledge-dataset-picker]').element)
  expect(push).not.toHaveBeenCalled()
  expect(savedConfig()?.queryText).toBe('项目里程碑')
  await select.setValue('32')
  expect(savedConfig()?.datasetId).toBe('32')
})

it('已有可用目录时，临时失败保留选择，重试后不抢走已移动的焦点', async () => {
  const retryResult = deferred<KnowledgeDataset[]>()
  const list = vi.spyOn(difyApi, 'listKnowledgeDatasets').mockRejectedValueOnce({ status: 503 }).mockReturnValueOnce(retryResult.promise)
  const { savedConfig } = mountRetrieval([existing])
  await flushPromises()
  expect(statusRole()).toBe('alert')
  expect(wrapper.get<HTMLSelectElement>('select[data-knowledge-datasets]').element.value).toBe('31')
  const retry = wrapper.get<HTMLButtonElement>('[data-action="retry-knowledge-datasets"]')
  retry.element.focus()
  retry.element.click()
  const query = wrapper.get<HTMLInputElement>('[data-config-field="queryText"]')
  query.element.focus()
  retryResult.resolve([existing])
  await flushPromises()
  expect(list).toHaveBeenCalledTimes(2)
  expect(document.activeElement).toBe(query.element)
  expect(savedConfig()?.datasetId).toBe('31')
})

it('目录确认没有可用知识库后保留原有的导入入口', async () => {
  const list = vi.spyOn(difyApi, 'listKnowledgeDatasets').mockResolvedValue([])
  const { savedConfig } = mountRetrieval()
  await flushPromises()
  expect(list).toHaveBeenCalledOnce()
  expect(wrapper.find('[data-knowledge-dataset-status]').exists()).toBe(false)
  await emptyAction()!.trigger('click')
  expect(push).toHaveBeenCalledExactlyOnceWith({ name: 'knowledge' })
  expect(savedConfig()?.datasetId).toBe('31')
})
