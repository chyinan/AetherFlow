<script setup lang="ts">
// pattern: Imperative Shell
import { Copy, FileJson, FolderKanban, Library, LoaderCircle, PauseCircle, Play, Plus, Redo2, RotateCcw, Save, Undo2, Upload, Workflow, X } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter, type RouteLocationNormalized } from 'vue-router'

import AICopilotPanel from '@/components/copilot/AICopilotPanel.vue'
import NodeInspector from '@/components/workflow/NodeInspector.vue'
import WorkflowPreflight from '@/components/workflow/WorkflowPreflight.vue'
import WorkflowStarterGuide from '@/components/workflow/WorkflowStarterGuide.vue'
import UnsavedNavigationDialog from '@/components/workflow/UnsavedNavigationDialog.vue'
import RunNodeRecoveryBanner from '@/components/workflow/RunNodeRecoveryBanner.vue'
import { continuityMessages } from '@/components/workflow/continuityMessages'
import { preflightMessages } from '@/components/workflow/preflightMessages'
import { buildWorkflowPreflight, type PreflightIssue } from '@/utils/workflowPreflight'
import { requestNodeConfigFieldFocus } from '@/utils/focusNodeConfig'
import RunConsole from '@/components/workflow/RunConsole.vue'
import WorkflowCanvas from '@/components/workflow/WorkflowCanvas.vue'
import { workflowStartIntent } from '@/utils/workflowStartIntent'
import { upstreamVariables } from '@/utils/workflowVariables'
import { observeWorkflowNavigation } from '@/utils/workflowNavigation'
import { toApiError } from '@/api/client/apiError'
import { normalizeLlmPromptVariable } from '@/api/mappers/workflowMapper'
import { importComfyUiWorkflow } from '@/api/modules/workflow'
import { mapBackendDefinitionGraph } from '@/services/api/workflowApi'
import type { WorkflowCopilotCanvasAction } from '@/services/copilot/workflowCopilotActions'
import type { CopilotWorkflowDraftApplyRequest } from '@/types/copilotWorkflowPlan'
import { workflowApi } from '@/services/api/workflowApi'
import { useFileStore } from '@/stores/fileStore'
import { useProjectStore } from '@/stores/projectStore'
import { useRunStore } from '@/stores/runStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import type { WorkflowNodeKind } from '@/types/workflow'
import { mergeCustomDefinitions, type CustomDefinition } from '@/utils/customNodes'
import { readComfyWorkflowFile } from '@/utils/comfyWorkflow'
import { isActiveWorkflowRun, isWaitingWorkflowRun, workflowRunBelongsToWorkflow } from '@/utils/workflowRunState'
import { useModalFocus } from '@/composables/useModalFocus'

const workflowStore = useWorkflowStore()
const canvasRef = ref<InstanceType<typeof WorkflowCanvas> | null>(null)
const runStore = useRunStore()
const fileStore = useFileStore()
const projectStore = useProjectStore()
const uiStore = useUiStore()
const route = useRoute()
const router = useRouter()
const workflowNavigation = observeWorkflowNavigation(router)
const { t } = useI18n()
const { t: pt } = useI18n({ useScope: 'local', messages: {
  'zh-CN': { ...preflightMessages['zh-CN'], ...continuityMessages['zh-CN'] },
  'en-US': { ...preflightMessages['en-US'], ...continuityMessages['en-US'] },
  'ja-JP': { ...preflightMessages['ja-JP'], ...continuityMessages['ja-JP'] },
} })
const ct = pt
const showPreflight = ref(false)
const preflightId = useId()
const preflightTrigger = ref<HTMLButtonElement | null>(null)
const preflightPanel = ref<InstanceType<typeof WorkflowPreflight> | null>(null)
let preflightOpener: HTMLButtonElement | null = null

function openPreflight(opener: HTMLButtonElement | null) {
  // 迟到的二次检查不能替换已打开清单的入口，除非发起按钮仍持有焦点。
  if (!showPreflight.value || document.activeElement === opener) preflightOpener = opener
  showPreflight.value = true
}

function closePreflight(restoreFocus = false) {
  const opener = preflightOpener
  showPreflight.value = false
  preflightOpener = null
  if (!restoreFocus || pendingNavigation.value || showingWorkflowTemplates.value) return
  const target = opener?.isConnected && !opener.disabled && !opener.closest('[inert]')
    ? opener
    : preflightTrigger.value
  target?.focus()
}

function togglePreflight() {
  if (showPreflight.value) closePreflight()
  else openPreflight(preflightTrigger.value)
}
const showStarterGuide = ref(false)
const starterGuideId = useId()
const starterGuideTrigger = ref<HTMLButtonElement | null>(null)
const supportsStarterGuide = computed(() => workflowStore.nodes.some((node) => node.data.kind === 'image-generation') || (workflowStore.nodes.some((node) => node.data.kind === 'whisper') && workflowStore.nodes.some((node) => node.data.kind === 'summary')))
function hideStarterGuide() {
  showStarterGuide.value = false
  starterGuideTrigger.value?.focus()
}
function locateStarterNode(nodeId: string, field: string) { void locatePreflightIssue({ id: 'guide', level: 'unknown', code: '', nodeId, field }) }
function startGuidedRun(event: MouseEvent) {
  openPreflight(event.currentTarget as HTMLButtonElement)
  void startRun(event)
}
function openGuidedResults() { if (currentWorkflowRun.value) void router.push(`/runs/${currentWorkflowRun.value.id}`) }
const preflightIssues = computed(() => buildWorkflowPreflight({ id: workflowStore.workflowId, name: workflowStore.workflowName, nodes: workflowStore.nodes, edges: workflowStore.edges }, workflowStore.templates, { catalogLoaded: workflowStore.nodeCatalogLoaded, capabilitiesLoaded: workflowStore.capabilitiesLoaded, runtimeFileId: selectedInputFileId() }))
async function locatePreflightIssue(issue: PreflightIssue) {
  if (!issue.nodeId || !workflowStore.nodes.some((node) => node.id === issue.nodeId)) return
  workflowStore.nodes.forEach((node) => { node.selected = node.id === issue.nodeId })
  uiStore.setSelectedNode(issue.nodeId)
  await nextTick()
  if (issue.field) requestNodeConfigFieldFocus(issue.nodeId, issue.field)
}
const showCopilot = ref(false)
// 面板关闭会卸载组件；当前编辑页仅在内存中保留模型选择和尚未发送的输入。
const copilotModelPreference = ref('')
const copilotComposerDraft = ref('')
const editorInteractionRevision = ref(0)
function noteEditorInteraction() {
  editorInteractionRevision.value += 1
  canvasRef.value?.cancelPendingFocus?.()
}
// 选择、编辑和未落库输入都优先于旧来源请求的自动定位。
watch([() => uiStore.selectedNodeId, () => workflowStore.editRevision], noteEditorInteraction, { flush: 'sync' })
async function locateSourceRunNode(nodeId: string, automaticRevision?: number) {
  if (automaticRevision !== undefined
    && (automaticRevision !== editorInteractionRevision.value || pendingNavigation.value)) return
  if (!workflowStore.nodes.some((node) => node.id === nodeId)) return
  workflowStore.nodes.forEach((node) => { node.selected = node.id === nodeId })
  uiStore.setSelectedNode(nodeId)
  const acceptedRevision = editorInteractionRevision.value
  await nextTick()
  if (!pageActive || acceptedRevision !== editorInteractionRevision.value || uiStore.selectedNodeId !== nodeId) return
  await canvasRef.value?.focusNode?.(nodeId)
}
const showRunConsole = ref(false)
const startingRun = ref(false)
const runPromptValues = ref<Record<string, string>>({})
const runPromptValidationActive = ref(false)
const runPromptInputErrorId = useId()
const importingComfyUi = ref(false)
const projectListLoadError = ref<string | null>(null)
const projectListLoading = ref(false)
let pageActive = true
let pageNavigationRevision = 0
let comfyUiImportSequence = 0
let pageSaveSequence = 0
type ToolbarSaveReceipt = {
  workflowId: string
  projectId?: number
  navigationRevision: number
  saveSequence: number
}
const toolbarSaveDuringLeave = shallowRef<ToolbarSaveReceipt | null>(null)
let toolbarSaveAfterNavigation: ToolbarSaveReceipt | null = null
function ownsToolbarSave(receipt: ToolbarSaveReceipt) {
  return pageActive && receipt.saveSequence === pageSaveSequence
    && receipt.navigationRevision === pageNavigationRevision && receipt.workflowId === workflowStore.workflowId
}
let pageCopySequence = 0
let workflowLoadSequence = 0
let projectListLoadSequence = 0
let projectListLoadPromise: Promise<boolean> | null = null
let pendingWorkflowProjectSelection: { routeId: string; workflowId: string; loadSequence: number } | null = null
type WorkflowCopyTarget = { path: string; query?: { projectId?: string } }
let copyNavigation: {
  fromPath: string
  fullPath: string
  ownsRequest: () => boolean
  useLeaveConfirmation: boolean
} | null = null
const copyOpenRecovery = shallowRef<WorkflowCopyTarget | null>(null)
const copyOpenRecoveryId = useId()
const copyWorkflowTrigger = ref<HTMLButtonElement | null>(null)
let saveNavigation: {
  fromPath: string
  fullPath: string
  workflowId: string
  navigationRevision: number
  saveSequence: number
} | null = null

function ownsSaveNavigation(fullPath: string, fromPath?: string) {
  return pageActive && saveNavigation !== null
    && saveNavigation.fullPath === fullPath
    && (fromPath === undefined || saveNavigation.fromPath === fromPath)
    && saveNavigation.workflowId === workflowStore.workflowId
    && saveNavigation.navigationRevision === pageNavigationRevision
    && saveNavigation.saveSequence === pageSaveSequence
}

// 已完成的导航立即废弃旧页面请求；拒绝导航不会改变代次。
watch(() => route.fullPath, (to, from) => {
  const preservesSavedCanvas = ownsSaveNavigation(to, from)
  pageNavigationRevision += 1
  toolbarSaveDuringLeave.value = null
  const deferredReceipt = toolbarSaveAfterNavigation
  if (deferredReceipt) {
    if (deferredReceipt.navigationRevision === pageNavigationRevision - 1
      && sameWorkflowEditorContext(router.resolve(from), router.currentRoute.value)) {
      // 节点或锚点的查看上下文改变，但已保存的画布未被替换。
      deferredReceipt.navigationRevision = pageNavigationRevision
    } else {
      toolbarSaveAfterNavigation = null
    }
  }
  if (preservesSavedCanvas && saveNavigation) {
    saveNavigation.navigationRevision = pageNavigationRevision
  } else {
    saveNavigation = null
  }
  pageCopySequence += 1
  copyingWorkflow.value = false
  // 保存回执只规范化当前画布的地址，仍在读取或转换中的较新导入必须继续生效；
  // 真正离开当前工作流时，旧导入才作废，不能落到别的页面。
  if (!preservesSavedCanvas) {
    copyOpenRecovery.value = null
    comfyUiImportSequence += 1
    importingComfyUi.value = false
    comfyUiImportError.value = null
    comfyUiImportNotice.value = null
    showComfyUiDraftReady.value = false
    clearBlankImportFocus()
  }
  // 首存仅更新当前画布地址时，保留同一模板选择器和仍在等候的结果。
  if (!preservesSavedCanvas) invalidateWorkflowTemplatePicker()
}, { flush: 'sync' })
const copyingWorkflow = ref(false)
watch(() => workflowStore.workflowId, () => { copyOpenRecovery.value = null }, { flush: 'sync' })
const showingWorkflowTemplates = ref(false)
const routeWorkflowSource = computed(() => {
  const sourceRun = routeQueryString(route.query.sourceRunId)
  const node = routeQueryString(route.query.nodeId)
  return sourceRun || node ? JSON.stringify([route.path, sourceRun, node]) : null
})
const detachedTemplateSource = ref<string | null>(null)
const showWorkflowSource = computed(() => routeWorkflowSource.value !== null
  && routeWorkflowSource.value !== detachedTemplateSource.value)
