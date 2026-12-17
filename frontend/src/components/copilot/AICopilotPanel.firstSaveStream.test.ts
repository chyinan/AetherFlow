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

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), stream: vi.fn(), planWorkflow: vi.fn(), refreshSnapshot: vi.fn() }))
vi.mock('@/api/client/apiClient', () => ({ apiClient: api, setUnauthorizedSessionRefresher: vi.fn(), setUnauthorizedHandler: vi.fn() }))
vi.mock('@/services/api/modelApi', () => ({ modelApi: { refreshSnapshot: api.refreshSnapshot } }))
vi.mock('@/services/api/copilotApi', () => ({ copilotApi: {
  stream: api.stream, planWorkflow: api.planWorkflow, listConversations: vi.fn(async () => []), listMessages: vi.fn(async () => []),
} }))
let wrapper: ReturnType<typeof mount> | undefined
beforeEach(() => {
  sessionStorage.clear(); localStorage.clear(); vi.clearAllMocks()
  api.planWorkflow.mockReset()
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
async function setup(startChat = true) {
  const pinia = createPinia(); setActivePinia(pinia)
  const store = useWorkflowStore()
  store.applyWorkflowDefinition({ id: 'new', name: 'First saved draft', projectId: 9, nodes: [], edges: [] })
  const context = computed(() => ({ workflowId: store.workflowId, workflowName: store.workflowName,
    projectId: store.projectId, backendDefinitionId: store.backendDefinitionId, backendVersion: store.backendVersion,
    editRevision: store.editRevision, selectedNodeId: null, nodes: store.nodes, edges: store.edges, templates: store.templates }))
  const applyCanvasEdit = startChat ? undefined : vi.fn()
  wrapper = mount(defineComponent({ setup: () => () => h(AICopilotPanel, { context: context.value, applyCanvasEdit }) }), { global: { plugins: [pinia, i18n] }, attachTo: document.body })
  await flushPromises()
  if (startChat) {
    await wrapper.get('textarea').setValue('Please explain this workflow')
    await wrapper.get('form').trigger('submit'); await flushPromises()
  }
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

const firstSavePlannerNotice = 'The workflow was saved while this plan was being generated. The canvas was not changed. Send your request again against the saved canvas to start a new conversation.'

function plannerButton(key: string) {
  return wrapper!.findAll('button').find(button => button.text() === i18n.global.t(key))!
}

function plannerReply(id: string, content: string): CopilotMessage {
  return {
    id, conversationId: 'conversation-' + id, role: 'assistant', content, createdAt: '12:00',
    plan: {
      status: 'NEEDS_CLARIFICATION', recipe: null, steps: [], assumptions: [], explanation: '', clarifyingQuestion: content,
      requirements: { goal: 'Summarize a video', inputKind: 'UNKNOWN', inputDescription: '', outputFormat: '', language: '', audience: '', instruction: '', constraints: [] },
    },
  }
}

it.each([
  { newerDraft: '', late: 'success' as const },
  { newerDraft: 'A newer draft already in the composer', late: 'failure' as const },
])('首次保存打断在途规划续问，保留输入并忽略迟到的 $late', async ({ newerDraft, late }) => {
  let resolveOld!: (message: CopilotMessage) => void
  let rejectOld!: (error: Error) => void
  let resolveNew!: (message: CopilotMessage) => void
  api.planWorkflow
    .mockResolvedValueOnce(plannerReply('initial-plan', 'What should the summary include?'))
    .mockImplementationOnce(() => new Promise<CopilotMessage>((resolve, reject) => {
      resolveOld = resolve
      rejectOld = reject
    }))
    .mockImplementationOnce(() => new Promise<CopilotMessage>(resolve => { resolveNew = resolve }))
  const { store, context } = await setup(false)
  await plannerButton('copilot.editor.chatMode').trigger('click')
  await plannerButton('copilot.quickDraftWorkflow').trigger('click')
  await flushPromises()
  expect(wrapper!.text()).toContain('What should the summary include?')
  const request = 'Include the opening and two highlights.'
  await wrapper!.get('textarea').setValue(request)
  await wrapper!.get('form').trigger('submit')
  await flushPromises()
  const oldOptions = api.planWorkflow.mock.calls[1][1]
  expect(oldOptions).toMatchObject({ workflowId: 'new', conversationId: 'conversation-initial-plan' })
  expect(wrapper!.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  if (newerDraft) await wrapper!.get('textarea').setValue(newerDraft)

  expect(await store.saveCurrentWorkflow()).not.toBeNull()
  await flushPromises()
  expect(store.workflowId).toBe('42')
  expect(oldOptions.signal.aborted).toBe(true)
  expect(wrapper!.text()).toContain(firstSavePlannerNotice)
  expect(wrapper!.text()).toContain('What should the summary include?')
  expect(wrapper!.get('textarea').element.value).toBe(newerDraft || request)
  expect(wrapper!.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  expect(readConversationSelection(conversationSessionKey(context.value))).toBe('new')

  await wrapper!.get('form').trigger('submit')
  await flushPromises()
  expect(api.planWorkflow.mock.calls[2]).toEqual([
    newerDraft || request,
    expect.objectContaining({ workflowId: '42', conversationId: undefined }),
  ])
  if (late === 'success') resolveOld(plannerReply('late-old', 'Late old plan must not appear'))
  else rejectOld(new Error('Late old plan error must not appear'))
  await flushPromises()
  expect(wrapper!.text()).toContain(firstSavePlannerNotice)
  expect(wrapper!.text()).not.toContain('Late old plan')
  expect(wrapper!.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  expect(readConversationSelection(conversationSessionKey(context.value))).toBe('new')
  resolveNew(plannerReply('fresh', 'Response generated against the saved canvas.'))
  await flushPromises()
  expect(wrapper!.text()).toContain('Response generated against the saved canvas.')
  expect(wrapper!.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  expect(readConversationSelection(conversationSessionKey(context.value))).toBe('conversation-fresh')
})
