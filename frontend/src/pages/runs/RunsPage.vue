<script setup lang="ts">
import { Activity, AlertTriangle, ArrowRight, Boxes, CircleStop, RefreshCw } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { isNavigationFailure, NavigationFailureType, useRoute, useRouter, type RouteLocationNormalizedLoaded } from 'vue-router'

import { toApiError } from '@/api/client/apiError'
import type { RuntimeExecutionSnapshot } from '@/api/modules/runtime'
import HumanApprovalDialog, { type HumanApprovalRequestView, type HumanApprovalTarget } from '@/components/run/HumanApprovalDialog.vue'
import LogStream from '@/components/run/LogStream.vue'
import RunTimeline from '@/components/run/RunTimeline.vue'
import SubworkflowChildRuns from '@/components/run/SubworkflowChildRuns.vue'
import FailedNodeRerunDialog from '@/components/run/FailedNodeRerunDialog.vue'
import type { RunNodeState, WorkflowRun, WorkflowCancellationCleanupStatus } from '@/types/run'
import StatusBadge from '@/components/ui/StatusBadge.vue'
import { useRunStore } from '@/stores/runStore'
import { runArtifactsLocation } from '@/utils/runNavigation'
import { pendingWorkflowNavigation } from '@/utils/workflowNavigation'
import { runHistoryMessages } from './runHistoryMessages'
import { directRunId, matchesRunHistorySearch, readRunHistoryQuery, runHistoryPageSizes, runHistoryStatuses } from './runHistoryQuery'

const runStore = useRunStore()
const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const { t: historyText } = useI18n({ useScope: 'local', messages: runHistoryMessages })
const filters = computed(() => readRunHistoryQuery(route.query))
const searchDraft = ref(filters.value.q)
const workflowDraft = ref(filters.value.workflowId)
const statusDraft = ref(filters.value.status)
const directIdDraft = ref('')
const directIdError = ref(false)
const coldDetailTarget = ref<string>()
const runDetailRegion = ref<HTMLElement | null>(null)
const runHistoryRegion = ref<HTMLElement | null>(null)
const retryingHistory = ref(false)
let historyRetryGeneration = 0
let historyRetryCleanup: (() => void) | undefined
const historyReconciliations = new WeakMap<Promise<void>, Promise<void>>()
const historyKey = computed(() => JSON.stringify([filters.value.workflowId, filters.value.status, filters.value.page, filters.value.pageSize]))
const confirmedTerminalStatuses = new Set(['SUCCESS', 'FAILED', 'CANCELLED'])
const historyStatusMismatches = computed(() => new Set(runStore.historyRuns
  .filter(run => filters.value.status && run.backendStatus !== filters.value.status
    && confirmedTerminalStatuses.has(run.backendStatus ?? ''))
  .map(run => run.id)))
const matchingStatusRuns = computed(() => runStore.historyRuns.filter(run => !historyStatusMismatches.value.has(run.id)))
const visibleRuns = computed(() => matchingStatusRuns.value.filter(run => matchesRunHistorySearch(run, filters.value.q)))
// WAITING 的 100 是快照合并占位，不是已完成进度；实际数值更新仍原样展示。
function displayRunProgress(run: Pick<WorkflowRun, 'status' | 'progress'>) {
  return run.status === 'waiting' && run.progress === 100 ? null : run.progress
}
const selectedProgress = computed(() => selectedRun.value ? displayRunProgress(selectedRun.value) : null)
const historyStatusStale = computed(() => historyStatusMismatches.value.size > 0)
const pageCount = computed(() => Math.max(1, Math.ceil(runStore.historyTotal / filters.value.pageSize)))
const historyPageLabel = computed(() => historyText('page', { page: filters.value.page, pages: pageCount.value, total: runStore.historyTotal }))
const historyPageTotalConfirmed = computed(() => !runStore.historyLoading && !runStore.historyError && !historyStatusStale.value)
const selectedRouteId = computed(() => Array.isArray(route.params.id) ? route.params.id[0] : route.params.id)
// 列表路由还没有选中运行；编辑器或上一次详情留下的缓存不属于这个路由。
const selectedRun = computed(() => selectedRouteId.value && selectedRouteId.value === runStore.currentRun?.id
  ? runStore.currentRun : null)
const selectedDetailReady = computed(() => Boolean(selectedRun.value))
const pageError = computed(() => {
  const detailError = selectedRouteId.value ? runStore.error : null
  if (detailError) return { scope: 'detail', message: detailError } as const
  return runStore.historyError ? { scope: 'history', message: runStore.historyError } as const : null
})
const selectedOutsidePage = computed(() => selectedDetailReady.value && runStore.currentRun && !runStore.historyLoading && !runStore.historyError
  && !visibleRuns.value.some(run => run.id === runStore.currentRun?.id))
let historyRequest: Promise<void> | undefined
const confirmedHistoryKey = ref<string>()
const confirmedHistoryRequestId = ref<number>()
let routeGeneration = 0
let detailNavigationGeneration = 0
const defaultSelectionReady = ref(false)
const detailFocusCleanups = new Set<() => void>()
let active = true

function requestHistoryPage() {
  confirmedHistoryRequestId.value = undefined
  const requestKey = historyKey.value
  const workflowFilter = filters.value.workflowId || undefined
  // 数字工作流 ID 是定义 ID，精确匹配；其他取值沿用旧参数保持兼容。
  const definitionId = workflowFilter && /^\d+$/.test(workflowFilter) ? Number(workflowFilter) : undefined
  const request = runStore.loadHistoryPage({
    ...(definitionId !== undefined ? { definitionId } : workflowFilter ? { workflowId: workflowFilter } : {}),
    status: filters.value.status || undefined,
    page: filters.value.page,
    pageSize: filters.value.pageSize,
  })
  const requestId = runStore.historyRequestId
  historyRequest = request.then(() => {
    if (active && runStore.historyRequestId === requestId && !runStore.historyError) {
      confirmedHistoryKey.value = requestKey
      confirmedHistoryRequestId.value = requestId
    }
  })
  return historyRequest
}

function updateFilters(patch: Record<string, string | number | undefined>) {
  const query = { ...route.query }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === '') delete query[key]
    else query[key] = String(value)
  }
  void router.push({ path: route.path, query })
}

function applyFilters() {
  // 关键词只搜索已加载的这一页，不影响取数：只有服务器筛选变化才回到第一页。
  const serverFiltersChanged = workflowDraft.value.trim() !== filters.value.workflowId
    || statusDraft.value !== filters.value.status
  updateFilters({
    q: searchDraft.value.trim(),
    workflowId: workflowDraft.value.trim(),
    status: statusDraft.value,
    page: serverFiltersChanged ? 1 : filters.value.page,
  })
}

