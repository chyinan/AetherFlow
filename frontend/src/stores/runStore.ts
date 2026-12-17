import { defineStore } from 'pinia'
import { toRaw } from 'vue'

// pattern: Mixed (needs refactoring)

import { toApiError } from '@/api/client/apiError'
import { mapRuntimeStateToRunStatus, mergeHumanApprovalState } from '@/api/mappers/runtimeMapper'
import type { RuntimeExecutionSnapshot } from '@/api/modules/runtime'
import { i18n } from '@/i18n'
import { backendInstanceIdFromRunId, runApi, runtimeWorkflowIdFromRun, type RunPageQuery } from '@/services/api/runApi'
import {
  cancelWorkflowInstance,
  getStartedRunLink,
  getWorkflowCancellationCleanup,
  retryWorkflowCancellationCleanup,
} from '@/services/api/workflowApi'
import { realtimeClient } from '@/services/realtime/realtimeClient'
import type { RunLogEntry, RunNodeState, WorkflowCancellationCleanupStatus, WorkflowRun } from '@/types/run'
import type { WorkflowGraphNode } from '@/types/workflow'
import { formatDateTime, formatTime } from '@/utils/localeFormat'
import { workflowRunBelongsToWorkflow } from '@/utils/workflowRunState'

import { useAuthStore } from './authStore'
import { useFileStore } from './fileStore'
import { useUiStore } from './uiStore'
import { useWorkflowStore } from './workflowStore'

let stopRealtime: (() => void) | null = null
const refreshedArtifactRuns = new Set<string>()
const cancellationCleanupRequestVersions = new WeakMap<object, Map<number, number>>()
type ColdHistorySelection = {
  runId: string
  historyRequestId: number
  selectionRequestId: number
  keepDetail: boolean
  settlePage: (row: WorkflowRun | undefined) => void
}
// Pinia 开发工具会为每次 action 包一层新 Proxy；跨 action 的选择状态使用稳定的原始 store。
const coldHistorySelections = new WeakMap<object, ColdHistorySelection>()

function nextCancellationCleanupRequestVersion(store: object, instanceId: number) {
  let versions = cancellationCleanupRequestVersions.get(store)
  if (!versions) {
    versions = new Map<number, number>()
    cancellationCleanupRequestVersions.set(store, versions)
  }
  const next = (versions.get(instanceId) ?? 0) + 1
  versions.set(instanceId, next)
  return next
}

function isCurrentCancellationCleanupRequest(store: object, instanceId: number, requestVersion: number) {
  return cancellationCleanupRequestVersions.get(store)?.get(instanceId) === requestVersion
}

function cancellationCleanupStage(cleanup: WorkflowCancellationCleanupStatus) {
  if (cleanup.status === 'NOT_REQUIRED') return cleanup.attemptCount === 0 ? -1 : 3
  if (cleanup.status === 'COMPLETE') return 3
  if (cleanup.status === 'FAILED') return 2
  if (cleanup.status === 'PROCESSING') return 1
  return 0
}

function hasLaterCancellationCleanupProgress(
  current: WorkflowCancellationCleanupStatus,
  incoming: WorkflowCancellationCleanupStatus,
) {
  const currentStage = cancellationCleanupStage(current)
  const incomingStage = cancellationCleanupStage(incoming)
  // 未取消的实例没有清理记录时会返回 NOT_REQUIRED(0)，它不确认取消后的清理进度。
  if (currentStage < 0 || incomingStage < 0) return currentStage > incomingStage
  // 清理记录过期后，服务端也会返回 attemptCount=0 的已完成状态。
  if (currentStage !== incomingStage && (currentStage === 3 || incomingStage === 3)) return currentStage === 3
  return current.attemptCount > incoming.attemptCount
    || (current.attemptCount === incoming.attemptCount && currentStage > incomingStage)
}

const MAX_VISIBLE_LOGS = 100

function logOccurredAtMs(log: RunLogEntry) {
  const raw = log.occurredAt
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined
  }
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? undefined : parsed
}

// 日志合并分为两件独立的事：同一事件 ID 采用哪份内容，和最终按什么顺序展示。
// 展示顺序不能依赖请求到达顺序，否则较旧的历史记录会把最新窗口整体挤掉。
function mergeLogs(baseLogs: RunLogEntry[], overlayLogs: RunLogEntry[]) {
  // 内容选择：同一事件 ID 采用覆盖方的记录。调用方按“实时优先”或“权威快照优先”指定覆盖方。
  const merged = new Map<string, RunLogEntry>()
  baseLogs.forEach((log) => merged.set(log.id, log))
  overlayLogs.forEach((log) => merged.set(log.id, log))

  // 到达序：同一事件首次出现的顺序，用于同时间戳与缺少时间戳的旧记录保持稳定位置。
  const arrival = new Map<string, number>()
  let arrivalSequence = 0
  const rememberArrival = (id: string) => {
    if (!arrival.has(id)) {
      arrival.set(id, arrivalSequence)
      arrivalSequence += 1
    }
  }
  baseLogs.forEach((log) => rememberArrival(log.id))
  overlayLogs.forEach((log) => rememberArrival(log.id))

  // 展示顺序：按 occurredAt 升序。缺少时间戳的旧记录沿用其前一条已知时间，
  // 让旧记录仍停留在原来的相邻位置，同时不会挤掉可证明更晚的事件。
  let lastKnownMs = Number.NEGATIVE_INFINITY
  const ordered = [...merged.entries()].map(([id, log]) => {
    const occurredAtMs = logOccurredAtMs(log)
    if (occurredAtMs !== undefined) {
      lastKnownMs = occurredAtMs
    }
    return {
      log,
      sortMs: occurredAtMs ?? lastKnownMs,
      arrival: arrival.get(id) ?? 0,
    }
  })
  ordered.sort((left, right) => {
    if (left.sortMs === right.sortMs) {
      return left.arrival - right.arrival
    }
    if (left.sortMs === Number.NEGATIVE_INFINITY) {
      return -1
    }
    if (right.sortMs === Number.NEGATIVE_INFINITY) {
      return 1
    }
    return left.sortMs - right.sortMs
  })
  return ordered.slice(-MAX_VISIBLE_LOGS).map((item) => item.log)
}

function errorMessage(error: unknown) {
  const apiError = toApiError(error, 'runtime')
  const status = apiError.status ? `HTTP ${apiError.status}: ` : ''
  return `${status}${apiError.message}`
}

