// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { mapWorkflowToDefinitionDTO } from '@/api/mappers/workflowMapper'
import { i18n } from '@/i18n'
import { mapBackendDefinitionGraph } from '@/services/api/workflowApi'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import { customNodeTemplate, defaultCustomDefinition, parseCustomDefinition } from '@/utils/customNodes'
import { buildWorkflowPreflight } from '@/utils/workflowPreflight'
import CustomFieldValue from './CustomFieldValue.vue'
import NodeInspector from './NodeInspector.vue'

vi.mock('@/api/modules/node', () => ({ getNodeCatalog: vi.fn(async () => []) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

const wrappers: VueWrapper[] = []
afterEach(() => { wrappers.splice(0).forEach(wrapper => wrapper.unmount()); vi.restoreAllMocks() })

async function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  const store = useWorkflowStore()
  const ui = useUiStore()
  store.resetToEmptyWorkflow()
  const base = defaultCustomDefinition('API')
  const template = customNodeTemplate({
    ...base,
    inputs: [{ name: 'threshold', type: 'NUMBER', required: true, defaultValue: 2 }],
    fields: [{ name: 'gain', type: 'NUMBER', defaultValue: 1 }],
    request: { ...base.request!, body: { threshold: '{{inputs.threshold}}', gain: '{{config.gain}}' } },
  })
  const first = store.addNodeFromTemplate(template, { x: 0, y: 0 })!
  const second = store.addNodeFromTemplate(template, { x: 160, y: 0 })!
  ui.setSelectedNode(first.id)
  const wrapper = mount(NodeInspector, { global: { plugins: [pinia, i18n] } })
  wrappers.push(wrapper)
  await flushPromises()
  const panel = () => wrapper.get('[data-testid="custom-node-config"]')
  const number = (index: number) => panel().findAll<HTMLInputElement>('input[type=number]')[index]!
  const graph = () => ({ id: store.workflowId, name: store.workflowName, nodes: store.nodes, edges: store.edges })
  const payload = () => JSON.parse(JSON.stringify(mapWorkflowToDefinitionDTO(graph()))) as ReturnType<typeof mapWorkflowToDefinitionDTO>
  const restored = () => mapBackendDefinitionGraph(payload().nodes ?? []).nodes.find(node => node.id === first.id)!.data.config
  const issues = () => buildWorkflowPreflight(graph(), [], { catalogLoaded: false, capabilitiesLoaded: false })
    .filter(issue => issue.level === 'blocking' && issue.nodeId === first.id && issue.field === 'customDefinition')
  return { store, ui, first, second, panel, number, payload, restored, issues }
}

it.each([
  ['.5', '007', 0.5, 7],
  ['-.5', '0', -0.5, 0],
  ['1.25', '2e1', 1.25, 20],
] as const)('按数字解释输入 %s 和配置值 %s，并可预览、保存往返', async (threshold, gain, expectedThreshold, expectedGain) => {
  const { store, first, number, panel, payload, restored, issues } = await setup()
  const thresholdInput = number(0)
  thresholdInput.element.value = threshold
  expect(thresholdInput.element.value).toBe(threshold)
  expect(thresholdInput.element.valueAsNumber).toBe(expectedThreshold)
  expect.soft(thresholdInput.element.validity.stepMismatch).toBe(false)
  await thresholdInput.trigger('input')

  const gainInput = number(1)
  gainInput.element.value = gain
  expect(gainInput.element.value).toBe(gain)
  expect(gainInput.element.valueAsNumber).toBe(expectedGain)
  await gainInput.trigger('input')

  const expected = { customInputs: { threshold: expectedThreshold }, customValues: { gain: expectedGain } }
  expect.soft(store.nodes.find(node => node.id === first.id)!.data.config).toMatchObject(expected)
  expect.soft(payload().nodes?.find(node => node.nodeId === first.id)?.config).toMatchObject(expected)
  expect.soft(restored()).toMatchObject(expected)
  expect.soft(thresholdInput.attributes('aria-invalid')).toBe('false')
  expect.soft(gainInput.attributes('aria-invalid')).toBe('false')
  expect.soft(issues()).toEqual([])
  await panel().get('details button').trigger('click')
  const preview = panel().find('[data-testid="custom-preview"]')
  expect.soft(preview.exists()).toBe(true)
  if (preview.exists()) expect(JSON.parse(preview.text()).request.body).toEqual({ threshold: expectedThreshold, gain: expectedGain })
})

it('保留必填校验、可选清空覆盖默认值，以及切换节点后的原值', async () => {
  const { ui, first, second, number, restored, issues } = await setup()
  await number(1).setValue('')
  expect(number(1).element.value).toBe('')
  expect(number(1).attributes('aria-invalid')).toBe('false')
  expect(restored()).toMatchObject({ customValues: { gain: null } })
  await number(0).setValue('')
  expect(number(0).attributes('aria-invalid')).toBe('true')
  expect(issues()).toMatchObject([{ detail: '字段必填：threshold' }])

  ui.setSelectedNode(second.id)
  await flushPromises()
  expect(number(0).element.value).toBe('2')
  expect(number(1).element.value).toBe('1')
  ui.setSelectedNode(first.id)
  await flushPromises()
  expect(number(0).element.value).toBe('')
  expect(number(1).element.value).toBe('')
})

it('数值控件不提供有限值时，仍不把空值当成零或保存无穷大', async () => {
  const { number, restored, issues } = await setup()
  const threshold = number(0)
  threshold.element.value = '1e500'
  expect(threshold.element.valueAsNumber).toBeNaN()
  await threshold.trigger('input')
  expect(restored()).toMatchObject({ customInputs: { threshold: null } })
  expect(issues()).toMatchObject([{ detail: '字段必填：threshold' }])
})

it('非数字控件保留旧的选项处理，模板仍不允许数字枚举', async () => {
  const field = { name: 'value', type: 'NUMBER' as const, options: ['5'] }
  const definition = { ...defaultCustomDefinition('API'), fields: [field] }
  expect(() => parseCustomDefinition(definition)).toThrow('选项只支持字符串字段')
  expect(() => mapBackendDefinitionGraph([{
    nodeId: 'node-1', nodeType: 'HTTP_REQUEST', config: { customDefinition: definition },
  }])).toThrow('选项只支持字符串字段')

  // 单独调用字段组件时，即使收到旧的不合规字段，也不让数字输入分支处理 select。
  const wrapper = mount(CustomFieldValue, { props: { field, modelValue: undefined } })
  wrappers.push(wrapper)
  const select = wrapper.get('select')
  await select.setValue('5')
  await select.setValue('')
  expect(wrapper.emitted('update:modelValue')).toEqual([[5], [null]])
})
