// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { workflowApi } from '@/services/api/workflowApi'
import { nodeTemplates } from '@/services/mock/workflowMock'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import type { WorkflowDefinitionDTO } from '@/api/modules/workflow'
import NodeInspector from './NodeInspector.vue'
import WorkflowNode from './WorkflowNode.vue'

const api = vi.hoisted(() => ({ getNodeCatalog: vi.fn(), updateDefinition: vi.fn(), getDefinition: vi.fn() }))
vi.mock('@/api/modules/node', () => ({ getNodeCatalog: api.getNodeCatalog }))
vi.mock('@/api/modules/workflow', async (original) => ({ ...await original<typeof import('@/api/modules/workflow')>(), updateDefinition: api.updateDefinition, getDefinition: api.getDefinition }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let wrapper: VueWrapper | undefined
let card: VueWrapper | undefined
let persisted: WorkflowDefinitionDTO
beforeEach(() => {
  localStorage.clear()
  api.getNodeCatalog.mockResolvedValue([])
  api.updateDefinition.mockImplementation(async (_id, value) => {
    persisted = JSON.parse(JSON.stringify(value)) as WorkflowDefinitionDTO
    return { id: 101, name: value.name, definitionJson: JSON.stringify(value), version: 2, status: 'DRAFT' }
  })
  api.getDefinition.mockImplementation(async () => ({ id: 101, name: persisted.name, definitionJson: JSON.stringify(persisted), version: 2, status: 'DRAFT' }))
})
afterEach(() => { card?.unmount(); card = undefined; wrapper?.unmount(); wrapper = undefined; i18n.global.locale.value = 'zh-CN'; vi.restoreAllMocks() })

async function setup(kind: 'loop' | 'iteration', locale: 'zh-CN' | 'en-US' | 'ja-JP' = 'zh-CN') {
  i18n.global.locale.value = locale
  const pinia = createPinia(); setActivePinia(pinia)
  const store = useWorkflowStore(); store.resetToEmptyWorkflow()
  const node = store.addNodeFromTemplate({ ...nodeTemplates.find(item => item.kind === 'loop')!, kind }, { x: 0, y: 0 })!
  store.updateNodeConfigValues(node.id, { maxIterations: 3, concurrency: 4 })
  useUiStore().setSelectedNode(node.id)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  wrapper = mount(NodeInspector, { global: { plugins: [pinia, i18n], stubs: { NodeConnectionSelector: true } } })
  await flushPromises()
  const saveAndReopen = async () => {
    await workflowApi.saveWorkflow({ id: '101', name: 'Numeric settings', backendDefinitionId: 101, nodes: store.nodes, edges: store.edges }, { allowMockFallback: false })
    return workflowApi.getWorkflow('101')
  }
  return { store, node, saveAndReopen }
}

it.each(['zh-CN', 'en-US', 'ja-JP'] as const)('clearing iteration numbers keeps blank input and announces saved defaults in %s', async locale => {
  const { node, saveAndReopen } = await setup('iteration', locale)
  for (const [key, fallback] of [['maxIterations', 12], ['concurrency', 1]] as const) {
    const field = wrapper!.get<HTMLInputElement>(`[data-config-field="${key}"]`)
    await field.setValue('')
    expect(field.element.value).toBe('')
    expect(field.attributes('placeholder')).toBe(String(fallback))
    expect(wrapper!.text()).toContain(i18n.global.t('workflow.inspector.emptyNumberDefault', { value: fallback }))
  }
  const reopened = await saveAndReopen()
  expect(persisted.nodes[0]!.config).toMatchObject({ maxIterations: 12, concurrency: 1 })
  expect(reopened.nodes.find(item => item.id === node.id)!.data.config).toMatchObject({ maxIterations: 12, concurrency: 1 })
})

it.each(['loop', 'iteration'] as const)('%s blank uses its default but explicitly entering zero stays zero', async kind => {
  const { store, node, saveAndReopen } = await setup(kind)
  const field = wrapper!.get<HTMLInputElement>('[data-config-field="maxIterations"]')
  await field.setValue('')
  expect(field.element.value).toBe('')
  expect((await saveAndReopen()).nodes.find(item => item.id === node.id)!.data.config.maxIterations).toBe(kind === 'iteration' ? 12 : 10)
  await field.setValue('0')
  expect(field.element.value).toBe('0')
  expect(store.nodes.find(item => item.id === node.id)!.data.config.maxIterations).toBe(0)
  expect((await saveAndReopen()).nodes.find(item => item.id === node.id)!.data.config.maxIterations).toBe(0)
  expect(wrapper!.find('[data-number-default="maxIterations"]').exists()).toBe(false)
  await field.setValue('1000')
  expect((await saveAndReopen()).nodes.find(item => item.id === node.id)!.data.config.maxIterations).toBe(1000)
})

it.each([['loop', 10, '轮'], ['iteration', 12, '项']] as const)('%s 清空数字后画布卡片与保存上限一致，显式 0 不被替换', async (kind, fallback, unit) => {
  const { store, node, saveAndReopen } = await setup(kind)
  const draft = () => store.nodes.find(item => item.id === node.id)!.data
  card = mount(WorkflowNode, {
    props: { id: node.id, data: draft() },
    global: { plugins: [i18n], stubs: { Handle: true } },
  })
  const input = wrapper!.get<HTMLInputElement>('[data-config-field="maxIterations"]')
  expect(card.text()).toContain(`最多 3 ${unit}`)
  if (kind === 'iteration') expect(card.text()).toContain('同时等待 ≤ 4')

  await input.setValue('')
  if (kind === 'iteration') await wrapper!.get('[data-config-field="concurrency"]').setValue('')
  await card.setProps({ data: draft() })
  const reopened = (await saveAndReopen()).nodes.find(item => item.id === node.id)!.data
  expect(reopened.config.maxIterations).toBe(fallback)
  expect(card.text()).toContain(`最多 ${fallback} ${unit}`)
  if (kind === 'iteration') {
    expect(reopened.config.concurrency).toBe(1)
    expect(card.text()).toContain('同时等待 ≤ 1')
  }
  await card.setProps({ data: reopened })
  expect(card.text()).toContain(`最多 ${fallback} ${unit}`)

  await input.setValue('0')
  await card.setProps({ data: draft() })
  expect(card.text()).toContain(`最多 0 ${unit}`)
  expect((await saveAndReopen()).nodes.find(item => item.id === node.id)!.data.config.maxIterations).toBe(0)
})

it.each([['loop', 10, '轮'], ['iteration', 12, '项']] as const)('%s 旧定义缺字段时只预览保存值，不声称已经保存该上限', async (kind, fallback, unit) => {
  const { node, saveAndReopen } = await setup(kind)
  await saveAndReopen()
  const legacyConfig = persisted.nodes[0]!.config!
  delete legacyConfig.maxIterations
  delete legacyConfig.concurrency
  const legacy = await workflowApi.getWorkflow('101')
  const data = legacy.nodes.find(item => item.id === node.id)!.data
  expect(data.config).not.toHaveProperty('maxIterations')
  card = mount(WorkflowNode, {
    props: { id: node.id, data },
    global: { plugins: [i18n], stubs: { Handle: true } },
  })
  expect(card.text()).toContain(`保存时最多 ${fallback} ${unit}`)
  if (kind === 'iteration') expect(card.text()).toContain('保存时同时等待 ≤ 1')
  await workflowApi.saveWorkflow(legacy, { allowMockFallback: false })
  expect(persisted.nodes[0]!.config?.maxIterations).toBe(fallback)
  if (kind === 'iteration') expect(persisted.nodes[0]!.config?.concurrency).toBe(1)
})