function refreshArtifactsForRun(run: WorkflowRun) {
  // 冷加载只能看见已产生事件的节点，局部 100% 不能消耗真实运行的终态刷新。
  // 无服务端标识或状态的演示运行保留原有完成行为。
  if ((run.backendStatus || runtimeWorkflowIdFromRun(run)) && run.backendStatus !== 'SUCCESS') return
  const runId = run.id
  const fileStore = useFileStore()
  fileStore.markRunArtifactsReady(runId)
  if (refreshedArtifactRuns.has(runId)) {
    return
  }
  refreshedArtifactRuns.add(runId)
  void fileStore.refreshArtifactsFromBackend()
}

function runBelongsToWorkflow(run: WorkflowRun, workflowStore: ReturnType<typeof useWorkflowStore>) {
  return workflowRunBelongsToWorkflow(run, workflowStore.workflowId, workflowStore.backendDefinitionId)
}

function isTerminalNodeStatus(status: RunNodeState['status']) {
  return status === 'success' || status === 'failed' || status === 'skipped' || status === 'cancelled'
}

function isTerminalRunStatus(status: WorkflowRun['status']) {
  return status === 'success' || status === 'failed'
}

function isCancelledRun(run: WorkflowRun | Partial<WorkflowRun>) {
  return run.backendStatus === 'CANCELLED'
}

function isBackendTerminalRun(run: WorkflowRun) {
  return run.backendStatus === 'SUCCESS' || run.backendStatus === 'FAILED' || isCancelledRun(run)
}

function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>
}

function isNodeOutputSummary(output?: string) {
  return Boolean(output && (/^(NODE|WORKFLOW)_[A-Z_]+$/.test(output)
    || /^(idle|queued|pending|running|retrying|waiting|paused|success|failed|cancelled|skipped)$/i.test(output)))
}

function mergeNodeOutput(existing: RunNodeState, incoming: RunNodeState) {
  if (incoming.output === undefined) return existing.output
  if (!existing.output) return incoming.output
  if (!isNodeOutputSummary(existing.output) && isNodeOutputSummary(incoming.output)) return existing.output
  // 同状态回放可能只带部分属性；补齐字段而不是用节点类型等元数据擦除错误原因。
  if (existing.status === incoming.status || incoming.status === 'cancelled') {
    try {
      const currentAttributes: unknown = JSON.parse(existing.output)
      const incomingAttributes: unknown = JSON.parse(incoming.output)
      if (currentAttributes && incomingAttributes
        && typeof currentAttributes === 'object' && typeof incomingAttributes === 'object'
        && !Array.isArray(currentAttributes) && !Array.isArray(incomingAttributes)) {
        return JSON.stringify({ ...currentAttributes, ...incomingAttributes })
      }
    } catch {
      // 普通文本输出继续按原来的新值优先规则处理。
    }
  }
  return incoming.output
}

function mergeNodeRetryCounts(run: WorkflowRun, patches: RunNodeState[]) {
  for (const patch of patches) {
    if (patch.retryCount === undefined) continue
    const node = run.nodeStates.find(node => node.nodeId === patch.nodeId)
    if (node) node.retryCount = Math.max(node.retryCount ?? 0, patch.retryCount)
  }
}

function mergeRunSnapshot(current: WorkflowRun, incoming: WorkflowRun, preserveCurrent = false): WorkflowRun {
  if (current.id === incoming.id) mergeNodeRetryCounts(current, incoming.nodeStates)
  // 局部节点可能推导出 success/failed；只有后端确认的终态才能锁定 HTTP 协调。
  const currentTerminal = isBackendTerminalRun(current)
  const currentInferredTerminal = isTerminalRunStatus(current.status) && !currentTerminal
  const incomingTerminal = isTerminalRunStatus(incoming.status) || isCancelledRun(incoming)
  // WAITING 摘要使用 100% 占位；真正恢复运行时允许更新为实际进度。
  const resumesFromWaiting = (current.status === 'paused' || current.status === 'waiting') && incoming.status === 'running'
  // 列表请求发出后收到的运行更新，以及已经确认的终态，不能被旧 HTTP 快照覆盖。
  if (preserveCurrent || (currentTerminal && (
    current.status !== incoming.status || isCancelledRun(current) !== isCancelledRun(incoming)
  )) || (!incomingTerminal && !currentInferredTerminal && !resumesFromWaiting && incoming.progress < current.progress)) {
    return current
  }

  const nodes = new Map(current.nodeStates.map((node) => [node.nodeId, node]))
  for (const node of incoming.nodeStates) {
    const existing = nodes.get(node.nodeId)
    if (!existing) {
      nodes.set(node.nodeId, node)
      continue
    }
    if (isTerminalNodeStatus(existing.status) && existing.status !== node.status) {
      continue
    }
    const merged = { ...existing, ...definedFields(node) }
    const approval = mergeHumanApprovalState(existing.status, existing.approval, node.status, node.approval)
    // HTTP 与实时事件采用同样的信息保留规则。
    merged.output = mergeNodeOutput(existing, node)
    if (node.label === node.nodeId) merged.label = existing.label
    if (existing.durationMs !== undefined) merged.durationMs = Math.max(existing.durationMs, node.durationMs ?? 0)
    if (existing.retryCount !== undefined) merged.retryCount = Math.max(existing.retryCount, node.retryCount ?? 0)
    if (approval !== undefined) merged.approval = approval ?? undefined
    nodes.set(node.nodeId, merged)
  }
  // 列表只包含摘要，缺省字段和空数组不能抹掉实时恢复的详情。
  return {
    ...current,
    ...definedFields(incoming),
    runtimeWorkflowId: incoming.runtimeWorkflowId === String(incoming.backendInstanceId)
      ? current.runtimeWorkflowId ?? incoming.runtimeWorkflowId
      : incoming.runtimeWorkflowId ?? current.runtimeWorkflowId,
    traceId: incoming.traceId === `trace-${incoming.backendInstanceId}` ? current.traceId : incoming.traceId,
    progress: currentTerminal ? Math.max(current.progress, incoming.progress) : incoming.progress,
    durationMs: Math.max(current.durationMs, incoming.durationMs),
    nodeStates: [...nodes.values()],
    artifactCount: current.artifactCount === undefined || incoming.artifactCount === undefined
      ? current.artifactCount ?? incoming.artifactCount
      : Math.max(current.artifactCount, incoming.artifactCount),
    artifactNames: [...new Set([...current.artifactNames, ...incoming.artifactNames])],
  }
}