const workflowTemplateLoadFeedback = ref<{ status: 'retrying' } | { status: 'failed'; details: string } | null>(null)
const workflowTemplateLoadErrorId = useId()
const workflowTemplateLoadError = computed(() => workflowTemplateLoadFeedback.value?.status === 'failed'
  ? workflowTemplateLoadFeedback.value.details : null)
const workflowTemplateButtonLabel = computed(() => t(workflowTemplateLoadFeedback.value?.status === 'retrying'
  ? 'workflow.retryingTemplates' : workflowTemplateLoadError.value ? 'workflow.retryTemplates' : 'workflow.templates'))
let workflowTemplatePickerRevision = 0
let workflowTemplateInputRevision = 0
let workflowTemplatePickerIntent: { opener: HTMLElement | null; inputRevision: number } | null = null
function noteWorkflowTemplateInput(event: Event) {
  // 只记录用户继续填写节点配置或运行输入，不把后台状态更新或导入选文件视为接管。
  if (event.target instanceof HTMLElement && event.target.matches('textarea, select, input:not([type="file"])')) {
    workflowTemplateInputRevision += 1
  }
}
function noteConnectionWizardOpen() {
  // 用户先打开了新的模态表单，迟到的模板列表只更新缓存，不应打断连接配置。
  workflowTemplateInputRevision += 1
}
function closeWorkflowTemplatePicker() {
  workflowTemplatePickerIntent = null
  showingWorkflowTemplates.value = false
}
function invalidateWorkflowTemplatePicker() {
  workflowTemplatePickerRevision += 1
  closeWorkflowTemplatePicker()
  workflowTemplateLoadFeedback.value = null
  workflowStore.invalidateWorkflowTemplatesLoad()
}
const workflowTemplateDialog = ref<HTMLElement | null>(null)
useModalFocus(showingWorkflowTemplates, workflowTemplateDialog, closeWorkflowTemplatePicker)
const comfyUiImportError = ref<string | null>(null)
const comfyUiImportNotice = ref<string | null>(null)
const comfyUiFileInput = ref<HTMLInputElement | null>(null)
const workflowHeading = ref<HTMLHeadingElement | null>(null)
const showComfyUiDraftReady = ref(false)
const comfyUiDraftMessage = computed(() => showComfyUiDraftReady.value ? t('workflow.importComfyUiDraftReady') : '')
let queuedBlankImportFocus: ReturnType<typeof trackBlankImportFocus> | null = null
let stopBlankImportFocusTracking: (() => void) | undefined
watch(() => workflowStore.backendDefinitionId, (id) => {
  if (id !== null) showComfyUiDraftReady.value = false
}, { flush: 'sync' })
const currentWorkflowRun = computed(() =>
  runStore.currentRun && workflowRunBelongsToWorkflow(
    runStore.currentRun,
    workflowStore.workflowId,
    workflowStore.backendDefinitionId,
  )
    ? runStore.currentRun
    : null,
)
const currentWorkflowRunActive = computed(() => isActiveWorkflowRun(currentWorkflowRun.value))
const currentWorkflowRunWaiting = computed(() => isWaitingWorkflowRun(currentWorkflowRun.value))
const runButtonBusy = computed(() => startingRun.value || currentWorkflowRunActive.value)
const runButtonLabel = computed(() => currentWorkflowRunWaiting.value
  ? t('workflow.waitingForInput')
  : runButtonBusy.value
    ? t('status.running')
    : t('workflow.run'),
)

const runPromptInputs = computed(() => {
  const required = new Map<string, { variable: string; nodeLabels: string[] }>()
  for (const node of workflowStore.nodes) {
    if (node.data.kind !== 'llm') continue
    const config = node.data.config
    if (typeof config.prompt === 'string' && config.prompt.trim()) continue
    // 与保存映射和执行器共用同一个默认值：清空 promptVariable 后落库的是 question，
    // 运行表单若按别的名字采集，服务端执行落库配置时就取不到提示词。
    const variable = normalizeLlmPromptVariable(config.promptVariable)
    const suppliedUpstream = upstreamVariables(node.id, workflowStore.nodes, workflowStore.edges, workflowStore.templates)
      .some((candidate) => candidate.name === variable)
    if (suppliedUpstream) continue
    const existing = required.get(variable)
    if (existing) existing.nodeLabels.push(node.data.label)
    else required.set(variable, { variable, nodeLabels: [node.data.label] })
  }
  return [...required.values()]
})

const missingRunPromptVariable = computed(() =>
  runPromptInputs.value.find(({ variable }) => !runPromptValues.value[variable]?.trim())?.variable,
)
const invalidRunPromptVariable = computed(() => runPromptValidationActive.value ? missingRunPromptVariable.value : undefined)
const runPromptInputError = computed(() => invalidRunPromptVariable.value
  ? t('workflow.runPromptInputRequired', { variable: invalidRunPromptVariable.value }) : '')

watch(missingRunPromptVariable, (variable) => {
  // 本次运行的必填项补齐后，后续编辑等待下一次显式运行再提示。
  if (!variable) runPromptValidationActive.value = false
}, { flush: 'sync' })

watch(() => String(route.params.id ?? 'new'), (next, previous) => {
  if (next === previous || (previous === 'new' && next === workflowStore.workflowId)) return
  runPromptValues.value = {}
  runPromptValidationActive.value = false
}, { flush: 'sync' })

function updateRunPromptValue(variable: string, event: Event) {
  runPromptValues.value = {
    ...runPromptValues.value,
    [variable]: (event.target as HTMLTextAreaElement).value,
  }
}

function promptRunVariables() {
  return Object.fromEntries(runPromptInputs.value.map(({ variable }) => [variable, runPromptValues.value[variable] ?? '']))
}

const hasWorkflowContext = computed(() => {
  return String(route.params.id || '') !== 'new'
    || Boolean(routeQueryString(route.query.projectId))
    || Boolean(routeQueryString(route.query.name))
})
const shouldShowEmptyWorkflowGuide = computed(() => {
  return !hasWorkflowContext.value && workflowStore.nodes.length === 0 && !workflowStore.dirty
})
const copilotContext = computed(() => ({
  workflowId: workflowStore.workflowId,
  workflowName: workflowStore.workflowName,
  backendDefinitionId: workflowStore.backendDefinitionId,
  backendVersion: workflowStore.backendVersion,
  editRevision: workflowStore.editRevision,
  projectId: workflowStore.projectId,
  selectedNodeId: uiStore.selectedNodeId,
  nodes: workflowStore.nodes,
  edges: workflowStore.edges,
  templates: workflowStore.templates,
  currentRun: runStore.currentRun,
  logs: runStore.logs,
  runError: workflowStore.runError,
}))

function routeQueryString(value: unknown) {
  return Array.isArray(value) ? value[0] : typeof value === 'string' ? value : undefined
}

function sameWorkflowEditorContext(
  from: Pick<RouteLocationNormalized, 'path' | 'query'>,
  to: Pick<RouteLocationNormalized, 'path' | 'query'>,
) {
  return from.path === to.path
    && routeQueryString(from.query.projectId) === routeQueryString(to.query.projectId)
    && routeQueryString(from.query.name) === routeQueryString(to.query.name)
}

