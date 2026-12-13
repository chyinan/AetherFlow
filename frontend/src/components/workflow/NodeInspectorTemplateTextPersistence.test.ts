// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkflowDefinitionDTO } from '@/api/modules/workflow'
import { i18n } from '@/i18n'
import { workflowApi } from '@/services/api/workflowApi'
import { nodeTemplates } from '@/services/mock/workflowMock'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import NodeInspector from './NodeInspector.vue'

const transport = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }))
vi.mock('@/api/client/apiClient', () => ({ apiClient: transport, setUnauthorizedSessionRefresher: vi.fn() }))
vi.mock('@/api/modules/node', () => ({ getNodeCatalog: vi.fn(async () => []) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let wrapper: VueWrapper | undefined
const originalLocale = i18n.global.locale.value
let entity: { id: number; name: string; definitionJson: string; status: string; version: number }
const requiredMessage = "node template config field 'template' is required"

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  i18n.global.locale.value = 'zh-CN'
  entity = { id: 77, name: '文本模板保存', definitionJson: '', status: 'DRAFT', version: 1 }
  transport.put.mockImplementation(async (_url: string, payload: WorkflowDefinitionDTO) => {
    // 受控响应忠实表达已有服务端契约，不将空白模板声明为可执行。
    const definition = JSON.parse(JSON.stringify(payload)) as WorkflowDefinitionDTO
    const config = definition.nodes.find(node => node.nodeType === 'TEMPLATE_TRANSFORM')!.config!
    if (config.transformMode !== 'structured' && !String(config.template ?? '').trim()) {
      throw { source: 'workflow', status: 400, message: requiredMessage, retryable: false }
    }
    entity = { ...entity, name: payload.name, definitionJson: JSON.stringify({ nodes: definition.nodes }), version: entity.version + 1 }
    return entity
  })
  transport.get.mockImplementation(async (url: string) => {
    if (url === '/workflows/definitions/77') return entity
    throw new Error(`未声明读取 ${url}`)
  })
})
afterEach(() => {
  wrapper?.unmount(); wrapper = undefined
  document.body.replaceChildren()
  i18n.global.locale.value = originalLocale
  vi.restoreAllMocks()
})

async function setup() {
  const pinia = createPinia(); setActivePinia(pinia)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  const store = useWorkflowStore(); store.resetToEmptyWorkflow()
  const node = store.addNodeFromTemplate(nodeTemplates.find(item => item.kind === 'template-transform')!, { x: 0, y: 0 })!
  store.workflowId = '77'; store.backendDefinitionId = 77; store.backendVersion = 1
  store.workflowName = entity.name
  useUiStore().setSelectedNode(node.id)
  const mountInspector = () => mount(NodeInspector, {
    attachTo: document.body, global: { plugins: [pinia, i18n], stubs: { NodeConnectionSelector: true, WhisperEnvironmentDialog: true } },
  })
  wrapper = mountInspector(); await flushPromises()
  return { store, node, mountInspector }
}

it.each(['\n  Hello {{ name }}\n', '  文本\n第二行  ', 'Hello {{ name }}'])(
  '实际编辑、保存请求与读取重开保留文本 %j', async template => {
    const { store, node, mountInspector } = await setup()
    await wrapper!.get('[data-config-field="template"]').setValue(template)
    expect(store.nodes[0]!.data.config.template).toBe(template)
    await store.saveCurrentWorkflow()
    expect(transport.put).toHaveBeenCalledOnce()
    const wire = JSON.parse(JSON.stringify(transport.put.mock.calls[0]![1])) as WorkflowDefinitionDTO
    expect(wire.nodes.find(item => item.nodeId === node.id)!.config!.template).toBe(template)
    expect(store.dirty).toBe(false)
    const reopened = await workflowApi.getWorkflow('77')
    wrapper!.unmount(); wrapper = undefined
    store.applyWorkflowDefinition(reopened)
    useUiStore().setSelectedNode(node.id)
    wrapper = mountInspector(); await flushPromises()
    expect(wrapper.get<HTMLTextAreaElement>('[data-config-field="template"]').element.value).toBe(template)
    expect(store.nodes.find(item => item.id === node.id)!.data.config.template).toBe(template)
  },
)

it.each(['', ' \t\n '])('清空为 %j 明确提示必填且真实保存入口保留失败和草稿', async template => {
  const { store } = await setup()
  await wrapper!.get('[data-config-field="template"]').setValue(template)
  const field = wrapper!.get('[data-config-field="template"]')
  const error = wrapper!.get('[data-testid="template-required"]')
  expect(field.attributes('aria-invalid')).toBe('true')
  expect(field.attributes('aria-describedby')).toBe(error.attributes('id'))
  expect(error.attributes('role')).toBe('alert')
  await expect(store.saveCurrentWorkflow()).rejects.toMatchObject({ status: 400, message: requiredMessage })
  const wire = JSON.parse(JSON.stringify(transport.put.mock.calls[0]![1])) as WorkflowDefinitionDTO
  expect(wire.nodes[0]!.config!.template).toBe(template)
  expect(store.nodes[0]!.data.config.template).toBe(template)
  expect(store.savingError).toContain(requiredMessage)
  expect(store.dirty).toBe(true)
  expect(store.backendVersion).toBe(1)
  expect(store.saving).toBe(false)
})

it.each(['zh-CN', 'en-US', 'ja-JP'] as const)('%s 的必填提示在恢复输入后清除', async locale => {
  i18n.global.locale.value = locale
  await setup()
  const field = wrapper!.get('[data-config-field="template"]')
  await field.setValue('')
  expect(wrapper!.get('[data-testid="template-required"]').text()).toBe(i18n.global.t('workflow.inspector.templateRequired'))
  expect(wrapper!.get('[data-testid="template-required"]').text()).toContain(({ 'zh-CN': '不能为空', 'en-US': 'non-blank', 'ja-JP': '空白以外' })[locale])
  await field.setValue('恢复文本')
  expect(wrapper!.find('[data-testid="template-required"]').exists()).toBe(false)
  expect(field.attributes('aria-invalid')).toBeUndefined()
})

it('新节点保留现有默认模板且不显示必填错误', async () => {
  const { store } = await setup()
  expect(wrapper!.get<HTMLTextAreaElement>('[data-config-field="template"]').element.value).toBe('{{ arg1 }}')
  expect(wrapper!.find('[data-testid="template-required"]').exists()).toBe(false)
  await store.saveCurrentWorkflow()
  const payload = transport.put.mock.calls[0]![1] as WorkflowDefinitionDTO
  expect(payload.nodes[0]!.config!.template).toBe('{{ arg1 }}')
})
