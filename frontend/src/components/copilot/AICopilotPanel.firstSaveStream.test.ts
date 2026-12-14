// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import type { CopilotMessage } from '@/types/copilot'
import type { CopilotStreamOptions } from '@/services/api/copilotApi'
import { conversationSessionKey, readConversationSelection } from '@/services/copilot/copilotConversationSession'
import { useWorkflowStore } from '@/stores/workflowStore'
import AICopilotPanel from './AICopilotPanel.vue'

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), stream: vi.fn(), refreshSnapshot: vi.fn() }))
vi.mock('@/api/client/apiClient', () => ({ apiClient: api, setUnauthorizedSessionRefresher: vi.fn(), setUnauthorizedHandler: vi.fn() }))
vi.mock('@/services/api/modelApi', () => ({ modelApi: { refreshSnapshot: api.refreshSnapshot } }))
vi.mock('@/services/api/copilotApi', () => ({ copilotApi: {
  stream: api.stream, listConversations: vi.fn(async () => []), listMessages: vi.fn(async () => []),
} }))
let wrapper: ReturnType<typeof mount> | undefined
beforeEach(() => {
  sessionStorage.clear(); localStorage.clear(); vi.clearAllMocks()
  i18n.global.locale.value = 'en-US'
  api.get.mockResolvedValue([])
  api.refreshSnapshot.mockResolvedValue({ providers: [], models: [] })
  api.post.mockImplementation(async (_url, payload) => ({ id: 42, name: payload.name, projectId: 9, version: 1, definitionJson: JSON.stringify(payload) }))
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })
function turn() {
  let options!: CopilotStreamOptions
  let resolve!: (message: CopilotMessage) => void
  let reject!: (error: Error) => void
  api.stream.mockImplementationOnce((_text, callbacks) => {
    options = callbacks
    return new Promise<CopilotMessage>((yes, no) => { resolve = yes; reject = no })
  })
  return {
    get signal() { return options.signal },
    metadata: () => options.onConversation?.('conv-301'),
    delta: (text: string) => options.onDelta?.(text),
    finish: () => resolve({ id: 'answer-301', conversationId: 'conv-301', role: 'assistant', content: 'First part. Complete answer.', createdAt: '12:00' }),
    fail: () => reject(new Error('controlled connection failure')),
  }
}
async function setup() {
  const pinia = createPinia(); setActivePinia(pinia)
  const store = useWorkflowStore()
  store.applyWorkflowDefinition({ id: 'new', name: 'First saved draft', projectId: 9, nodes: [], edges: [] })
  const context = computed(() => ({ workflowId: store.workflowId, workflowName: store.workflowName,
    projectId: store.projectId, backendDefinitionId: store.backendDefinitionId, backendVersion: store.backendVersion,
    editRevision: store.editRevision, selectedNodeId: null, nodes: store.nodes, edges: store.edges, templates: store.templates }))
  wrapper = mount(defineComponent({ setup: () => () => h(AICopilotPanel, { context: context.value }) }), { global: { plugins: [pinia, i18n] }, attachTo: document.body })
  await flushPromises()
  await wrapper.get('textarea').setValue('Please explain this workflow')
  await wrapper.get('form').trigger('submit'); await flushPromises()
  return { store, context }
}
it.each(['before', 'after'] as const)('首次保存前后收到会话元数据（%s）仍接收本轮完整回复', async timing => {
  const t = turn(); const { store, context } = await setup()
  if (timing === 'before') t.metadata()
  t.delta('First part.'); await flushPromises()
  expect(wrapper!.text()).toContain('First part.')
  expect(await store.saveCurrentWorkflow()).not.toBeNull(); await flushPromises()
  expect(api.post).toHaveBeenCalledTimes(1); expect(store.workflowId).toBe('42')
  if (timing === 'after') t.metadata()
  t.delta(' Complete answer.'); t.finish(); await flushPromises()
  expect(wrapper!.get('article:last-of-type').text()).toContain('First part. Complete answer.')
  expect(readConversationSelection(conversationSessionKey(context.value))).toBe('conv-301')
  expect(t.signal?.aborted).toBe(false)
  expect(wrapper!.text()).not.toContain(i18n.global.t('copilot.historyIdentityUnconfirmed'))
})
it('首次保存后、元数据尚未到达时新作用域仍标记为待确认', async () => {
  const t = turn(); const { store, context } = await setup()
  t.delta('First part.'); await store.saveCurrentWorkflow(); await flushPromises()
  expect(readConversationSelection(conversationSessionKey(context.value))).toBe('pending')
  t.metadata(); t.finish(); await flushPromises()
  expect(readConversationSelection(conversationSessionKey(context.value))).toBe('conv-301')
})
it('首次保存后的传输失败保留部分内容并显示本轮失败，不伪装正常完成', async () => {
  const t = turn(); const { store } = await setup()
  t.metadata(); t.delta('First part.'); await store.saveCurrentWorkflow(); await flushPromises()
  t.fail(); await flushPromises()
  expect(wrapper!.text()).toContain('First part.')
  expect(wrapper!.text()).toContain('controlled connection failure')
})
it.each(['new-conversation', 'different-workflow'] as const)('对照：首次保存后 %s 仍会取消旧请求并忽略迟到回执', async action => {
  const t = turn(); const { store } = await setup()
  t.metadata(); t.delta('First part.'); await store.saveCurrentWorkflow(); await flushPromises()
  if (action === 'new-conversation') await wrapper!.findAll('button').find(b => b.text() === i18n.global.t('copilot.newConversation'))!.trigger('click')
  else store.applyWorkflowDefinition({ id: 'another', name: 'Another workflow', projectId: 9, nodes: [], edges: [] })
  await flushPromises(); expect(t.signal?.aborted).toBe(true)
  t.delta('Late delta'); t.finish(); await flushPromises()
  expect(wrapper!.text()).not.toContain('Complete answer.')
  expect(wrapper!.text()).not.toContain('Late delta')
})