function numericProjectId(value: unknown) {
  const parsed = Number(routeQueryString(value) ?? value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

// 保存与导入使用的项目归属：显式地址参数优先，其次是工作流自身的归属，
// 只有新工作流才回退到全局项目选择，避免全局选择被别的页面污染后写错归类。
function resolveWorkflowProjectId() {
  const routeProjectId = numericProjectId(routeQueryString(route.query.projectId))
  if (routeProjectId !== undefined) {
    return routeProjectId
  }
  const workflowProjectId = numericProjectId(workflowStore.projectId)
  if (workflowProjectId !== undefined) {
    return workflowProjectId
  }
  const routeWorkflowId = String(route.params.id || 'new')
  if (routeWorkflowId === 'new') {
    return numericProjectId(projectStore.currentProject?.id)
  }
  if (
    workflowStore.workflowId !== routeWorkflowId
    || projectStore.loading
    || projectListLoading.value
    || projectStore.loadError
    || projectListLoadError.value
  ) {
    return undefined
  }
  const associatedProject = projectStore.projects.find((project) =>
    projectStore.projectWorkflows(project.id).some((workflow) => workflow.id === routeWorkflowId),
  )
  return numericProjectId(associatedProject?.id)
}

function trackBlankImportFocus(opener: HTMLButtonElement) {
  const isOriginalFocus = (target: EventTarget | null) => target === opener
    || target === document.body || target === comfyUiFileInput.value
  let retained = isOriginalFocus(document.activeElement)
  const onFocus = (event: FocusEvent) => { if (!isOriginalFocus(event.target)) retained = false }
  const onInteraction = () => { retained = false }
  const stop = () => {
    document.removeEventListener('focusin', onFocus, true)
    document.removeEventListener('pointerdown', onInteraction, true)
    document.removeEventListener('keydown', onInteraction, true)
    if (stopBlankImportFocusTracking === stop) stopBlankImportFocusTracking = undefined
  }
  document.addEventListener('focusin', onFocus, true)
  document.addEventListener('pointerdown', onInteraction, true)
  document.addEventListener('keydown', onInteraction, true)
  stopBlankImportFocusTracking = stop
  return { opener, retained: () => retained, stop }
}

function clearBlankImportFocus() {
  stopBlankImportFocusTracking?.()
  queuedBlankImportFocus = null
}

function openComfyUiFilePicker(event: MouseEvent) {
  clearBlankImportFocus()
  const trigger = event.currentTarget
  if (shouldShowEmptyWorkflowGuide.value && trigger instanceof HTMLButtonElement && document.activeElement === trigger) {
    queuedBlankImportFocus = trackBlankImportFocus(trigger)
  }
  comfyUiImportError.value = null
  comfyUiImportNotice.value = null
  comfyUiFileInput.value?.click()
}

function importErrorMessage(error: unknown) {
  const normalized = toApiError(error, 'workflow')
  return normalized.message || t('workflow.importComfyUiFailed')
}

async function handleComfyUiFileChange(event: Event) {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return
  const fromBlankGuide = shouldShowEmptyWorkflowGuide.value
  const importFocus = queuedBlankImportFocus
  queuedBlankImportFocus = null
  const opener = importFocus?.opener
  const file = input.files?.[0]
  if (!file) {
    importFocus?.stop()
    return
  }

  // 捕获后立即清空选择器：即使导航使本次导入过期，也可以重新选择同一文件。
  input.value = ''
  if (!confirmDiscardUnsavedChanges()) {
    importFocus?.stop()
    return
  }

  const requestId = ++comfyUiImportSequence
  copyOpenRecovery.value = null
  const interactionRevision = editorInteractionRevision.value
  if (!importFocus) stopBlankImportFocusTracking?.()
  showComfyUiDraftReady.value = false
  const editRevision = workflowStore.editRevision
  const projectId = resolveWorkflowProjectId()
  // 导入归属只看导入代次：更新一代导入或真正离开当前工作流才会作废，
  // 保存回执引起的地址规范化属于同一张画布，不能让较新的导入失效。
  const ownsRequest = () => pageActive && requestId === comfyUiImportSequence
  const canApply = () => ownsRequest() && workflowStore.editRevision === editRevision
  const reportEditConflict = () => {
    if (!ownsRequest() || workflowStore.editRevision === editRevision) return
    comfyUiImportNotice.value = t('workflow.importComfyUiEdited')
  }
  importingComfyUi.value = true
  comfyUiImportError.value = null
  comfyUiImportNotice.value = null
  try {
    const text = await readComfyWorkflowFile(file)
    if (!canApply()) {
      reportEditConflict()
      return
    }
    const imported = await importComfyUiWorkflow({
      name: file.name.replace(/\.json$/i, '') || t('workflow.importComfyUiDefaultName'),
      description: t('workflow.importComfyUiDescription'),
      projectId,
      workflowJson: text,
    })
    if (!canApply()) {
      reportEditConflict()
      return
    }
    const graph = mapBackendDefinitionGraph(imported.nodes)
    // 原入口即将卸载。浏览器可能已因按钮禁用而将焦点交回 body，
    // 但用户在等待期间主动操作页面或转移焦点时，不应抢回焦点。
    const transferFocus = fromBlankGuide && importFocus?.retained() && opener?.isConnected
      && interactionRevision === editorInteractionRevision.value && !pendingNavigation.value
      && (document.activeElement === opener || document.activeElement === document.body)

    workflowStore.resetToEmptyWorkflow()
    // 导入替换整张画布，但地址可能不变；不把旧图的输入带给新图。
    copilotComposerDraft.value = ''
    runPromptValues.value = {}
    runPromptValidationActive.value = false
    workflowStore.workflowName = imported.name
    workflowStore.projectId = imported.projectId ?? projectId ?? null
    // 节点和连线属于同一次导入，不能在撤销历史中产生断开的中间画布。
    workflowStore.setGraph(graph)
    uiStore.setSelectedNode(graph.nodes[0]?.id ?? null)
    // 导入成功即换成新画布，即使地址未变，也不再接收旧画布的模板回执。
    invalidateWorkflowTemplatePicker()
    showComfyUiDraftReady.value = fromBlankGuide
    if (transferFocus) {
      await nextTick()
      if (ownsRequest() && importFocus?.retained() && !pendingNavigation.value
        && !opener?.isConnected && document.activeElement === document.body) {
        workflowHeading.value?.focus()
      }
    }
  } catch (error) {
    if (canApply()) comfyUiImportError.value = importErrorMessage(error)
    else reportEditConflict()
  } finally {
    importFocus?.stop()
    if (ownsRequest()) importingComfyUi.value = false
  }
}

// 页面级加载代次：只有最后一次路由加载可以继续写入项目与错误信息。
// 页面卸载或目标工作流变化后，旧请求的收尾不能污染新页面。
function ownsWorkflowLoad(loadSequence: number, workflowId: string) {
  return pageActive
    && loadSequence === workflowLoadSequence
    && String(route.params.id || 'new') === workflowId
}

async function loadProjectList() {
  if (projectListLoadPromise) return projectListLoadPromise

  const loadSequence = ++projectListLoadSequence
  const previousProjectRequestId = projectStore.loadRequestId
  projectListLoading.value = true
  let projectLoad: Promise<void>
  try {
    projectLoad = projectStore.loadProjects()
  } catch (error) {
    // Keep synchronous action failures on the same async error path as rejections.
    projectLoad = Promise.reject(error)
  }
  // The store increments this synchronously when it starts a load. If the action
  // throws before starting one, retain the prior id so the page can report it.
  const projectRequestId = projectStore.loadRequestId === previousProjectRequestId + 1
    ? previousProjectRequestId + 1
    : previousProjectRequestId
  const requestReference: { current?: Promise<boolean> } = {}
  const request = Promise.resolve(projectLoad).then(() => {
    if (!pageActive || loadSequence !== projectListLoadSequence || projectStore.loadRequestId !== projectRequestId) {
      return false
    }
    projectListLoadError.value = null
    applyPendingWorkflowProjectSelection()
    return true
  }).catch((error: unknown) => {
    if (!pageActive || loadSequence !== projectListLoadSequence || projectStore.loadRequestId !== projectRequestId) {
      return false
    }
    const details = projectStore.loadError
      || (error instanceof Error && error.message ? error.message : t('workflow.loadFailedUnknown'))
    projectListLoadError.value = `${t('workflow.projectListLoadFailed')}: ${details}`
    return false
  }).finally(() => {
    if (loadSequence === projectListLoadSequence) projectListLoading.value = false
    if (projectListLoadPromise === requestReference.current) projectListLoadPromise = null
  })
  requestReference.current = request
  projectListLoadPromise = request
  return request
}

function retryProjectList() {
  return loadProjectList()
}

function applyPendingWorkflowProjectSelection() {
  const pending = pendingWorkflowProjectSelection
  if (!pending) return

  const routeId = String(route.params.id || 'new')
  if (!pageActive
    || pending.loadSequence !== workflowLoadSequence
    || pending.routeId !== routeId
    || routeQueryString(route.query.projectId)
    || workflowStore.loading
    || workflowStore.workflowId !== pending.workflowId
    || workflowStore.projectId !== null) {
    pendingWorkflowProjectSelection = null
    return
  }

  projectStore.selectProjectByWorkflow(pending.workflowId)
  pendingWorkflowProjectSelection = null
}

async function loadRouteWorkflow(workflowId: string) {
  const loadSequence = ++workflowLoadSequence
  pendingWorkflowProjectSelection = null
  const projectId = routeQueryString(route.query.projectId)
  const workflowLoad = workflowStore.loadWorkflow(workflowId, {
    initialName: routeQueryString(route.query.name),
    isCurrent: () => ownsWorkflowLoad(loadSequence, workflowId),
  })
  const loaded = await workflowLoad
  if (!ownsWorkflowLoad(loadSequence, workflowId)) {
    return false
  }
  if (!loaded) {
    return false
  }
  if (projectId) {
    projectStore.selectProject(projectId)
  } else if (workflowStore.projectId !== null) {
    // 详情接口给出的项目归属可在列表仍加载或暂不可用时直接保留。
    projectStore.selectProject(String(workflowStore.projectId))
  } else {
    projectStore.selectProjectByWorkflow(workflowId)
    if (projectStore.loading || projectStore.loadError) {
      pendingWorkflowProjectSelection = {
        routeId: workflowId,
        workflowId: workflowStore.workflowId,
        loadSequence,
      }
    }
  }
  const selectedNodeStillExists = workflowStore.nodes.some((node) => node.id === uiStore.selectedNodeId)
  if (!selectedNodeStillExists) {
    uiStore.setSelectedNode(workflowStore.nodes[0]?.id ?? null)
  }
  return restoreWorkflowRun(loadSequence, workflowId)
}

async function restoreWorkflowRun(loadSequence: number, routeId: string) {
  const { workflowId, backendDefinitionId } = workflowStore
  const syncCurrentRun = () => {
    if (!ownsWorkflowLoad(loadSequence, routeId) || workflowStore.workflowId !== workflowId
      || workflowStore.backendDefinitionId !== backendDefinitionId) return false
    currentWorkflowRun.value?.nodeStates.forEach((node) => {
      workflowStore.updateNodeStatus(node.nodeId, node.status, node.durationMs)
    })
    return true
  }
  await runStore.selectRunForWorkflow(workflowId, backendDefinitionId, {
    // 确认当前运行后即可编辑；归档日志和详情恢复仍按原顺序在后台完成。
    onSelectionReady: () => {
      if (initializingWorkflow.value && syncCurrentRun()) void finishWorkflowInitialization(routeId, loadSequence)
    },
  })
  return syncCurrentRun()
}

function retryWorkflowRunLookup() {
  const lookup = runStore.workflowRunLookup
  if (startingRun.value || !lookup || lookup.loading || lookup.workflowId !== workflowStore.workflowId
    || lookup.definitionId !== workflowStore.backendDefinitionId) return
  void restoreWorkflowRun(workflowLoadSequence, String(route.params.id || 'new'))
}

async function retryLoadWorkflow() {
  const loaded = await loadRouteWorkflow(String(route.params.id || 'new'))
  if (loaded) {
    runStore.subscribeCurrentRun()
  }
}

async function finishWorkflowInitialization(workflowId: string, loadSequence: number) {
  await initialWorkflowResources
  // 初次初始化属于当前定义。离开 A 后，不让 A 未完成的请求继续挡住 B。
  if (initializingWorkflow.value && ownsWorkflowLoad(loadSequence, workflowId)) initializingWorkflow.value = false
}

async function finishRouteWorkflowOpen(workflowId: string, load: Promise<boolean>, subscribeWhenLoaded = false) {
  const loadSequence = workflowLoadSequence
  const ownsLoad = () => ownsWorkflowLoad(loadSequence, workflowId)
  let loaded = false
  try {
    loaded = await load
  } finally {
    if (initializingWorkflow.value && ownsLoad()) {
      const initialization = finishWorkflowInitialization(workflowId, loadSequence)
      if (loaded) await initialization
    }
  }
  if (loaded && ownsLoad() && subscribeWhenLoaded) runStore.subscribeCurrentRun()
}

async function retryCurrentDefinition(event: MouseEvent) {
  if (workflowLoadRetry.value || !workflowStore.loadingError) return
  const workflowId = String(route.params.id || 'new')
  const opener = event.currentTarget
  const recovery = retryLoadWorkflow()
  const loadSequence = workflowLoadSequence
  workflowLoadRetry.value = { workflowId, loadSequence, opener }
  // 已经展示过定义失败；重试成功时保留原有画布就绪时机，不额外等待运行恢复。
  if (initializingWorkflow.value) void finishWorkflowInitialization(workflowId, loadSequence)
  await recovery
}

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (!workflowStore.dirty) {
    return
  }
  event.preventDefault()
  event.returnValue = ''
}

function restoreWorkflowHistory(action: 'undo' | 'redo') {
  if (!workflowStore[action]()) return false
  // 按钮和画布快捷键都代表用户继续编辑，迟到的模板列表不再抢占焦点。
  workflowTemplateInputRevision += 1
  return true
}

function handleEditorKeydown(event: KeyboardEvent) {
  // 离开确认弹窗打开时隔离画布快捷键：撤销/重做不得在用户做决定时改动画布。
  // 模板选择器同样是模态交互。读取、重试和空白引导都没有可编辑的当前画布。
  if (workflowSurface.value !== 'editor' || pendingNavigation.value || showingWorkflowTemplates.value) {
    return
  }
  const target = event.target as HTMLElement | null
  if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')) {
    return
  }
  const modifier = event.ctrlKey || event.metaKey
  if (!modifier) {
    return
  }
  if (event.key.toLowerCase() === 'z' && !event.shiftKey) {
    if (restoreWorkflowHistory('undo')) {
      event.preventDefault()
    }
  } else if (event.key.toLowerCase() === 'y' || (event.key.toLowerCase() === 'z' && event.shiftKey)) {
    if (restoreWorkflowHistory('redo')) {
      event.preventDefault()
    }
  }
}

