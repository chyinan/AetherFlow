// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mapWorkflowToDefinitionDTO } from '@/api/mappers/workflowMapper'
import { getNodeCatalog } from '@/api/modules/node'
import { i18n } from '@/i18n'
import { nodeTemplates } from '@/services/mock/workflowMock'
import { useDifyStore } from '@/stores/difyStore'
import { useModelStore } from '@/stores/modelStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import { requestNodeConfigFieldFocus } from '@/utils/focusNodeConfig'
import NodeInspector from './NodeInspector.vue'

vi.mock('@/api/modules/node', () => ({ getNodeCatalog: vi.fn() }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let wrapper: VueWrapper | undefined
beforeEach(() => {
  vi.mocked(getNodeCatalog).mockResolvedValue([])
  i18n.global.locale.value = 'zh-CN'
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.restoreAllMocks()
})

async function render(config: Record<string, unknown>) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const workflow = useWorkflowStore()
  workflow.resetToEmptyWorkflow()
  const node = workflow.addNodeFromTemplate(nodeTemplates.find((item) => item.kind === 'parameter-extractor')!, { x: 0, y: 0 })!
  node.data.config = { ...node.data.config, ...config }
  workflow.markSaved()
  useUiStore().setSelectedNode(node.id)
  vi.spyOn(useModelStore(), 'loadModels').mockResolvedValue(undefined)
  vi.spyOn(useDifyStore(), 'refreshDatasets').mockResolvedValue(undefined)
  const view = mount(NodeInspector, { attachTo: document.body, global: { plugins: [pinia, i18n] } })
  wrapper = view
  await flushPromises()
  const savedConfig = () => mapWorkflowToDefinitionDTO({
    id: workflow.workflowId, name: workflow.workflowName, nodes: workflow.nodes, edges: workflow.edges,
  }).nodes?.[0]?.config ?? {}
  return { view, workflow, node, savedConfig }
}

describe('参数提取固定文本与工作流变量切换', () => {
  it('显示旧配置中实际优先使用的固定文本，清空后保存为变量输入', async () => {
    const { view, workflow, savedConfig } = await render({
      input: '旧会议：明天上午十点', inputVariable: 'meetingText', model: 'existing-model',
    })
    expect(savedConfig()).toMatchObject({ input: '旧会议：明天上午十点', inputVariable: 'meetingText' })
    expect(workflow.dirty).toBe(false)
    await view.get<HTMLInputElement>('[data-config-field="inputVariable"]').setValue('newMeetingText')
    expect(savedConfig()).toMatchObject({ input: '旧会议：明天上午十点', inputVariable: 'newMeetingText' })
    const fixed = view.get<HTMLTextAreaElement>('[data-config-field="input"]')
    expect(fixed.element.value).toBe('旧会议：明天上午十点')
    const hintId = fixed.attributes('aria-describedby')!
    expect(view.get(`[id="${hintId}"]`).text()).toContain('固定文本优先')
    await fixed.setValue('')
    expect(savedConfig()).not.toHaveProperty('input')
    expect(savedConfig()).toMatchObject({ inputVariable: 'newMeetingText', model: 'existing-model' })
  })

  it('新节点默认仍用 text 变量，可从字段定位进入编辑后保存固定文本', async () => {
    const { view, node, savedConfig } = await render({})
    expect(savedConfig()).not.toHaveProperty('input')
    expect(savedConfig()).toMatchObject({ inputVariable: 'text' })
    expect(requestNodeConfigFieldFocus(node.id, 'input')).toBe(true)
    await flushPromises()
    expect(document.activeElement?.getAttribute('data-config-field')).toBe('input')
    const fixed = view.get<HTMLTextAreaElement>('[data-config-field="input"]')
    await fixed.setValue('下午两点在广州开会')
    expect(savedConfig()).toMatchObject({ input: '下午两点在广州开会', inputVariable: 'text' })
  })
})
