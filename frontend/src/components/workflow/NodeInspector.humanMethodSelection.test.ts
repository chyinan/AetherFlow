// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mapWorkflowToDefinitionDTO } from '@/api/mappers/workflowMapper'
import { i18n } from '@/i18n'
import { mapBackendDefinitionGraph } from '@/services/api/workflowApi'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import NodeInspector from './NodeInspector.vue'

vi.mock('@/api/modules/node', async original => ({ ...await original<typeof import('@/api/modules/node')>(), getNodeCatalog: vi.fn(async () => []) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
let wrapper: VueWrapper | undefined
const originalLocale = i18n.global.locale.value
beforeEach(() => { i18n.global.locale.value = 'zh-CN' })
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  i18n.global.locale.value = originalLocale
  vi.restoreAllMocks()
})

async function setup(methods: string) {
  const pinia = createPinia()
  setActivePinia(pinia)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  const workflow = useWorkflowStore()
  const nodeId = 'review-step'
  const graph = mapBackendDefinitionGraph([{ nodeId, nodeType: 'HUMAN', config: { methods } }])
  workflow.applyWorkflowDefinition({ id: '22', name: '审批设置示例', ...graph })
  useUiStore().setSelectedNode(nodeId)
  wrapper = mount(NodeInspector, { attachTo: document.body, global: { plugins: [pinia, i18n] } })
  await flushPromises()
  const methodsInDefinition = () => mapWorkflowToDefinitionDTO({
    id: workflow.workflowId, name: workflow.workflowName, nodes: workflow.nodes, edges: workflow.edges,
  }).nodes[0]!.config?.methods
  return { workflow, methodsInDefinition }
}
function methodButton(method: 'webapp' | 'telegram') {
  const title = method === 'webapp' ? i18n.global.t('workflow.inspector.webappMethod') : 'Telegram'
  return wrapper!.findAll('button').find(item => item.text().startsWith(title))!
}

it.each([
  ['zh-CN', 'webapp'], ['en-US', 'telegram'], ['ja-JP', 'webapp'],
] as const)('%s 点击最后一个渠道 %s 不制造未保存改动或撤销记录', async (locale, method) => {
  i18n.global.locale.value = locale
  const { workflow, methodsInDefinition } = await setup(method)
  const active = methodButton(method)
  const initialRevision = workflow.editRevision
  expect(workflow.dirty).toBe(false)
  expect(methodsInDefinition()).toBe(method)
  active.element.focus()
  await active.trigger('click')
  await active.trigger('click')

  expect(methodsInDefinition()).toBe(method)
  expect.soft(workflow.dirty).toBe(false)
  expect.soft(workflow.editRevision).toBe(initialRevision)
  expect.soft(workflow.historyPast).toHaveLength(0)
  expect.soft(active.attributes('aria-disabled')).toBe('true')
  expect.soft(active.attributes('aria-pressed')).toBe('true')
  const description = active.attributes('aria-describedby')
  expect.soft(Boolean(description && document.getElementById(description)?.textContent)).toBe(true)
  expect(document.activeElement).toBe(active.element)
})

it('仍可添加渠道并移除原渠道，撤销按真实改动逐步恢复', async () => {
  const { workflow, methodsInDefinition } = await setup('webapp')
  await methodButton('telegram').trigger('click')
  expect(methodsInDefinition()).toBe('webapp,telegram')
  await methodButton('webapp').trigger('click')
  expect(methodsInDefinition()).toBe('telegram')
  expect(workflow.historyPast).toHaveLength(2)
  expect(workflow.undo()).toBe(true)
  await flushPromises()
  expect(methodsInDefinition()).toBe('webapp,telegram')
  expect(workflow.undo()).toBe(true)
  await flushPromises()
  expect(methodsInDefinition()).toBe('webapp')
  expect(workflow.dirty).toBe(false)
})