function resetWorkflow() {
  if (workflowStore.dirty && !window.confirm(t('workflow.resetConfirm'))) {
    return
  }
  showStarterGuide.value = false
  showPreflight.value = false
  showComfyUiDraftReady.value = false
  workflowStore.clearCurrentWorkflow()
  uiStore.setSelectedNode(null)
}

function confirmDiscardUnsavedChanges() {
  if (!workflowStore.dirty) {
    return true
  }
  return window.confirm(t('workflow.unsavedChangesConfirm'))
}

type PendingNavigation = { fromPath: string; target: RouteLocationNormalized; resolve: (allowed: boolean) => void }
const pendingNavigation = shallowRef<PendingNavigation | null>(null)
const leaveDialogReady = ref(false)
const leaveSaveBusy = ref(false)
let leaveSaveSequence = 0
const leaveSaveError = ref('')
const workflowPageError = computed(() => {
  const savingError = workflowStore.savingError
  if (savingError && leaveDialogReady.value && leaveSaveError.value === savingError) return null
  // 保存冲突与旧启动被取消是同一次交互的两项反馈，不能只显示前者。
  if (savingError && workflowStore.runError === t('workflow.runSupersededBySave')) {
    return `${savingError} ${workflowStore.runError}`
  }
  return savingError || workflowStore.runError
})
const leaveAlreadySaved = computed(() => {
  const receipt = toolbarSaveDuringLeave.value
  return receipt !== null && ownsToolbarSave(receipt) && !workflowStore.dirty
})
let approvedNavigation: { fromPath: string; target: RouteLocationNormalized; editRevision: number } | null = null
type LeaveSaveChoice = {
  pending: PendingNavigation
  receipt: ToolbarSaveReceipt | null
  navigationFinished: boolean
}
let leaveSaveChoice: LeaveSaveChoice | null = null
let stopWaitingForRestoredHistory: (() => void) | undefined

function settleNavigation(allowed: boolean) {
  const pending = pendingNavigation.value
  if (!pending) return
  pendingNavigation.value = null
  leaveDialogReady.value = false
  // 弹窗结束即释放本次导航的等待锁；同一画布仍由 Store 的 saving 防止重复保存。
  leaveSaveSequence += 1
  leaveSaveBusy.value = false
  leaveSaveError.value = ''
  approvedNavigation = allowed
    ? { fromPath: pending.fromPath, target: pending.target, editRevision: workflowStore.editRevision }
    : null
  pending.resolve(allowed)
  if (!allowed) void resumeWorkflowTemplatePicker()
}

function discardNavigation() {
  toolbarSaveDuringLeave.value = null
  workflowStore.discardCurrentWorkflowSave()
  settleNavigation(true)
}

function rememberLeaveSaveChoice(awaitingReceipt = false) {
  const pending = pendingNavigation.value
  const receipt = toolbarSaveDuringLeave.value
  leaveSaveChoice = pending && (receipt || awaitingReceipt)
    ? { pending, receipt, navigationFinished: false } : null
}

function stayOnWorkflowPage() {
  // 留页只取消导航；仍在途的首次保存可能已经写入服务端。
  rememberLeaveSaveChoice(leaveSaveBusy.value && String(route.params.id || 'new') === 'new')
  settleNavigation(false)
}

function matchingCopyNavigation(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  return copyNavigation?.fullPath === to.fullPath && copyNavigation.fromPath === from.fullPath
    ? copyNavigation : null
}

function requestNavigation(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  if (to.fullPath === from.fullPath) return true
  const copy = matchingCopyNavigation(to, from)
  if (copy) {
    if (!copy.ownsRequest()) return false
    if (!copy.useLeaveConfirmation) return true
    // 显式打开已创建副本时，当前的未保存编辑使用普通离开确认。
  }
  if (saveNavigation?.fullPath === to.fullPath && saveNavigation.fromPath === from.fullPath) {
    return ownsSaveNavigation(to.fullPath, from.fullPath)
  }
  // 新目标取代旧目标；旧保存只能结束请求，不能替用户决定新的导航。
  leaveSaveChoice = null
  stopWaitingForRestoredHistory?.()
  const handingOffTemplateModal = showingWorkflowTemplates.value || (pendingNavigation.value !== null && !leaveDialogReady.value)
  settleNavigation(false)
  approvedNavigation = null
  // 纯节点定位或锚点只改变查看上下文，不替换画布，也不能丢弃未保存内容。
  if (sameWorkflowEditorContext(from, to)) return true
  if (!workflowStore.dirty) return true
  // 更新的编辑仍要由真实离开确认处理，不允许旧保存绕过选择。
  toolbarSaveAfterNavigation = null
  return new Promise<boolean>((resolve) => {
    pendingNavigation.value = { fromPath: from.fullPath, target: to, resolve }
    if (!handingOffTemplateModal) {
      leaveDialogReady.value = true
      return
    }
    // 先释放模板弹窗的键盘与滚动锁，再交给离开确认。
    showingWorkflowTemplates.value = false
    const pending = pendingNavigation.value
    void nextTick(() => {
      if (pendingNavigation.value === pending) leaveDialogReady.value = true
    })
  })
}

async function saveBeforeLeaving() {
  const pending = pendingNavigation.value
  if (!pending || leaveSaveBusy.value || workflowStore.saving) return
  if (leaveAlreadySaved.value) {
    rememberLeaveSaveChoice()
    settleNavigation(true)
    return
  }
  const navigationRevision = pageNavigationRevision
  const saveSequenceAtStart = pageSaveSequence
  const saveSequence = ++leaveSaveSequence
  leaveSaveBusy.value = true
  leaveSaveError.value = ''
  const ownsRequest = () => pageActive && pendingNavigation.value === pending && saveSequence === leaveSaveSequence
  try {
    const projectId = resolveWorkflowProjectId()
    const saved = await workflowStore.saveCurrentWorkflow({ projectId })
    if (!ownsRequest()) {
      const choice = leaveSaveChoice
      if (choice?.pending !== pending) return
      const receipt = saved && { workflowId: saved.workflowId, projectId, navigationRevision, saveSequence: saveSequenceAtStart }
      if (!receipt || !ownsToolbarSave(receipt)) {
        leaveSaveChoice = null
        return
      }
      if (projectId) projectStore.linkWorkflowToProject(String(projectId), receipt.workflowId)
      projectStore.updateWorkflowStatus(receipt.workflowId, 'ready')
      choice.receipt = receipt
      restoreLeaveSaveAddress(choice)
      return
    }
    if (!saved || workflowStore.dirty) {
      leaveSaveError.value = ct(saved ? 'leaveChanged' : 'leaveFailed')
      return
    }
    if (projectId) projectStore.linkWorkflowToProject(String(projectId), saved.workflowId)
    projectStore.updateWorkflowStatus(saved.workflowId, 'ready')
    rememberLeaveSaveChoice()
    // 继续原来的 push/back/replace，保留历史语义，不额外跳转规范化地址。
    settleNavigation(true)
  } catch {
    if (ownsRequest()) leaveSaveError.value = workflowStore.savingError || ct('leaveFailed')
    else if (leaveSaveChoice?.pending === pending) leaveSaveChoice = null
  } finally {
    if (saveSequence === leaveSaveSequence) leaveSaveBusy.value = false
  }
}

onBeforeRouteLeave(requestNavigation)

onBeforeRouteUpdate((to, from) => {
  return requestNavigation(to, from)
})
// 其他异步守卫等待期间仍可能应用模板或导入新画布，提交内部导航前再次核对归属。
const stopGuardingSaveNavigation = router.beforeResolve((to, from) => {
  const copy = matchingCopyNavigation(to, from)
  if (copy) {
    if (!copy.ownsRequest()) return false
    if (!copy.useLeaveConfirmation) return true
  }
  if (saveNavigation?.fullPath === to.fullPath && saveNavigation.fromPath === from.fullPath) {
    return ownsSaveNavigation(to.fullPath, from.fullPath)
  }
  const approval = approvedNavigation?.target === to && approvedNavigation.fromPath === from.fullPath
    ? approvedNavigation : null
  if (approval ? approval.editRevision !== workflowStore.editRevision : copy && workflowStore.dirty) {
    return requestNavigation(to, from)
  }
  return true
})
const initializingWorkflow = ref(hasWorkflowContext.value)
let initialWorkflowResources: Promise<void> | undefined
const workflowLoadRetry = shallowRef<{ workflowId: string; loadSequence: number; opener: EventTarget | null } | null>(null)
const workflowSurface = computed(() => {
  if (!workflowLoadRetry.value && (workflowStore.loading || (initializingWorkflow.value && !workflowStore.loadingError))) return 'loading'
  if (workflowStore.loadingError || workflowLoadRetry.value) return 'recovery'
  return shouldShowEmptyWorkflowGuide.value ? 'empty' : 'editor'
})
watch([() => workflowStore.loading, () => workflowStore.loadingError, initializingWorkflow], async ([loading, error, initializing]) => {
  const attempt = workflowLoadRetry.value
  if (!attempt || loading || (initializing && !error) || !ownsWorkflowLoad(attempt.loadSequence, attempt.workflowId)) return
  const transferFocus = !error && attempt.opener instanceof HTMLButtonElement && document.activeElement === attempt.opener
  workflowLoadRetry.value = null
  if (transferFocus) {
    await nextTick()
    if (ownsWorkflowLoad(attempt.loadSequence, attempt.workflowId) && !pendingNavigation.value
      && !workflowNavigation.pending && document.activeElement === document.body) {
      workflowHeading.value?.focus()
    }
  }
})
let pendingStart: { intent: string; idempotencyKey: string } | null = null
let startNavigationGeneration = 0
let activeRunStart: {
  generation: number
  workflowId: string
  canonicalRoute?: string
} | null = null

function invalidateRunStart() {
  startNavigationGeneration += 1
  activeRunStart = null
  startingRun.value = false
  pendingStart = null
}

function restoreLeaveSaveAddress(choice: LeaveSaveChoice) {
  const { receipt, navigationFinished } = choice
  if (leaveSaveChoice !== choice || !navigationFinished || !receipt) return
  leaveSaveChoice = null
  toolbarSaveDuringLeave.value = null
  restoreSavedWorkflowAddress(receipt, choice.pending.fromPath)
}

