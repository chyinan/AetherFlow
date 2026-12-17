<script setup lang="ts">
// pattern: Imperative Shell
import { LoaderCircle, PanelRightClose, Send, Sparkles, SquarePen } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { toApiError } from '@/api/client/apiError'
import {
  actionMessageFor,
  buildWorkflowCopilotContext,
  buildCopilotWorkflowPlanGraph,
  buildWorkflowPlannerContext,
  recommendNextNodeAction,
  redactCopilotValue,
  workflowCopilotPrompt,
  type WorkflowCopilotActionMessage,
  type WorkflowCopilotCanvasAction,
  type WorkflowCopilotIntent,
  type WorkflowCopilotSnapshot,
} from '@/services/copilot/workflowCopilotActions'
import { copilotApi } from '@/services/api/copilotApi'
import { renderCopilotMarkdown } from '@/services/copilot/copilotMarkdown'
import { buildCanvasEditContext, compileCanvasEdit } from '@/services/copilot/copilotCanvasEdit'
import { canvasEditFailureConversationId } from '@/services/copilot/copilotCanvasEditFailure'
import { hasCustomNodeDraftOperations, prepareCustomNodeDraft } from '@/services/copilot/copilotCustomNodeDraft'
import { customDefinitionKey, customNodeTemplate, type CustomDefinition } from '@/utils/customNodes'
import { COPILOT_CANVAS_NODE_LIMIT, type CopilotCanvasEdit } from '@/types/copilotCanvasEdit'
import { UNCONFIRMED_CONVERSATION, conversationSessionKey, readConversationSelection, shouldCarryDraftSelection, writeConversationSelection } from '@/services/copilot/copilotConversationSession'
import { modelApi } from '@/services/api/modelApi'
import { workflowApi } from '@/services/api/workflowApi'
import type { CopilotMessage } from '@/types/copilot'
import type { CopilotWorkflowDraftApplyRequest, CopilotWorkflowPlan } from '@/types/copilotWorkflowPlan'
import type { ModelCatalogItem, ModelProvider } from '@/types/model'
import type { WorkflowDefinition } from '@/types/workflow'

const props = defineProps<{
  context?: WorkflowCopilotSnapshot
  modelPreference?: string
  applyWorkflowDraft?: (draft: CopilotWorkflowDraftApplyRequest) => boolean
  applyCanvasEdit?: (draft: CopilotWorkflowDraftApplyRequest) => boolean
  applyCanvasAction?: (action: WorkflowCopilotCanvasAction) => boolean
  saveCustomNodeDrafts?: (definitions: CustomDefinition[], signal?: AbortSignal) => Promise<void>
}>()
type CustomNodePreview = {
  definitions: CustomDefinition[]
  canvasEdit: CopilotCanvasEdit | null
  snapshot: WorkflowCopilotSnapshot
  base: NonNullable<ReturnType<typeof currentPlannerBase>>
  status: 'pending' | 'applying' | 'applied' | 'cancelled'
  saved: boolean
  error: string
  validation: { structurallyValid: boolean | null; runtimeReady: boolean | null; issues: string[] } | null
}
const customNodePreviews = ref(new Map<string, CustomNodePreview>())
let customNodeController: AbortController | null = null
const savingCustomNodeDraft = ref(false)
const directEditMode = ref(Boolean(props.applyCanvasEdit))
const canvasNodeCount = computed(() => props.context?.nodes.length ?? 0)
const canvasEditSizeBlocked = computed(() => directEditMode.value && Boolean(props.applyCanvasEdit)
  && canvasNodeCount.value > COPILOT_CANVAS_NODE_LIMIT)
const canvasEditSizeNoticeId = `copilot-canvas-size-${useId()}`
const canvasEditResults = ref(new Map<string, { success: boolean; text: string }>())
const canvasEditPendingId = ref<string | null>(null)
const prompt = defineModel<string>('composerDraft', { default: '' })
const promptRows = computed(() => Math.min(5, 1 + (prompt.value.match(/\n/g)?.length ?? 0)))
const loading = ref(false)
const conversationSelectionPending = ref(false)
const conversationIdentityUnconfirmed = ref(false)
// 编辑页不能在已选会话历史失败后，把澄清输入按默认 canvas-edit 模式发出。
const conversationHistoryModeUnknown = ref(false)
const historyRetryAvailable = ref(false)
const historyRetryPending = ref(false)
const historyRetryButton = ref<HTMLButtonElement | null>(null)
const interactionPending = computed(() => loading.value || savingCustomNodeDraft.value || conversationSelectionPending.value || conversationIdentityUnconfirmed.value)
const modelsLoading = ref(false)
const modelsLoadFailed = ref(false)
const modelPicker = ref<HTMLSelectElement | null>(null)
const modelRetryButton = ref<HTMLButtonElement | null>(null)
const promptInput = ref<HTMLTextAreaElement | null>(null)
const chatViewport = ref<HTMLDivElement | null>(null)
let chatTailScrollQueued = false
const models = ref<ModelCatalogItem[]>([])
const providers = ref<ModelProvider[]>([])
const localModelPreference = ref('')
const conversationId = ref<string>()
const historyNotice = ref('')
const canvasActionResults = ref(new Map<string, boolean>())
const plannerMode = ref(false)
const plannerController = ref<AbortController | null>(null)
const chatController = ref<AbortController | null>(null)
const streamingChatMessageId = ref<string | null>(null)
let streamingChatScope: { workflowId: string | undefined; key: string } | null = null
const stoppedChatMessageIds = ref(new Set<string>())
const chatErrors = ref(new Map<string, string>())
let streamingChatTurnSequence = 0
const plannerPendingMessageId = ref<string | null>(null)
const cancelledPlanMessageId = ref<string | null>(null)
type PlanPreview = {
  messageId: string
  baseWorkflowId: string
  baseEditRevision: number
  baseDefinitionId: number | null
  baseVersion: number | null
  baseFingerprint: string
  workflow: WorkflowDefinition
  stale: boolean
  applied: boolean
  structurallyValid: boolean | null
  runtimeReady: boolean | null
  retryApply: boolean
  previewRetry: 'none' | 'available' | 'pending'
  issues: string[]
}
const planPreview = ref<PlanPreview | null>(null)
// 同一会话可以重新规划；上一个预览的最终校验不能锁住新预览。
const applyingPlanPreview = shallowRef<PlanPreview | null>(null)
const applyingPlan = computed(() => planPreview.value !== null && applyingPlanPreview.value === planPreview.value)
let planValidationSequence = 0
let conversationLoadSequence = 0
let plannerSessionSequence = 0
// 用户主动切换模式（对话/直接编辑画布）的代次，用于让迟到历史尊重用户的选择。
let explicitModeChoiceSequence = 0
let panelDisposed = false
// 待确认草稿要让模型看到精确 schema：字段对象位于深度 3，默认脱敏会把它们整体替换为占位符。
const PENDING_DRAFT_REDACT_DEPTH = 6
const { locale, t } = useI18n()
const { t: presentationText } = useI18n({ useScope: 'local', messages: {
  'zh-CN': {
    send: '发送消息', modelLoadFailed: '无法加载模型列表', retryModels: '重试加载模型',
    stopChat: '停止接收', chatStopped: '已停止接收此回复。',
    savedDuringPlan: '生成方案期间工作流已首次保存，本次未修改画布。请重新发送，以已保存的画布开启新对话。',
  },
  'en-US': {
    send: 'Send message', modelLoadFailed: 'Could not load the model list', retryModels: 'Retry loading models',
    stopChat: 'Stop receiving', chatStopped: 'Stopped receiving this reply.',
    savedDuringPlan: 'The workflow was saved while this plan was being generated. The canvas was not changed. Send your request again against the saved canvas to start a new conversation.',
  },
  'ja-JP': {
    send: 'メッセージを送信', modelLoadFailed: 'モデル一覧を読み込めませんでした', retryModels: 'モデルの読み込みを再試行',
    stopChat: '受信を停止', chatStopped: 'この返信の受信を停止しました。',
    savedDuringPlan: 'プランの生成中にワークフローが初めて保存されました。キャンバスは変更されていません。保存済みのキャンバスで新しい会話を始めるには、リクエストを再送信してください。',
  },
} })
const emit = defineEmits<{
  close: []
  'update:modelPreference': [id: string]
}>()

const messages = ref<CopilotMessage[]>([
  {
    id: 'copilot-welcome',
    role: 'assistant',
    content: t('copilot.welcome'),
    createdAt: nowText(),
  },
])

const historyRecoveryNoticeId = `copilot-history-recovery-${useId()}`
const shortcutSendBlocked = computed(() => interactionPending.value || conversationHistoryModeUnknown.value)
function sendDescription(includeCanvasLimit: boolean) {
  const ids = []
  if (conversationHistoryModeUnknown.value) ids.push(historyRecoveryNoticeId)
  if (includeCanvasLimit && canvasEditSizeBlocked.value) ids.push(canvasEditSizeNoticeId)
  return ids.join(' ') || undefined
}
const quickActions = computed<Array<{ intent: WorkflowCopilotIntent; label: string }>>(() => [
  { intent: 'suggest-next-node', label: t('copilot.quickSuggestNextNode') },
  { intent: 'explain-latest-error', label: t('copilot.quickExplainLatestError') },
  { intent: 'draft-media-summary-workflow', label: t('copilot.quickDraftWorkflow') },
])

const availableModels = computed(() =>
  models.value.filter((model) => model.kind === 'chat' && model.status !== 'disabled'),
)

const modelPickerStatus = computed(() => modelsLoading.value
  ? t('copilot.modelLoading')
  : modelsLoadFailed.value
    ? presentationText('modelLoadFailed')
    : availableModels.value.length ? '' : t('copilot.modelUnavailable'))
const selectedModel = computed(() => {
  const preferredId = props.modelPreference ?? localModelPreference.value
  return availableModels.value.find((model) => model.id === preferredId)
    ?? availableModels.value.find((model) => model.status === 'ready')
    ?? availableModels.value[0]
})
const selectedModelId = computed({
  get: () => selectedModel.value?.id ?? '',
  set: (id: string) => {
    localModelPreference.value = id
    emit('update:modelPreference', id)
  },
})
const latestPlanMessage = computed(() => [...messages.value].reverse().find((message) => message.role === 'assistant' && message.plan))