function mergeColdHistoryRow(detail: WorkflowRun, row: WorkflowRun) {
  // 分页在独立详情之前发出，不用旧摘要覆盖详情；但服务端确认的终态仍有效。
  if (!isBackendTerminalRun(row)) return mergeRunSnapshot(detail, row, true)
  return mergeRunSnapshot(detail, {
    ...detail,
    status: row.status, backendStatus: row.backendStatus, progress: row.progress,
    durationMs: row.durationMs, nodeStates: row.nodeStates,
  })
}

type RunRecoveryOptions = {
  readonly expectedRunId?: string
  readonly selectionRequestId?: number
  readonly archiveReady?: Promise<'settled' | 'failed'>
}

export const useRunStore = defineStore('run', {
  state: () => ({
    runs: [] as WorkflowRun[],
    historyRuns: [] as WorkflowRun[],
    historyRequestId: 0,
    workflowRuns: [] as WorkflowRun[],
    workflowRunsId: null as string | null,
    workflowRequestId: 0,
    workflowRunLookup: null as { selectionRequestId: number; workflowId: string; definitionId?: number | null; loading: boolean } | null,
    currentRun: null as WorkflowRun | null,
    logs: [] as RunLogEntry[],
    logsByRunId: {} as Record<string, RunLogEntry[]>,
    logHistoryFailuresByRunId: {} as Partial<Record<string, 'retry-on-reopen' | 'unavailable'>>,
    loading: false,
    logsLoading: false,
    historyLoading: false,
    historyError: null as string | null,
    historyTotal: 0,
    historyPage: 1,
    historyPageSize: 20,
    error: null as string | null,
    initialized: false,
    selectionRequestId: 0,
    runsLoadRequestId: 0,
    runUpdateVersions: {} as Record<string, number>,
    runtimeRecoveryRequestId: 0,
    nodeUpdateVersions: {} as Record<string, Record<string, number>>,
    realtimeSubscriptionId: 0,
    realtimeRunId: null as string | null,
    runRealtimeState: 'offline' as 'online' | 'reconnecting' | 'offline',
  }),
  getters: {
    currentLogHistoryUnavailable: (state) => Boolean(state.currentRun && state.logHistoryFailuresByRunId[state.currentRun.id]),
    // 编辑器只提示既有的可重试故障；历史详情也提示其他已确认的归档读取失败。
    logHistoryRetryByRunId: (state) => Object.fromEntries(Object.entries(state.logHistoryFailuresByRunId)
      .filter(([, failure]) => failure === 'retry-on-reopen').map(([runId]) => [runId, true as const])),
    statusCounts: (state) =>
      state.runs.reduce(
        (acc, run) => {
          acc[run.status] += 1
          return acc
        },
        { queued: 0, running: 0, waiting: 0, success: 0, failed: 0, paused: 0, cancelled: 0 } as Record<WorkflowRun['status'], number>,
      ),
    currentRunProgress: (state) => state.currentRun?.progress ?? 0,
  },
  actions: {
    mergeLoadedRuns(loadedRuns: WorkflowRun[], updateVersions: Record<string, number>, scope: 'global' | 'history' | 'workflow' = 'global') {
      const currentRuns = new Map([...this.runs, ...this.workflowRuns, ...this.historyRuns].map((run) => [run.id, run]))
      if (this.currentRun) {
        const listedRun = currentRuns.get(this.currentRun.id)
        currentRuns.set(this.currentRun.id, listedRun
          ? mergeRunSnapshot(listedRun, this.currentRun)
          : this.currentRun)
      }
      const coldSelection = scope === 'history' ? coldHistorySelections.get(toRaw(this)) : undefined
      const mergedRuns = loadedRuns.map((run) => {
        const selected = this.currentRun
        if (coldSelection?.runId === run.id && selected?.id === run.id
          && coldSelection.historyRequestId === this.historyRequestId
          && coldSelection.selectionRequestId === this.selectionRequestId
          && (coldSelection.keepDetail || isBackendTerminalRun(run))) {
          return mergeColdHistoryRow(selected, run)
        }
        const current = currentRuns.get(run.id)
        return current ? mergeRunSnapshot(current, run,
          (updateVersions[run.id] ?? 0) !== (this.runUpdateVersions[run.id] ?? 0)) : run
      })
      if (scope === 'history') this.historyRuns = mergedRuns
      else if (scope === 'workflow') this.workflowRuns = mergedRuns
      else this.runs = mergedRuns
      if (this.currentRun) {
        this.currentRun = mergedRuns.find((run) => run.id === this.currentRun?.id) ?? this.currentRun
        if (isCancelledRun(this.currentRun) && this.realtimeRunId === this.currentRun.id) {
          this.stopRunRealtime()
        }
      }
    },
    async loadHistoryPage(query: RunPageQuery) {
      const requestId = ++this.historyRequestId
      const cold = coldHistorySelections.get(toRaw(this))
      if (cold?.selectionRequestId === this.selectionRequestId) {
        // 同一明确目标不随筛选重选；新版侧栏请求取代旧页，只有新版可继续确认摘要。
        cold.historyRequestId = requestId
        cold.keepDetail = this.currentRun?.id !== cold.runId
      }
      const isCurrentLoad = () => requestId === this.historyRequestId
      const updateVersions = { ...this.runUpdateVersions }
      this.historyLoading = true
      this.historyError = null
      // 分页结果、加载代际与既有概览缓存分离，不改变全局统计口径。
      try {
        const result = await runApi.listRunsPage(query)
        if (!isCurrentLoad()) return
        this.mergeLoadedRuns(result.items, updateVersions, 'history')
        this.historyTotal = result.total
        this.historyPage = result.page
        this.historyPageSize = result.pageSize
      } catch (error) {
        if (isCurrentLoad()) this.historyError = errorMessage(error)
      } finally {
        if (isCurrentLoad()) this.historyLoading = false
        const pending = coldHistorySelections.get(toRaw(this))
        if (pending?.historyRequestId === requestId) {
          coldHistorySelections.delete(toRaw(this))
          pending.settlePage(isCurrentLoad() && pending.selectionRequestId === this.selectionRequestId && !this.historyError
            ? this.historyRuns.find(run => run.id === pending.runId) : undefined)
        }
      }
    },
    async loadWorkflowRuns(workflowId: string, definitionId?: number | null) {
      const requestId = ++this.workflowRequestId
      const selectionRequestId = this.selectionRequestId
      const isCurrentLoad = () => requestId === this.workflowRequestId && selectionRequestId === this.selectionRequestId
      const updateVersions = { ...this.runUpdateVersions }
      this.workflowRunsId = null
      try {
        // 已知定义 ID 时精确筛选，避免顺带匹配同号的运行实例。
        const result = await runApi.listRunsPage({
          ...(typeof definitionId === 'number' ? { definitionId } : { workflowId }),
          page: 1,
          pageSize: 50,
        })
        if (!isCurrentLoad()) return
        this.mergeLoadedRuns(result.items, updateVersions, 'workflow')
        this.workflowRunsId = workflowId
        return this.workflowRuns
      } catch (error) {
        if (isCurrentLoad()) this.error = errorMessage(error)
      }
    },
    async loadRuns(options: { selectDefault?: boolean; workflowId?: string; definitionId?: number | null } = {}): Promise<WorkflowRun[] | void> {
      if (options.workflowId) {
        return this.loadWorkflowRuns(options.workflowId, options.definitionId)
      }
      const selectDefault = options.selectDefault ?? true
      const runsLoadRequestId = ++this.runsLoadRequestId
      const isCurrentLoad = () => this.runsLoadRequestId === runsLoadRequestId

      if (this.initialized) {
        if (selectDefault && !this.currentRun) {
          try {
            const selectedRun = this.runs[0] ?? null
            this.currentRun = selectedRun
            this.logsLoading = Boolean(selectedRun)
            this.logs = []
            const selectedLogs = selectedRun ? await runApi.getLogs(selectedRun.id) : []
            if (!isCurrentLoad() || this.currentRun?.id !== selectedRun?.id) {
              return
            }
            this.logs = selectedLogs
            if (selectedRun) {
              this.logsByRunId[selectedRun.id] = selectedLogs
            }
          } catch (error) {
            if (isCurrentLoad()) {
              this.error = errorMessage(error)
            }
          } finally {
            if (isCurrentLoad()) {
              this.logsLoading = false
            }
          }
        }
        return
      }
      this.loading = true
      this.error = null
      const updateVersions = { ...this.runUpdateVersions }
      try {
        const loadedRuns = await runApi.listRuns()
        if (!isCurrentLoad()) {
          return
        }
        this.mergeLoadedRuns(loadedRuns, updateVersions)
        if (selectDefault) {
          const selectedRun = this.currentRun ?? this.runs[0] ?? null
          const selectionRequestId = this.selectionRequestId
          const retainedLogs = this.currentRun?.id === selectedRun?.id ? this.logs : []
          this.currentRun = selectedRun
          this.logsLoading = Boolean(selectedRun)
          this.logs = retainedLogs
          const selectedLogs = selectedRun ? await runApi.getLogs(selectedRun.id) : []
          if (!isCurrentLoad() || this.selectionRequestId !== selectionRequestId || this.currentRun?.id !== selectedRun?.id) {
            return
          }
          // 请求期间的实时日志优先，同 ID 日志去重后保留完整的历史与当前详情。
          // 展示顺序由 mergeLogs 按事件时间决定，请求到达顺序不参与排序。
          this.logs = mergeLogs(selectedLogs, this.logs)
          if (selectedRun) {
            this.logsByRunId[selectedRun.id] = this.logs
          }
          this.logsLoading = false
        }
        this.initialized = true
      } catch (error) {
        if (isCurrentLoad()) {
          this.error = errorMessage(error)
          if (this.runs.length === 0) {
            this.currentRun = null
            this.logs = []
          }
        }
      } finally {
        if (isCurrentLoad()) {
          this.loading = false
          this.logsLoading = false
        }
      }
    },
    async refreshRuns(runId?: string) {
      this.initialized = false
      // 路由重试必须重新走完整选择流程，并在异步读取前取得新的选择代际。
      if (runId) {
        await this.selectRun(runId, { refreshLogs: true })
        return
      }
      await this.loadRuns()
    },
    async selectRun(runId: string, options: {
      refreshLogs?: boolean
      historyReady?: Promise<void>
      skipList?: boolean
      prefetchedRun?: WorkflowRun
      isColdHistoryTargetCurrent?: () => boolean
      /** 目标已选中，可渲染持有它的界面；不表示日志或运行恢复已完成。 */
      onSelectionReady?: () => void
    } = {}) {
      const selectionRequestId = ++this.selectionRequestId
      coldHistorySelections.delete(toRaw(this))
      const isCurrentSelection = () => this.selectionRequestId === selectionRequestId
        && (options.isColdHistoryTargetCurrent?.() ?? true)
      const pendingHistory = options.isColdHistoryTargetCurrent ? options.historyReady : undefined
      this.loading = true
      this.logsLoading = true
      this.error = null
      try {
        if (options.historyReady && !pendingHistory) await options.historyReady
        if (!isCurrentSelection()) return
        if (!options.skipList) await this.loadRuns({ selectDefault: false })
        if (!isCurrentSelection()) {
          return
        }
        this.loading = true
        this.logsLoading = true
        const updateVersion = this.runUpdateVersions[runId] ?? 0
        let selectedRun: WorkflowRun
        if (pendingHistory) {
          // 只有当前查询已经确认的分页行可用于恢复；挂起查询不使用上一页缓存。
          const findPageRow = () => isCurrentSelection() && !this.historyLoading && !this.historyError
            ? this.historyRuns.find(run => run.id === runId) : undefined
          const pageRow = this.historyLoading
            ? new Promise<WorkflowRun | undefined>(settlePage => {
                coldHistorySelections.set(toRaw(this), {
                  runId, historyRequestId: this.historyRequestId, selectionRequestId, keepDetail: true, settlePage,
                })
              })
            : Promise.resolve(findPageRow())
          const instance = runApi.getRun(runId)
          try {
            const first = await Promise.race([instance, pageRow.then<WorkflowRun | 'page'>(row => row ? 'page' : instance)])
            const row = findPageRow()
            if (first === 'page' && row) {
              selectedRun = row
              // 不为已确认分页行等候实例；实例若稍后证实终态，只补齐终态，不覆盖较新详情。
              void instance.then(receipt => {
                const current = this.currentRun
                if (!isCurrentSelection() || current?.id !== runId
                  || isBackendTerminalRun(current) || !isBackendTerminalRun(receipt)) return
                this.patchCurrentRun(mergeColdHistoryRow(current, receipt))
                if (isCancelledRun(receipt)) this.stopRunRealtime()
              }, () => undefined)
            } else if (first === 'page') {
              // 在应用结果前查询已换页：旧页不再能确认目标，只接受独立实例结果。
              selectedRun = await instance
            } else {
              // 同轮分页已确认时保持原摘要路径，唯独不丢弃实例接口已确认的终态。
              selectedRun = row ? mergeColdHistoryRow(row, first) : first
            }
          } catch (error) {
            // 不因侧栏未返回而隐藏实例失败；若同一页稍后证实该条记录，仍可用来恢复。
            void pageRow.then(row => {
              if (row && row === findPageRow()) {
                void this.selectRun(runId, { skipList: true, prefetchedRun: row, refreshLogs: options.refreshLogs })
              }
            })
            throw error
          }
        } else {
          const localRun = options.prefetchedRun ?? (options.skipList ? this.historyRuns : this.runs).find((run) => run.id === runId)
          selectedRun = localRun ?? (await runApi.getRun(runId))
        }
        if (!isCurrentSelection()) {
          return
        }
        if (this.currentRun?.id === runId) {
          selectedRun = mergeRunSnapshot(this.currentRun, selectedRun, updateVersion !== (this.runUpdateVersions[runId] ?? 0))
        }
        this.currentRun = selectedRun
        const cachedLogs = this.logsByRunId[runId]
        this.logs = cachedLogs ?? []
        // 缓存可能仅含恢复或实时事件；一次历史读取失败后，下次打开仍要读日志。
        const needsLogRead = options.refreshLogs || !cachedLogs || this.logHistoryFailuresByRunId[runId] === 'retry-on-reopen'
        const isCurrentRun = () => isCurrentSelection() && this.currentRun?.id === runId
        options.onSelectionReady?.()
        const readSavedLogs = async () => {
          let selectedLogs = cachedLogs ?? []
          let logReadError: string | undefined
          if (needsLogRead) {
            try {
              selectedLogs = await runApi.getLogs(runId)
            } catch (error) {
              if (!isCurrentRun()) return
              if (!toApiError(error, 'runtime').retryable) {
                this.logHistoryFailuresByRunId[runId] ??= 'unavailable'
                throw error
              }
              this.logHistoryFailuresByRunId[runId] = 'retry-on-reopen'
              logReadError = errorMessage(error)
            }
          }
          if (!isCurrentRun()) return
          if (logReadError) {
            this.error = logReadError
          } else if (needsLogRead) {
            delete this.logHistoryFailuresByRunId[runId]
          }
          this.logs = mergeLogs(selectedLogs, this.logs)
          this.logsByRunId[runId] = this.logs
        }
        // 归档日志不阻塞进度或节点输出，但日志仍按原先的归档→恢复顺序合并。
        const savedLogs = readSavedLogs()
        await Promise.all([
          savedLogs,
          this.recoverCurrentRunRuntime({
            expectedRunId: runId,
            selectionRequestId,
            archiveReady: savedLogs.then(() => 'settled', () => 'failed'),
          }),
        ])
        if (!isCurrentRun()) return
        this.subscribeCurrentRun()
      } catch (error) {
        if (isCurrentSelection()) {
          this.error = errorMessage(error)
        }
      } finally {
        if (this.selectionRequestId === selectionRequestId) {
          this.loading = false
          this.logsLoading = false
        }
      }
    },
    async selectRunForWorkflow(workflowId: string, definitionId?: number | null, options: { onSelectionReady?: () => void } = {}) {
      // 工作流最近运行可能不在全局第一页，必须按工作流定向读取。
      const selectionRequestId = ++this.selectionRequestId
      const lookup = { selectionRequestId, workflowId, definitionId, loading: true }
      this.workflowRunLookup = lookup
      // 启动前还会用兼容 workflowId 参数读取列表，不能用它确认本次定向查找。
      const loaded = await this.loadRuns({ selectDefault: false, workflowId, definitionId })
      if (selectionRequestId !== this.selectionRequestId || !loaded) {
        // 自身读取失败或被替代，且仍是同一选择时，应继续提供原地重试。
        if (this.workflowRunLookup?.selectionRequestId === selectionRequestId) {
          this.workflowRunLookup = selectionRequestId === this.selectionRequestId
            ? { ...lookup, loading: false }
            : null
        }
        return null
      }
      this.workflowRunLookup = null
      const run = loaded.find((item) =>
        item.workflowId === workflowId
        || (typeof definitionId === 'number' && item.definitionId === definitionId),
      )
      if (!run) {
        this.clearCurrentRun()
        return null
      }
      if (this.currentRun?.id !== run.id) {
        await this.selectRun(run.id, { skipList: true, prefetchedRun: run, onSelectionReady: options.onSelectionReady })
      } else {
        options.onSelectionReady?.()
      }
      return this.currentRun
    },
    clearCurrentRun(options: { keepHistoryLoading?: boolean } = {}) {
      this.selectionRequestId += 1
      coldHistorySelections.delete(toRaw(this))
      this.runsLoadRequestId += 1
      this.stopRealtime()
      this.currentRun = null
      this.logs = []
      this.loading = false
      this.logsLoading = false
      if (!options.keepHistoryLoading) this.historyLoading = false
      this.error = null
    },
    appendLog(entry: RunLogEntry) {
      if (!entry || this.logs.some((log) => log.id === entry.id)) {
        return
      }
      // 已保存日志与实时追加共用同一窗口；新增一条不应额外淘汰当前可见记录。
      this.logs = [...this.logs, entry].slice(-MAX_VISIBLE_LOGS)
      if (this.currentRun) {
        this.logsByRunId[this.currentRun.id] = this.logs
      }
    },
    mergeCurrentNodeRetryCount(patch: RunNodeState) {
      const runId = this.currentRun?.id
      if (!runId || patch.retryCount === undefined) return
      // 单调的重试证据可以补齐；不接受旧状态、输出，也不改变选择或订阅代际。
      const targets = [this.currentRun, ...this.runs, ...this.historyRuns, ...this.workflowRuns]
      for (const run of targets) {
        if (run?.id !== runId) continue
        mergeNodeRetryCounts(run, [patch])
      }
    },
    patchNodeState(patch: RunNodeState, options: { inferRunStatus?: boolean } = {}) {
      // 同一终态事件先更新运行摘要，明确的节点取消仍需随后补齐；其他迟到节点事件不得复活运行。
      if (!this.currentRun || (isCancelledRun(this.currentRun) && patch.status !== 'cancelled')) {
        return
      }
      this.mergeCurrentNodeRetryCount(patch)
      const state = this.currentRun.nodeStates.find((node) => node.nodeId === patch.nodeId)
      if (state && isTerminalNodeStatus(state.status)
        && (!isTerminalNodeStatus(patch.status) || state.status !== patch.status)) {
        return
      }
      const normalizedPatch = patch.approval || patch.approval === null || patch.status === 'paused' || patch.status === 'waiting'
        ? patch
        : { ...patch, approval: undefined }
      const approval = mergeHumanApprovalState(state?.status, state?.approval, patch.status, patch.approval)
      this.runUpdateVersions[this.currentRun.id] = (this.runUpdateVersions[this.currentRun.id] ?? 0) + 1
      const nodeVersions = this.nodeUpdateVersions[this.currentRun.id] ??= {}
      nodeVersions[patch.nodeId] = (nodeVersions[patch.nodeId] ?? 0) + 1
      if (state) {
        const merged = { ...definedFields(normalizedPatch) }
        // 事件占位摘要与缺省字段不能抹掉 HTTP 或先前事件恢复的详情。
        merged.output = mergeNodeOutput(state, patch)
        if (normalizedPatch.label === patch.nodeId) merged.label = state.label
        if (state.durationMs !== undefined) merged.durationMs = Math.max(state.durationMs, patch.durationMs ?? 0)
        if (state.retryCount !== undefined) merged.retryCount = Math.max(state.retryCount, patch.retryCount ?? 0)
        Object.assign(state, merged)
        if (approval !== undefined) state.approval = approval ?? undefined
      } else {
        this.currentRun.nodeStates.push({
          ...normalizedPatch,
          ...(approval !== undefined ? { approval: approval ?? undefined } : {}),
        })
      }
      // 后端确认终态后，节点只能补齐详情；尚未恢复完整的节点局部推导结果仍需重新计算。
      if (options.inferRunStatus !== false && !isCancelledRun(this.currentRun)
        && this.currentRun.backendStatus !== 'SUCCESS' && this.currentRun.backendStatus !== 'FAILED') {
        const completed = this.currentRun.nodeStates.filter((node) => ['success', 'failed', 'skipped'].includes(node.status)).length
        this.currentRun.progress = Math.round((completed / Math.max(this.currentRun.nodeStates.length, 1)) * 100)
        if (this.currentRun.nodeStates.some((node) => node.status === 'failed')) {
          this.currentRun.status = 'failed'
        } else if (this.currentRun.progress >= 100) {
          this.currentRun.status = 'success'
          refreshArtifactsForRun(this.currentRun)
        } else if (this.currentRun.nodeStates.some((node) => node.status === 'running')) {
          this.currentRun.status = 'running'
        }
      }
      for (const runs of [this.runs, this.historyRuns, this.workflowRuns]) {
        const runInList = runs.find((run) => run.id === this.currentRun?.id)
        if (runInList) Object.assign(runInList, this.currentRun)
      }
      const workflowStore = useWorkflowStore()
      if (runBelongsToWorkflow(this.currentRun, workflowStore)) {
        workflowStore.updateNodeStatus(patch.nodeId, patch.status, patch.durationMs)
      }
    },
    patchCurrentRun(patch: Partial<WorkflowRun>) {
      if (!this.currentRun) {
        return
      }

      const currentTerminal = isBackendTerminalRun(this.currentRun)
      const incomingTerminal = Boolean(patch.status && isTerminalRunStatus(patch.status)) || isCancelledRun(patch)
      if (currentTerminal && (!incomingTerminal
        || (patch.status && this.currentRun.status !== patch.status)
        || (patch.backendStatus && this.currentRun.backendStatus !== patch.backendStatus))) {
        return
      }
      this.runUpdateVersions[this.currentRun.id] = (this.runUpdateVersions[this.currentRun.id] ?? 0) + 1
      Object.assign(this.currentRun, patch)
      for (const runs of [this.runs, this.historyRuns, this.workflowRuns]) {
        const runInList = runs.find((run) => run.id === this.currentRun?.id)
        if (runInList) Object.assign(runInList, this.currentRun)
      }
      if (this.currentRun.status === 'success') {
        refreshArtifactsForRun(this.currentRun)
      }
    },
    applyHumanApprovalSnapshot(options: {
      nodeId: string
      approved: boolean
      snapshot: RuntimeExecutionSnapshot
    }) {
      if (!this.currentRun) {
        return
      }

      const approvalNode = this.currentRun.nodeStates.find((node) => node.nodeId === options.nodeId)
      if (approvalNode) {
        this.patchNodeState({
          ...approvalNode,
          status: !options.approved && options.snapshot.runtimeState === 'FAILED' ? 'failed' : 'success',
          approval: {
            ...(approvalNode.approval ?? { approved: false, approvalStatus: 'pending' }),
            approved: options.approved,
            approvalStatus: options.approved ? 'approved' : 'rejected',
          },
        })
      }

      const runtimeState = options.snapshot.runtimeState
      const currentNodeId = typeof options.snapshot.currentNodeId === 'string'
        ? options.snapshot.currentNodeId
        : options.snapshot.currentNodeIds?.[0]
      const runPatch: Partial<WorkflowRun> = {
        currentNodeId,
      }

      if (typeof options.snapshot.workflowId === 'string' && options.snapshot.workflowId.trim()) {
        runPatch.runtimeWorkflowId = options.snapshot.workflowId
      }
      if (runtimeState) {
        runPatch.backendStatus = runtimeState
        runPatch.status = mapRuntimeStateToRunStatus(runtimeState)
        if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(runtimeState)) {
          runPatch.progress = 100
        }
      }

      this.patchCurrentRun(runPatch)
    },
    createRunFromWorkflow(payload: {
      runId: string
      workflowId: string
      workflowName: string
      nodes: WorkflowGraphNode[]
      trigger?: WorkflowRun['trigger']
      backendInstanceId?: number
      runtimeWorkflowId?: string
      definitionId?: number
      backendStatus?: string
    }) {
      this.selectionRequestId += 1
      this.runsLoadRequestId += 1
      const createdAt = new Date()
      const startedRunLink = getStartedRunLink(payload.runId)
      const backendInstanceId =
        payload.backendInstanceId ??
        startedRunLink?.backendInstanceId ??
        backendInstanceIdFromRunId(payload.runId)
      const runtimeWorkflowId =
        payload.runtimeWorkflowId ??
        startedRunLink?.runtimeWorkflowId ??
        (backendInstanceId ? String(backendInstanceId) : undefined)
      const backendStatus = payload.backendStatus ?? startedRunLink?.backendStatus
      // 幂等启动可能返回已经结束的既有实例，回执终态不能伪装成一次新启动。
      const receiptStatus = backendStatus === 'SUCCESS' ? 'success'
        : backendStatus === 'FAILED' ? 'failed' : backendStatus === 'CANCELLED' ? 'cancelled' : null
      const confirmedRun = receiptStatus ? [this.currentRun, ...this.runs, ...this.historyRuns, ...this.workflowRuns]
        .find((item): item is WorkflowRun => Boolean(item && item.id === payload.runId
          && item.backendStatus === backendStatus && isBackendTerminalRun(item))) : undefined
      const nodeStates: RunNodeState[] = receiptStatus ? [] : payload.nodes.map((node, index) => ({
        nodeId: node.id,
        label: node.data.label,
        status: index === 0 ? 'running' : 'queued',
        retryCount: 0,
      }))
      const run: WorkflowRun = {
        id: payload.runId,
        workflowId: payload.workflowId,
        workflowName: payload.workflowName,
        backendInstanceId,
        runtimeWorkflowId,
        definitionId: payload.definitionId ?? startedRunLink?.definitionId,
        backendStatus,
        status: receiptStatus ?? 'running',
        startedAt: formatDateTime(createdAt),
        durationMs: 0,
        trigger: payload.trigger ?? 'manual',
        owner: 'aether.operator',
        traceId: `trace-${payload.runId}`,
        queueName: 'workflow-runtime',
        progress: receiptStatus ? 100 : 0,
        artifactNames: [],
        nodeStates,
        // 同一实例已确认的终态详情来自读取或事件，不被本次简略回执清空。
        ...confirmedRun,
        ...(receiptStatus ? { backendStatus, status: receiptStatus, progress: 100 } : {}),
      }
      this.runs = [run, ...this.runs.filter((item) => item.id !== run.id)]
      this.currentRun = run
      this.initialized = true
      this.loading = false
      this.logsLoading = false
      this.error = null
      this.logs = receiptStatus ? this.logsByRunId[run.id] ?? [] : [
        {
          id: `${run.id}-created`,
          time: formatTime(createdAt),
          occurredAt: createdAt.toISOString(),
          level: 'info',
          message: i18n.global.t('runs.started', { workflow: run.workflowName }),
        },
      ]
      // 终态回执不提供节点或归档日志，后续详情读取仍必须真正恢复这些数据。
      if (!receiptStatus) {
        this.logsByRunId[run.id] = this.logs
        useFileStore().addArtifactsFromRun(run)
      }
      const workflowStore = useWorkflowStore()
      if (!receiptStatus && runBelongsToWorkflow(run, workflowStore)) {
        nodeStates.forEach((node) => workflowStore.updateNodeStatus(node.nodeId, node.status, node.durationMs))
      }
      this.subscribeCurrentRun()
      return run
    },
    async cancelCurrentRun() {
      const run = this.currentRun
      const instanceId = run?.backendInstanceId ?? (run?.runtimeWorkflowId ? Number(run.runtimeWorkflowId) : undefined)
      if (!run || !instanceId || !Number.isInteger(instanceId) || instanceId <= 0) {
        return false
      }
      const runId = run.id
      const cleanupStatus = await cancelWorkflowInstance(instanceId)
      if (cleanupStatus) this.applyCancellationCleanup(instanceId, cleanupStatus)
      const cachedRuns = [this.runs, this.historyRuns, this.workflowRuns].flatMap(runs => runs.filter(item => item.id === runId))
      const currentRun = this.currentRun?.id === runId ? this.currentRun : null
      // 只保护后端确认的终态；节点局部推断的 success/failed 不能忽略取消确认。
      if (cachedRuns.some(run => isBackendTerminalRun(run) && !isCancelledRun(run))
        || (currentRun && isBackendTerminalRun(currentRun) && !isCancelledRun(currentRun))) {
        return true
      }
      const patch: Partial<WorkflowRun> = { status: 'cancelled', backendStatus: 'CANCELLED', progress: 100 }
      // 按目标分别修改取消字段，保留列表与详情各自较新的节点、耗时等数据。
      for (const target of [...cachedRuns, currentRun]) {
        if (target && !isCancelledRun(target)) {
          this.runUpdateVersions[runId] = (this.runUpdateVersions[runId] ?? 0) + 1
          Object.assign(target, patch)
        }
      }
      if (currentRun && isCancelledRun(currentRun) && this.realtimeRunId === runId) {
        this.stopRunRealtime()
      }
      return true
    },
    applyCancellationCleanup(instanceId: number, status: WorkflowCancellationCleanupStatus) {
      const runs = [...this.runs, ...this.historyRuns, ...this.workflowRuns]
      if (this.currentRun) runs.push(this.currentRun)
      const targets = runs.filter(run => {
        const runInstanceId = run.backendInstanceId ?? backendInstanceIdFromRunId(run.id)
        return runInstanceId === instanceId
      })
      // 即时清理、状态读取与手动重试的执行重叠，HTTP 发出或到达顺序都不代表服务端进度。
      const latest = targets.reduce((candidate, run) => {
        const current = run.cancellationCleanup
        return current && hasLaterCancellationCleanupProgress(current, candidate) ? current : candidate
      }, status)
      targets.forEach(run => { run.cancellationCleanup = latest })
    },
    async loadCancellationCleanup(instanceId: number, isStillCurrent: () => boolean = () => true) {
      const requestVersion = nextCancellationCleanupRequestVersion(this, instanceId)
      const status = await getWorkflowCancellationCleanup(instanceId)
      if (isCurrentCancellationCleanupRequest(this, instanceId, requestVersion) && isStillCurrent()) {
        this.applyCancellationCleanup(instanceId, status)
      }
      return status
    },
    async retryCancellationCleanup(instanceId: number) {
      const requestVersion = nextCancellationCleanupRequestVersion(this, instanceId)
      const status = await retryWorkflowCancellationCleanup(instanceId)
      if (isCurrentCancellationCleanupRequest(this, instanceId, requestVersion)) {
        this.applyCancellationCleanup(instanceId, status)
      }
      return status
    },
    async recoverCurrentRunRuntime(options: RunRecoveryOptions = {}) {
      const targetRun = this.currentRun
      const expectedRunId = options.expectedRunId ?? targetRun?.id
      const selectionRequestId = options.selectionRequestId ?? this.selectionRequestId
      const recoveryRequestId = ++this.runtimeRecoveryRequestId
      const updateVersion = expectedRunId ? (this.runUpdateVersions[expectedRunId] ?? 0) : 0
      const nodeVersions = { ...(expectedRunId ? this.nodeUpdateVersions[expectedRunId] : undefined) }
      // 只丢弃跨越取消完成的旧恢复；之后主动读取已取消运行仍可补齐历史日志。
      const wasCancelled = Boolean(targetRun && isCancelledRun(targetRun))
      const isCurrentTarget = (allowCancelled = wasCancelled) => Boolean(
        targetRun
        && expectedRunId
        && this.currentRun?.id === expectedRunId
        && (allowCancelled || !isCancelledRun(this.currentRun))
        && this.selectionRequestId === selectionRequestId
        && this.runtimeRecoveryRequestId === recoveryRequestId,
      )
      if (!targetRun || !expectedRunId || !runtimeWorkflowIdFromRun(targetRun)) {
        return
      }

      const reportRecoveryFailure = (error: unknown, partial: boolean, showAsMainError: boolean) => {
        const message = errorMessage(error)
        if (showAsMainError) this.error = message
        const occurredAt = new Date()
        const summary = partial
          ? 'Runtime recovery incomplete; showing available details.'
          : 'Runtime recovery unavailable; retained current snapshot.'
        // 追加恢复告警时沿用历史恢复的窗口，不额外裁掉已读日志。
        this.logs = mergeLogs(this.logs, [{
          id: `${expectedRunId}-runtime-recovery-error-${Date.now()}`,
          time: formatTime(occurredAt),
          occurredAt: occurredAt.toISOString(),
          level: 'warn',
          message: `${summary} ${message}`,
        }])
        this.logsByRunId[expectedRunId] = this.logs
      }

      let recovery
      try {
        recovery = await runApi.recoverRuntime(targetRun)
      } catch (error) {
        const showAsMainError = !options.archiveReady || await options.archiveReady !== 'failed'
        if (isCurrentTarget()) reportRecoveryFailure(error, false, showAsMainError)
        return
      }

      if (!isCurrentTarget()) {
        return
      }

      // HTTP 没有服务端版本：请求期间被更新的节点及运行中摘要不能回退。
      // 终态仍以服务端为准，且不使用进度单调假设阻止 WAITING 恢复等合法回退。
      const updatedWhileRecovering = (this.runUpdateVersions[expectedRunId] ?? 0) !== updateVersion
      const currentNodeVersions = { ...this.nodeUpdateVersions[expectedRunId] }
      recovery.nodePatches.forEach((patch) => {
        this.mergeCurrentNodeRetryCount(patch)
        if ((currentNodeVersions[patch.nodeId] ?? 0) === (nodeVersions[patch.nodeId] ?? 0)) {
          // 概况读取失败时节点历史仍可补齐结果，但不能据此推断整个运行已完成。
          this.patchNodeState(patch, {
            inferRunStatus: !updatedWhileRecovering && recovery.failure?.source !== 'observation',
          })
        }
      })
      const authoritativeTerminal = recovery.runPatch?.backendStatus
        && ['SUCCESS', 'FAILED', 'CANCELLED'].includes(recovery.runPatch.backendStatus)
      if (this.currentRun && recovery.runPatch && (!updatedWhileRecovering || authoritativeTerminal)) {
        this.patchCurrentRun(recovery.runPatch)
      }

      // 若本次恢复确认取消，仍接受自己的历史；等待期间外部确认的取消则使它失效。
      const recoveredCancellation = recovery.runPatch?.backendStatus === 'CANCELLED'
        && Boolean(this.currentRun && isCancelledRun(this.currentRun))
      const showAsMainError = !options.archiveReady || await options.archiveReady !== 'failed'
      if (!isCurrentTarget(wasCancelled || recoveredCancellation)) return
      if (recovery.logs.length > 0) {
        // 恢复出的完整历史是权威快照，覆盖同 ID 的旧内容；
        // 展示顺序仍由事件时间决定，较旧的历史不会把最新窗口挤掉。
        this.logs = mergeLogs(this.logs, recovery.logs)
        if (this.currentRun) {
          this.logsByRunId[this.currentRun.id] = this.logs
        }
      }

      if (recovery.failure) reportRecoveryFailure(recovery.failure.error, true, showAsMainError)
    },
    subscribeCurrentRun() {
      if (!this.currentRun) {
        return
      }
      // 选择流程中的日志或恢复请求可能晚于取消完成，不能重新打开已取消运行的订阅。
      if (isCancelledRun(this.currentRun)) {
        this.stopRunRealtime()
        return
      }
      stopRealtime?.()
      const realtimeSubscriptionId = ++this.realtimeSubscriptionId
      const subscribedRunId = this.currentRun.id
      this.realtimeRunId = subscribedRunId
      const subscribedRuntimeWorkflowId = runtimeWorkflowIdFromRun(this.currentRun)
      const isCurrentSubscription = () =>
        this.realtimeSubscriptionId === realtimeSubscriptionId
        && this.currentRun?.id === subscribedRunId
        && runtimeWorkflowIdFromRun(this.currentRun) === subscribedRuntimeWorkflowId
      const uiStore = useUiStore()
      const authStore = useAuthStore()
      const userId = authStore.user?.userId ?? authStore.user?.id
      if (userId) {
        uiStore.startNotificationStream(userId)
      }
      stopRealtime = realtimeClient.subscribeRun({
        runId: this.currentRun.id,
        runtimeWorkflowId: subscribedRuntimeWorkflowId,
      }, {
        onLog: (entry) => {
          if (isCurrentSubscription()) this.appendLog(entry)
        },
        onNodePatch: (patch, completionSummary) => {
          if (!isCurrentSubscription()) return
          const node = completionSummary ? this.currentRun?.nodeStates.find(item => item.nodeId === patch.nodeId) : undefined
          // 已知终态的工作流摘要没有新节点信息，不能阻止在途历史给节点补齐耗时。
          if (node && node.status === patch.status && isTerminalNodeStatus(node.status)) return
          this.patchNodeState(patch)
        },
        onRunPatch: (patch) => {
          if (isCurrentSubscription()) this.patchCurrentRun(patch)
        },
        onConnectionChange: (state) => {
          if (isCurrentSubscription()) this.runRealtimeState = state
        },
      })
    },
    stopRunRealtime() {
      this.realtimeSubscriptionId += 1
      const stop = stopRealtime
      stopRealtime = null
      this.realtimeRunId = null
      this.runRealtimeState = 'offline'
      stop?.()
    },
    stopRealtime() {
      this.stopRunRealtime()
      // 通知流是应用级订阅，由 TopStatusBar 在挂载时建立；这里不能顺手把它关掉，
      // 否则进入没有运行上下文的页面（如 /workflows/new）时 clearCurrentRun 会切断
      // 全局通知 SSE，而 TopStatusBar 已挂载、不会重新订阅，消息中心将永久显示离线。
    },
  },
})