function restoreSavedWorkflowAddress(receipt: ToolbarSaveReceipt, fromPath: string) {
  const restore = () => {
    if (route.fullPath === fromPath && router.options.history.location === fromPath
      && !workflowNavigation.pending && !pendingNavigation.value) {
      void canonicalizeToolbarSave(receipt).catch(() => {})
    }
  }
  if (route.fullPath !== fromPath || workflowNavigation.pending) return
  if (router.options.history.location === fromPath) {
    restore()
  } else {
    // 浏览器 Back 取消时，原历史项须等 Vue Router 的 popstate 回到后才可替换。
    const onPopState = () => {
      stopWaitingForRestoredHistory?.()
      restore()
    }
    stopWaitingForRestoredHistory = () => {
      window.removeEventListener('popstate', onPopState)
      stopWaitingForRestoredHistory = undefined
    }
    window.addEventListener('popstate', onPopState)
  }
}

function finishWorkflowNavigation(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  if (approvedNavigation?.target === to) approvedNavigation = null
  const choice = leaveSaveChoice
  if (choice?.pending.target === to) {
    choice.navigationFinished = true
    restoreLeaveSaveAddress(choice)
  }
  // 全局守卫可能早于编辑器的离开确认。仅在最新目的地稳定后补同一画布的地址。
  if (toolbarSaveAfterNavigation && !workflowNavigation.pending && !pendingNavigation.value) {
    const receipt = toolbarSaveAfterNavigation
    toolbarSaveAfterNavigation = null
    toolbarSaveDuringLeave.value = null
    restoreSavedWorkflowAddress(receipt, route.fullPath)
  }
  // 导航失败留在原地址，或成功更新同一画布的首存地址：恢复守卫期间搁置的选择。
  if (route.fullPath === from.fullPath
    || (route.fullPath === to.fullPath && ownsSaveNavigation(to.fullPath, from.fullPath))) {
    void resumeWorkflowTemplatePicker()
  }
}

const stopWatchingNavigationError = router.onError((_error, to, from) => finishWorkflowNavigation(to, from))
const stopWatchingStartNavigation = router.afterEach((to, from, failure) => {
  finishWorkflowNavigation(to, from)
  // 被拒绝的导航不撤销当前操作；成功离开再返回也必须产生新的代次。
  if (failure || to.fullPath === from.fullPath) return
  if (activeRunStart?.canonicalRoute === to.fullPath) return
  invalidateRunStart()
})

onBeforeUnmount(() => {
  invalidateRunStart()
  stopWatchingStartNavigation()
  stopWatchingNavigationError()
  stopWaitingForRestoredHistory?.()
})

onMounted(async () => {
  window.addEventListener('beforeunload', handleBeforeUnload)
  window.addEventListener('keydown', handleEditorKeydown)
  void loadProjectList()
  initialWorkflowResources = Promise.allSettled([
    workflowStore.loadNodeTemplates(),
    runStore.loadRuns({ selectDefault: false }),
    fileStore.loadFiles(),
  ]).then(() => undefined)
  if (!hasWorkflowContext.value) {
    // 空白入口只在进入时清理；辅助读取返回时用户可能已经打开或编辑了新画布。
    workflowStore.resetToEmptyWorkflow()
    runStore.clearCurrentRun()
    initializingWorkflow.value = false
    return
  }
  const workflowId = String(route.params.id || 'new')
  await finishRouteWorkflowOpen(workflowId, loadRouteWorkflow(workflowId), true)
})

onBeforeUnmount(() => {
  pageActive = false
  workflowLoadRetry.value = null
  projectListLoadSequence += 1
  pendingWorkflowProjectSelection = null
  settleNavigation(false)
  saveNavigation = null
  stopGuardingSaveNavigation()
  comfyUiImportSequence += 1
  clearBlankImportFocus()
  workflowStore.invalidateWorkflowTemplatesLoad()
  window.removeEventListener('beforeunload', handleBeforeUnload)
  window.removeEventListener('keydown', handleEditorKeydown)
})

watch(
  [() => route.params.id, () => routeQueryString(route.query.projectId), () => routeQueryString(route.query.name)],
  async ([workflowId]) => {
    // 保存或 Run 仅规范化当前画布地址时，不能重新加载覆盖较新的编辑。
    if (activeRunStart?.canonicalRoute === route.fullPath || ownsSaveNavigation(route.fullPath)) return
    detachedTemplateSource.value = null
    copilotModelPreference.value = ''
    copilotComposerDraft.value = ''
    workflowLoadRetry.value = null
    if (!hasWorkflowContext.value) {
      initializingWorkflow.value = false
      // 清空画布同样代表旧加载失去归属，待完成的旧请求不能再写入项目或错误信息。
      workflowLoadSequence += 1
      pendingWorkflowProjectSelection = null
      workflowStore.resetToEmptyWorkflow()
      showCopilot.value = false
      showRunConsole.value = false
      return
    }
    showStarterGuide.value = false
    showPreflight.value = false
    const id = String(workflowId || 'new')
    await finishRouteWorkflowOpen(id, loadRouteWorkflow(id))
  },
)

async function canonicalizeToolbarSave(receipt: ToolbarSaveReceipt, markReady?: () => void) {
  if (!ownsToolbarSave(receipt) || pendingNavigation.value) return
  const { workflowId, projectId, navigationRevision, saveSequence } = receipt
  if (String(route.params.id || 'new') === workflowId) {
    markReady?.()
    return
  }
  const sourceWasReplaced = detachedTemplateSource.value !== null
    && detachedTemplateSource.value === routeWorkflowSource.value
  const canonicalRoute = {
    path: `/workflows/${workflowId}`,
    ...(route.hash && !sourceWasReplaced ? { hash: route.hash } : {}),
    query: {
      ...(projectId ? { projectId } : {}),
      ...(showWorkflowSource.value ? {
        sourceRunId: route.query.sourceRunId,
        nodeId: route.query.nodeId,
        runReturnLocation: route.query.runReturnLocation,
      } : {}),
    },
  }
  // 保存只规范化当前画布的地址，不丢弃保存期间的新编辑或重载历史。
  const navigation = {
    fromPath: route.fullPath,
    fullPath: router.resolve(canonicalRoute).fullPath,
    workflowId,
    navigationRevision,
    saveSequence,
  }
  saveNavigation = navigation
  try {
    const failure = await router.replace(canonicalRoute)
    if (!failure && saveNavigation === navigation && ownsSaveNavigation(route.fullPath)) markReady?.()
  } finally {
    if (saveNavigation === navigation) saveNavigation = null
  }
}

async function saveWorkflow() {
  const saveSequence = ++pageSaveSequence
  toolbarSaveDuringLeave.value = null
  toolbarSaveAfterNavigation = null
  try {
    const projectId = resolveWorkflowProjectId()
    const navigationRevision = pageNavigationRevision
    const operation = workflowStore.saveCurrentWorkflow({ projectId })
    const storeSaveSequence = workflowStore.workflowSaveRequestSequence
    const saved = await operation.catch(() => {
      // Only this toolbar write can report its failure to the pending leave choice.
      const message = workflowStore.savingError
      if (message && pageActive && saveSequence === pageSaveSequence && navigationRevision === pageNavigationRevision
        && storeSaveSequence === workflowStore.workflowSaveRequestSequence && pendingNavigation.value
        && !leaveSaveBusy.value && !workflowStore.saving) {
        leaveSaveError.value = message
      }
      return undefined
    })
    if (!saved) return
    const receipt = { workflowId: saved.workflowId, projectId, navigationRevision, saveSequence }
    if (!ownsToolbarSave(receipt)) return
    if (projectId) projectStore.linkWorkflowToProject(String(projectId), saved.workflowId)
    const markReady = () => projectStore.updateWorkflowStatus(saved.workflowId, 'ready')
    const pending = workflowNavigation.pending
    const anotherDestinationPending = pending && (pending.fullPath !== saveNavigation?.fullPath
      || route.fullPath !== saveNavigation?.fromPath)
    if (pendingNavigation.value || anotherDestinationPending) {
      // 全局守卫等待时编辑器的同路由更新确认尚未开始，不能用首存地址抢占目的地。
      // 更早的内部保存跳转仍由最新保存接替。
      toolbarSaveDuringLeave.value = receipt
      if (!pendingNavigation.value) toolbarSaveAfterNavigation = receipt
      markReady()
    } else {
      await canonicalizeToolbarSave(receipt, markReady)
    }
  } catch {
    // The store exposes the localized save error for the page banner.
  }
}

function dismissCopyOpenRecovery(event: MouseEvent) {
  if (copyingWorkflow.value) return
  if (document.activeElement === event.currentTarget) copyWorkflowTrigger.value?.focus()
  copyOpenRecovery.value = null
}

async function copyWorkflow() {
  if (!workflowStore.backendDefinitionId || copyingWorkflow.value || workflowStore.saving) return
  const sequence = ++pageCopySequence
  const navigationRevision = pageNavigationRevision
  const importSequence = comfyUiImportSequence
  const workflowId = workflowStore.workflowId
  const editRevision = workflowStore.editRevision
  let target = copyOpenRecovery.value
  const useLeaveConfirmation = target !== null && workflowStore.dirty
  const ownsRequest = () => pageActive && sequence === pageCopySequence
    && navigationRevision === pageNavigationRevision
    // 接受新导入即改变画布意图，不必等待读取或转换完成后才保护它。
    && importSequence === comfyUiImportSequence && workflowId === workflowStore.workflowId
    && (useLeaveConfirmation || editRevision === workflowStore.editRevision)
  const canFollow = () => ownsRequest() && !workflowNavigation.pending && !pendingNavigation.value
  copyingWorkflow.value = true
  try {
    if (!target) {
      workflowStore.setRunError(null)
      if (workflowStore.dirty) {
        const saved = await workflowStore.saveCurrentWorkflow({
          projectId: resolveWorkflowProjectId(),
        })
        // 自动保存只服务于点击时的图，不能复制保存等待期间换入或修改的图。
        if (!saved || !canFollow() || workflowStore.dirty) return
      }
      const copied = await workflowStore.copyCurrentWorkflow()
      target = {
        path: `/workflows/${copied.id}`,
        query: route.query.projectId ? { projectId: routeQueryString(route.query.projectId) } : undefined,
      }
    }
    if (!canFollow() || (!useLeaveConfirmation && workflowStore.dirty)) return
    await openCreatedWorkflowCopy(target, { ownsRequest, canFollow, useLeaveConfirmation })
  } catch (error) {
    if (ownsRequest()) workflowStore.setRunError(`${t('workflow.copyFailed')}: ${runErrorMessage(error)}`)
  } finally {
    if (sequence === pageCopySequence) copyingWorkflow.value = false
  }
}

async function openCreatedWorkflowCopy(
  target: WorkflowCopyTarget,
  { ownsRequest, canFollow, useLeaveConfirmation }: {
    ownsRequest: () => boolean
    canFollow: () => boolean
    useLeaveConfirmation: boolean
  },
) {
  let navigation: typeof copyNavigation = null
  try {
    navigation = { fromPath: route.fullPath, fullPath: router.resolve(target).fullPath, ownsRequest, useLeaveConfirmation }
    copyNavigation = navigation
    // 保留原画布，只有路由守卫完成后才由正常加载流程打开副本。
    const failure = await router.replace(target)
    if (!failure) return
  } catch {
    // 创建回执已经返回；导航异常不代表复制失败。
  } finally {
    if (copyNavigation === navigation) copyNavigation = null
  }
  // 仍在原画布才能提供重试；不抢占用户较新的导航、编辑或导入。
  if (canFollow()) copyOpenRecovery.value = target
}

