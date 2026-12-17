// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { AxiosAdapter } from 'axios'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { axiosInstance } from '@/api/client/apiClient'
import { getNodeCatalog } from '@/api/modules/node'
import type { WorkflowDefinitionDTO, WorkflowDefinitionEntity } from '@/api/modules/workflow'
import { mapWorkflowToDefinitionDTO } from '@/api/mappers/workflowMapper'
import { i18n } from '@/i18n'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import NodeInspector from './NodeInspector.vue'

vi.mock('@/api/modules/node', () => ({ getNodeCatalog: vi.fn() }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let wrapper: VueWrapper | undefined
const originalAdapter = axiosInstance.defaults.adapter
beforeEach(() => {
  vi.mocked(getNodeCatalog).mockResolvedValue([])
  localStorage.clear()
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  axiosInstance.defaults.adapter = originalAdapter
  vi.restoreAllMocks()
})

async function setup(config: Record<string, unknown>) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const workflow = useWorkflowStore()
  const ui = useUiStore()
  const nodeId = 'aggregate-1'
  let persisted: WorkflowDefinitionEntity = {
    id: 101, name: '普通项目', version: 1, status: 'ENABLED',
    definitionJson: JSON.stringify({ nodes: [{ nodeId, nodeType: 'VARIABLE_AGGREGATE', config }] }),
  }
  const writes: WorkflowDefinitionDTO[] = []
  let reads = 0
  // 使用实际 store、API 和 Axios 序列化，只有传输回执由内存中的定义替代。
  const adapter: AxiosAdapter = async (request) => {
    expect(request.url).toBe('/workflows/definitions/101')
    if (request.method === 'put') {
      const payload = JSON.parse(request.data) as WorkflowDefinitionDTO
      writes.push(payload)
      persisted = { ...persisted, version: persisted.version! + 1, definitionJson: JSON.stringify(payload) }
    } else {
      expect(request.method).toBe('get')
      reads += 1
    }
    return { data: structuredClone(persisted), status: 200, statusText: 'OK', headers: {}, config: request }
  }
  axiosInstance.defaults.adapter = adapter
  expect(await workflow.loadWorkflow('101')).toBe(true)
  ui.setSelectedNode(nodeId)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  wrapper = mount(NodeInspector, { global: { plugins: [pinia, i18n] } })
  await flushPromises()

  const activeConfig = () => mapWorkflowToDefinitionDTO({ id: workflow.workflowId, name: workflow.workflowName, nodes: workflow.nodes, edges: workflow.edges }).nodes[0]!
  const input = () => wrapper!.get<HTMLInputElement>('input[data-config-field="variables"]')
  async function reopen() {
    const previousReads = reads
    const previousWrites = writes.length
    await workflow.saveCurrentWorkflow({ allowMockFallback: false })
    expect(writes).toHaveLength(previousWrites + 1)
    expect(await workflow.loadWorkflow('101')).toBe(true)
    expect(reads).toBe(previousReads + 1)
    ui.setSelectedNode(nodeId)
    await flushPromises()
    return writes.at(-1)!.nodes[0]!.config
  }
  return { workflow, activeConfig, input, reopen }
}

it.each([
  { variable: 'projectOwner' },
  { variables: [], variable: 'projectOwner' },
])('显示旧工作流实际聚合字段，清空后不再写回隐藏字段：%j', async (legacy) => {
  const { workflow, activeConfig, input, reopen } = await setup({ ...legacy, outputVariable: 'aggregateResult' })
  expect.soft(input().element.value).toBe('projectOwner')
  expect(activeConfig().config?.variables).toEqual(['projectOwner'])
  const originalRevision = workflow.editRevision

  // 即使基线错误地显示空白，实际输入再清空也应替换旧来源。
  await input().setValue('updatedOwner')
  expect(activeConfig().config?.variables).toEqual(['updatedOwner'])
  await input().setValue('')
  expect(input().element.value).toBe('')
  expect.soft(activeConfig().config?.variables).toEqual([])
  expect(activeConfig().config?.outputVariable).toBe('aggregateResult')
  expect(workflow.editRevision).toBe(originalRevision + 2)
  expect(workflow.undo()).toBe(true)
  expect(activeConfig().config?.variables).toEqual(['updatedOwner'])
  expect(workflow.undo()).toBe(true)
  expect(activeConfig().config?.variables).toEqual(['projectOwner'])
  expect(workflow.redo()).toBe(true)
  expect(workflow.redo()).toBe(true)

  const sent = await reopen()
  expect.soft(sent?.variables).toEqual([])
  expect(sent).not.toHaveProperty('variable')
  expect.soft(input().element.value).toBe('')
  expect.soft(activeConfig().config?.variables).toEqual([])
})

it('保持现有列表优先、普通输入的逗号草稿及保存映射', async () => {
  const { activeConfig, input, reopen } = await setup({
    variables: ['title', 'owner'], variable: 'unusedLegacyName', outputVariable: 'aggregateResult',
  })
  expect(input().element.value).toBe('title,owner')
  expect(activeConfig().config?.variables).toEqual(['title', 'owner'])
  await input().setValue('milestone, ')
  expect(input().element.value).toBe('milestone, ')
  expect(activeConfig().config?.variables).toEqual(['milestone'])
  await input().setValue('milestone, note')
  const sent = await reopen()
  expect(sent?.variables).toEqual(['milestone', 'note'])
  expect(input().element.value).toBe('milestone,note')
  expect(activeConfig().config?.variables).toEqual(['milestone', 'note'])
})

it('无聚合字段的已存节点不显示虚假的 left,right 示例', async () => {
  const { activeConfig, input } = await setup({ outputVariable: 'aggregateResult' })
  expect.soft(input().element.value).toBe('')
  expect(activeConfig().config?.variables).toEqual([])
})

it('旧配置未编辑就保存时仍发送原来的有效变量', async () => {
  const { input, reopen } = await setup({ variable: 'projectOwner', outputVariable: 'aggregateResult' })
  const sent = await reopen()
  expect(sent?.variables).toEqual(['projectOwner'])
  expect(sent?.outputVariable).toBe('aggregateResult')
  expect(input().element.value).toBe('projectOwner')
})