function clearFilters() {
  searchDraft.value = ''
  workflowDraft.value = ''
  statusDraft.value = ''
  updateFilters({ q: undefined, workflowId: undefined, status: undefined, page: 1 })
}

function openRunById() {
  const id = directRunId(directIdDraft.value)
  directIdError.value = !id
  if (id) selectRun(id)
}

// 详情切换只改变运行 ID；只有实际改变列表范围时才回填筛选表单。
watch([() => filters.value.q, historyKey], () => {
  historyRetryGeneration += 1
  retryingHistory.value = false
  historyRetryCleanup?.()
  const { q, workflowId, status } = filters.value
  searchDraft.value = q
  workflowDraft.value = workflowId
  statusDraft.value = status
})
const dismissedApprovalKey = ref<string | null>(null)
const cancellingRunIds = ref(new Set<string>())
const cancellationErrors = ref<Record<string, string>>({})
const cancellationCleanupErrorState = ref<{ runId: string; selectionGeneration: number; message: string } | null>(null)
type CleanupAttempt = Pick<WorkflowCancellationCleanupStatus, 'status' | 'attemptCount'>
const cancellationCleanupRetryError = ref<(CleanupAttempt & { message: string }) | null>(null)
const retryingCancellationCleanupRunIds = ref(new Set<string>())
const cancellationCleanupRegion = ref<HTMLElement | null>(null)
const cancellationCleanupRetryButton = ref<HTMLButtonElement | null>(null)
const cancellationCleanupManualRefresh = ref<symbol | null>(null)
const refreshingCancellationCleanup = computed(() => cancellationCleanupManualRefresh.value !== null)
let cancellationCleanupSelectionGeneration = 0
let cancellationCleanupFeedbackRequestId = 0
const cancellationCleanupError = computed(() => {
  const error = cancellationCleanupErrorState.value
  return error && error.runId === runStore.currentRun?.id && error.selectionGeneration === cancellationCleanupSelectionGeneration
    ? error.message : null
})
const retryingCancellationCleanup = computed(() => Boolean(
  runStore.currentRun && retryingCancellationCleanupRunIds.value.has(runStore.currentRun.id),
))
let cancellationCleanupPoll: ReturnType<typeof setInterval> | undefined
let cancellationCleanupAutomaticRead: { runId: string; selectionGeneration: number } | null = null
const cancelling = computed(() => Boolean(runStore.currentRun && cancellingRunIds.value.has(runStore.currentRun.id)))
const cancellationError = computed(() => {
  const run = runStore.currentRun
  // 节点局部推断终态不能确认取消结果，只有后端权威终态才能隐藏提示。
  return run && !['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.backendStatus ?? '')
    ? cancellationErrors.value[run.id] : undefined
})
const cancellationCleanupMessage = computed(() => {
  const cleanup = runStore.currentRun?.cancellationCleanup
  if (!cleanup) return ''
  if (cleanup.status === 'COMPLETE' || cleanup.status === 'NOT_REQUIRED') {
    return t(cleanup.status === 'COMPLETE' ? 'runs.cleanupComplete' : 'runs.cleanupNotRequired')
  }
  if (cleanup.status === 'PROCESSING') return t('runs.cleanupProcessing')
  if (cleanup.status === 'FAILED' || cleanup.lastError) return t('runs.cleanupFailed')
  return t('runs.cleanupPending')
})
type RerunOrigin = { source: RouteLocationNormalizedLoaded; opener: HTMLButtonElement | null }
const rerunTarget = shallowRef<(RerunOrigin & { node: RunNodeState }) | null>(null)
const rerunReceipt = shallowRef<(RerunOrigin & { instanceId: number }) | null>(null)
const canRerun = computed(() => selectedDetailReady.value && runStore.currentRun?.backendStatus === 'FAILED' && Boolean(runStore.currentRun?.backendInstanceId))

function openRerun(node: RunNodeState, trigger: HTMLButtonElement) {
  rerunReceipt.value = null
  const opener = document.activeElement === trigger ? trigger : null
  rerunTarget.value = { node, source: router.currentRoute.value, opener }
}

function completeRerun(instanceId: number) {
  const target = rerunTarget.value
  rerunTarget.value = null
  if (target) rerunReceipt.value = { instanceId, source: target.source, opener: target.opener }
}

watch(
  [rerunReceipt, router.currentRoute, () => pendingWorkflowNavigation(router)],
  async ([receipt, location, pending]) => {
    if (!active || !receipt) return
    // 只从提交重跑的原页面打开派生运行，不抢占返回、筛选等较新的导航。
    if (location !== receipt.source) {
      rerunReceipt.value = null
      return
    }
    if (pending) return
    rerunReceipt.value = null
    const runId = `run-${receipt.instanceId}`
    // 对话框关闭后，只有原入口仍保有焦点，才交接给派生运行详情。
    if (receipt.opener && document.activeElement === receipt.opener) {
      await selectRun(runId)
    } else {
      await router.push({ name: 'run-detail', params: { id: runId }, query: location.query })
    }
  },
  { flush: 'post' },
)


type HumanApprovalCompletion = {
  approved: boolean
  snapshot: RuntimeExecutionSnapshot
}

const canCancelCurrentRun = computed(() => {
  const run = runStore.currentRun
  if (!selectedDetailReady.value || !run) return false
  // 已知节点的局部完成不代表运行结束，取消入口以服务端状态为准。
  return run.backendStatus
    ? ['PENDING', 'RUNNING', 'RETRYING', 'WAITING'].includes(run.backendStatus)
    : ['queued', 'running', 'waiting', 'paused'].includes(run.status)
})

async function cancelCurrentRun() {
  const runId = runStore.currentRun?.id
  if (!runId || cancelling.value || !canCancelCurrentRun.value) {
    return
  }
  cancellingRunIds.value.add(runId)
  delete cancellationErrors.value[runId]
  try {
    await runStore.cancelCurrentRun()
  } catch (error) {
    // 取消响应失败不代表后端没有执行；错误与等待状态都只属于发起请求的运行。
    const apiError = toApiError(error, 'workflow')
    const status = apiError.status ? `HTTP ${apiError.status}: ` : ''
    cancellationErrors.value[runId] = `${status}${apiError.message}`
  } finally {
    cancellingRunIds.value.delete(runId)
  }
}

async function retryCancellationCleanup() {
  const run = selectedRun.value
  const cleanup = run?.cancellationCleanup
  const instanceId = run?.backendInstanceId ?? (run?.runtimeWorkflowId ? Number(run.runtimeWorkflowId) : undefined)
  if (!run || !instanceId || !cleanup?.retryable || retryingCancellationCleanupRunIds.value.has(run.id)) return
  const attempt = { status: cleanup.status, attemptCount: cleanup.attemptCount }
  retryingCancellationCleanupRunIds.value.add(run.id)
  cancellationCleanupRetryError.value = null
  const isCurrent = beginCancellationCleanupFeedback(run.id)
  try {
    await runStore.retryCancellationCleanup(instanceId)
  } catch (error) {
    if (isCurrent() && !hasNewCleanupAttempt(selectedRun.value?.cancellationCleanup, attempt)) {
      cancellationCleanupRetryError.value = { ...attempt, message: toApiError(error, 'workflow').message }
    }
  } finally {
    retryingCancellationCleanupRunIds.value.delete(run.id)
  }
}

async function refreshCancellationCleanup() {
  const run = selectedRun.value
  const instanceId = run?.backendInstanceId ?? (run?.runtimeWorkflowId ? Number(run.runtimeWorkflowId) : undefined)
  if (!run || run.backendStatus !== 'CANCELLED' || !instanceId) return
  const isCurrent = beginCancellationCleanupFeedback(run.id)
  try {
    await runStore.loadCancellationCleanup(instanceId, isCurrent)
  } catch (error) {
    if (isCurrent()) {
      cancellationCleanupErrorState.value = {
        runId: run.id,
        selectionGeneration: cancellationCleanupSelectionGeneration,
        message: toApiError(error, 'workflow').message,
      }
    }
  }
}

async function pollCancellationCleanup() {
  const runId = selectedRun.value?.id
  if (!runId) return
  const selectionGeneration = cancellationCleanupSelectionGeneration
  if (cancellationCleanupAutomaticRead?.runId === runId
    && cancellationCleanupAutomaticRead.selectionGeneration === selectionGeneration) return
  const request = { runId, selectionGeneration }
  cancellationCleanupAutomaticRead = request
  try {
    // 慢读取仍在等待时跳过本轮，不能用新轮询淘汰它的正常回执。
    await refreshCancellationCleanup()
  } finally {
    // 切换选择后可立即读取；旧请求结束不能释放新选择的读取。
    if (cancellationCleanupAutomaticRead === request) cancellationCleanupAutomaticRead = null
  }
}

async function refreshCancellationCleanupFromPanel(event: MouseEvent) {
  if (!selectedDetailReady.value || !cancellationCleanupError.value
    || refreshingCancellationCleanup.value || retryingCancellationCleanup.value) return
  const button = event.currentTarget
  const request = Symbol()
  cancellationCleanupManualRefresh.value = request
  try {
    await refreshCancellationCleanup()
  } finally {
    if (active && cancellationCleanupManualRefresh.value === request) {
      // 刷新按钮即将离开时，只交接仍留在原按钮上的焦点。
      if (selectedDetailReady.value && document.activeElement === button
        && (!cancellationCleanupError.value || runStore.currentRun?.cancellationCleanup?.retryable)) {
        cancellationCleanupRegion.value?.focus({ preventScroll: true })
      }
      cancellationCleanupManualRefresh.value = null
    }
  }
}

function beginCancellationCleanupFeedback(runId: string) {
  const selectionGeneration = cancellationCleanupSelectionGeneration
  const requestId = ++cancellationCleanupFeedbackRequestId
  cancellationCleanupErrorState.value = null
  // 同一选择内，较早的轮询失败也不能覆盖较新的读取或重试结果。
  return () => active && selectedRun.value?.id === runId
    && selectionGeneration === cancellationCleanupSelectionGeneration
    && requestId === cancellationCleanupFeedbackRequestId
}

function hasNewCleanupAttempt(cleanup: CleanupAttempt | undefined, previous: CleanupAttempt) {
  // 相同的失败快照不能确认这次重试；若已有更新进展，以当前服务端状态为准。
  return cleanup && (
    cleanup.status === 'COMPLETE' || cleanup.status === 'NOT_REQUIRED'
    || cleanup.attemptCount > previous.attemptCount
    || (cleanup.attemptCount === previous.attemptCount && cleanup.status !== previous.status)
  )
}

watch([
  () => selectedRun.value?.id,
  () => selectedRun.value?.backendStatus,
  () => selectedRun.value?.cancellationCleanup,
] as const,
  ([runId, backendStatus, cleanup], previous) => {
    if (!previous || previous[0] !== runId) {
      cancellationCleanupSelectionGeneration += 1
      cancellationCleanupErrorState.value = null
      cancellationCleanupRetryError.value = null
      cancellationCleanupManualRefresh.value = null
    }
    if (!runId || backendStatus !== 'CANCELLED') {
      cancellationCleanupErrorState.value = null
      cancellationCleanupRetryError.value = null
      cancellationCleanupManualRefresh.value = null
      if (cancellationCleanupPoll) clearInterval(cancellationCleanupPoll)
      cancellationCleanupPoll = undefined
      return
    }
    if (cancellationCleanupRetryError.value && hasNewCleanupAttempt(cleanup, cancellationCleanupRetryError.value)) {
      cancellationCleanupRetryError.value = null
    }
    if (!cleanup && !refreshingCancellationCleanup.value) void pollCancellationCleanup()
    if (cancellationCleanupPoll) clearInterval(cancellationCleanupPoll)
    if (cleanup?.retryable || ['PENDING', 'PROCESSING', 'FAILED'].includes(cleanup?.status ?? '')) {
      cancellationCleanupPoll = setInterval(() => {
        // 定时读取不抢占用户主动刷新或清理重试的回执。
        if (!retryingCancellationCleanup.value && !refreshingCancellationCleanup.value) void pollCancellationCleanup()
      }, 5_000)
    }
  }, { immediate: true, flush: 'sync' })

watch([
  () => selectedRun.value?.id,
  () => selectedRun.value?.cancellationCleanup?.retryable,
] as const, async ([runId, retryable], [previousRunId, wasRetryable]) => {
  const button = cancellationCleanupRetryButton.value
  if (!runId || runId !== previousRunId || !wasRetryable || retryable
    || !button || document.activeElement !== button) return
  const generation = cancellationCleanupSelectionGeneration
  await nextTick()
  if (active && generation === cancellationCleanupSelectionGeneration && selectedRun.value?.id === runId
    && !selectedRun.value.cancellationCleanup?.retryable && !button.isConnected
    && document.activeElement === document.body) {
    cancellationCleanupRegion.value?.focus({ preventScroll: true })
  }
})

const approvalDialogCandidate = computed<HumanApprovalRequestView | null>(() => {
  if (!selectedDetailReady.value) return null
  const run = runStore.currentRun
  // 运行已结束时，历史节点上的 pending 不能重新变成可执行审批。
  if (!run || ['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.backendStatus ?? '')) return null
  const pendingNode = run.nodeStates.find((node) => (node.status === 'paused' || node.status === 'waiting') && node.approval?.approvalStatus === 'pending')
  const instanceId = run?.backendInstanceId ?? (run?.runtimeWorkflowId ? Number(run.runtimeWorkflowId) : undefined)
  if (!run || !pendingNode?.approval || !instanceId || !Number.isInteger(instanceId) || instanceId <= 0) {
    return null
  }

  return {
    instanceId,
    nodeId: pendingNode.nodeId,
    nodeLabel: pendingNode.label,
    details: pendingNode.approval,
  }
})
const approvalDialogRequest = computed<HumanApprovalRequestView | null>(() => {
  const candidate = approvalDialogCandidate.value
  const run = runStore.currentRun
  if (!candidate || !run || dismissedApprovalKey.value === `${run.id}:${candidate.nodeId}`) {
    return null
  }
  return candidate
})

const historyStatusCounts = computed(() => matchingStatusRuns.value.reduce((counts, run) => {
  counts[run.status] = (counts[run.status] ?? 0) + 1
  return counts
}, {} as Record<string, number>))
const pageStatusSummary = computed(() => [
  { label: t('runs.running'), value: historyStatusCounts.value.running ?? 0 },
  { label: t('runs.queued'), value: historyStatusCounts.value.queued ?? 0 },
  { label: t('runs.succeeded'), value: historyStatusCounts.value.success ?? 0 },
  { label: t('runs.failed'), value: historyStatusCounts.value.failed ?? 0 },
])

async function syncRunFromRoute(runId: string | undefined, ready?: Promise<void>, intent: 'select' | 'refresh' | 'retry-detail' = 'select') {
  const generation = ++routeGeneration
  defaultSelectionReady.value = false
  dismissedApprovalKey.value = null
  rerunTarget.value = null
  if (runId) {
    // 旧查询仍保留在 store 中，但不能为新查询确认精确 ID，也不能阻塞独立详情。
    const sameConfirmedPage = confirmedHistoryKey.value === historyKey.value
    const cold = intent === 'retry-detail' || (intent === 'select' && runStore.currentRun?.id !== runId
      && (!sameConfirmedPage || (Boolean(ready) && !runStore.historyRuns.some(run => run.id === runId))))
    coldDetailTarget.value = cold ? runId : undefined
    await runStore.selectRun(runId, {
      skipList: true, historyReady: cold ? historyRequest : ready, refreshLogs: intent !== 'select',
      ...(cold ? { isColdHistoryTargetCurrent: () => active && generation === routeGeneration && selectedRouteId.value === runId } : {}),
    })
    return
  }
  // 返回还在等待分页的列表，不保留本次提前显示的详情或让其恢复回执写入无 ID 路由。
  if (ready && coldDetailTarget.value && runStore.currentRun?.id === coldDetailTarget.value) {
    runStore.clearCurrentRun({ keepHistoryLoading: true })
  }
  coldDetailTarget.value = undefined
  await ready
  if (!active || generation !== routeGeneration || runStore.historyLoading || runStore.historyError) return
  defaultSelectionReady.value = true
}

watch(
  [defaultSelectionReady, () => pendingWorkflowNavigation(router)],
  async ([ready, pending]) => {
    // 等较新的导航提交或取消，再按仍在显示的列表决定是否打开首条。
    if (!active || !ready || pending || router.currentRoute.value.name !== 'runs'
      || runStore.historyLoading || runStore.historyError) return
    defaultSelectionReady.value = false
    const firstRun = visibleRuns.value[0]
    if (firstRun) {
      await router.replace({ name: 'run-detail', params: { id: firstRun.id }, query: route.query })
    } else {
      runStore.clearCurrentRun()
    }
  },
  { flush: 'post' },
)

// 无选中项时，本页关键词也能让已加载的空结果重新有匹配项。
const unselectedHistoryKeyword = computed(() => selectedRouteId.value ? undefined : filters.value.q)
watch(
  () => [selectedRouteId.value, historyKey.value, unselectedHistoryKeyword.value] as const,
  ([runId, key], previous) => {
    const changedPage = !previous || previous[1] !== key
    if (changedPage) requestHistoryPage()
    // 已选详情保持独立；仅本页关键词变化时，仍为空的列表不重复清理运行状态。
    if (!previous || previous[0] !== runId || (!runId && (changedPage || visibleRuns.value.length > 0))) {
      void syncRunFromRoute(runId, runStore.historyLoading ? historyRequest : undefined)
    }
  },
  { immediate: true },
)

let reconciliationKey = historyKey.value
const reconciledTerminalRuns = new Set<string>()
watch([historyKey, confirmedHistoryKey, confirmedHistoryRequestId, historyStatusMismatches, () => runStore.historyLoading, () => runStore.historyError], ([key, confirmedKey, confirmedRequestId, mismatches, loading, error]) => {
  if (key !== reconciliationKey) {
    reconciliationKey = key
    reconciledTerminalRuns.clear()
  }
  // 旧页仍在缓存中时，不能把它按新筛选条件解释为投影滞后。
  if (!active || key !== confirmedKey || confirmedRequestId !== runStore.historyRequestId || loading || error) return
  const newTerminalRuns = [...mismatches].filter(id => !reconciledTerminalRuns.has(id))
  if (newTerminalRuns.length === 0) return
  newTerminalRuns.forEach(id => reconciledTerminalRuns.add(id))
  // 运行事件可能先于列表投影持久化；同一查询对该终态只自动重取一次。
  const from = historyRequest
  const ready = retryHistoryPage()
  if (from) historyReconciliations.set(from, ready)
})

onBeforeUnmount(() => {
  active = false
  if (cancellationCleanupPoll) clearInterval(cancellationCleanupPoll)
  cancellationCleanupPoll = undefined
  detailFocusCleanups.forEach(cleanup => cleanup())
  historyRetryCleanup?.()
  routeGeneration += 1
  runStore.historyRequestId += 1
  runStore.selectionRequestId += 1
  runStore.historyLoading = false
  runStore.loading = false
  runStore.logsLoading = false
})

function openRunWorkflow() {
  if (runStore.currentRun) {
    void router.push(`/workflows/${runStore.currentRun.workflowId}`)
  }
}

function selectRun(runId: string) {
  const location = { name: 'run-detail', params: { id: runId }, query: route.query }
  return focusAfterRunNavigation(router.resolve(location).fullPath, () => router.push(location))
}

async function focusAfterRunNavigation(expectedPath: string, navigate: () => ReturnType<typeof router.push>) {
  const generation = ++detailNavigationGeneration
  let focusIntentChanged = false
  const recordFocusIntent = () => { focusIntentChanged = true }
  // 等待导航时重新聚焦、继续输入或再次点击都属于更新的用户意图。
  const intentEvents = ['focusin', 'input', 'pointerdown'] as const
  const cleanupIntentListeners = () => {
    intentEvents.forEach(event => document.removeEventListener(event, recordFocusIntent))
    detailFocusCleanups.delete(cleanupIntentListeners)
  }
  detailFocusCleanups.add(cleanupIntentListeners)
  intentEvents.forEach(event => document.addEventListener(event, recordFocusIntent))
  try {
    const failure = await navigate()
    if (isNavigationFailure(failure) && !isNavigationFailure(failure, NavigationFailureType.duplicated)) return
    await nextTick()
    // 只有本次主动打开仍是当前意图时才交接焦点；后退和外部导航不会走这里。
    if (!active || focusIntentChanged || generation !== detailNavigationGeneration || route.fullPath !== expectedPath) return
    const region = runDetailRegion.value
    region?.focus({ preventScroll: true })
    if (!window.matchMedia?.('(min-width: 1280px)').matches) {
      region?.scrollIntoView?.({ block: 'start' })
    }
  } finally {
    cleanupIntentListeners()
  }
}

function retryHistoryPage() {
  const ready = requestHistoryPage()
  if (!selectedRouteId.value) void syncRunFromRoute(undefined, ready)
  return ready
}

async function retryHistoryFromList(event: Event) {
  if (runStore.historyLoading || retryingHistory.value) return
  const button = event.currentTarget as HTMLButtonElement
  const focused = document.activeElement === button
  const location = route.fullPath
  const generation = ++historyRetryGeneration
  let focusIntentChanged = false
  const recordFocusIntent = () => { focusIntentChanged = true }
  const intentEvents = ['focusin', 'input', 'pointerdown'] as const
  // 读取未完成时，已提交的导航（包括往返同一路径）也是更新的焦点意图。
  const stopRouteIntent = watch(() => route.fullPath, () => {
    if (runStore.historyLoading) recordFocusIntent()
  }, { flush: 'sync' })
  const cleanup = () => {
    stopRouteIntent()
    intentEvents.forEach(type => document.removeEventListener(type, recordFocusIntent))
    if (historyRetryCleanup === cleanup) historyRetryCleanup = undefined
  }
  historyRetryCleanup = cleanup
  intentEvents.forEach(type => document.addEventListener(type, recordFocusIntent))
  retryingHistory.value = true
  try {
    let ready = requestHistoryPage()
    if (!selectedRouteId.value) void syncRunFromRoute(undefined, ready)
    await ready
    // 对账是本次重试的后续读取；不接管其他筛选或手动刷新。
    while (active && generation === historyRetryGeneration) {
      const reconciliation = historyReconciliations.get(ready)
      if (!reconciliation) break
      ready = reconciliation
      await ready
    }
  } finally {
    if (generation === historyRetryGeneration) {
      const mayRestore = focused && document.activeElement === button && !focusIntentChanged
        && active && route.fullPath === location && !runStore.historyError && !runStore.historyLoading
      retryingHistory.value = false
      cleanup()
      await nextTick()
      if (mayRestore && active && generation === historyRetryGeneration && route.fullPath === location
        && document.activeElement === document.body) {
        const region = runHistoryRegion.value
        const target = region?.querySelector<HTMLElement>('[data-testid="history-run"]') ?? region?.querySelector<HTMLElement>('[data-testid="history-results-heading"]')
        target?.focus()
      }
    } else cleanup()
  }
}

function refreshRuns() {
  dismissedApprovalKey.value = null
  void syncRunFromRoute(selectedRouteId.value, requestHistoryPage(), 'refresh')
}

const canRetryColdDetail = computed(() => Boolean(
  selectedRouteId.value && runStore.error && !selectedDetailReady.value && selectedRouteId.value === coldDetailTarget.value,
))

const pageErrorRetryPending = computed(() => pageError.value?.scope === 'history'
  ? runStore.historyLoading
  : runStore.loading || (runStore.historyLoading && !canRetryColdDetail.value))

function retryLoad() {
  if (pageError.value?.scope === 'history') {
    retryHistoryPage()
  } else if (canRetryColdDetail.value) {
    void syncRunFromRoute(selectedRouteId.value, historyRequest, 'retry-detail')
  } else {
    refreshRuns()
  }
}

function dismissApproval() {
  const run = runStore.currentRun
  const request = approvalDialogCandidate.value
  if (run && request) {
    dismissedApprovalKey.value = `${run.id}:${request.nodeId}`
  }
}

async function completeApproval({ approved, snapshot }: HumanApprovalCompletion, target: HumanApprovalTarget) {
  const run = runStore.currentRun
  const instanceId = run?.backendInstanceId ?? (run?.runtimeWorkflowId ? Number(run.runtimeWorkflowId) : undefined)
  // 关闭弹窗不会取消已提交的决策。回执可更新当前运行中的原节点，
  // 但不能写入另一个运行，或覆盖实时事件已经确认的审批决定。
  if (!run || String(instanceId) !== String(target.instanceId)) {
    return
  }

  const approvalNode = run.nodeStates.find((node) => node.nodeId === target.nodeId)
  if (!approvalNode) return
  if (approvalNode.approval?.approvalStatus === 'pending') {
    runStore.applyHumanApprovalSnapshot({
      nodeId: target.nodeId,
      approved,
      snapshot,
    })
  }
  await runStore.recoverCurrentRunRuntime()
}

watch(
  () => runStore.currentRun?.id,
  () => {
    dismissedApprovalKey.value = null
  },
)
</script>

<template>
  <section class="grid h-full grid-rows-[56px_minmax(0,1fr)]">
    <FailedNodeRerunDialog
      v-if="rerunTarget && canRerun && runStore.currentRun?.backendInstanceId"
      :instance-id="runStore.currentRun.backendInstanceId"
      :node-id="rerunTarget.node.nodeId"
      :node-label="rerunTarget.node.label"
      @close="rerunTarget = null"
      @completed="completeRerun"
    />
    <HumanApprovalDialog
      v-if="approvalDialogCandidate"
      :request="approvalDialogCandidate"
      :visible="Boolean(approvalDialogRequest)"
      :on-completed="completeApproval"
      @close="dismissApproval"
    />
    <header class="flex items-center justify-between border-b border-app-border bg-white px-5">
      <div class="flex items-center gap-2">
        <Activity class="h-4 w-4 text-primary" />
        <div>
          <h1 class="text-sm font-semibold text-text-primary">{{ t('runs.title') }}</h1>
          <p class="text-xs text-text-muted">{{ t('runs.subtitle') }}</p>
        </div>
      </div>
      <button
        class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary transition hover:border-primary/30 hover:text-primary disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="runStore.loading || runStore.historyLoading"
        @click="refreshRuns"
      >
        <RefreshCw class="h-4 w-4" :class="{ 'animate-spin': runStore.loading || runStore.historyLoading }" />
        {{ runStore.loading || runStore.historyLoading ? t('runs.loading') : t('runs.refresh') }}
      </button>
    </header>

    <main class="min-h-0 overflow-y-auto bg-app-bg px-4 py-5 sm:px-5 lg:px-6 xl:overflow-hidden">
      <div class="flex min-w-0 flex-col gap-4 xl:h-full">
        <section v-if="pageError" class="shrink-0 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex min-w-0 items-start gap-2">
              <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" />
              <div class="min-w-0">
                <p class="font-semibold">{{ pageError.scope === 'history' ? historyText('loadErrorTitle') : t('runs.loadErrorTitle') }}</p>
                <p class="mt-1 break-words text-xs">{{ pageError.message }}</p>
              </div>
            </div>
            <button
              class="inline-flex items-center gap-2 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-800 disabled:cursor-not-allowed disabled:opacity-60"
              :disabled="pageErrorRetryPending"
              @click="retryLoad"
            >
              <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': pageErrorRetryPending }" />
              {{ pageError.scope === 'history' ? historyText('retry') : t('runs.retryLoad') }}
            </button>
          </div>
        </section>

        <section data-testid="run-history-layout" class="grid min-h-0 min-w-0 gap-4 xl:flex-1 xl:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
          <aside ref="runHistoryRegion" aria-labelledby="run-history-heading" class="max-h-[36rem] min-h-0 min-w-0 overflow-y-auto rounded-lg border border-app-border bg-white p-3 shadow-sm xl:max-h-none">
            <h2 id="run-history-heading" class="mb-3 px-1 text-sm font-semibold text-text-primary">{{ historyText('historyTitle') }}</h2>
            <p id="run-history-scope" class="mb-2 px-1 text-xs leading-5 text-text-muted">{{ historyText('scope') }}</p>
            <dl data-testid="history-summary" aria-describedby="run-history-scope" class="mb-3 grid grid-cols-2 gap-x-4 gap-y-1 border-b border-app-border px-1 pb-3 text-xs">
              <div v-for="item in pageStatusSummary" :key="item.label" class="flex items-center justify-between gap-2">
                <dt class="text-text-secondary">{{ item.label }}</dt>
                <dd class="font-semibold tabular-nums text-text-primary">{{ runStore.historyLoading || runStore.historyError ? '—' : item.value }}</dd>
              </div>
            </dl>
            <form class="mb-3 space-y-2 border-b border-app-border pb-3" :aria-label="historyText('filtersTitle')" data-testid="history-filters" @submit.prevent="applyFilters">
              <label class="block text-xs text-text-secondary">{{ historyText('search') }}
                <input v-model="searchDraft" data-testid="history-search" type="search" class="mt-1 w-full rounded border border-app-border px-2 py-1.5 text-sm" />
              </label>
              <p class="text-xs text-text-muted">{{ historyText('searchHint') }}</p>
              <label class="block text-xs text-text-secondary">{{ historyText('workflow') }}
                <input v-model="workflowDraft" data-testid="history-workflow" type="text" :placeholder="historyText('workflowHint')" class="mt-1 w-full rounded border border-app-border px-2 py-1.5 text-sm" />
              </label>
              <label class="block text-xs text-text-secondary">{{ historyText('status') }}
                <select v-model="statusDraft" data-testid="history-status" class="mt-1 w-full rounded border border-app-border px-2 py-1.5 text-sm">
                  <option value="">{{ historyText('all') }}</option>
                  <option v-for="status in runHistoryStatuses" :key="status" :value="status">{{ status }}</option>
                </select>
              </label>
              <div class="flex flex-wrap gap-2">
                <button type="submit" class="rounded bg-primary px-2 py-1.5 text-xs text-white">{{ historyText('apply') }}</button>
                <button type="button" data-testid="history-clear" class="rounded border border-app-border px-2 py-1.5 text-xs" @click="clearFilters">{{ historyText('clear') }}</button>
              </div>
            </form>
            <details data-testid="history-id-disclosure" class="mb-3 rounded-md border border-app-border px-3 py-2">
              <summary class="cursor-pointer rounded text-xs font-medium text-text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">{{ historyText('openId') }}</summary>
              <form class="mt-3 space-y-2" data-testid="history-open-id" @submit.prevent="openRunById">
                <label class="block text-xs text-text-secondary">{{ historyText('openId') }}
                  <input v-model="directIdDraft" data-testid="history-direct-id" type="text" :placeholder="historyText('idHint')" :aria-invalid="directIdError" class="mt-1 w-full rounded border border-app-border px-2 py-1.5 text-sm" @input="directIdError = false" />
                </label>
                <p v-if="directIdError" role="alert" class="text-xs text-status-error">{{ historyText('invalidId') }}</p>
                <button type="submit" class="rounded border border-app-border px-2 py-1.5 text-xs">{{ historyText('open') }}</button>
              </form>
            </details>
            <div class="mb-2 flex items-center justify-between gap-2 px-1">
              <h3 data-testid="history-results-heading" tabindex="-1" class="text-xs font-semibold text-text-secondary">{{ historyText('resultsTitle') }}</h3>
              <span class="rounded bg-app-muted px-2 py-1 text-xs tabular-nums text-text-secondary">{{ runStore.historyLoading || runStore.historyError ? '—' : visibleRuns.length }}</span>
            </div>
            <button
              v-for="run in (!runStore.historyLoading && !runStore.historyError ? visibleRuns : [])"
              :key="run.id"
              data-testid="history-run"
              type="button"
              class="mb-2 w-full rounded-lg border p-3 text-left transition hover:border-primary/30 hover:bg-primary-soft/40"
              :aria-current="selectedRouteId === run.id ? 'true' : undefined"
              :class="selectedRouteId === run.id ? 'border-primary/50 bg-primary-soft/40 ring-1 ring-primary/20' : 'border-app-border bg-white'"
              @click="selectRun(run.id)"
            >
              <div class="flex items-center justify-between gap-2">
                <span data-testid="history-run-name" :title="run.workflowName" class="min-w-0 break-words text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">{{ run.workflowName }}</span>
                <StatusBadge :status="run.status" />
              </div>
              <p data-testid="history-run-id" class="mt-1 break-all text-xs text-text-muted">{{ run.id }}</p>
              <span v-if="selectedRouteId === run.id" class="mt-1 block text-xs font-medium text-primary">{{ historyText('selected') }}</span>
              <p v-if="displayRunProgress(run) === null" data-testid="history-run-progress-pending" class="mt-2 text-xs text-text-muted">{{ historyText('progressPending') }}</p>
              <div v-else class="mt-2 h-1.5 rounded-full bg-app-muted">
                <div class="h-1.5 rounded-full bg-primary" :style="{ width: `${displayRunProgress(run)}%` }" />
              </div>
              <p class="mt-2 text-xs text-text-muted">
                {{ run.startedAt }}<span v-if="run.artifactCount !== undefined"> · {{ run.artifactCount }} {{ t('runs.artifacts') }}</span>
              </p>
            </button>
            <p v-if="runStore.historyLoading" role="status" data-testid="history-loading" class="py-4 text-sm text-text-muted">{{ historyText('loading') }}</p>
            <div v-if="runStore.historyError || retryingHistory" :role="runStore.historyError ? 'alert' : undefined" :aria-busy="retryingHistory || undefined" data-testid="history-error" class="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
              <p v-if="runStore.historyError">{{ historyText('error') }}</p>
              <button type="button" class="mt-2 underline aria-disabled:opacity-60" :aria-disabled="retryingHistory || undefined" @click="retryHistoryFromList">{{ historyText('retry') }}</button>
            </div>
            <div v-else-if="!runStore.historyLoading && historyStatusStale" data-testid="history-status-stale" class="rounded border border-app-border p-3 text-sm text-text-muted">
              <p role="status">{{ historyText('statusStale') }}</p>
              <button type="button" class="mt-2 text-primary underline" @click="retryHistoryPage">{{ historyText('retry') }}</button>
            </div>
            <div v-else-if="!runStore.historyLoading && visibleRuns.length === 0" data-testid="history-empty" role="status" class="rounded-md border border-dashed border-app-border p-4 text-sm text-text-muted">
              <p>{{ filters.page > pageCount ? historyText('stale') : filters.q ? historyText('noMatch') : historyText('empty') }}</p>
              <button v-if="filters.page > 1" type="button" class="mt-2 text-primary underline" @click="updateFilters({ page: 1 })">{{ historyText('first') }}</button>
            </div>
            <nav :aria-label="historyPageTotalConfirmed ? historyPageLabel : historyText('pagination')" class="mt-3 space-y-2 border-t border-app-border pt-3">
              <p v-if="historyPageTotalConfirmed" data-testid="history-page" class="text-xs text-text-muted">{{ historyPageLabel }}</p>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <button type="button" data-testid="history-previous" class="rounded border border-app-border px-2 py-1 text-xs disabled:opacity-40" :disabled="runStore.historyLoading || filters.page <= 1" @click="updateFilters({ page: filters.page - 1 })">{{ historyText('previous') }}</button>
                <button type="button" data-testid="history-next" class="rounded border border-app-border px-2 py-1 text-xs disabled:opacity-40" :disabled="!historyPageTotalConfirmed || filters.page >= pageCount" @click="updateFilters({ page: filters.page + 1 })">{{ historyText('next') }}</button>
              </div>
              <label class="flex items-center justify-between text-xs text-text-muted">
                {{ historyText('size') }}
                <select data-testid="history-page-size" class="rounded border border-app-border p-1" :value="filters.pageSize" @change="updateFilters({ pageSize: Number(($event.target as HTMLSelectElement).value), page: 1 })">
                  <option v-for="size in runHistoryPageSizes" :key="size" :value="size">{{ size }}</option>
                </select>
              </label>
            </nav>
          </aside>

          <section ref="runDetailRegion" data-testid="run-detail-region" tabindex="-1" :aria-label="`${historyText('detailTitle')} ${selectedRouteId ?? ''}`" :aria-busy="selectedRouteId ? !selectedDetailReady && runStore.loading : runStore.historyLoading" class="flex min-h-0 min-w-0 scroll-mt-4 flex-col gap-4 overflow-y-auto rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
            <p v-if="!selectedDetailReady" role="status" class="p-4 text-sm text-text-muted">
              {{ selectedRouteId
                ? (runStore.error ? t('runs.loadErrorTitle') : historyText('detailLoading'))
                : (runStore.historyLoading ? historyText('loading') : t('workflow.noRunSelected')) }}
            </p>
            <div v-if="runStore.currentRun && selectedDetailReady" class="shrink-0 rounded-lg border border-app-border bg-white p-4 shadow-sm">
              <p v-if="selectedOutsidePage" data-testid="history-outside" class="mb-3 rounded border border-primary/20 bg-primary-soft/40 p-2 text-xs text-primary">{{ historyText('outside') }}</p>
              <div class="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <h2 class="break-words text-base font-semibold text-text-primary [overflow-wrap:anywhere]">{{ runStore.currentRun.workflowName }}</h2>
                    <StatusBadge :status="runStore.currentRun.status" />
                  </div>
                  <p class="mt-1 text-xs text-text-muted">{{ runStore.currentRun.id }} · {{ runStore.currentRun.durationMs }}ms · {{ runStore.currentRun.owner }}</p>
                </div>
                <div class="flex flex-wrap gap-2">
                  <button class="inline-flex shrink-0 items-center justify-center gap-2 rounded-md border border-app-border px-3 py-2 text-sm text-primary" @click="openRunWorkflow">
                    {{ t('runs.openWorkflow') }}
                    <ArrowRight class="h-4 w-4" />
                  </button>
                  <button v-if="canCancelCurrentRun" type="button" class="inline-flex shrink-0 items-center justify-center gap-2 rounded-md border border-status-error/30 px-3 py-2 text-sm text-status-error disabled:opacity-60" :disabled="cancelling" @click="cancelCurrentRun">
                    <CircleStop class="h-4 w-4" />
                    {{ cancelling ? t('runs.cancelling') : t('runs.cancel') }}
                  </button>
                </div>
              </div>

              <div v-if="cancellationError" role="alert" data-testid="cancel-error" class="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                <p class="font-semibold">{{ t('runs.cancelErrorTitle') }}</p>
                <p class="mt-1">{{ t('runs.cancelErrorHint') }}</p>
                <p class="mt-1 break-words text-xs">{{ cancellationError }}</p>
              </div>

              <section
                v-if="runStore.currentRun.backendStatus === 'CANCELLED' && (runStore.currentRun.cancellationCleanup || cancellationCleanupError || cancellationCleanupRetryError || refreshingCancellationCleanup)"
                ref="cancellationCleanupRegion"
                data-testid="cancel-cleanup-status"
                tabindex="-1"
                :aria-label="t('runs.cleanupTitle')"
                :aria-busy="refreshingCancellationCleanup"
                class="mt-4 rounded-md border border-app-border bg-app-bg2 p-3 text-sm text-text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              >
                <p class="font-semibold text-text-primary">{{ t('runs.cleanupTitle') }}</p>
                <p v-if="cancellationCleanupMessage" class="mt-1">{{ cancellationCleanupMessage }}</p>
                <p v-if="runStore.currentRun.cancellationCleanup?.lastError" class="mt-1 break-words text-xs text-status-error">
                  {{ runStore.currentRun.cancellationCleanup.lastError }}
                </p>
                <p v-if="cancellationCleanupRetryError" role="alert" class="mt-1 break-words text-xs text-status-error">
                  {{ t('runs.cleanupRetryUnconfirmed') }} {{ cancellationCleanupRetryError.message }}
                </p>
                <p v-if="cancellationCleanupError" role="alert" class="mt-1 break-words text-xs text-status-error">
                  {{ t('runs.cleanupLoadFailed') }} {{ cancellationCleanupError }}
                </p>
                <button
                  v-if="refreshingCancellationCleanup || (!runStore.currentRun.cancellationCleanup?.retryable && cancellationCleanupError)"
                  type="button"
                  class="mt-2 rounded border border-app-border px-3 py-1.5 text-xs font-medium disabled:opacity-50 aria-disabled:opacity-50"
                  :disabled="retryingCancellationCleanup"
                  :aria-disabled="refreshingCancellationCleanup"
                  @click="refreshCancellationCleanupFromPanel"
                >{{ refreshingCancellationCleanup ? t('runs.loading') : t('runs.cleanupRefresh') }}</button>
                <button
                  v-else-if="runStore.currentRun.cancellationCleanup?.retryable"
                  type="button"
                  data-testid="retry-cancel-cleanup"
                  ref="cancellationCleanupRetryButton"
                  class="mt-2 rounded border border-primary/30 px-3 py-1.5 text-xs font-medium text-primary aria-disabled:opacity-50"
                  :aria-disabled="retryingCancellationCleanup || undefined"
                  @click="retryCancellationCleanup"
                >{{ retryingCancellationCleanup ? t('runs.cleanupRetrying') : t('runs.cleanupRetry') }}</button>
              </section>

              <div class="mt-4 grid gap-3 md:grid-cols-4">
                <div class="rounded-md bg-app-bg2 p-3">
                  <p class="text-xs text-text-muted">{{ t('runs.progress') }}</p>
                  <p data-testid="run-detail-progress" class="mt-1 text-sm font-semibold text-text-primary">{{ selectedProgress === null ? historyText('progressPending') : `${selectedProgress}%` }}</p>
                </div>
                <div class="rounded-md bg-app-bg2 p-3">
                  <p class="text-xs text-text-muted">{{ t('runs.trigger') }}</p>
                  <p class="mt-1 text-sm font-semibold text-text-primary">{{ t(`runs.triggers.${runStore.currentRun.trigger}`) }}</p>
                </div>
                <div class="rounded-md bg-app-bg2 p-3">
                  <p class="text-xs text-text-muted">{{ t('runs.queueName') }}</p>
                  <p class="mt-1 truncate text-sm font-semibold text-text-primary">{{ runStore.currentRun.queueName }}</p>
                </div>
                <div class="rounded-md bg-app-bg2 p-3">
                  <p class="text-xs text-text-muted">{{ t('runs.traceId') }}</p>
                  <p class="mt-1 truncate text-sm font-semibold text-text-primary">{{ runStore.currentRun.traceId }}</p>
                </div>
              </div>

              <SubworkflowChildRuns
                v-if="runStore.currentRun.backendInstanceId"
                :key="runStore.currentRun.id"
                :instance-id="runStore.currentRun.backendInstanceId"
                @follow-run-link="(path, navigation) => focusAfterRunNavigation(path, () => navigation)"
              />

              <div class="mt-3 flex flex-wrap items-center gap-2">
                <RouterLink
                  data-testid="view-run-artifacts"
                  :to="runArtifactsLocation(runStore.currentRun.id, route.fullPath)"
                  class="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary-soft px-2 py-1 text-xs font-medium text-primary transition hover:border-primary"
                >
                  {{ historyText('viewArtifacts') }}
                  <ArrowRight class="h-3 w-3" />
                </RouterLink>
                <span v-for="artifact in runStore.currentRun.artifactNames" :key="artifact" class="inline-flex items-center gap-1 rounded-md border border-app-border bg-white px-2 py-1 text-xs text-text-secondary">
                  <Boxes class="h-3 w-3 text-primary" />
                  {{ artifact }}
                </span>
              </div>
            </div>
            <div v-show="selectedDetailReady" class="grid min-h-[24rem] min-w-0 gap-4 lg:grid-cols-[minmax(260px,360px)_minmax(0,1fr)] xl:flex-1">
              <RunTimeline class="max-h-[32rem] min-h-0 min-w-0 xl:max-h-none" :run-id="selectedRun?.id" :workflow-id="selectedRun?.workflowId" :return-location="route.fullPath" :nodes="selectedRun?.nodeStates ?? []" :run-cancelled="selectedRun?.backendStatus === 'CANCELLED'" :can-rerun="canRerun" @rerun="openRerun" />
              <LogStream
                class="h-[24rem] min-h-0 min-w-0 lg:h-[32rem] xl:h-full"
                :run-id="selectedRun?.id"
                :workflow-id="selectedRun?.workflowId"
                :logs="selectedDetailReady ? runStore.logs : []"
                :loading="selectedDetailReady && runStore.logsLoading"
                :archive-unavailable="selectedDetailReady && runStore.currentLogHistoryUnavailable"
              />
            </div>
          </section>
        </section>
      </div>
    </main>
  </section>
</template>