async function resumeWorkflowTemplatePicker() {
  // 留页后继续上一次选择；允许离开时须等导航提交或失败，不提前抢焦点。
  await nextTick()
  const intent = workflowTemplatePickerIntent
  if (intent && intent.inputRevision !== workflowTemplateInputRevision) {
    workflowTemplatePickerIntent = null
    return
  }
  if (!pageActive || !intent || showingWorkflowTemplates.value
    || pendingNavigation.value || approvedNavigation || workflowNavigation.pending) return
  const { opener } = intent
  if (opener?.isConnected && !opener.matches(':disabled') && !opener.closest('[inert]')) {
    opener.focus({ preventScroll: true })
  }
  showingWorkflowTemplates.value = true
}

async function openWorkflowTemplates(event?: MouseEvent) {
  const opener = event?.currentTarget instanceof HTMLElement
    ? event.currentTarget
    : document.activeElement instanceof HTMLElement ? document.activeElement : null
  if (workflowStore.workflowTemplatesLoading) {
    return
  }
  const pickerRevision = workflowTemplatePickerRevision
  const inputRevision = workflowTemplateInputRevision
  const ownsRequest = () => pageActive && pickerRevision === workflowTemplatePickerRevision
  if (workflowTemplateLoadFeedback.value?.status === 'failed') {
    workflowTemplateLoadFeedback.value = { status: 'retrying' }
  }
  try {
    const templates = await workflowStore.loadWorkflowTemplates()
    if (!ownsRequest() || !templates) return
    workflowTemplateLoadFeedback.value = null
    if (inputRevision !== workflowTemplateInputRevision) return
    workflowTemplatePickerIntent = { opener, inputRevision }
    await resumeWorkflowTemplatePicker()
  } catch (error) {
    if (ownsRequest()) {
      // 模板列表的读取错误不能覆盖当前工作流的保存或启动反馈。
      workflowTemplateLoadFeedback.value = { status: 'failed', details: runErrorMessage(error) }
      await nextTick()
      if (ownsRequest() && !pendingNavigation.value && !approvedNavigation && !workflowNavigation.pending
        && inputRevision === workflowTemplateInputRevision
        && opener?.isConnected && !opener.matches(':disabled') && document.activeElement === document.body) {
        opener.focus({ preventScroll: true })
      }
    }
  }
}

function applyWorkflowTemplate(template: (typeof workflowStore.workflowTemplates)[number]) {
  if (!confirmDiscardUnsavedChanges()) {
    return
  }
  showComfyUiDraftReady.value = false
  workflowStore.useWorkflowTemplate(template)
  // A preset starts an independent canvas, not a continuation of the previous run.
  detachedTemplateSource.value = routeWorkflowSource.value
  copilotComposerDraft.value = ''
  runPromptValues.value = {}
  runPromptValidationActive.value = false
  showStarterGuide.value = supportsStarterGuide.value
  uiStore.setSelectedNode(workflowStore.nodes[0]?.id ?? null)
  closeWorkflowTemplatePicker()
}

function selectedInputFileId() {
  const startNode = workflowStore.nodes.find((node) => node.data.kind === 'start')
  const configuredFileId = startNode?.data.config.fileId
  return configuredFileId === undefined || configuredFileId === null || String(configuredFileId).trim() === ''
    ? undefined
    : String(configuredFileId).trim()
}

function runErrorMessage(error: unknown) {
  const apiError = toApiError(error, 'workflow')
  const details = [apiError.message, apiError.traceId ? `traceId=${apiError.traceId}` : undefined]
    .filter(Boolean)
    .join(' · ')
  return details || t('workflow.runFailedUnknown')
}

async function focusPreflightBlockers(opener: HTMLButtonElement) {
  const navigationRevision = pageNavigationRevision
  await nextTick()
  // 等待清单挂载；用户已移开焦点或正在离开页面时，不接管焦点。
  if (pageActive && navigationRevision === pageNavigationRevision
    && !pendingNavigation.value && !showingWorkflowTemplates.value
    && preflightOpener === opener && document.activeElement === opener) {
    preflightPanel.value?.focusBlockers()
  }
}

function blockInvalidRunInput(opener: HTMLButtonElement) {
  const missingInput = preflightIssues.value.find((issue) => issue.code === 'missingInputFile')
  if (preflightIssues.value.some((issue) => issue.level === 'blocking')) {
    openPreflight(opener)
    if (missingInput) {
      workflowStore.setRunError(t('workflow.runRequiresFileId'))
      void locatePreflightIssue(missingInput)
    } else if (document.activeElement === opener) {
      void focusPreflightBlockers(opener)
    }
    return true
  }
  return false
}

async function startRun(event: MouseEvent) {
  if (runButtonBusy.value || workflowStore.saving) {
    return
  }

  const opener = event.currentTarget as HTMLButtonElement
  if (blockInvalidRunInput(opener)) return
  if (missingRunPromptVariable.value) {
    runPromptValidationActive.value = true
    return
  }
  runPromptValidationActive.value = false
  const promptVariables = promptRunVariables()
  startingRun.value = true
  const operation = {
    generation: startNavigationGeneration,
    workflowId: workflowStore.workflowId,
    canonicalRoute: undefined as string | undefined,
  }
  activeRunStart = operation
  // 未保存模板共享 new 身份；派发前必须仍是点击时的画布，派发后保留原运行回执。
  const editRevision = workflowStore.editRevision
  const saveSequenceAtStart = workflowStore.workflowSaveRequestSequence
  let dispatched = false
  const ownsOperation = () => activeRunStart === operation
    && operation.generation === startNavigationGeneration
  const ownsWorkflow = () => ownsOperation() && operation.workflowId === workflowStore.workflowId
    && (dispatched || workflowStore.editRevision === editRevision)
  const projectId = resolveWorkflowProjectId()
  workflowStore.setRunError(null)
  try {
    await runStore.loadRuns({ selectDefault: false, workflowId: operation.workflowId })
    if (!ownsWorkflow()) return
    if (selectedInputFileId()) {
      await fileStore.loadFiles()
      if (!ownsWorkflow()) return
    }
    if (blockInvalidRunInput(opener)) return
    // 只提交用户本次明确配置的输入，不从全局文件列表猜测。
    const fileId = selectedInputFileId()

    const intent = workflowStartIntent({
      id: workflowStore.workflowId,
      name: workflowStore.workflowName,
      nodes: workflowStore.nodes,
      edges: workflowStore.edges,
    }, fileId, promptVariables)
    // 上次回执失败不代表未启动；改配置必须明确选择新运行，不能静默重复执行。
    if (pendingStart && pendingStart.intent !== intent
      && !window.confirm(t('workflow.runChangedIntentConfirm'))) return

    const submittedWorkflow = {
      workflowName: workflowStore.workflowName,
      nodes: workflowStore.nodes.map((node) => ({ ...node, data: { ...node.data } })),
    }
    // 运行读取历史时工具栏仍可保存。旧运行意图不能在另一保存冲突并刷新基线后，
    // 自动排队重提并覆盖远端；即使那次保存已经结束，也必须重新点击运行。
    if (workflowStore.workflowSaveRequestSequence !== saveSequenceAtStart) {
      workflowStore.setRunError(t('workflow.runSupersededBySave'))
      return
    }
    await workflowStore.saveCurrentWorkflow({
      allowMockFallback: false,
      projectId,
    })
    // 保存可能因导航或更新的画布而失效，不能继续读取别的工作流并启动。
    if (!ownsOperation() || workflowStore.editRevision !== editRevision) return
    operation.workflowId = workflowStore.workflowId
    if (projectId) {
      projectStore.linkWorkflowToProject(String(projectId), operation.workflowId)
    }
    if (String(route.params.id || 'new') !== operation.workflowId) {
      const canonicalRoute = {
        path: `/workflows/${operation.workflowId}`,
        query: projectId ? { projectId } : undefined,
      }
      operation.canonicalRoute = router.resolve(canonicalRoute).fullPath
      const failure = await router.replace(canonicalRoute)
      operation.canonicalRoute = undefined
      if (failure || !ownsWorkflow()) return
    }
    if (!workflowStore.backendDefinitionId) {
      workflowStore.setRunError(t('workflow.runRequiresBackendDefinition'))
      return
    }
    // 只有真正派发时才替换意图；保存失败、取消或迟到保存都保留原重试键。
    if (!pendingStart || pendingStart.intent !== intent) {
      pendingStart = { intent, idempotencyKey: crypto.randomUUID() }
    }
    const idempotencyKey = pendingStart.idempotencyKey
    dispatched = true
    const result = await workflowApi.startRun(
      operation.workflowId,
      { ...promptVariables, ...(fileId ? { fileId } : {}) },
      { allowMockFallback: false, idempotencyKey },
    )
    // 已派发的后端运行可从历史重新发现，但迟到响应不能接管新页面。
    if (!ownsWorkflow()) return
    pendingStart = null
    const run = runStore.createRunFromWorkflow({
      runId: result.runId,
      workflowId: operation.workflowId,
      ...submittedWorkflow,
      backendInstanceId: result.backendInstanceId,
      runtimeWorkflowId: result.runtimeWorkflowId,
      definitionId: result.definitionId,
      backendStatus: result.backendStatus,
    })
    // 既有实例的终态不代表发生新启动，也不能改写另一条运行的项目标记。
    if (!['SUCCESS', 'FAILED', 'CANCELLED'].includes(result.backendStatus ?? '')) {
      projectStore.updateWorkflowStatus(operation.workflowId, 'running')
    }
    runStore.subscribeCurrentRun()
    await router.push(`/runs/${run.id}`)
  } catch (error) {
    if (ownsWorkflow()) {
      workflowStore.setRunError(`${t('workflow.runFailed')}: ${runErrorMessage(error)}`)
    }
  } finally {
    if (ownsOperation()) {
      activeRunStart = null
      startingRun.value = false
    }
  }
}

function openCopilot() {
  showRunConsole.value = false
  showCopilot.value = true
}

function openRunConsole() {
  showCopilot.value = false
  showRunConsole.value = true
}

function templateByKind(kind: WorkflowNodeKind) {
  return workflowStore.templates.find((template) => template.kind === kind)
}

function handleCopilotCanvasAction(action: WorkflowCopilotCanvasAction): boolean {
  const template = templateByKind(action.nodeKind)
  if (!template) return false

  const node = action.type === 'add-node-after'
    ? workflowStore.addNodeAfter(action.sourceNodeId, template)
    : workflowStore.addNodeFromTemplate(template, {
        x: 80 + workflowStore.nodes.length * 40,
        y: 160 + workflowStore.nodes.length * 30,
      })

  if (!node) return false
  uiStore.setSelectedNode(node.id)
  return true
}

function handleCopilotWorkflowDraft(request: CopilotWorkflowDraftApplyRequest, allowUnavailableCustomDrafts = false) {
  const applied = workflowStore.applyCopilotWorkflowDraft(request, { allowUnavailableCustomDrafts })
  if (applied) {
    if (!workflowStore.nodes.some((node) => node.id === uiStore.selectedNodeId)) uiStore.setSelectedNode(null)
    void canvasRef.value?.fitCanvas()
  }
  return applied
}