function nowText() {
  return new Date().toLocaleTimeString(locale.value, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function providerTypeOf(providerId: string | undefined) {
  if (!providerId) {
    return undefined
  }
  const provider = providers.value.find((entry) => entry.id === providerId)
  return (provider?.providerType || providerId.replace(/^provider-/, '').replace(/-/g, '_')).toUpperCase()
}

function selectedModelLabel(model: ModelCatalogItem) {
  const provider = providers.value.find((entry) => entry.id === model.providerId)
  return [provider?.name, model.name].filter(Boolean).join(' / ')
}

async function loadModels() {
  if (modelsLoading.value || panelDisposed) return
  modelsLoading.value = true
  let restoreModelFocus = false
  try {
    const snapshot = await modelApi.refreshSnapshot()
    if (panelDisposed) return
    providers.value = snapshot.providers
    models.value = snapshot.models
    restoreModelFocus = Boolean(modelRetryButton.value && modelRetryButton.value === document.activeElement)
    modelsLoadFailed.value = false
  } catch {
    if (panelDisposed) return
    providers.value = []
    models.value = []
    modelsLoadFailed.value = true
  } finally {
    if (!panelDisposed) modelsLoading.value = false
  }
  if (restoreModelFocus) {
    await nextTick()
    // Retry disappears on success; do not reclaim focus if the user has moved away.
    if (!panelDisposed && document.activeElement === document.body) {
      const target = availableModels.value.length ? modelPicker.value : promptInput.value
      target?.focus({ preventScroll: true })
    }
  }
}

async function loadConversationHistory(retrying = false) {
  const loadSequence = ++conversationLoadSequence
  const workflowIdAtStart = props.context?.workflowId
  const projectIdAtStart = props.context?.projectId
  const scopeKeyAtStart = conversationSessionKey(props.context)
  // 记录加载开始时的本地消息，用于判断迟到的历史能否与"本次新增消息"合并。
  const baselineMessageIds = messages.value.map((message) => message.id)
  const modeChoiceAtStart = explicitModeChoiceSequence
  const sessionAtStart = plannerSessionSequence
  const selection = readConversationSelection(scopeKeyAtStart)
  if (selection === 'new') {
    conversationHistoryModeUnknown.value = false
    historyRetryAvailable.value = false
    return
  }
  if (selection === UNCONFIRMED_CONVERSATION) {
    conversationIdentityUnconfirmed.value = true
    historyNotice.value = t('copilot.historyIdentityUnconfirmed')
    return
  }
  // 选择已按用户、项目和工作流（含草稿名称）隔离，临时加载失败不能把续聊变成新会话。
  if (selection) {
    conversationId.value = selection
    historyRetryAvailable.value = false
    // 已确认的会话必须等历史恢复完成才允许续发：提前解锁会让发送按默认画布编辑模式写入错误会话，
    // 代次递增还会让迟到的历史失效，历史里确定的规划模式再也恢复不了。
    conversationSelectionPending.value = true
  }
  const stillCurrent = () => loadSequence === conversationLoadSequence
    && workflowIdAtStart === props.context?.workflowId
    && scopeKeyAtStart === conversationSessionKey(props.context)
  const matchesScope = (item: { projectId?: string; workflowId?: string }) =>
    String(item.projectId ?? '') === String(projectIdAtStart ?? '')
      && (workflowIdAtStart ? item.workflowId === workflowIdAtStart : !item.workflowId)
  let restoreRetryFocus = false
  const clearRetry = () => {
    restoreRetryFocus = Boolean(retrying && !selection && historyRetryButton.value === document.activeElement)
    historyRetryAvailable.value = false
  }
  const unavailable = () => {
    conversationId.value = undefined
    writeConversationSelection(scopeKeyAtStart, 'new')
    historyNotice.value = t('copilot.historyUnavailable')
    conversationHistoryModeUnknown.value = Boolean(props.applyCanvasEdit && selection)
    clearRetry()
  }
  let historyConversationId = selection ?? undefined
  let historyRequested = false
  try {
    // 未保存草稿只能恢复该草稿明确记住的会话，不能复用其他名称的 new 工作流。
    if (!selection && workflowIdAtStart === 'new') return
    if (retrying) historyRetryPending.value = true
    const conversations = await copilotApi.listConversations()
    if (!stillCurrent()) return
    const selectedSummary = selection ? conversations.find((item) => item.id === selection) : undefined
    if (selectedSummary && !matchesScope(selectedSummary)) {
      unavailable()
      return
    }
    historyConversationId = selection ?? conversations.find(matchesScope)?.id
    if (!historyConversationId) {
      historyNotice.value = ''
      clearRetry()
      return
    }
    // 列表只有全局最近若干条；缺席不代表已删除，按当前作用域的已选 ID 读取历史。
    historyRequested = true
    const history = await copilotApi.listMessages(historyConversationId)
    if (!stillCurrent()) {
      // 历史迟到（发送等交互已推进会话）：不能直接丢弃，按补偿分支尽量恢复历史与规划模式。
      adoptLateConversationHistory(history, historyConversationId, {
        workflowIdAtStart, scopeKeyAtStart, baselineMessageIds, modeChoiceAtStart, sessionAtStart,
      })
      return
    }
    rememberConversation(historyConversationId)
    conversationHistoryModeUnknown.value = false
    clearRetry()
    historyNotice.value = ''
    applyConversationHistory(history)
  } catch (error) {
    if (!stillCurrent()) return
    const apiError = toApiError(error, 'ai')
    if (historyRequested && (apiError.status === 404 || String(apiError.code) === '404')) {
      unavailable()
    } else {
      // 自动发现的会话也已确定为续聊目标；历史失败后保留选择并等待重试或显式选模式。
      if (historyConversationId) rememberConversation(historyConversationId)
      historyNotice.value = t(historyConversationId ? 'copilot.historyLoadFailed' : 'copilot.historyDiscoveryFailed')
      conversationHistoryModeUnknown.value = Boolean(props.applyCanvasEdit && historyConversationId)
      historyRetryAvailable.value = true
    }
  } finally {
    // 成功、失败和作用域失效都统一在这里解锁，避免恢复异常时发送被永久锁死。
    if (stillCurrent()) {
      conversationSelectionPending.value = false
      historyRetryPending.value = false
      if (restoreRetryFocus) {
        await nextTick()
        // 仅在旧重试按钮消失并且用户尚未移焦时返回输入框。
        if (stillCurrent() && document.activeElement === document.body) promptInput.value?.focus({ preventScroll: true })
      }
    }
  }
}

function retryConversationHistory() {
  if (!historyRetryAvailable.value || historyRetryPending.value || interactionPending.value) return
  void loadConversationHistory(true)
}

function handlePromptKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (event.repeat) return
  void sendPrompt()
}

/** 历史恢复成功后整体接管消息列表，并按历史里最后一条计划决定发送模式。 */
function applyConversationHistory(history: CopilotMessage[]) {
  if (history.length === 0) return
  messages.value = history
  applyConversationHistoryMode(history)
}

// 按持久化会话保存当前标签页的取消记录，首次保存工作流不会换掉这条记录。
function cancelledPlanSessionKey(conversationId: string): string {
  return `${conversationSessionKey(undefined)}:cancelled-plan:${conversationId}`
}

function applyConversationHistoryMode(history: CopilotMessage[]) {
  const planMessage = [...history].reverse().find((message) => message.role === 'assistant' && message.plan)
  if (planMessage) enterPlannerMode()
  else plannerMode.value = false
  cancelledPlanMessageId.value = planMessage && conversationId.value
    ? readConversationSelection(cancelledPlanSessionKey(conversationId.value)) : null
  if (planMessage?.plan?.status === 'READY' && planMessage.id !== cancelledPlanMessageId.value) {
    void preparePlanPreview(planMessage)
  } else {
    planPreview.value = null
  }
}

interface LateHistoryLoad {
  workflowIdAtStart: string | undefined
  scopeKeyAtStart: string
  baselineMessageIds: string[]
  modeChoiceAtStart: number
  sessionAtStart: number
}

/**
 * 迟到历史的补偿：历史结果迟到时不能一丢了之。
 * 只有当前作用域没变、本地仍只有"加载前快照 + 本次新增消息"、用户也没有切走会话或主动改模式时，
 * 才把历史前插并恢复其规划模式；用户刚发出的消息原样保留，不覆盖。
 */
function adoptLateConversationHistory(
  history: CopilotMessage[],
  historyConversationId: string,
  load: LateHistoryLoad,
) {
  if (panelDisposed || history.length === 0) return
  // 新对话首轮失败后可能再次处于未确认状态，但不能接纳上一会话的历史。
  if (load.sessionAtStart !== plannerSessionSequence) return
  if (load.workflowIdAtStart !== props.context?.workflowId
    || load.scopeKeyAtStart !== conversationSessionKey(props.context)) return
  // 在途请求自己负责收尾，此时回放旧历史会打断流式回复。
  if (loading.value) return
  const currentSelection = readConversationSelection(conversationSessionKey(props.context))
  // 用户点了"新对话"或切到别的会话时，不能把旧会话抢回来。
  if (currentSelection === 'new') return
  if (currentSelection && currentSelection !== UNCONFIRMED_CONVERSATION
    && currentSelection !== historyConversationId) return
  // 本地已经持有另一个会话身份，说明用户已经开始新会话，保持用户选择的上下文。
  if (conversationId.value && conversationId.value !== historyConversationId) return
  // 用户在恢复期间主动选了模式，尊重其选择，不用历史覆盖。
  if (explicitModeChoiceSequence !== load.modeChoiceAtStart) return
  // 本地消息必须仍是加载前快照加本次新增，说明从未并入过其它历史，前插才不会串味。
  if (!load.baselineMessageIds.every((id, index) => messages.value[index]?.id === id)) return
  const localOnly = messages.value.slice(load.baselineMessageIds.length)
  messages.value = [...history, ...localOnly]
  rememberConversation(historyConversationId)
  historyNotice.value = ''
  applyConversationHistoryMode(history)
}

function beginConversationInteraction() {
  conversationLoadSequence += 1
  historyRetryAvailable.value = false
  historyRetryPending.value = false
  historyNotice.value = ''
}

function enterPlannerMode() {
  directEditMode.value = false
  plannerMode.value = true
}

function rememberConversation(id: string | undefined) {
  conversationId.value = id
  if (id) {
    conversationIdentityUnconfirmed.value = false
    writeConversationSelection(conversationSessionKey(props.context), id)
  }
}

function resetConversationState(preserveComposerDraft = false) {
  customNodeController?.abort()
  customNodeController = null
  savingCustomNodeDraft.value = false
  customNodePreviews.value.clear()
  conversationLoadSequence += 1
  plannerSessionSequence += 1
  planValidationSequence += 1
  plannerController.value?.abort()
  chatController.value?.abort()
  plannerController.value = null
  chatController.value = null
  streamingChatScope = null
  streamingChatMessageId.value = null
  stoppedChatMessageIds.value.clear()
  chatErrors.value.clear()
  plannerPendingMessageId.value = null
  cancelledPlanMessageId.value = null
  canvasEditPendingId.value = null
  canvasEditResults.value.clear()
  canvasActionResults.value.clear()
  loading.value = false
  conversationSelectionPending.value = false
  conversationIdentityUnconfirmed.value = false
  conversationHistoryModeUnknown.value = false
  historyRetryAvailable.value = false
  historyRetryPending.value = false
  applyingPlanPreview.value = null
  conversationId.value = undefined
  historyNotice.value = ''
  plannerMode.value = false
  planPreview.value = null
  if (!preserveComposerDraft) prompt.value = ''
  messages.value = [{ id: 'copilot-welcome', role: 'assistant', content: t('copilot.welcome'), createdAt: nowText() }]
}

function startNewConversation() {
  // 正在恢复断线的首轮时，用户可能已经在同一画布输入了完整的新问题。
  const preserveComposerDraft = conversationIdentityUnconfirmed.value && !loading.value
  writeConversationSelection(conversationSessionKey(props.context), 'new')
  resetConversationState(preserveComposerDraft)
}

function currentPlannerBase() {
  const context = props.context
  if (!context || typeof context.editRevision !== 'number') {
    return null
  }
  return {
    workflowId: context.workflowId,
    workflowName: context.workflowName,
    projectId: context.projectId ?? undefined,
    editRevision: context.editRevision,
    backendDefinitionId: context.backendDefinitionId ?? null,
    backendVersion: context.backendVersion ?? null,
    graphFingerprint: buildWorkflowPlannerContext(context, locale.value).graphFingerprint,
  }
}

function planBaseIsCurrent(message: CopilotMessage) {
  const current = currentPlannerBase()
  return Boolean(current
    && (message.planBaseFingerprint
      ? message.planBaseFingerprint === current.graphFingerprint
      : typeof message.planBaseRevision === 'number' && message.planBaseRevision === current.editRevision)
    && (message.planBaseVersion ?? null) === current.backendVersion)
}

function previewBaseMatches(preview: PlanPreview, base: ReturnType<typeof currentPlannerBase>) {
  return Boolean(base && base.workflowId === preview.baseWorkflowId
    && base.editRevision === preview.baseEditRevision
    && base.backendDefinitionId === preview.baseDefinitionId
    && base.backendVersion === preview.baseVersion
    && base.graphFingerprint === preview.baseFingerprint)
}

function pendingPlannerDraftContext() {
  const preview = planPreview.value
  if (!preview || preview.applied || cancelledPlanMessageId.value === preview.messageId) return undefined
  const message = messages.value.find((item) => item.id === preview.messageId)
  if (!message?.plan || message.plan.status !== 'READY' || !message.plan.recipe) return undefined
  return {
    messageId: preview.messageId,
    stale: preview.stale,
    definition: {
      id: preview.workflow.id,
      name: preview.workflow.name,
      nodes: preview.workflow.nodes.map((node) => ({
        id: node.id, kind: node.data.kind, label: node.data.label,
        config: redactCopilotValue(node.data.config),
      })),
      edges: preview.workflow.edges.map((edge) => ({
        id: edge.id, source: edge.source, target: edge.target, label: edge.label ?? '',
      })),
    },
    operations: [
      ...preview.workflow.nodes.map((node) => ({ type: 'add_node', nodeId: node.id, kind: node.data.kind, label: node.data.label })),
      ...preview.workflow.edges.map((edge) => ({ type: 'connect', source: edge.source, target: edge.target, label: edge.label ?? '' })),
    ],
    validation: {
      structurallyValid: preview.structurallyValid,
      runtimeReady: preview.runtimeReady,
      issues: [...preview.issues],
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 用已经通过脱敏的 STRING 默认值替换选项样本的第 20 项。
 * 只考虑已验证定义中短、普通的默认标量，且仅在该默认值确实位于
 * 未发送的枚举尾部时替换；不会从原始枚举尾部复制数据到模型上下文。
 */
function includeVisibleDefaultsInEnumSamples(rawDefinitions: CustomDefinition[], visible: unknown): unknown {
  if (!Array.isArray(visible)) return visible
  const sensitiveFieldName = /secret|password|token|api.?key|credential|authorization|private.?key|access.?key/i
  const ordinarySample = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
  return visible.map((visibleDefinition, definitionIndex) => {
    const rawDefinition = rawDefinitions[definitionIndex]
    if (!isRecord(rawDefinition) || !isRecord(visibleDefinition)) return visibleDefinition
    let updated: Record<string, unknown> | undefined
    for (const section of ['inputs', 'fields', 'outputs'] as const) {
      const rawFields = rawDefinition[section]
      const visibleFields = visibleDefinition[section]
      if (!Array.isArray(rawFields) || !Array.isArray(visibleFields)) continue
      let changed = false
      const nextFields = visibleFields.map((visibleField, fieldIndex) => {
        const rawField = rawFields[fieldIndex]
        if (!isRecord(rawField) || !isRecord(visibleField)) return visibleField
        const rawOptions = rawField.options
        const visibleOptions = visibleField.options
        const rawDefault = rawField.defaultValue
        const visibleDefault = visibleField.defaultValue
        if (rawField.type !== 'STRING' || typeof rawField.name !== 'string' || sensitiveFieldName.test(rawField.name)
          || !Array.isArray(rawOptions) || rawOptions.length <= 20 || rawOptions.length > 64
          || rawOptions.some(option => typeof option !== 'string')
          || !Array.isArray(visibleOptions) || visibleOptions.length !== 20
          || !rawOptions.slice(0, 20).every((option, index) => option === visibleOptions[index])
          || typeof rawDefault !== 'string' || typeof visibleDefault !== 'string' || visibleDefault !== rawDefault
          || !ordinarySample.test(visibleDefault) || visibleOptions.includes(visibleDefault)
          || !rawOptions.slice(20).some(option => option === rawDefault)) return visibleField
        changed = true
        return { ...visibleField, options: [...visibleOptions.slice(0, 19), visibleDefault] }
      })
      if (changed) {
        updated ??= { ...visibleDefinition }
        updated[section] = nextFields
      }
    }
    return updated ?? visibleDefinition
  })
}

function pendingCustomNodeDraftContext() {
  const entry = [...customNodePreviews.value.entries()].reverse()
    .find(([, draft]) => draft.status === 'pending' || draft.status === 'applying')
  if (!entry) return undefined
  const [messageId, draft] = entry
  return {
    messageId,
    baseWorkflowId: draft.base.workflowId,
    baseEditRevision: draft.base.editRevision,
    // 待确认草稿要保留到字段层级，否则模型续改时看不到 inputs/fields/outputs 与 request.headers 的精确结构；
    // 400 字符截断与密钥脱敏仍然生效。
    definition: includeVisibleDefaultsInEnumSamples(
      draft.definitions,
      redactCopilotValue(draft.definitions, '', 0, PENDING_DRAFT_REDACT_DEPTH),
    ),
    operations: redactCopilotValue((draft.canvasEdit?.operations ?? []).map((operation) =>
      operation.type === 'create_custom_node'
        ? { type: operation.type, draftId: operation.draftId }
        : operation), '', 0, PENDING_DRAFT_REDACT_DEPTH),
    validation: draft.validation,
    saved: draft.saved,
  }
}

function candidateWorkflow(
  plan: CopilotWorkflowPlan,
  messageId: string,
  base: NonNullable<ReturnType<typeof currentPlannerBase>>,
) {
  const graph = buildCopilotWorkflowPlanGraph(plan, props.context?.templates ?? [], {
    idPrefix: `copilot-plan-${messageId.replace(/[^a-zA-Z0-9-]/g, '-')}`,
  })
  return {
    id: base.workflowId,
    name: base.workflowName,
    ...(base.backendDefinitionId ? { backendDefinitionId: base.backendDefinitionId } : {}),
    ...(base.backendVersion ? { backendVersion: base.backendVersion } : {}),
    ...(base.projectId ? { projectId: base.projectId } : {}),
    nodes: graph.nodes,
    edges: graph.edges,
  } satisfies WorkflowDefinition
}

async function preparePlanPreview(message: CopilotMessage, signal?: AbortSignal) {
  if (!message.plan || message.plan.status !== 'READY' || !message.plan.recipe) {
    planPreview.value = null
    return
  }
  const base = currentPlannerBase()
  if (!base) {
    planPreview.value = null
    return
  }
  let workflow: WorkflowDefinition
  try {
    workflow = candidateWorkflow(message.plan, message.id, base)
  } catch (error) {
    planPreview.value = {
      messageId: message.id,
      baseWorkflowId: base.workflowId,
      baseEditRevision: base.editRevision,
      baseDefinitionId: base.backendDefinitionId,
      baseVersion: base.backendVersion,
      baseFingerprint: base.graphFingerprint,
      workflow: { id: base.workflowId, name: base.workflowName, nodes: [], edges: [] },
      stale: !planBaseIsCurrent(message),
      applied: false,
      structurallyValid: false,
      runtimeReady: false,
      retryApply: false,
      previewRetry: 'none',
      issues: [error instanceof Error ? error.message : t('copilot.planner.validationIssue')],
    }
    return
  }
  planPreview.value = {
    messageId: message.id,
    baseWorkflowId: base.workflowId,
    baseEditRevision: base.editRevision,
    baseDefinitionId: base.backendDefinitionId,
    baseVersion: base.backendVersion,
    baseFingerprint: base.graphFingerprint,
    workflow,
    stale: !planBaseIsCurrent(message),
    applied: false,
    structurallyValid: null,
    runtimeReady: null,
    retryApply: false,
    previewRetry: 'none',
    issues: [],
  }
  await validatePlanPreview(message, signal)
}

async function validatePlanPreview(message: CopilotMessage, signal?: AbortSignal, retryButton?: HTMLButtonElement) {
  const preview = planPreview.value
  const recipe = message.plan?.recipe
  if (!recipe || !preview || preview.messageId !== message.id || preview.stale) return
  const sequence = ++planValidationSequence
  if (retryButton) {
    planPreview.value = { ...preview, previewRetry: 'pending', issues: [] }
  }
  const settle = (result: Pick<PlanPreview, 'structurallyValid' | 'runtimeReady' | 'previewRetry' | 'issues'>) => {
    const pending = planPreview.value
    if (sequence !== planValidationSequence || !pending || pending.messageId !== message.id || pending.stale) return
    const stale = !previewBaseMatches(pending, currentPlannerBase())
    if (stale || result.previewRetry === 'none') {
      focusPlanResultBeforeRemoving(retryButton)
    }
    planPreview.value = {
      ...pending,
      ...result,
      stale,
      previewRetry: stale ? 'none' : result.previewRetry,
    }
  }
  try {
    const validation = await workflowApi.validateCopilotDraft(preview.workflow, recipe, signal)
    settle({
      structurallyValid: validation.structurallyValid,
      runtimeReady: validation.runtimeReady,
      previewRetry: 'none',
      issues: validation.issues ?? [],
    })
  } catch (error) {
    const apiError = toApiError(error, 'workflow')
    settle({
      structurallyValid: apiError.retryable ? null : false,
      runtimeReady: apiError.retryable ? null : false,
      previewRetry: apiError.retryable ? 'available' : 'none',
      issues: [apiError.message],
    })
  }
}

function focusPlanResultBeforeRemoving(trigger?: HTMLButtonElement) {
  // 仅在按钮仍持有焦点时将焦点留在同一结果区，不抢走用户已移走的焦点。
  if (trigger && document.activeElement === trigger) {
    trigger.parentElement?.focus({ preventScroll: true })
  }
}

function retryPlanPreview(message: CopilotMessage, event: MouseEvent) {
  const preview = planPreview.value
  if (interactionPending.value || preview?.previewRetry !== 'available' || preview.stale
      || !isLatestPlan(message) || !previewBaseMatches(preview, currentPlannerBase())) return
  // 只重试同一份草稿的只读校验，不发送模型请求，也不应用画布。
  void validatePlanPreview(message, undefined, event.currentTarget as HTMLButtonElement)
}

/** 发送新问题时显示新一轮；逐段更新时仅跟随原本已接近底部的读者。 */
function followChatTail(force = false) {
  const viewport = chatViewport.value
  if (!viewport || chatTailScrollQueued) return
  const top = viewport.scrollTop
  // scrollHeight/clientHeight 取整，scrollTop 可能带小数。先读取新消息渲染前的位置。
  if (!force && viewport.scrollHeight - viewport.clientHeight - top > 2) return
  const session = plannerSessionSequence
  chatTailScrollQueued = true
  void nextTick(() => {
    chatTailScrollQueued = false
    if (chatViewport.value !== viewport || session !== plannerSessionSequence
      || (!force && viewport.scrollTop + 2 < top)) return
    viewport.scrollTop = viewport.scrollHeight
  })
}

interface SendPromptOptions {
  intent?: WorkflowCopilotIntent
  requestText?: string
  action?: WorkflowCopilotActionMessage
  preserveComposerDraft?: boolean
}

async function sendPrompt(value = prompt.value, options: SendPromptOptions = {}) {
  // 回车直接进入发送逻辑，也要遵守与发送按钮相同的在途锁。
  if (interactionPending.value) return
  if (conversationHistoryModeUnknown.value) {
    // 保留读取时给出的恢复指引；会话不存在时没有历史重试入口。
    return
  }
  if (directEditMode.value && !options.intent && props.applyCanvasEdit) {
    await sendCanvasEdit(value, options)
    return
  }
  if (plannerMode.value && !options.intent) {
    await sendWorkflowPlan(value, options)
    return
  }
  const text = value.trim()
  if (!text) {
    return
  }
  beginConversationInteraction()
  const intent = options.intent ?? (props.context ? 'freeform-workflow-question' : undefined)
  const requestText = options.requestText?.trim() || (
    intent ? `${text}\n\n${workflowCopilotPrompt(intent)}` : text
  )
  const sessionAtStart = plannerSessionSequence
  const turn = ++streamingChatTurnSequence
  messages.value.push({
    id: `copilot-chat-user-${turn}`,
    role: 'user',
    content: text,
    createdAt: nowText(),
  })
  if (!options.preserveComposerDraft) prompt.value = ''
  loading.value = true
  const assistantMessageId = `copilot-stream-${turn}`
  messages.value.push({
    id: assistantMessageId,
    role: 'assistant',
    content: '',
    createdAt: nowText(),
    action: options.action,
  })
  followChatTail(true)
  const controller = new AbortController()
  chatController.value = controller
  streamingChatMessageId.value = assistantMessageId
  const scope = { workflowId: props.context?.workflowId, key: conversationSessionKey(props.context) }
  streamingChatScope = scope
  const stillCurrent = () => !controller.signal.aborted && chatController.value === controller
    && sessionAtStart === plannerSessionSequence && streamingChatScope === scope
    && scope.workflowId === props.context?.workflowId && scope.key === conversationSessionKey(props.context)
  if (!conversationId.value) {
    // 先记住未确认状态；断线或关闭后不把未知会话悄悄当成可续聊的新会话。
    conversationIdentityUnconfirmed.value = true
    writeConversationSelection(scope.key, UNCONFIRMED_CONVERSATION)
  }
  try {
    const model = selectedModel.value
    const assistantMessage = await copilotApi.stream(requestText, {
      conversationId: conversationId.value,
      workflowId: props.context?.workflowId,
      projectId: props.context?.projectId ? String(props.context.projectId) : undefined,
      displayPrompt: text,
      provider: providerTypeOf(model?.providerId),
      model: model?.name,
      context: intent && props.context
        ? buildWorkflowCopilotContext(intent, props.context)
        : undefined,
      signal: controller.signal,
      onConversation: (id) => {
        if (!stillCurrent()) return
        rememberConversation(id)
      },
      onDelta: (delta) => {
        if (!stillCurrent()) return
        const index = messages.value.findIndex((message) => message.id === assistantMessageId)
        const current = index >= 0 ? messages.value[index] : undefined
        if (current) {
          messages.value[index] = {
            ...current,
            content: current.content + delta,
          }
          followChatTail()
        }
      },
    })
    if (!stillCurrent()) return
    const assistantMessageIndex = messages.value.findIndex((message) => message.id === assistantMessageId)
    rememberConversation(assistantMessage.conversationId ?? conversationId.value)
    const current = assistantMessageIndex >= 0 ? messages.value[assistantMessageIndex] : undefined
    if (current) {
      // 建议在流式回复中已可点击，最终消息替换本地 ID 时保留添加回执。
      const result = canvasActionResults.value.get(assistantMessageId)
      if (result !== undefined && assistantMessage.id !== assistantMessageId) {
        canvasActionResults.value.delete(assistantMessageId)
        canvasActionResults.value.set(assistantMessage.id, result)
      }
      messages.value[assistantMessageIndex] = {
        ...current,
        ...assistantMessage,
        action: options.action,
      }
      followChatTail()
    }
  } catch (error) {
    if (!stillCurrent()) return
    const assistantMessageIndex = messages.value.findIndex((message) => message.id === assistantMessageId)
    const apiError = toApiError(error, 'ai')
    const current = assistantMessageIndex >= 0 ? messages.value[assistantMessageIndex] : undefined
    if (current) {
      // 传输失败是本轮状态，不是模型生成内容；代码块中断时也不能把提示混入代码。
      chatErrors.value.set(assistantMessageId, t('copilot.sendFailed', { message: apiError.message }))
      followChatTail()
    }
  } finally {
    if (chatController.value === controller && sessionAtStart === plannerSessionSequence) {
      finishStreamingChat()
    }
  }
}

function finishStreamingChat() {
  chatController.value = null
  streamingChatScope = null
  streamingChatMessageId.value = null
  loading.value = false
  if (conversationIdentityUnconfirmed.value) historyNotice.value = t('copilot.historyIdentityUnconfirmed')
}

function stopStreamingChat(event: MouseEvent) {
  const controller = chatController.value
  const id = streamingChatMessageId.value
  if (!controller || !id) return
  controller.abort()
  stoppedChatMessageIds.value.add(id)
  finishStreamingChat()
  followChatTail()
  if (event.currentTarget === document.activeElement) promptInput.value?.focus({ preventScroll: true })
}

function setDirectEditMode(enabled: boolean) {
  if (interactionPending.value) return
  // 用户主动选模式后，迟到的历史不允许再覆盖这次选择。
  explicitModeChoiceSequence += 1
  conversationHistoryModeUnknown.value = false
  historyRetryAvailable.value = false
  beginConversationInteraction()
  directEditMode.value = enabled
  leavePlannerMode()
}

async function sendCanvasEdit(value = prompt.value, options: Pick<SendPromptOptions, 'preserveComposerDraft'> = {}) {
  const text = value.trim()
  if (conversationHistoryModeUnknown.value) return
  if (!text || interactionPending.value || canvasEditSizeBlocked.value || !props.context || !props.applyCanvasEdit) return
  const snapshot: WorkflowCopilotSnapshot = JSON.parse(JSON.stringify(props.context))
  const scopeKeyAtStart = conversationSessionKey(props.context)
  const conversationIdAtStart = conversationId.value
  const base = currentPlannerBase()
  if (!base) return
  const pendingDraft = pendingCustomNodeDraftContext()
  beginConversationInteraction()
  const session = plannerSessionSequence
  const controller = new AbortController()
  chatController.value = controller
  loading.value = true
  if (!options.preserveComposerDraft) prompt.value = ''
  plannerMode.value = false
  const pendingId = `canvas-edit-${Date.now()}`
  canvasEditPendingId.value = pendingId
  let responseMessageId = pendingId
  messages.value.push({ id: `user-${Date.now()}`, role: 'user', content: text, createdAt: nowText() })
  messages.value.push({ id: pendingId, role: 'assistant', content: t('copilot.editor.working'), createdAt: nowText() })
  const isCurrentRequest = () => chatController.value === controller
    && canvasEditPendingId.value === responseMessageId
    && session === plannerSessionSequence
    && props.context?.workflowId === snapshot.workflowId
    && scopeKeyAtStart === conversationSessionKey(props.context)
  const stillCurrent = () => !controller.signal.aborted && isCurrentRequest()
  try {
    const model = selectedModel.value
    const response = await copilotApi.editCanvas(text, {
      conversationId: conversationIdAtStart, workflowId: snapshot.workflowId,
      projectId: snapshot.projectId ? String(snapshot.projectId) : undefined,
      provider: providerTypeOf(model?.providerId), model: model?.name,
      context: {
        ...buildCanvasEditContext(snapshot, locale.value),
        capabilities: { customNodeDrafts: Boolean(props.saveCustomNodeDrafts) },
        ...(pendingDraft ? { pendingDraft } : {}),
        selectedModel: { provider: providerTypeOf(model?.providerId), model: model?.name },
        availableModels: availableModels.value.map((item) => ({ provider: providerTypeOf(item.providerId), model: item.name })),
      }, signal: controller.signal,
    })
    if (!stillCurrent()) return
    const index = messages.value.findIndex((message) => message.id === pendingId)
    if (index < 0) return
    rememberConversation(response.message.conversationId)
    messages.value[index] = response.message
    responseMessageId = response.message.id
    canvasEditPendingId.value = responseMessageId
    if (response.edit.status !== 'READY') return
    if (hasCustomNodeDraftOperations(response.edit)) {
      if (!props.saveCustomNodeDrafts) throw new Error('当前编辑器不支持保存自定义节点草稿。')
      const prepared = prepareCustomNodeDraft(response.edit, snapshot)
      if (!prepared.ok) throw new Error(prepared.error)
      customNodePreviews.value.set(responseMessageId, {
        definitions: prepared.definitions, canvasEdit: prepared.canvasEdit, snapshot, base,
        status: 'pending', saved: false, error: '', validation: null,
      })
      return
    }
    const candidate = compileCanvasEdit(snapshot, response.edit)
    if (!candidate.ok) throw new Error(candidate.error)
    const graph: WorkflowDefinition = {
      id: snapshot.workflowId, name: snapshot.workflowName,
      backendDefinitionId: snapshot.backendDefinitionId ?? undefined, backendVersion: snapshot.backendVersion ?? undefined,
      projectId: snapshot.projectId ?? undefined, nodes: candidate.nodes, edges: candidate.edges,
    }
    const validation = await workflowApi.validateCanvasEdit(graph, controller.signal)
    if (!stillCurrent()) return
    const current = currentPlannerBase()
    if (!current || current.editRevision !== base.editRevision || current.backendDefinitionId !== base.backendDefinitionId
      || current.backendVersion !== base.backendVersion || current.graphFingerprint !== base.graphFingerprint) {
      throw new Error(t('copilot.editor.stale'))
    }
    if (!validation.structurallyValid) throw new Error(validation.issues.join('；') || t('copilot.editor.invalid'))
    const applied = props.applyCanvasEdit({
      baseWorkflowId: base.workflowId, baseEditRevision: base.editRevision,
      baseDefinitionId: base.backendDefinitionId, baseVersion: base.backendVersion,
      nodes: candidate.nodes, edges: candidate.edges,
    })
    if (!applied) throw new Error(t('copilot.editor.stale'))
    canvasEditResults.value.set(response.message.id, {
      success: true,
      text: t('copilot.editor.applied', { count: response.edit.operations.length })
        + (validation.runtimeReady ? '' : `\n${t('copilot.editor.runtimeWarning')} ${validation.issues.join('；')}`),
    })
  } catch (error) {
    if (!isCurrentRequest()) return
    if (!controller.signal.aborted && responseMessageId === pendingId
        && conversationIdAtStart === undefined && conversationId.value === undefined) {
      const failedTurnConversationId = canvasEditFailureConversationId(error)
      if (failedTurnConversationId) rememberConversation(failedTurnConversationId)
    }
    const message = messages.value.find((item) => item.id === responseMessageId)
    if (message?.role === 'assistant') {
      const reason = controller.signal.aborted ? t('copilot.editor.cancelled') : toApiError(error, 'ai').message
      if (message.id === pendingId) message.content = reason
      canvasEditResults.value.set(message.id, { success: false, text: t('copilot.editor.notApplied', { reason }) })
    }
  } finally {
    if (chatController.value === controller) { chatController.value = null; canvasEditPendingId.value = null; loading.value = false }
  }
}

function cancelCanvasEdit() {
  chatController.value?.abort()
  const message = messages.value.find((item) => item.id === canvasEditPendingId.value)
  if (message) {
    message.content = t('copilot.editor.cancelled')
    canvasEditResults.value.set(message.id, { success: false, text: t('copilot.editor.cancelled') })
  }
}

function customNodeBaseIsCurrent(preview: CustomNodePreview) {
  const current = currentPlannerBase()
  return Boolean(current && current.workflowId === preview.base.workflowId
    && current.editRevision === preview.base.editRevision
    && current.backendDefinitionId === preview.base.backendDefinitionId
    && current.backendVersion === preview.base.backendVersion
    && current.graphFingerprint === preview.base.graphFingerprint)
}

function cancelCustomNodeDraft(messageId: string) {
  const preview = customNodePreviews.value.get(messageId)
  if (!preview || preview.status === 'applied' || preview.status === 'cancelled') return
  if (preview.status === 'applying') customNodeController?.abort()
  preview.status = 'cancelled'
  preview.error = ''
}

async function confirmCustomNodeDraft(messageId: string) {
  const preview = customNodePreviews.value.get(messageId)
  if (!preview || preview.status !== 'pending' || interactionPending.value || !props.saveCustomNodeDrafts) return
  if (!customNodeBaseIsCurrent(preview)) { preview.error = t('copilot.editor.stale'); return }
  const session = plannerSessionSequence
  const controller = new AbortController()
  customNodeController = controller
  savingCustomNodeDraft.value = true
  preview.status = 'applying'
  preview.error = ''
  const stillCurrent = () => !controller.signal.aborted && session === plannerSessionSequence
    && customNodePreviews.value.get(messageId) === preview
  const ensureCurrent = () => {
    if (!stillCurrent()) throw new DOMException('草稿确认已取消', 'AbortError')
    if (!customNodeBaseIsCurrent(preview)) throw new Error(t('copilot.editor.stale'))
  }
  try {
    // 校验的是待保存模板的准确快照；仅请求结构验证，不启动工作流。
    const snapshot = JSON.parse(JSON.stringify(preview.snapshot)) as WorkflowCopilotSnapshot
    snapshot.templates = [...snapshot.templates.filter((template) => !preview.definitions.some((definition) => {
      const existing = template.config.customDefinition as CustomDefinition | undefined
      return existing && customDefinitionKey(existing) === customDefinitionKey(definition)
    })), ...preview.definitions.map((definition) => customNodeTemplate(definition,
      snapshot.templates.find((template) => !template.config.customDefinition && template.kind === (definition.kind === 'API' ? 'http-request' : 'code'))))]
    // 候选结构来自生成时的整图快照；快照里的运行状态是旧值，
    // 最终提交画布时由 store 按当前画布的最新运行信息协调，不在这里刷新快照。
    const candidate = preview.canvasEdit ? compileCanvasEdit(snapshot, preview.canvasEdit) : null
    if (candidate && !candidate.ok) throw new Error(candidate.error)
    const validation = candidate?.ok ? await workflowApi.validateCanvasEdit({
      id: snapshot.workflowId, name: snapshot.workflowName,
      backendDefinitionId: snapshot.backendDefinitionId ?? undefined, backendVersion: snapshot.backendVersion ?? undefined,
      projectId: snapshot.projectId ?? undefined, nodes: candidate.nodes, edges: candidate.edges,
    }, controller.signal) : null
    preview.validation = validation
      ? { structurallyValid: validation.structurallyValid, runtimeReady: validation.runtimeReady, issues: [...validation.issues] }
      : null
    ensureCurrent()
    if (validation && !validation.structurallyValid) throw new Error(validation.issues.join('；') || t('copilot.editor.invalid'))
    if (!preview.saved) {
      await props.saveCustomNodeDrafts(JSON.parse(JSON.stringify(preview.definitions)) as CustomDefinition[], controller.signal)
      // 写入已完成即记录结果；随后取消也不会误报模板未保存。
      preview.saved = true
    }
    ensureCurrent()
    if (candidate?.ok) {
      const applied = props.applyCanvasEdit?.({
        baseWorkflowId: preview.base.workflowId, baseEditRevision: preview.base.editRevision,
        baseDefinitionId: preview.base.backendDefinitionId, baseVersion: preview.base.backendVersion,
        nodes: candidate.nodes, edges: candidate.edges,
      })
      if (!applied) throw new Error('模板已保存，画布尚未应用。请重试；画布若已改变，请重新生成草稿。')
    }
    preview.status = 'applied'
    canvasEditResults.value.set(messageId, {
      success: true,
      text: candidate ? '模板已保存到本机库，已按 ID 和版本添加到画布，尚未运行。' : '模板已保存到本机库，可从自定义节点列表添加。',
    })
    if (validation && !validation.runtimeReady) {
      canvasEditResults.value.get(messageId)!.text += `\n${t('copilot.editor.runtimeWarning')} ${validation.issues.join('；')}`
    }
  } catch (error) {
    if (stillCurrent()) {
      preview.status = 'pending'
      preview.error = `${preview.saved ? '模板已保存，画布尚未应用。' : ''}${toApiError(error, 'ai').message}`
      if (!preview.validation) {
        preview.validation = { structurallyValid: false, runtimeReady: false, issues: [preview.error] }
      }
    }
  } finally {
    if (customNodeController === controller) {
      customNodeController = null
      savingCustomNodeDraft.value = false
    }
  }
}

async function sendWorkflowPlan(value = prompt.value, options: Pick<SendPromptOptions, 'preserveComposerDraft'> = {}) {
  const text = value.trim()
  if (conversationHistoryModeUnknown.value) return
  if (!text || interactionPending.value || !props.context) return
  const base = currentPlannerBase()
  if (!base) return
  const pendingDraft = pendingPlannerDraftContext()
  const previousPreview = planPreview.value
  beginConversationInteraction()
  enterPlannerMode()
  cancelledPlanMessageId.value = null
  messages.value.push({
    id: `user-${Date.now()}`,
    role: 'user',
    content: text,
    createdAt: nowText(),
  })
  if (!options.preserveComposerDraft) prompt.value = ''
  loading.value = true
  planPreview.value = null
  const assistantMessageId = `copilot-plan-pending-${Date.now()}`
  plannerPendingMessageId.value = assistantMessageId
  messages.value.push({
    id: assistantMessageId,
    role: 'assistant',
    content: '',
    createdAt: nowText(),
  })
  const controller = new AbortController()
  plannerController.value = controller
  const plannerSessionAtStart = plannerSessionSequence
  const workflowIdAtStart = base.workflowId
  const scopeKeyAtStart = conversationSessionKey(props.context)
  const conversationIdAtStart = conversationId.value
  const sameSession = () => plannerSessionAtStart === plannerSessionSequence
    && workflowIdAtStart === props.context?.workflowId
    && scopeKeyAtStart === conversationSessionKey(props.context)
  try {
    const model = selectedModel.value
    const assistantMessage = await copilotApi.planWorkflow(text, {
      conversationId: conversationId.value,
      workflowId: base.workflowId,
      projectId: base.projectId ? String(base.projectId) : undefined,
      provider: providerTypeOf(model?.providerId),
      model: model?.name,
      context: {
        ...buildWorkflowPlannerContext(props.context, locale.value),
        ...(pendingDraft ? { pendingDraft } : {}),
      },
      signal: controller.signal,
    })
    if (!sameSession()) return
    const assistantMessageIndex = messages.value.findIndex((message) => message.id === assistantMessageId)
    if (controller.signal.aborted) {
      if (assistantMessageIndex >= 0) {
        messages.value[assistantMessageIndex] = {
          ...messages.value[assistantMessageIndex],
          content: t('copilot.planner.cancelled'),
        }
      }
      return
    }
    if (assistantMessageIndex < 0) return
    rememberConversation(assistantMessage.conversationId)
    messages.value[assistantMessageIndex] = assistantMessage
    plannerPendingMessageId.value = null
    if (assistantMessage.plan?.status === 'READY') {
      await preparePlanPreview(assistantMessage, controller.signal)
    } else {
      planPreview.value = null
    }
  } catch (error) {
    if (!sameSession()) return
    const assistantMessageIndex = messages.value.findIndex((message) => message.id === assistantMessageId)
    const current = assistantMessageIndex >= 0 ? messages.value[assistantMessageIndex] : undefined
    if (controller.signal.aborted) {
      if (current) {
        messages.value[assistantMessageIndex] = {
          ...current,
          content: t('copilot.planner.cancelled'),
        }
      }
    } else if (current) {
      const apiError = toApiError(error, 'ai')
      if (sameSession() && conversationIdAtStart === undefined
          && conversationId.value === conversationIdAtStart && apiError.workflowPlanConversationId) {
        rememberConversation(apiError.workflowPlanConversationId)
      }
      const restorePrevious = apiError.retryable && plannerController.value === controller
        && plannerPendingMessageId.value === assistantMessageId && plannerMode.value && !planPreview.value
        && previousPreview && !previousPreview.applied && !previousPreview.stale
        && previousPreview.structurallyValid && previousPreview.runtimeReady
        && latestPlanMessage.value?.id === previousPreview.messageId
        && previewBaseMatches(previousPreview, currentPlannerBase())
      if (restorePrevious && previousPreview) {
        // 旧最终校验的点击意图已被本轮规划取代；恢复内容，不恢复旧请求的预览引用。
        planPreview.value = { ...previousPreview }
      }
      const failure = t('copilot.sendFailed', { message: apiError.message })
      messages.value[assistantMessageIndex] = {
        ...current,
        content: restorePrevious ? `${failure}\n\n${t('copilot.planner.previousPreviewRetained')}` : failure,
      }
    }
  } finally {
    if (plannerController.value === controller && plannerSessionAtStart === plannerSessionSequence) {
      plannerController.value = null
      plannerPendingMessageId.value = null
      loading.value = false
    }
  }
}

function cancelWorkflowPlan(rememberDismissal = false) {
  const messageId = planPreview.value?.messageId ?? plannerPendingMessageId.value
  if (messageId) {
    const index = messages.value.findIndex((message) => message.id === messageId)
    if (index >= 0) {
      messages.value[index] = {
        ...messages.value[index],
        content: `${messages.value[index].content}${messages.value[index].content ? '\n' : ''}${t('copilot.planner.cancelled')}`,
      }
      if (messages.value[index].plan) {
        cancelledPlanMessageId.value = messageId
        // 明确取消已收到的方案才有可恢复的 ID；仅关闭面板或切换模式不会记录。
        if (rememberDismissal && conversationId.value) {
          writeConversationSelection(cancelledPlanSessionKey(conversationId.value), messageId)
        }
      }
    }
  }
  planValidationSequence += 1
  planPreview.value = null
  plannerController.value?.abort()
  plannerController.value = null
  plannerPendingMessageId.value = null
  loading.value = false
}

function leavePlannerMode() {
  if (plannerController.value) {
    cancelWorkflowPlan()
  }
  plannerMode.value = false
  planPreview.value = null
}

async function runQuickAction(intent: WorkflowCopilotIntent, label: string) {
  if (shortcutSendBlocked.value) return
  if (directEditMode.value && intent === 'draft-media-summary-workflow' && props.applyCanvasEdit) {
    await sendCanvasEdit(t('copilot.editor.designRequest'), { preserveComposerDraft: true })
    return
  }
  if (intent === 'draft-media-summary-workflow') {
    await sendWorkflowPlan(label, { preserveComposerDraft: true })
    return
  }
  // 问答快捷操作只发送一轮对话；不退出规划或丢弃正在修改的预览。
  let action: WorkflowCopilotActionMessage | undefined
  if (intent === 'suggest-next-node' && props.context) {
    const recommendation = recommendNextNodeAction(props.context)
    action = recommendation ? actionMessageFor(recommendation) : undefined
  }
  await sendPrompt(label, {
    intent,
    requestText: `${label}\n\n${workflowCopilotPrompt(intent)}`,
    action,
    preserveComposerDraft: true,
  })
}

function applyCanvasAction(message: CopilotMessage) {
  if (!message.action || !props.applyCanvasAction || canvasActionResults.value.get(message.id) === true) {
    return
  }
  canvasActionResults.value.set(message.id, props.applyCanvasAction(message.action.payload))
}

async function applyWorkflowPlan(message: CopilotMessage, event: MouseEvent) {
  const preview = planPreview.value
  const current = currentPlannerBase()
  if (!message.plan || message.plan.status !== 'READY' || !message.plan.recipe
      || !preview || preview.messageId !== message.id || preview.applied || applyingPlan.value
      || !preview.structurallyValid || !preview.runtimeReady) {
    return
  }
  const trigger = event.currentTarget as HTMLButtonElement
  const markStale = () => {
    focusPlanResultBeforeRemoving(trigger)
    planPreview.value = { ...preview, stale: true, retryApply: false, previewRetry: 'none', issues: [t('copilot.planner.stale')] }
  }
  if (!current || preview.stale || !planBaseIsCurrent(message)) {
    markStale()
    return
  }
  const sessionAtStart = plannerSessionSequence
  const ownsPreview = () => sessionAtStart === plannerSessionSequence
    && applyingPlanPreview.value === preview && planPreview.value === preview
  const previewBaseIsCurrent = () => !planPreview.value?.stale
    && previewBaseMatches(preview, currentPlannerBase())
  applyingPlanPreview.value = preview
  let awaitingValidation = true
  try {
    const validation = await workflowApi.validateCopilotDraft(preview.workflow, message.plan.recipe)
    awaitingValidation = false
    if (!ownsPreview()) return
    if (!previewBaseIsCurrent()) {
      markStale()
      return
    }
    if (!validation.structurallyValid || !validation.runtimeReady) {
      focusPlanResultBeforeRemoving(trigger)
      planPreview.value = {
        ...preview,
        structurallyValid: validation.structurallyValid,
        runtimeReady: validation.runtimeReady,
        retryApply: false,
        issues: validation.issues?.length ? validation.issues : [t('copilot.planner.runtimeUnavailable')],
      }
      return
    }
    const draft: CopilotWorkflowDraftApplyRequest = {
      baseWorkflowId: preview.baseWorkflowId,
      baseEditRevision: preview.baseEditRevision,
      baseDefinitionId: preview.baseDefinitionId,
      baseVersion: preview.baseVersion,
      nodes: preview.workflow.nodes,
      edges: preview.workflow.edges,
    }
    if (!props.applyWorkflowDraft?.(draft)) {
      markStale()
      return
    }
    focusPlanResultBeforeRemoving(trigger)
    planPreview.value = {
      ...preview,
      applied: true,
      structurallyValid: validation.structurallyValid,
      runtimeReady: validation.runtimeReady,
      retryApply: false,
      issues: [],
    }
    const index = messages.value.findIndex((item) => item.id === message.id)
    if (index >= 0) {
      messages.value[index] = {
        ...messages.value[index],
        content: `${messages.value[index].content}\n${t('copilot.planner.applied')}`,
      }
    }
  } catch (error) {
    if (!ownsPreview()) return
    if (!previewBaseIsCurrent()) {
      markStale()
      return
    }
    const apiError = toApiError(error, 'workflow')
    // 网络失败不是结构无效；仅保留原预览供再校验，不把它当作最终校验通过。
    const retryApply = awaitingValidation && apiError.retryable
    if (!retryApply) focusPlanResultBeforeRemoving(trigger)
    planPreview.value = {
      ...preview,
      ...(retryApply ? {} : { structurallyValid: false, runtimeReady: false }),
      retryApply,
      issues: [apiError.message],
    }
  } finally {
    // 只能释放本次请求的锁，不能解锁后来开始的新预览应用。
    if (applyingPlanPreview.value === preview) applyingPlanPreview.value = null
  }
}

function isLatestPlan(message: CopilotMessage) {
  return latestPlanMessage.value?.id === message.id
}

function actionButtonLabel(message: CopilotMessage) {
  if (!message.action) {
    return ''
  }
  if (canvasActionResults.value.get(message.id) === true) {
    return t('copilot.actions.applied')
  }
  const action = message.action.payload
  return t(message.action.labelKey, { node: t(`workflow.catalog.items.${action.nodeKind}.label`) })
}

let previousConversationScope: typeof props.context = props.context

watch(() => conversationSessionKey(props.context), () => {
  const nextScopeKey = conversationSessionKey(props.context)
  const previousScope = previousConversationScope
  previousConversationScope = props.context
  // 草稿保存成功后 workflowId 会从 new 变成真实 id，导致会话作用域键变化。
  // 此时对话本身仍然有效，不能 reset 清空——否则用户刚发出的聊天记录会瞬间消失。
  // 只把当前会话选择写到新作用域，让后续刷新/重进能接续同一段对话。
  if (shouldCarryDraftSelection(previousScope, props.context)) {
    const controller = chatController.value
    const pendingId = canvasEditPendingId.value
    if (controller && pendingId && !controller.signal.aborted) {
      // 首次保存改变候选的版本基线，结束本次直接编辑，不重新绑定旧会话或应用旧候选。
      controller.abort()
      chatController.value = null
      canvasEditPendingId.value = null
      loading.value = false
      const index = messages.value.findIndex((message) => message.id === pendingId)
      const message = messages.value[index]
      const reason = t('copilot.editor.savedDuringEdit')
      if (message) {
        // 本地占位消息还没有模型正文；已收到的模型说明则保留并另附未应用回执。
        if (message.id.startsWith('canvas-edit-')) message.content = ''
        canvasEditResults.value.set(message.id, { success: false, text: reason })
        const request = messages.value[index - 1]
        if (!prompt.value && request?.role === 'user') prompt.value = request.content
      }
      conversationId.value = undefined
      writeConversationSelection(nextScopeKey, 'new')
    }
    const pendingPlanId = plannerPendingMessageId.value
    const planController = plannerController.value
    if (planController && pendingPlanId && !planController.signal.aborted) {
      // 旧草稿的在途规划不能绑定到首存后的 ID；立即恢复输入而不是等旧请求结束。
      planController.abort()
      plannerController.value = null
      plannerPendingMessageId.value = null
      loading.value = false
      const index = messages.value.findIndex((message) => message.id === pendingPlanId)
      const message = messages.value[index]
      if (message) {
        message.content = presentationText('savedDuringPlan')
        const request = messages.value[index - 1]
        if (!prompt.value && request?.role === 'user') prompt.value = request.content
      }
      conversationId.value = undefined
      writeConversationSelection(nextScopeKey, 'new')
    }
    if (controller && streamingChatMessageId.value && streamingChatScope && !controller.signal.aborted) {
      // 普通聊天不生成画布候选；同一草稿首存只迁移接收归属，不能丢掉后续正文或错误。
      streamingChatScope.workflowId = props.context?.workflowId
      streamingChatScope.key = nextScopeKey
      if (conversationIdentityUnconfirmed.value) writeConversationSelection(nextScopeKey, UNCONFIRMED_CONVERSATION)
    }
    if (conversationId.value) {
      writeConversationSelection(nextScopeKey, conversationId.value)
    }
    return
  }
  resetConversationState()
  void loadConversationHistory()
})

watch(() => [
  props.context?.editRevision,
  props.context?.backendDefinitionId,
  props.context?.backendVersion,
  props.context ? buildWorkflowPlannerContext(props.context, locale.value).graphFingerprint : '',
], () => {
  const preview = planPreview.value
  const base = currentPlannerBase()
  if (preview && !preview.applied && base && !previewBaseMatches(preview, base)) {
    const active = document.activeElement
    if (active instanceof HTMLButtonElement && active.dataset.planApplyMessage === preview.messageId
      && chatViewport.value?.contains(active)) focusPlanResultBeforeRemoving(active)
    planPreview.value = { ...preview, stale: true, retryApply: false, previewRetry: 'none', issues: [t('copilot.planner.stale')] }
  }
})

onBeforeUnmount(() => {
  customNodeController?.abort()
  panelDisposed = true
  conversationLoadSequence += 1
  plannerSessionSequence += 1
  planValidationSequence += 1
  plannerController.value?.abort()
  chatController.value?.abort()
})

const historyNoticeRegion = ref<HTMLDivElement | null>(null)
const historyRetrySelector = '[data-testid="copilot-history-retry"]'
let historyRetryFocusSequence: number | undefined

watch(conversationSelectionPending, (pending) => {
  const region = historyNoticeRegion.value
  if (pending) {
    // 已选会话重试会暂时移除按钮；仅接管由该按钮持有的焦点。
    const retry = region?.querySelector(historyRetrySelector)
    if (historyNotice.value && region && retry && retry === document.activeElement) {
      historyRetryFocusSequence = conversationLoadSequence
      region.focus({ preventScroll: true })
    }
    return
  }
  const sequence = historyRetryFocusSequence
  historyRetryFocusSequence = undefined
  if (!region || sequence !== conversationLoadSequence || document.activeElement !== region) return
  if (!historyRetryAvailable.value) {
    // 提示可能随成功回执消失；输入草稿与焦点一起留在当前会话。
    promptInput.value?.focus({ preventScroll: true })
    return
  }
  void nextTick(() => {
    if (!panelDisposed && sequence === conversationLoadSequence && document.activeElement === region) {
      region.querySelector<HTMLButtonElement>(historyRetrySelector)?.focus({ preventScroll: true })
    }
  })
}, { flush: 'sync' })

onMounted(() => {
  void loadModels()
  void loadConversationHistory()
})
</script>

<template>
  <aside class="flex h-full min-h-0 bg-white">
    <div class="flex min-h-0 w-full flex-col">
      <div class="flex h-14 items-center justify-between border-b border-app-border px-4">
        <div class="flex items-center gap-2">
          <span class="grid h-8 w-8 place-items-center rounded-md bg-ai-soft text-ai">
            <Sparkles class="h-4 w-4" />
          </span>
          <div>
            <p class="text-sm font-semibold text-text-primary">{{ t('copilot.title') }}</p>
            <p class="text-xs text-text-muted">{{ t('copilot.subtitle') }}</p>
          </div>
        </div>
        <div class="flex items-center gap-1">
        <button type="button" class="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-text-secondary transition hover:bg-ai-soft hover:text-ai" :title="t('copilot.newConversationHint')" @click="startNewConversation">
          <SquarePen class="h-3.5 w-3.5" />
          {{ t('copilot.newConversation') }}
        </button>
        <button
          type="button"
          class="grid h-9 w-9 place-items-center rounded-md border border-transparent text-text-secondary transition hover:border-app-border hover:bg-app-muted hover:text-text-primary"
          :title="t('copilot.close')"
          @click="emit('close')"
        >
          <PanelRightClose class="h-4 w-4" />
        </button>
        </div>
      </div>

      <div class="flex flex-wrap gap-2 border-b border-app-border px-4 py-3">
        <div v-if="props.applyCanvasEdit" class="mb-1 flex w-full rounded-lg bg-app-muted p-1" role="group" :aria-label="t('copilot.editor.modeLabel')">
          <button type="button" class="flex-1 rounded-md px-3 py-1.5 text-xs font-medium" :class="!directEditMode ? 'bg-white text-text-primary shadow-sm' : 'text-text-muted'" :aria-pressed="!directEditMode" :disabled="interactionPending" @click="setDirectEditMode(false)">{{ t('copilot.editor.chatMode') }}</button>
          <button type="button" class="flex-1 rounded-md px-3 py-1.5 text-xs font-medium" :class="directEditMode ? 'bg-white text-ai shadow-sm' : 'text-text-muted'" :aria-pressed="directEditMode" :disabled="interactionPending" @click="setDirectEditMode(true)">{{ t('copilot.editor.editMode') }}</button>
        </div>
        <button
          v-for="item in quickActions"
          :key="item.intent"
          type="button"
          class="rounded-md border border-app-border bg-app-muted px-2.5 py-1.5 text-xs text-text-secondary transition hover:border-ai/30 hover:bg-ai-soft hover:text-ai disabled:opacity-55"
          :class="interactionPending ? 'disabled:cursor-wait' : 'disabled:cursor-not-allowed'"
          :aria-describedby="sendDescription(item.intent === 'draft-media-summary-workflow')"
          :disabled="shortcutSendBlocked || (canvasEditSizeBlocked && item.intent === 'draft-media-summary-workflow')"
          @click="runQuickAction(item.intent, item.label)"
        >
          {{ item.label }}
        </button>
      </div>

      <div ref="chatViewport" class="min-h-0 flex-1 space-y-3 overflow-y-auto bg-app-bg2 p-4">
        <div v-if="historyNotice" ref="historyNoticeRegion" tabindex="-1" :aria-busy="conversationSelectionPending || undefined" class="rounded-md border border-status-warning/30 bg-amber-50 p-3 text-xs text-text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-ai" role="status">
          {{ historyNotice }}
          <button
            v-if="historyRetryAvailable"
            type="button"
            ref="historyRetryButton"
            data-testid="copilot-history-retry"
            class="ml-2 font-semibold underline aria-disabled:cursor-wait aria-disabled:opacity-55"
            :disabled="interactionPending"
            :aria-disabled="historyRetryPending || undefined"
            @click="retryConversationHistory"
          >{{ t('common.retry') }}</button>
        </div>
        <article
          v-for="message in messages"
          :key="message.id"
          class="rounded-lg border p-3 text-sm leading-6 shadow-sm"
          :class="
            message.role === 'assistant'
              ? 'border-ai/15 bg-white text-text-primary'
              : 'ml-6 border-primary/20 bg-primary text-white'
          "
        >
          <div class="mb-1 flex items-center justify-between text-[11px]" :class="message.role === 'assistant' ? 'text-text-muted' : 'text-blue-100'">
            <span>{{ message.role === 'assistant' ? t('copilot.assistant') : t('copilot.user') }}</span>
            <span>{{ message.createdAt }}</span>
          </div>
          <div v-if="message.role === 'assistant'" class="copilot-markdown [overflow-wrap:anywhere]" v-html="renderCopilotMarkdown(message.content)" />
          <p v-else class="whitespace-pre-line [overflow-wrap:anywhere]">{{ message.content }}</p>
          <p v-if="stoppedChatMessageIds.has(message.id)" class="mt-2 text-xs text-text-muted" role="status">{{ presentationText('chatStopped') }}</p>
          <p v-if="chatErrors.has(message.id)" data-testid="copilot-chat-error" class="mt-2 whitespace-pre-line [overflow-wrap:anywhere] text-xs text-status-error" role="status">{{ chatErrors.get(message.id) }}</p>
          <p v-if="canvasEditResults.has(message.id)" class="mt-2 whitespace-pre-line rounded-md border px-2.5 py-2 text-xs leading-5" :class="canvasEditResults.get(message.id)?.success ? 'border-status-success/25 bg-green-50 text-status-success' : 'border-status-warning/30 bg-amber-50 text-status-warning'" role="status">
            {{ canvasEditResults.get(message.id)?.text }}
          </p>
          <section v-if="customNodePreviews.has(message.id)" data-testid="custom-node-preview" class="mt-3 space-y-3 rounded-md border border-app-border bg-app-bg2 p-3 text-xs leading-5" aria-label="自定义节点草稿预览">
            <p class="font-semibold text-text-primary">自定义节点草稿 · 请预览后确认</p>
            <p class="text-text-secondary">确认后保存到当前浏览器的本机模板库，并应用下方画布修改。此操作不会发送 API 请求、执行代码或启用 Python 运行时。</p>
            <div v-for="definition in customNodePreviews.get(message.id)!.definitions" :key="customDefinitionKey(definition)" class="space-y-2">
              <p class="font-medium">{{ definition.name }} · {{ customDefinitionKey(definition) }} · {{ definition.kind === 'CODE' ? 'Python' : 'API' }}</p>
              <p v-if="definition.description">{{ definition.description }}</p>
              <p class="font-medium">{{ definition.kind === 'CODE' ? 'Python 源码' : 'API 请求配置' }}</p>
              <pre class="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded border border-app-border bg-app-muted p-2 font-mono text-text-primary">{{ definition.kind === 'CODE' ? definition.code : JSON.stringify(definition.request, null, 2) }}</pre>
              <details open>
                <summary class="cursor-pointer font-medium">完整模板定义（含输入、表单和输出）</summary>
                <pre class="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all font-mono">{{ JSON.stringify(definition, null, 2) }}</pre>
              </details>
            </div>
            <details v-if="customNodePreviews.get(message.id)!.canvasEdit" open>
              <summary class="cursor-pointer font-medium">确认后应用的画布修改</summary>
              <pre class="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono">{{ JSON.stringify(customNodePreviews.get(message.id)!.canvasEdit!.operations, null, 2) }}</pre>
            </details>
            <p v-if="customNodePreviews.get(message.id)!.status === 'cancelled'" role="status">{{ customNodePreviews.get(message.id)!.saved ? '已取消画布应用；已保存的模板仍保留在本机库。' : '已取消；未添加到画布。' }}</p>
            <p v-if="customNodePreviews.get(message.id)!.error" role="alert" class="text-status-error">{{ customNodePreviews.get(message.id)!.error }}</p>
            <p v-if="customNodePreviews.get(message.id)!.status === 'pending' && !customNodeBaseIsCurrent(customNodePreviews.get(message.id)!)" class="text-status-warning">{{ t('copilot.editor.stale') }}</p>
            <div v-if="['pending', 'applying'].includes(customNodePreviews.get(message.id)!.status)" class="flex flex-wrap gap-2">
              <button type="button" data-testid="custom-node-confirm" class="rounded-md bg-ai px-3 py-1.5 font-medium text-white disabled:opacity-50" :disabled="interactionPending || !customNodeBaseIsCurrent(customNodePreviews.get(message.id)!)" @click="confirmCustomNodeDraft(message.id)">{{ customNodePreviews.get(message.id)!.status === 'applying' ? '正在确认…' : customNodePreviews.get(message.id)!.saved ? '重试应用到画布' : customNodePreviews.get(message.id)!.canvasEdit ? '确认保存并应用到画布' : '确认保存模板' }}</button>
              <button type="button" data-testid="custom-node-cancel" class="rounded-md border border-app-border px-3 py-1.5" @click="cancelCustomNodeDraft(message.id)">取消草稿</button>
            </div>
          </section>
          <section
            v-if="message.role === 'assistant' && message.plan"
            class="mt-3 space-y-2 rounded-md border border-app-border bg-app-bg2 p-3 text-xs leading-5"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-text-primary">
                {{ message.plan.status === 'READY' ? t('copilot.planner.requirements') : message.plan.status === 'NEEDS_CLARIFICATION' ? t('copilot.planner.clarification') : t('copilot.planner.unsupported') }}
              </span>
              <span v-if="message.plan.recipe" class="rounded border border-app-border bg-white px-2 py-0.5 text-[10px] text-text-muted">
                {{ message.plan.recipe === 'MEDIA_SUMMARY' ? t('copilot.planner.recipeMedia') : t('copilot.planner.recipeUrl') }}
              </span>
            </div>
            <p class="text-[11px] text-text-muted">{{ t('copilot.planner.scope') }}</p>

            <div v-if="message.plan.requirements.goal" class="text-text-secondary">
              <span class="font-medium text-text-primary">{{ t('copilot.planner.requirements') }}:</span>
              {{ message.plan.requirements.goal }}
            </div>
            <div class="grid grid-cols-2 gap-x-3 gap-y-1 text-text-secondary">
              <span class="font-medium text-text-primary">{{ t('copilot.planner.input') }}</span>
              <span>{{ message.plan.requirements.inputDescription || message.plan.requirements.inputKind }}</span>
              <span class="font-medium text-text-primary">{{ t('copilot.planner.outputFormat') }}</span>
              <span>{{ message.plan.requirements.outputFormat }}</span>
              <span class="font-medium text-text-primary">{{ t('copilot.planner.language') }}</span>
              <span>{{ message.plan.requirements.language }}</span>
              <template v-if="message.plan.requirements.audience">
                <span class="font-medium text-text-primary">{{ t('copilot.planner.audience') }}</span>
                <span>{{ message.plan.requirements.audience }}</span>
              </template>
              <template v-if="message.plan.requirements.instruction">
                <span class="font-medium text-text-primary">{{ t('copilot.planner.instruction') }}</span>
                <span>{{ message.plan.requirements.instruction }}</span>
              </template>
            </div>

            <div v-if="message.plan.requirements.constraints?.length">
              <p class="font-medium text-text-primary">{{ t('copilot.planner.constraints') }}</p>
              <ul class="list-disc space-y-0.5 pl-4 text-text-secondary">
                <li v-for="constraint in message.plan.requirements.constraints" :key="constraint">{{ constraint }}</li>
              </ul>
            </div>
            <div v-if="message.plan.assumptions?.length">
              <p class="font-medium text-text-primary">{{ t('copilot.planner.assumptions') }}</p>
              <ul class="list-disc space-y-0.5 pl-4 text-text-secondary">
                <li v-for="assumption in message.plan.assumptions" :key="assumption">{{ assumption }}</li>
              </ul>
            </div>
            <p v-if="cancelledPlanMessageId === message.id" class="rounded border border-app-border bg-app-muted px-2.5 py-2 text-text-muted">
              {{ t('copilot.planner.cancelled') }}
            </p>
            <div v-if="message.plan.status === 'NEEDS_CLARIFICATION' && message.plan.clarifyingQuestion" class="rounded border border-status-warning/30 bg-amber-50 px-2.5 py-2 font-medium text-status-warning">
              {{ message.plan.clarifyingQuestion }}
            </div>
            <div v-if="message.plan.status === 'READY' && message.plan.steps.length" class="space-y-1">
              <p class="font-medium text-text-primary">{{ t('copilot.planner.steps') }}</p>
              <ol class="list-decimal space-y-0.5 pl-4 text-text-secondary">
                <li v-for="(step, index) in message.plan.steps" :key="`${index}-${step}`">{{ step }}</li>
              </ol>
            </div>

            <div v-if="isLatestPlan(message) && planPreview?.messageId === message.id" class="space-y-2 border-t border-app-border pt-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ai" tabindex="-1">
              <p v-if="planPreview.stale" class="text-status-warning">{{ t('copilot.planner.stale') }}</p>
              <p v-else-if="planPreview.structurallyValid === null && planPreview.previewRetry !== 'available'" class="flex items-center gap-1.5 text-text-muted" role="status">
                <LoaderCircle class="h-3.5 w-3.5 animate-spin" />
                {{ t('copilot.planner.validating') }}
              </p>
              <p v-else-if="planPreview.structurallyValid && planPreview.runtimeReady === false" class="text-status-warning">
                {{ t('copilot.planner.runtimeUnavailable') }}
              </p>
              <ul v-if="planPreview.issues.length" class="list-disc space-y-0.5 pl-4 text-status-error">
                <li v-for="issue in planPreview.issues" :key="issue">{{ issue }}</li>
              </ul>
              <p v-if="props.context?.nodes.length && !planPreview.applied" class="rounded border border-status-warning/30 bg-amber-50 px-2.5 py-2 text-status-warning">
                {{ t('copilot.planner.replaceWarning') }}
              </p>
              <button
                v-if="planPreview.previewRetry !== 'none' && !planPreview.stale"
                type="button"
                data-testid="copilot-plan-preview-retry"
                class="inline-flex items-center rounded-md border border-ai/25 bg-ai-soft px-2.5 py-1.5 text-xs font-medium text-ai transition hover:border-ai/40 hover:bg-ai/10 aria-disabled:cursor-wait aria-disabled:opacity-55"
                :aria-disabled="planPreview.previewRetry === 'pending' || interactionPending || undefined"
                @click="retryPlanPreview(message, $event)"
              >
                {{ t('copilot.planner.retryPreview') }}
              </button>
              <button
                v-else-if="planPreview.applied"
                type="button"
                class="inline-flex items-center rounded-md border border-status-success/25 bg-green-50 px-2.5 py-1.5 text-xs font-medium text-status-success"
                disabled
              >
                {{ t('copilot.planner.applied') }}
              </button>
              <button
                v-else-if="planPreview.structurallyValid && planPreview.runtimeReady && !planPreview.stale"
                type="button"
                :data-plan-apply-message="message.id"
                class="inline-flex items-center rounded-md border border-ai/25 bg-ai-soft px-2.5 py-1.5 text-xs font-medium text-ai transition hover:border-ai/40 hover:bg-ai/10 aria-disabled:cursor-wait aria-disabled:opacity-55"
                :aria-disabled="applyingPlan || undefined"
                @click="applyWorkflowPlan(message, $event)"
              >
                <LoaderCircle v-if="applyingPlan" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
                {{ t(planPreview.retryApply ? 'copilot.planner.retryApply' : 'copilot.planner.apply') }}
              </button>
            </div>
          </section>
          <button
            v-if="message.action"
            type="button"
            class="mt-3 inline-flex max-w-full items-center rounded-md border border-ai/25 bg-ai-soft px-2.5 py-1.5 text-xs font-medium text-ai transition hover:border-ai/40 hover:bg-ai/10 disabled:cursor-default disabled:opacity-55"
            :disabled="!props.applyCanvasAction || canvasActionResults.get(message.id) === true"
            @click="applyCanvasAction(message)"
          >
            {{ actionButtonLabel(message) }}
          </button>
          <p v-if="canvasActionResults.get(message.id) === false" class="mt-2 text-xs text-status-warning" role="status">
            {{ t('copilot.actions.notApplied') }}
          </p>
        </article>
      </div>

      <form class="border-t border-app-border bg-white p-3" @submit.prevent="sendPrompt()">
        <p v-if="conversationHistoryModeUnknown" :id="historyRecoveryNoticeId" hidden>{{ historyNotice }}</p>
        <p v-if="canvasEditSizeBlocked" :id="canvasEditSizeNoticeId" class="mb-2 text-xs leading-5 text-text-secondary" role="status">
          {{ t('copilot.editor.canvasNodeLimit', { count: canvasNodeCount, limit: COPILOT_CANVAS_NODE_LIMIT }) }}
        </p>
        <p v-else-if="directEditMode && props.applyCanvasEdit" class="mb-2 text-xs leading-5 text-text-muted">{{ t('copilot.editor.hint') }}</p>
        <p v-if="!canvasEditSizeBlocked && directEditMode && props.saveCustomNodeDrafts" class="mb-2 text-xs leading-5 text-text-muted">可以要求生成 API 或 Python 自定义节点；模板会先展示草稿，确认后才保存。</p>
        <div v-if="plannerMode" class="mb-2 flex items-center justify-between gap-2 rounded-md border border-ai/20 bg-ai-soft px-2.5 py-1.5 text-xs text-ai">
          <span class="font-medium">{{ t('copilot.planner.mode') }}</span>
          <button type="button" class="shrink-0 text-text-secondary underline-offset-2 hover:underline" @click="leavePlannerMode">
            {{ t('copilot.planner.leaveMode') }}
          </button>
        </div>
        <div class="mb-2">
          <label class="flex items-center gap-2 text-xs text-text-secondary">
            <span class="shrink-0 font-medium text-text-muted">{{ t('copilot.model') }}</span>
            <select
              ref="modelPicker"
              v-model="selectedModelId"
              class="min-w-0 flex-1 rounded-md border border-app-border bg-white px-2 py-1.5 text-xs text-text-primary outline-none transition focus:border-ai/50 disabled:bg-app-muted disabled:text-text-muted"
              :disabled="modelsLoading || availableModels.length === 0"
            >
              <option v-if="modelPickerStatus" value="" disabled>{{ modelPickerStatus }}</option>
              <option v-for="model in availableModels" :key="model.id" :value="model.id">
                {{ selectedModelLabel(model) }}
              </option>
            </select>
          </label>
          <button
            v-if="modelsLoadFailed"
            ref="modelRetryButton"
            type="button"
            data-testid="copilot-model-retry"
            :aria-disabled="modelsLoading || undefined"
            class="mt-1 rounded px-1 text-xs font-medium text-ai underline underline-offset-2 aria-disabled:opacity-50"
            @click="loadModels"
          >{{ presentationText('retryModels') }}</button>
          <p class="sr-only" role="status">{{ modelPickerStatus }}</p>
        </div>
        <div class="flex items-center gap-2 rounded-lg border border-app-border bg-app-muted px-3 py-2 focus-within:border-ai/50 focus-within:bg-white">
          <textarea
            ref="promptInput"
            v-model="prompt"
            :rows="promptRows"
            class="min-h-8 max-h-32 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-sm outline-none placeholder:text-text-muted"
            :placeholder="directEditMode ? t('copilot.editor.placeholder') : t('copilot.askPlaceholder')"
            :aria-label="directEditMode ? t('copilot.editor.placeholder') : t('copilot.askPlaceholder')"
            :aria-describedby="sendDescription(true)"
            @keydown="handlePromptKeydown"
          ></textarea>
          <button class="grid h-8 w-8 place-items-center rounded-md bg-ai text-white disabled:opacity-50" type="submit" :disabled="interactionPending || conversationHistoryModeUnknown || canvasEditSizeBlocked" :aria-label="presentationText('send')" :title="presentationText('send')">
            <Send class="h-4 w-4" />
          </button>
        </div>
        <button v-if="streamingChatMessageId" type="button" class="mt-2 rounded-md border border-app-border px-2.5 py-1.5 text-xs text-text-secondary" @click="stopStreamingChat">{{ presentationText('stopChat') }}</button>
        <button v-else-if="canvasEditPendingId" type="button" class="mt-2 rounded-md border border-app-border px-2.5 py-1.5 text-xs text-text-secondary" @click="cancelCanvasEdit">{{ t('copilot.editor.cancel') }}</button>
        <button
          v-if="plannerController"
          type="button"
          class="mt-2 rounded-md border border-app-border px-2.5 py-1.5 text-xs text-text-secondary transition hover:bg-app-muted"
          @click="cancelWorkflowPlan(true)"
        >
          {{ t('copilot.planner.cancel') }}
        </button>
      </form>
    </div>
  </aside>
</template>

<style scoped>
.copilot-markdown :deep(p) {
  margin: 0.45rem 0;
}

.copilot-markdown :deep(h1),
.copilot-markdown :deep(h2),
.copilot-markdown :deep(h3) {
  margin: 0.75rem 0 0.35rem;
  font-weight: 700;
}

.copilot-markdown :deep(ul),
.copilot-markdown :deep(ol) {
  margin: 0.45rem 0;
  padding-left: 1.25rem;
}

.copilot-markdown :deep(ul) {
  list-style: disc;
}

.copilot-markdown :deep(ol) {
  list-style: decimal;
}

.copilot-markdown :deep(code) {
  border-radius: 0.25rem;
  background: rgb(241 245 249);
  padding: 0.1rem 0.3rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.9em;
}

.copilot-markdown :deep(pre) {
  overflow-x: auto;
  overflow-wrap: normal;
  margin: 0.6rem 0;
  border-radius: 0.45rem;
  background: rgb(15 23 42);
  padding: 0.7rem;
  color: rgb(226 232 240);
}

.copilot-markdown :deep(pre code) {
  background: transparent;
  padding: 0;
  color: inherit;
}

.copilot-markdown :deep(a) {
  color: rgb(37 99 235);
  text-decoration: underline;
}
</style>
