// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { AxiosAdapter } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { axiosInstance } from '@/api/client/apiClient'
import type { WorkflowNodeCatalogItem } from '@/api/modules/node'
import type { NodeConnection } from '@/api/modules/nodeConnections'
import type { WorkflowDefinitionDTO, WorkflowDefinitionEntity } from '@/api/modules/workflow'
import { i18n } from '@/i18n'
import { nodeTemplates } from '@/services/mock/workflowMock'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import NodeInspector from './NodeInspector.vue'

const api = vi.hoisted(() => ({
  getNodeCatalog: vi.fn(), getNodeConnections: vi.fn(), probeSavedNodeConnection: vi.fn(),
}))
vi.mock('@/api/modules/node', () => ({ getNodeCatalog: api.getNodeCatalog }))
vi.mock('@/api/modules/nodeConnections', () => ({
  getNodeConnections: api.getNodeConnections,
  probeSavedNodeConnection: api.probeSavedNodeConnection,
  createNodeConnection: vi.fn(), updateNodeConnection: vi.fn(), probeNodeConnection: vi.fn(),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

const catalog: WorkflowNodeCatalogItem[] = [{
  type: 'IMAGE_GENERATION',
  configSchema: [
    { name: 'prompt', type: 'STRING', example: 'cinematic product photo', ui: { mode: 'basic', control: 'textarea' } },
    { name: 'negativePrompt', type: 'STRING', example: 'blur, low quality', ui: { mode: 'basic', control: 'textarea' } },
  ],
}]
const connections: NodeConnection[] = ['sd-one', 'sd-two'].map(id => ({
  id, name: id, provider: 'STABLE_DIFFUSION_WEBUI', baseUrl: `http://${id}.example.test:7860`, readOnly: false,
}))
const originalAdapter = axiosInstance.defaults.adapter
let wrapper: VueWrapper | undefined

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  api.getNodeCatalog.mockResolvedValue(catalog)
  api.getNodeConnections.mockResolvedValue({ connections })
  api.probeSavedNodeConnection.mockResolvedValue({
    status: 'usable', message: '模拟目录',
    models: { checkpoints: [], vaes: [], loras: [], samplers: [], schedulers: [], upscalers: [] },
    capabilities: ['IMAGE_GENERATION'],
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  i18n.global.locale.value = 'zh-CN'
  axiosInstance.defaults.adapter = originalAdapter
  vi.restoreAllMocks()
})

async function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useWorkflowStore()
  const ui = useUiStore()
  const writes: WorkflowDefinitionDTO[] = []
  let reads = 0
  let persisted: WorkflowDefinitionEntity = {
    id: 101, name: '普通画布', version: 1, status: 'ENABLED',
    definitionJson: JSON.stringify({ nodes: [] }),
  }
  const adapter: AxiosAdapter = async request => {
    expect(request.url).toBe('/workflows/definitions/101')
    if (request.method === 'put') {
      const body = JSON.parse(request.data) as WorkflowDefinitionDTO
      writes.push(body)
      persisted = { ...persisted, version: persisted.version! + 1, definitionJson: JSON.stringify(body) }
    } else {
      expect(request.method).toBe('get')
      reads += 1
    }
    return { data: structuredClone(persisted), status: 200, statusText: 'OK', headers: {}, config: request }
  }
  axiosInstance.defaults.adapter = adapter
  expect(await store.loadWorkflow('101')).toBe(true)
  const node = store.addNodeFromTemplate(nodeTemplates.find(item => item.kind === 'image-generation')!, { x: 0, y: 0 })!
  store.updateNodeConfigValues(node.id, { connectionId: connections[0]!.id, provider: connections[0]!.provider })
  ui.setSelectedNode(node.id)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  const revision = store.editRevision
  wrapper = mount(NodeInspector, { global: { plugins: [pinia, i18n] } })
  await flushPromises()
  expect(store.editRevision).toBe(revision)

  async function saveAndReopen() {
    const readsBefore = reads
    const writesBefore = writes.length
    expect(await store.saveCurrentWorkflow({ allowMockFallback: false })).not.toBeNull()
    expect(writes).toHaveLength(writesBefore + 1)
    expect(await store.loadWorkflow('101')).toBe(true)
    expect(reads).toBe(readsBefore + 1)
    ui.setSelectedNode(node.id)
    await flushPromises()
    return writes.at(-1)!.nodes[0]!.config
  }

  return {
    store, saveAndReopen,
    config: () => store.nodes.find(item => item.id === node.id)!.data.config,
    input: (field: 'prompt' | 'negativePrompt') => wrapper!.get<HTMLTextAreaElement>(`textarea[data-config-field="${field}"]`),
    connection: () => wrapper!.get<HTMLSelectElement>('[data-testid="connection-select"]'),
  }
}

it.each([
  ['zh-CN', '仅作示例：'],
  ['en-US', 'Example only: '],
  ['ja-JP', '入力例のみ：'],
] as const)('新建生图节点不把目录示例当作已配置提示词（%s）', async (locale, prefix) => {
  i18n.global.locale.value = locale
  const { config, input, saveAndReopen } = await setup()
  expect(config()).not.toHaveProperty('prompt')
  expect(config()).not.toHaveProperty('negativePrompt')
  expect.soft(input('prompt').element.value).toBe('')
  expect.soft(input('negativePrompt').element.value).toBe('')
  expect.soft(input('prompt').attributes('placeholder')).toBe(prefix + 'cinematic product photo')
  expect.soft(input('negativePrompt').attributes('placeholder')).toBe(prefix + 'blur, low quality')
  const saved = await saveAndReopen()
  expect(saved).not.toHaveProperty('prompt')
  expect(saved).not.toHaveProperty('negativePrompt')
  expect(saved).toMatchObject({ promptVariable: 'prompt', negativePromptVariable: 'negativePrompt' })
  expect.soft(input('prompt').element.value).toBe('')
  expect.soft(input('negativePrompt').element.value).toBe('')
})

it('换连接后实际提示词保留，清空保存重开后不会重新出现目录示例', async () => {
  const { input, connection, config, saveAndReopen } = await setup()
  await input('prompt').setValue('Yellow orchids on a desk')
  await input('negativePrompt').setValue('blur')
  await connection().setValue(connections[1]!.id)
  await flushPromises()
  expect(config()).toMatchObject({ connectionId: 'sd-two', prompt: 'Yellow orchids on a desk', negativePrompt: 'blur' })
  expect(await saveAndReopen()).toMatchObject({ connectionId: 'sd-two', prompt: 'Yellow orchids on a desk', negativePrompt: 'blur' })
  expect(input('prompt').element.value).toBe('Yellow orchids on a desk')
  expect(input('negativePrompt').element.value).toBe('blur')
  await input('prompt').setValue('')
  await input('negativePrompt').setValue('')
  expect(config()).toMatchObject({ prompt: '', negativePrompt: '' })
  const saved = await saveAndReopen()
  expect(saved).not.toHaveProperty('prompt')
  expect(saved).not.toHaveProperty('negativePrompt')
  expect(saved).toMatchObject({ connectionId: 'sd-two', promptVariable: 'prompt', negativePromptVariable: 'negativePrompt' })
  expect.soft(input('prompt').element.value).toBe('')
  expect.soft(input('negativePrompt').element.value).toBe('')
})