async function saveCopilotCustomNodeDrafts(definitions: CustomDefinition[], signal?: AbortSignal) {
  await workflowStore.saveCustomDefinitions(mergeCustomDefinitions(workflowStore.customDefinitions, definitions), false, signal)
}

function handleCopilotCanvasEdit(request: CopilotWorkflowDraftApplyRequest) {
  return handleCopilotWorkflowDraft(request, true)
}
</script>

<template>
  <UnsavedNavigationDialog :open="leaveDialogReady" :busy="leaveSaveBusy || workflowStore.saving" :error="leaveSaveError" :saved="leaveAlreadySaved" @save="saveBeforeLeaving" @discard="discardNavigation" @stay="stayOnWorkflowPage" />
  <div class="h-full min-h-0" :inert="Boolean(pendingNavigation) || undefined" @pointerdown.capture="noteEditorInteraction" @wheel.capture.passive="noteEditorInteraction" @keydown.capture="noteEditorInteraction" @input.capture="noteEditorInteraction">
  <input
    ref="comfyUiFileInput"
    type="file"
    accept=".json,application/json"
    class="hidden"
    @change="handleComfyUiFileChange"
    @cancel="clearBlankImportFocus"
  />
  <p class="sr-only" role="status" data-testid="comfyui-import-draft-status">{{ comfyUiDraftMessage }}</p>

  <!-- 失败后原地重试，保持退出入口和正在使用的键盘焦点。 -->
  <section v-if="workflowSurface === 'loading'" class="grid h-full place-items-center bg-app-bg px-6">
    <div class="flex items-center gap-3 rounded-xl border border-app-border bg-white px-6 py-5 text-sm font-medium text-text-secondary shadow-panel">
      <LoaderCircle class="h-5 w-5 animate-spin text-primary" />
      {{ t('workflow.loading') }}
    </div>
  </section>

  <section v-else-if="workflowSurface === 'recovery'" class="grid h-full place-items-center bg-app-bg px-6">
    <div class="w-full max-w-xl rounded-2xl border border-status-error/25 bg-white p-7 shadow-panel">
      <p class="text-lg font-semibold text-text-primary">{{ t('workflow.loadFailedTitle') }}</p>
      <p aria-live="polite" aria-atomic="true" class="mt-3 rounded-lg px-4 py-3 text-sm leading-6" :class="workflowLoadRetry ? 'bg-app-bg2 text-text-secondary' : 'bg-red-50 text-status-error'">
        {{ workflowLoadRetry ? t('workflow.loading') : workflowStore.loadingError }}
      </p>
      <div class="mt-5 flex flex-wrap gap-3">
        <button type="button" data-testid="retry-workflow-load" :aria-disabled="Boolean(workflowLoadRetry)" class="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-white shadow-node hover:bg-primary-dark aria-disabled:cursor-wait aria-disabled:opacity-70" @click="retryCurrentDefinition">
          <RotateCcw class="h-4 w-4" />
          {{ t('workflow.retryLoad') }}
        </button>
        <RouterLink to="/projects" class="inline-flex items-center rounded-lg border border-app-border bg-white px-4 py-2.5 text-sm font-semibold text-text-secondary hover:border-primary/30 hover:text-primary">
          {{ t('workflow.returnToProjects') }}
        </RouterLink>
      </div>
    </div>
  </section>

  <section v-else-if="workflowSurface === 'empty'" class="grid h-full place-items-center bg-app-bg px-6">
    <div class="w-full max-w-3xl overflow-hidden rounded-2xl border border-app-border bg-white shadow-panel">
      <div class="border-b border-app-border bg-gradient-to-r from-primary/8 via-white to-white px-8 py-7">
        <div class="inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-primary text-white shadow-node">
          <Workflow class="h-6 w-6" />
        </div>
        <p class="mt-5 text-2xl font-semibold tracking-tight text-text-primary">
          {{ t('workflow.emptyTitle') }}
        </p>
        <p class="mt-2 max-w-2xl text-sm leading-6 text-text-secondary">
          {{ t('workflow.emptyHint') }}
        </p>
      </div>

      <div class="grid gap-4 p-6 md:grid-cols-2">
        <RouterLink
          to="/projects"
          class="group rounded-xl border border-app-border bg-app-bg2 p-5 transition hover:border-primary/30 hover:bg-primary-soft/50"
        >
          <div class="flex items-center gap-3">
            <span class="grid h-10 w-10 place-items-center rounded-lg bg-white text-primary shadow-sm">
              <FolderKanban class="h-5 w-5" />
            </span>
            <div>
              <p class="text-sm font-semibold text-text-primary">{{ t('workflow.emptyOpenProjects') }}</p>
              <p class="mt-1 text-xs text-text-muted">{{ t('workflow.emptyOpenProjectsHint') }}</p>
            </div>
          </div>
        </RouterLink>

        <RouterLink
          to="/projects"
          class="group rounded-xl border border-primary/20 bg-primary px-5 py-5 text-white shadow-node transition hover:bg-primary-dark"
        >
          <div class="flex items-center gap-3">
            <span class="grid h-10 w-10 place-items-center rounded-lg bg-white/15">
              <Plus class="h-5 w-5" />
            </span>
            <div>
              <p class="text-sm font-semibold">{{ t('workflow.emptyCreateWorkflow') }}</p>
              <p class="mt-1 text-xs text-white/75">{{ t('workflow.emptyCreateWorkflowHint') }}</p>
            </div>
          </div>
        </RouterLink>

        <button
          type="button"
          data-action="import-comfyui"
          class="group rounded-xl border border-primary/20 bg-white p-5 text-left transition hover:border-primary/40 hover:bg-primary-soft/30 disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="importingComfyUi"
          @click="openComfyUiFilePicker"
        >
          <div class="flex items-center gap-3">
            <span class="grid h-10 w-10 place-items-center rounded-lg bg-primary-soft text-primary shadow-sm">
              <FileJson class="h-5 w-5" />
            </span>
            <div>
              <p class="text-sm font-semibold text-text-primary">{{ importingComfyUi ? t('workflow.importingComfyUi') : t('workflow.importComfyUi') }}</p>
              <p class="mt-1 text-xs text-text-muted">{{ t('workflow.importComfyUiHint') }}</p>
            </div>
          </div>
        </button>
      </div>
      <p v-if="comfyUiImportError" class="mx-6 mb-6 rounded-lg border border-status-error/30 bg-red-50 px-4 py-3 text-sm text-status-error" role="alert">
        {{ comfyUiImportError }}
      </p>
      <p v-if="comfyUiImportNotice" class="mx-6 mb-6 rounded-lg border border-primary/30 bg-primary-soft/40 px-4 py-3 text-sm text-primary" role="status" data-testid="comfyui-import-notice">
        {{ comfyUiImportNotice }}
      </p>
    </div>
  </section>

  <section v-else data-testid="workflow-editor" class="relative grid h-full grid-rows-[auto_auto_minmax(0,1fr)]">
    <header :inert="showingWorkflowTemplates || undefined" class="flex flex-col gap-3 border-b border-app-border bg-white px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="min-w-0">
        <h1 ref="workflowHeading" tabindex="-1" class="rounded-sm text-sm font-semibold text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">{{ workflowStore.workflowName }}</h1>
        <p class="truncate text-xs text-text-muted">{{ t('workflow.mockWorkflow') }} · {{ workflowStore.nodes.length }} {{ t('common.nodes') }} · {{ workflowStore.edges.length }} {{ t('common.edges') }}</p>
        <p v-if="comfyUiDraftMessage" class="mt-2 rounded-md border border-primary/30 bg-primary-soft/40 px-3 py-2 text-xs font-medium text-primary" data-testid="comfyui-import-draft-hint">
          {{ comfyUiDraftMessage }}
        </p>
        <p v-if="workflowPageError" class="mt-2 rounded-md border border-status-error/30 bg-red-50 px-3 py-2 text-xs font-medium text-status-error" role="alert">
          {{ workflowPageError }}
        </p>
        <div v-if="copyOpenRecovery" class="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary-soft/40 px-3 py-2 text-xs font-medium text-primary">
          <span :id="copyOpenRecoveryId" data-testid="copy-open-recovery" role="status">{{ t('workflow.copyCreatedNotOpened') }}</span>
          <button
            type="button"
            class="rounded border border-primary/30 bg-white px-2 py-1 hover:bg-primary-soft/40 disabled:opacity-60"
            data-action="dismiss-copy-open-recovery"
            :disabled="copyingWorkflow"
            @click="dismissCopyOpenRecovery"
          >{{ t('common.close') }}</button>
        </div>
        <p
          v-if="workflowTemplateLoadError"
          :id="workflowTemplateLoadErrorId"
          data-testid="workflow-template-load-error"
          class="mt-2 rounded-md border border-status-error/30 bg-red-50 px-3 py-2 text-xs font-medium text-status-error"
          role="alert"
        >
          {{ t('workflow.templatesLoadFailed') }}: {{ workflowTemplateLoadError }}
        </p>
        <p v-if="comfyUiImportError" class="mt-2 rounded-md border border-status-error/30 bg-red-50 px-3 py-2 text-xs font-medium text-status-error" role="alert">
          {{ comfyUiImportError }}
        </p>
        <p v-if="comfyUiImportNotice" class="mt-2 rounded-md border border-primary/30 bg-primary-soft/40 px-3 py-2 text-xs font-medium text-primary" role="status" data-testid="comfyui-import-notice">
          {{ comfyUiImportNotice }}
        </p>
        <p
          v-if="workflowStore.saveRecovery && ['reconciling', 'committed', 'committedWithNewerEdits'].includes(workflowStore.saveRecovery.status)"
          class="mt-2 rounded-md border border-primary/30 bg-primary-soft/40 px-3 py-2 text-xs font-medium text-primary"
          role="status"
          data-testid="save-recovery-hint"
        >
          {{ workflowStore.saveRecovery.message }}
        </p>
        <div
          v-if="projectListLoadError"
          class="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary-soft/40 px-3 py-2 text-xs font-medium text-primary"
          role="status"
          data-testid="project-list-load-error"
        >
          <span>{{ projectListLoadError }}</span>
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded border border-primary/30 bg-white px-2 py-1 font-semibold hover:bg-primary-soft/40 disabled:cursor-wait disabled:opacity-60"
            data-testid="retry-project-list"
            :disabled="projectListLoading"
            @click="retryProjectList"
          >
            <LoaderCircle v-if="projectListLoading" class="h-3.5 w-3.5 animate-spin" />
            <RotateCcw v-else class="h-3.5 w-3.5" />
            {{ projectListLoading ? t('workflow.retryingProjectList') : t('workflow.retryProjectList') }}
          </button>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-action="import-comfyui"
          class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary hover:border-primary/30 hover:text-primary disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="importingComfyUi"
          @click="openComfyUiFilePicker"
        >
          <LoaderCircle v-if="importingComfyUi" class="h-4 w-4 animate-spin" />
          <Upload v-else class="h-4 w-4" />
          {{ importingComfyUi ? t('workflow.importingComfyUi') : t('workflow.importComfyUi') }}
        </button>
        <button
          type="button"
          data-action="workflow-templates"
          class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary hover:border-primary/30 hover:text-primary disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="workflowStore.workflowTemplatesLoading"
          :aria-describedby="workflowTemplateLoadError ? workflowTemplateLoadErrorId : undefined"
          @click="openWorkflowTemplates"
        >
          <LoaderCircle v-if="workflowStore.workflowTemplatesLoading" class="h-4 w-4 animate-spin" />
          <RotateCcw v-else-if="workflowTemplateLoadError" class="h-4 w-4" />
          <Library v-else class="h-4 w-4" />
          {{ workflowTemplateButtonLabel }}
        </button>
        <button
          v-if="workflowStore.backendDefinitionId"
          ref="copyWorkflowTrigger"
          type="button"
          data-action="copy-workflow"
          class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary hover:border-primary/30 hover:text-primary disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="(!copyOpenRecovery && copyingWorkflow) || workflowStore.saving"
          :aria-disabled="copyOpenRecovery && copyingWorkflow ? true : undefined"
          :aria-describedby="copyOpenRecovery ? copyOpenRecoveryId : undefined"
          @click="copyWorkflow"
        >
          <LoaderCircle v-if="copyingWorkflow" class="h-4 w-4 animate-spin" />
          <RotateCcw v-else-if="copyOpenRecovery" class="h-4 w-4" />
          <Copy v-else class="h-4 w-4" />
          {{ copyOpenRecovery
            ? t(copyingWorkflow ? 'workflow.openingCreatedCopy' : 'workflow.retryOpenCreatedCopy')
            : t(copyingWorkflow ? 'workflow.copyingWorkflow' : 'workflow.copyWorkflow') }}
        </button>
        <button type="button" class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50" :title="t('workflow.undo')" :aria-label="t('workflow.undo')" :disabled="!workflowStore.canUndo" @click="restoreWorkflowHistory('undo')">
          <Undo2 class="h-4 w-4" />
          <span class="hidden xl:inline">{{ t('workflow.undo') }}</span>
        </button>
        <button type="button" class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50" :title="t('workflow.redo')" :aria-label="t('workflow.redo')" :disabled="!workflowStore.canRedo" @click="restoreWorkflowHistory('redo')">
          <Redo2 class="h-4 w-4" />
          <span class="hidden xl:inline">{{ t('workflow.redo') }}</span>
        </button>
        <button type="button" class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary hover:text-primary" @click="resetWorkflow">
          <RotateCcw class="h-4 w-4" />
          {{ t('workflow.reset') }}
        </button>
        <button type="button" class="inline-flex items-center gap-2 rounded-md border border-primary/30 bg-white px-3 py-2 text-sm font-medium text-primary hover:bg-primary-soft disabled:opacity-60" :disabled="workflowStore.saving" @click="saveWorkflow">
          <Save class="h-4 w-4" />
          {{ workflowStore.saving ? t('workflow.saving') : workflowStore.dirty ? t('workflow.saveWorkflow') : t('workflow.saved') }}
        </button>
        <button
          v-if="supportsStarterGuide"
          ref="starterGuideTrigger"
          type="button"
          data-action="workflow-guide"
          class="rounded-md border border-app-border px-3 py-2 text-sm text-primary"
          :aria-expanded="showStarterGuide"
          :aria-controls="showStarterGuide ? starterGuideId : undefined"
          @click="showStarterGuide = !showStarterGuide"
        >{{ pt('guide') }}</button>
        <button ref="preflightTrigger" type="button" data-action="workflow-preflight" class="rounded-md border border-app-border px-3 py-2 text-sm text-primary" :aria-expanded="showPreflight" :aria-controls="showPreflight ? preflightId : undefined" @click="togglePreflight">{{ pt('title') }}</button>
        <button type="button" class="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-70" :title="runButtonBusy ? runButtonLabel : undefined" :disabled="runButtonBusy || workflowStore.saving" @click="startRun">
          <LoaderCircle v-if="runButtonBusy && !currentWorkflowRunWaiting" class="h-4 w-4 animate-spin" />
          <PauseCircle v-else-if="currentWorkflowRunWaiting" class="h-4 w-4" />
          <Play v-else class="h-4 w-4" />
          {{ runButtonLabel }}
        </button>
      </div>
    </header>

    <section
      v-if="runPromptInputs.length"
      :inert="showingWorkflowTemplates || undefined"
      data-testid="workflow-run-inputs"
      class="mx-5 mt-4 space-y-3 rounded-xl border border-app-border bg-white p-4 shadow-sm"
      @input.capture="noteWorkflowTemplateInput"
      @compositionstart.capture="noteWorkflowTemplateInput"
    >
      <h2 class="text-sm font-semibold text-text-primary">{{ t('workflow.runPromptInputsTitle') }}</h2>
      <label v-for="input in runPromptInputs" :key="input.variable" class="block">
        <span class="mb-2 block text-sm font-medium text-text-primary">{{ t('workflow.runPromptInputLabel', { variable: input.variable }) }}</span>
        <textarea
          class="min-h-24 w-full resize-y rounded-lg border border-app-border bg-app-bg2 px-3 py-3 text-sm outline-none focus:border-primary disabled:opacity-60"
          :aria-label="t('workflow.runPromptInputLabel', { variable: input.variable })"
          :data-run-input="input.variable"
          :aria-invalid="invalidRunPromptVariable === input.variable || undefined"
          :aria-describedby="invalidRunPromptVariable === input.variable ? runPromptInputErrorId : undefined"
          :disabled="runButtonBusy || workflowStore.saving"
          :value="runPromptValues[input.variable] ?? ''"
          @input="updateRunPromptValue(input.variable, $event)"
        />
        <p class="mt-1 text-xs text-text-muted">{{ input.nodeLabels.join(', ') }}</p>
      </label>
      <p v-if="runPromptInputError" :id="runPromptInputErrorId" data-run-input-error role="alert" class="text-sm text-status-error">{{ runPromptInputError }}</p>
    </section>

    <div :inert="showingWorkflowTemplates || undefined" class="max-h-[45vh] overflow-y-auto"><RunNodeRecoveryBanner v-if="showWorkflowSource" :workflow-id="workflowStore.workflowId" :definition-id="workflowStore.backendDefinitionId" :version="workflowStore.backendVersion" :nodes="workflowStore.nodes" :node-id="routeQueryString(route.query.nodeId)" :source-run-id="routeQueryString(route.query.sourceRunId)" :return-location="routeQueryString(route.query.runReturnLocation)" :interaction-revision="editorInteractionRevision" @auto-locate="locateSourceRunNode" @locate="locateSourceRunNode" /><WorkflowStarterGuide v-if="showStarterGuide && supportsStarterGuide" :id="starterGuideId" :nodes="workflowStore.nodes" :run="currentWorkflowRun" :busy="runButtonBusy || workflowStore.saving" @locate="locateStarterNode" @run="startGuidedRun" @results="openGuidedResults" @close="hideStarterGuide" /><WorkflowPreflight v-if="showPreflight" :id="preflightId" ref="preflightPanel" :issues="preflightIssues" @close="closePreflight" @locate="locatePreflightIssue" /></div>
    <div class="relative grid min-h-0 min-w-0 grid-cols-1 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_420px] lg:overflow-hidden">
      <div
        class="contents"
        :inert="showingWorkflowTemplates || undefined"
        @input.capture="noteWorkflowTemplateInput"
        @change.capture="noteWorkflowTemplateInput"
        @compositionstart.capture="noteWorkflowTemplateInput"
      >
      <WorkflowCanvas ref="canvasRef" />
      <NodeInspector @open-copilot="openCopilot" @open-logs="openRunConsole" @open-connection-wizard="noteConnectionWizardOpen" />

      <Transition
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="translate-x-6 opacity-0"
        enter-to-class="translate-x-0 opacity-100"
        leave-active-class="transition duration-150 ease-in"
        leave-from-class="translate-x-0 opacity-100"
        leave-to-class="translate-x-6 opacity-0"
      >
        <div v-if="showCopilot" class="absolute inset-y-0 right-0 z-30 w-[min(390px,calc(100%-1rem))] border-l border-app-border bg-white shadow-panel">
          <AICopilotPanel
            v-model:model-preference="copilotModelPreference"
            v-model:composer-draft="copilotComposerDraft"
            :context="copilotContext"
            :apply-workflow-draft="handleCopilotWorkflowDraft"
            :apply-canvas-edit="handleCopilotCanvasEdit"
            :save-custom-node-drafts="saveCopilotCustomNodeDrafts"
            :apply-canvas-action="handleCopilotCanvasAction"
            @close="showCopilot = false"
          />
        </div>
      </Transition>

      <Transition
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="translate-x-6 opacity-0"
        enter-to-class="translate-x-0 opacity-100"
        leave-active-class="transition duration-150 ease-in"
        leave-from-class="translate-x-0 opacity-100"
        leave-to-class="translate-x-6 opacity-0"
      >
        <div v-if="showRunConsole" class="absolute bottom-4 right-4 top-4 z-20 w-[min(520px,calc(100%-2rem))] overflow-hidden rounded-xl shadow-panel">
          <RunConsole :lookup-retry-blocked="startingRun" @retry-lookup="retryWorkflowRunLookup" @close="showRunConsole = false" />
        </div>
      </Transition>

      </div>
    </div>
    <!-- 可用空间按整个编辑器计算，避免向导或预检面板压缩画布时截断弹框。 -->
    <div v-if="showingWorkflowTemplates" class="absolute inset-0 z-40 grid grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] place-items-center overflow-hidden bg-slate-950/25 p-4">
      <section ref="workflowTemplateDialog" tabindex="-1" class="min-h-0 w-full min-w-0 max-h-full max-w-xl overflow-y-auto overscroll-contain rounded-xl border border-app-border bg-white p-5 shadow-panel [overflow-wrap:anywhere]" role="dialog" aria-modal="true" aria-labelledby="workflow-template-title">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0">
            <h2 id="workflow-template-title" class="text-base font-semibold text-text-primary">{{ t('workflow.templates') }}</h2>
            <p class="mt-1 text-xs text-text-muted">{{ t('workflow.templatesHint') }}</p>
          </div>
          <button type="button" class="shrink-0 rounded-md p-1 text-text-muted hover:bg-slate-100 hover:text-text-primary" :aria-label="t('common.close')" @click="closeWorkflowTemplatePicker">
            <X class="h-5 w-5" />
          </button>
        </div>
        <div class="mt-4 grid gap-2">
          <button
            v-for="template in workflowStore.workflowTemplates"
            :key="template.id"
            type="button"
            class="rounded-lg border border-app-border px-4 py-3 text-left transition hover:border-primary/40 hover:bg-primary-soft/20"
            @click="applyWorkflowTemplate(template)"
          >
            <p class="text-sm font-semibold text-text-primary">{{ template.name }}</p>
            <p class="mt-1 text-xs text-text-muted">{{ template.description || t('workflow.templatesHint') }}</p>
            <p class="mt-2 text-[11px] text-text-muted">{{ template.nodes.length }} {{ t('common.nodes') }} · {{ template.edges.length }} {{ t('common.edges') }}</p>
          </button>
          <p v-if="workflowStore.workflowTemplates.length === 0" class="rounded-lg border border-dashed border-app-border px-4 py-6 text-center text-sm text-text-muted">
            {{ t('workflow.noTemplates') }}
          </p>
        </div>
      </section>
    </div>
  </section>
  </div>
</template>
