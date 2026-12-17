// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import { useRunStore } from '@/stores/runStore'
import { mapWorkflowToDefinitionDTO } from '@/api/mappers/workflowMapper'
import type { WorkflowRun } from '@/types/run'
import type { WorkflowNodeKind } from '@/types/workflow'
import RunConsole from './RunConsole.vue'
import NodeInspector from './NodeInspector.vue'

vi.mock('@/api/modules/node', () => ({ getNodeCatalog: vi.fn(async () => ['IMAGE_GENERATION', 'UPSCALE'].map(type => ({ type, configSchema: [
  { name: 'workflow', type: 'OBJECT', ui: { mode: 'advanced', control: 'json' } },
  { name: 'workflowJson', type: 'STRING', ui: { mode: 'advanced', control: 'textarea' } },
  { name: 'timeoutSeconds', type: 'NUMBER', ui: { mode: 'advanced', control: 'number' } },
] }))) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }), RouterLink: { template: '<a><slot /></a>' } }))
const source = { nodes: [{ id: 1, type: 'RetainedUiGraph', widgets_values: ['original'] }], links: [] }
const oldGraph = { '1': { class_type: 'KSampler', inputs: { steps: 12 } } }
const replacement = { '1': { class_type: 'KSampler', inputs: { steps: 23 } } }
let wrapper: ReturnType<typeof mount> | undefined
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); i18n.global.locale.value = 'en-US' })
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })
async function setup(config: Record<string, unknown>, stage = 'QUEUE', reason = 'REJECTED', field = 'workflow', kind: WorkflowNodeKind = 'image-generation') {
  const pinia = createPinia(); setActivePinia(pinia)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  const store = useWorkflowStore()
  store.applyWorkflowDefinition({ id: 'workflow-42', name: 'Comfy failure', nodes: [{ id: 'image', type: 'workflow', position: { x: 0, y: 0 },
    data: { kind, label: 'Image', description: '', status: 'idle', config, inputs: [], outputs: [] } }], edges: [] })
  const run = useRunStore()
  run.currentRun = { id: 'run-42', workflowId: 'workflow-42', workflowName: 'Comfy failure', status: 'failed', startedAt: '', durationMs: 0, trigger: 'manual', owner: '', traceId: '', queueName: '', progress: 0, nodeStates: [], artifactCount: 0, artifactNames: [] } satisfies WorkflowRun
  run.logs = [{ id: 'error', nodeId: 'image', level: 'error', message: `[IMAGE_EXECUTION:COMFYUI:${stage}:${field}:${reason}]`, time: '' }]
  wrapper = mount(defineComponent({ setup: () => () => h('div', [h(RunConsole), h(NodeInspector)]) }), {
    attachTo: document.body, global: { plugins: [pinia, i18n], stubs: { NodeConnectionSelector: true } },
  })
  await flushPromises()
  await wrapper.get('[data-testid="locate-image-failure"]').trigger('click'); await flushPromises()
  return store
}
it.each([
  ['QUEUE', 'REJECTED', 'image-generation'], ['OUTPUT', 'EMPTY', 'image-generation'], ['QUEUE', 'REJECTED', 'upscale'],
] as const)('%s/%s 错误定位真正执行图，编辑映射保留原图（%s）', async (stage, reason, kind) => {
  const store = await setup({ provider: 'COMFYUI', mode: 'workflow', workflow: source, workflowJson: oldGraph }, stage, reason, 'workflow', kind)
  const field = wrapper!.get<HTMLTextAreaElement>('[data-config-field="workflowJson"]')
  expect(document.activeElement).toBe(field.element)
  await field.setValue(JSON.stringify(replacement)); await field.trigger('change')
  const dto = mapWorkflowToDefinitionDTO({ id: store.workflowId, name: store.workflowName, nodes: store.nodes, edges: store.edges })
  expect(JSON.parse(String(dto.nodes[0]!.config!.workflowJson))).toEqual(replacement)
  expect(dto.nodes[0]!.config!.workflow).toEqual(source)
})
it.each([undefined, null, '', '  '])('放大节点 provider=%s 时仍定位默认 ComfyUI 的执行图', async provider => {
  const config = { workflow: source, workflowJson: oldGraph, ...(provider === undefined ? {} : { provider }) }
  const store = await setup(config, 'QUEUE', 'REJECTED', 'workflow', 'upscale')
  const field = wrapper!.get<HTMLTextAreaElement>('[data-config-field="workflowJson"]')
  expect(document.activeElement).toBe(field.element)
  await field.setValue(JSON.stringify(replacement)); await field.trigger('change')
  const dto = mapWorkflowToDefinitionDTO({ id: store.workflowId, name: store.workflowName, nodes: store.nodes, edges: store.edges })
  expect(dto.nodes[0]!.config!.provider).toBe('COMFYUI')
  expect(JSON.parse(String(dto.nodes[0]!.config!.workflowJson))).toEqual(replacement)
  expect(dto.nodes[0]!.config!.workflow).toEqual(source)
})
it('使用默认服务商的放大节点明确清空时仍定位空执行图', async () => {
  await setup({ workflow: source, workflowJson: '' }, 'QUEUE', 'REJECTED', 'workflow', 'upscale')
  expect(document.activeElement).toBe(wrapper!.get('[data-config-field="workflowJson"]').element)
})
it('使用默认服务商的放大节点没有执行图时仍定位旧别名', async () => {
  await setup({ workflow: oldGraph }, 'QUEUE', 'REJECTED', 'workflow', 'upscale')
  expect(document.activeElement).toBe(wrapper!.get('[data-config-field="workflow"]').element)
})
it('已切换到其他服务的放大节点不把旧 ComfyUI 失败重定向到执行图', async () => {
  await setup({ provider: 'SD_WEBUI', workflow: source, workflowJson: oldGraph }, 'QUEUE', 'REJECTED', 'workflow', 'upscale')
  expect(document.activeElement).toBe(wrapper!.get('[data-config-field="workflow"]').element)
})
it.each([undefined, null])('旧配置 workflowJson=%s 时继续定位 workflow 别名', async workflowJson => {
  await setup({ provider: 'COMFYUI', mode: 'workflow', workflow: oldGraph, workflowJson })
  expect(document.activeElement).toBe(wrapper!.get('[data-config-field="workflow"]').element)
})
it('明确清空的执行图仍定位空字段，不能误回退原图', async () => {
  await setup({ provider: 'COMFYUI', mode: 'workflow', workflow: source, workflowJson: '' })
  expect(document.activeElement).toBe(wrapper!.get('[data-config-field="workflowJson"]').element)
})
it('超时诊断仍定位超时字段', async () => {
  await setup({ provider: 'COMFYUI', mode: 'workflow', workflow: source, workflowJson: oldGraph, timeoutSeconds: 90 }, 'POLL', 'TIMEOUT', 'timeoutSeconds')
  expect(document.activeElement).toBe(wrapper!.get('[data-config-field="timeoutSeconds"]').element)
})
