// pattern: Mixed (needs refactoring)
// Reason: Existing module maps workflow responses and coordinates several monitoring HTTP calls.
import { apiClient } from '@/api/client/apiClient'
import { getProviderLogs, getProviderMetrics } from '@/api/modules/ai'
import { i18n } from '@/i18n'
import { getRuntimeMetrics } from '@/api/modules/runtime'
import type {
  ConversationLog,
  KnowledgeDataset,
  KnowledgeDocument,
  KnowledgeSegment,
  MonitorMetric,
} from '@/types/dify'

interface PageResult<T> {
  pageNo?: number
  pageSize?: number
  total?: number
  records?: T[]
}

async function listAllPages<T>(loadPage: (page: number, pageSize: number) => Promise<PageResult<T>>) {
  const pageSize = 100
  const records: T[] = []
  let page = 1
  while (page <= 1000) {
    const result = await loadPage(page, pageSize)
    const pageRecords = Array.isArray(result.records) ? result.records : []
    records.push(...pageRecords)
    const total = typeof result.total === 'number' ? result.total : records.length
    if (pageRecords.length === 0 || records.length >= total || pageRecords.length < pageSize) {
      break
    }
    page += 1
  }
  return records
}

interface KnowledgeDatasetResponse {
  id?: string
  name?: string
  description?: string
  status?: string
  documentCount?: number
  processingDocumentCount?: number
  chunkCount?: number
  failedChunkCount?: number
  hitRate?: number
  embeddingModel?: string
  retrievalMode?: string
  owner?: string
  updatedAt?: string
  tags?: string[]
}

interface KnowledgeChunkResponse {
  id?: string
  datasetId?: string
  documentId?: string
  source?: string
  preview?: string
  tokens?: number
  score?: number
  status?: string
  chunkType?: string
  parentChunkId?: string
  metadata?: Record<string, unknown>
}

interface KnowledgeDocumentResponse {
  id?: string
  datasetId?: string
  name?: string
  sourceType?: string
  mode?: string
  chars?: number
  chunkCount?: number
  recallCount?: number
  uploadedAt?: string
  status?: string
  errorMessage?: string
}

interface DatasetCreateInput {
  name: string
  idempotencyKey?: string
  description?: string
  embeddingModel?: string
  retrievalMode?: string
  owner?: string
  tags?: string[]
}

interface DocumentCreateInput {
  idempotencyKey?: string
  sourceName: string
  sourceType?: string
  fileId?: string
  content?: string
  mode?: string
  chunkSize?: number
  overlap?: number
  delimiter?: string
  cleanSpaces?: boolean
  cleanUrls?: boolean
  metadata?: Record<string, unknown>
}

interface RetrievalTestInput {
  query: string
  topK?: number
  metadataFilter?: string
}

type KnowledgeSourcePreviewResponse = {
  fileName?: string
  text?: string
  detectedContentType?: string
  chars?: number
  pageCount?: number
}

const KNOWLEDGE_DOCUMENT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000
const KNOWLEDGE_RETRIEVAL_REQUEST_TIMEOUT_MS = 60 * 1000

type MetricTone = MonitorMetric['tone']
type ProviderRuntimeLog = NonNullable<Awaited<ReturnType<typeof getProviderLogs>>['logs']>[number]

interface MonitorDataOptions {
  includeProviderTelemetry?: boolean
}

function stringOr(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function numberOr(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optionalNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function logMetadataNumber(log: ProviderRuntimeLog, key: string): number | null {
  return optionalNumber(log.metadata?.[key])
}

function formatObservedUsd(value: number): string {
  return `$${value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`
}

function statusOr(value: unknown): KnowledgeDataset['status'] {
  const normalized = typeof value === 'string' ? value.trim().toUpperCase() : ''
  if (normalized === 'READY' || normalized === 'SUCCEEDED' || normalized === 'SUCCESS') {
    return 'ready'
  }
  if (normalized === 'FAILED' || normalized === 'ERROR') {
    return 'warning'
  }
  if (normalized === 'RUNNING' || normalized === 'PROCESSING' || normalized === 'PENDING') {
    return 'running'
  }
  if (normalized === 'DISABLED') {
    return 'disabled'
  }
  return 'ready'
}

function localizeDatasetDescription(value: unknown) {
  const description = stringOr(value, '')
  const source = /^Useful for when you want to answer queries about the (.+)$/i.exec(description)?.[1]?.trim()
  if (!source) {
    return description
  }

  return i18n.global.t('knowledge.flow.createdDescription', { source })
}

function mapDataset(dataset: KnowledgeDatasetResponse): KnowledgeDataset {
  return {
    id: stringOr(dataset.id, 'dataset-unknown'),
    name: stringOr(dataset.name, 'Untitled dataset'),
    description: localizeDatasetDescription(dataset.description),
    status: statusOr(dataset.status),
    documentCount: numberOr(dataset.documentCount),
    processingDocumentCount: numberOr(dataset.processingDocumentCount),
    chunkCount: numberOr(dataset.chunkCount),
    failedChunkCount: numberOr(dataset.failedChunkCount),
    hitRate: numberOr(dataset.hitRate),
    embeddingModel: stringOr(dataset.embeddingModel, '-'),
    retrievalMode: stringOr(dataset.retrievalMode, '-'),
    owner: stringOr(dataset.owner, 'knowledge.ops'),
    updatedAt: stringOr(dataset.updatedAt, '-'),
    tags: Array.isArray(dataset.tags) ? dataset.tags : [],
  }
}

function mapChunk(chunk: KnowledgeChunkResponse): KnowledgeSegment {
  return {
    id: stringOr(chunk.id, 'chunk-unknown'),
    datasetId: stringOr(chunk.datasetId, ''),
    documentId: stringOr(chunk.documentId, ''),
    source: stringOr(chunk.source, stringOr(chunk.documentId, '-')),
    preview: stringOr(chunk.preview, ''),
    tokens: numberOr(chunk.tokens),
    score: numberOr(chunk.score),
  status: statusOr(chunk.status),
    ...(chunk.chunkType ? { chunkType: chunk.chunkType } : {}),
    ...(chunk.parentChunkId ? { parentChunkId: chunk.parentChunkId } : {}),
    ...(chunk.metadata ? { metadata: chunk.metadata } : {}),
  }
}

function mapDocument(document: KnowledgeDocumentResponse): KnowledgeDocument {
  return {
    id: stringOr(document.id, 'document-unknown'),
    datasetId: stringOr(document.datasetId, ''),
    name: stringOr(document.name, 'Untitled document'),
    sourceType: stringOr(document.sourceType, 'file'),
    mode: stringOr(document.mode, 'general'),
    chars: numberOr(document.chars),
    chunkCount: numberOr(document.chunkCount),
    recallCount: numberOr(document.recallCount),
    uploadedAt: stringOr(document.uploadedAt, '-'),
    status: statusOr(document.status),
    ...(typeof document.errorMessage === 'string' && document.errorMessage.trim()
      ? { errorMessage: document.errorMessage.trim() }
      : {}),
  }
}

function metric(id: string, label: string, value: string | number, delta: string, tone: MetricTone): MonitorMetric {
  return { id, label, value: String(value), delta, tone }
}

function isRecoveredProviderFailover(log: ProviderRuntimeLog) {
  // 后端仅在备用提供商成功后记录这条无错误详情的 FAILOVER；实际失败另有 ERROR。
  return stringOr(log.eventType, '').toUpperCase() === 'FAILOVER' && !stringOr(log.errorMessage, '')
}

function isFailedProviderLog(log: ProviderRuntimeLog) {
  if (isRecoveredProviderFailover(log)) return false
  const level = String(log.level ?? '').trim().toLowerCase()
  const eventType = String(log.eventType ?? '').trim().toUpperCase()
  const message = String(log.message ?? log.errorMessage ?? '').trim().toUpperCase()

  return level === 'error'
    || eventType.includes('FAIL')
    || eventType.includes('DOWN')
    || eventType.includes('ERROR')
    || eventType === 'CIRCUIT_OPEN'
    || message.includes('CONNECTION REFUSED')
}

export const difyApi = {
  async listKnowledgeDatasets() {
    const records = await listAllPages((page, pageSize) => apiClient.get<PageResult<KnowledgeDatasetResponse>>('/knowledge/datasets', {
      params: { page, pageSize },
      source: 'workflow',
    }))
    return records.map(mapDataset)
  },
  async listDatasetChunks(datasetId: string) {
    const records = await listAllPages((page, pageSize) => apiClient.get<PageResult<KnowledgeChunkResponse>>(
      `/knowledge/datasets/${encodeURIComponent(datasetId)}/chunks`,
      { params: { page, pageSize }, source: 'workflow' },
    ))
    return records.map(mapChunk)
  },
  async createKnowledgeDataset(input: DatasetCreateInput) {
    const dataset = await apiClient.post<KnowledgeDatasetResponse>('/knowledge/datasets', input, {
      source: 'workflow',
    })
    return mapDataset(dataset)
  },
  async deleteKnowledgeDataset(datasetId: string) {
    await apiClient.delete(`/knowledge/datasets/${encodeURIComponent(datasetId)}`, {
      source: 'workflow',
    })
  },
  async listDatasetDocuments(datasetId: string) {
    const records = await listAllPages((page, pageSize) => apiClient.get<PageResult<KnowledgeDocumentResponse>>(
      `/knowledge/datasets/${encodeURIComponent(datasetId)}/documents`,
      { params: { page, pageSize }, source: 'workflow' },
    ))
    return records.map(mapDocument)
  },
  async createKnowledgeDocument(datasetId: string, input: DocumentCreateInput) {
    const document = await apiClient.post<KnowledgeDocumentResponse>(
      `/knowledge/datasets/${encodeURIComponent(datasetId)}/documents`,
      input,
      { source: 'workflow', timeout: KNOWLEDGE_DOCUMENT_REQUEST_TIMEOUT_MS },
    )
    return mapDocument(document)
  },
  async enqueueKnowledgeDocument(datasetId: string, input: DocumentCreateInput) {
    const document = await apiClient.post<KnowledgeDocumentResponse>(
      `/knowledge/datasets/${encodeURIComponent(datasetId)}/documents/import`,
      input,
      { source: 'workflow' },
    )
    return mapDocument(document)
  },
  async previewKnowledgeSource(fileId: string) {
    const response = await apiClient.get<KnowledgeSourcePreviewResponse>('/knowledge/documents/source-preview', {
      params: { fileId },
      source: 'workflow',
      timeout: 60_000,
    })
    return {
      fileName: stringOr(response.fileName, ''),
      text: stringOr(response.text, ''),
      detectedContentType: stringOr(response.detectedContentType, 'application/octet-stream'),
      chars: numberOr(response.chars),
      pageCount: numberOr(response.pageCount),
    }
  },
  async deleteKnowledgeDocument(documentId: string) {
    await apiClient.delete(`/knowledge/documents/${encodeURIComponent(documentId)}`, {
      source: 'workflow',
    })
  },
  async runKnowledgeRetrievalTest(datasetId: string, input: RetrievalTestInput) {
    const response = await apiClient.post<{ results?: KnowledgeChunkResponse[] }>(
      `/knowledge/datasets/${encodeURIComponent(datasetId)}/retrieval-test`,
      input,
      { source: 'workflow', timeout: KNOWLEDGE_RETRIEVAL_REQUEST_TIMEOUT_MS },
    )
    return (response.results ?? []).map(mapChunk)
  },
  async reindexKnowledgeDataset(datasetId: string) {
    const response = await apiClient.post<number>(
      `/knowledge/datasets/${encodeURIComponent(datasetId)}/vector-index/reindex`,
      undefined,
      { source: 'workflow', timeout: 10 * 60 * 1000 },
    )
    return numberOr(response)
  },
  async listMonitorMetrics(options: MonitorDataOptions = {}) {
    const includeProviderTelemetry = options.includeProviderTelemetry !== false
    const [runtimeResult, providerMetricsResult, providerLogsResult] = await Promise.allSettled([
      includeProviderTelemetry ? getRuntimeMetrics() : Promise.resolve(null),
      includeProviderTelemetry ? getProviderMetrics() : Promise.resolve(null),
      includeProviderTelemetry ? getProviderLogs(50) : Promise.resolve(null),
    ])
    const runtimeMetrics = runtimeResult.status === 'fulfilled' ? runtimeResult.value : null
    const providerMetrics = providerMetricsResult.status === 'fulfilled' ? providerMetricsResult.value : { metrics: {} }
    const providerLogs = providerLogsResult.status === 'fulfilled' ? providerLogsResult.value : { logs: [] }
    const providerTelemetryAvailable = includeProviderTelemetry
      && providerMetricsResult.status === 'fulfilled'
      && providerLogsResult.status === 'fulfilled'
    const metrics = providerMetrics?.metrics ?? {}
    const providerTotals = Object.values(metrics).reduce<{ calls: number; failures: number; latency: number }>(
      (acc, item) => {
        acc.calls += numberOr(item.calls)
        acc.failures += numberOr(item.failures)
        acc.latency = Math.max(acc.latency, numberOr(item.maxLatencyMillis))
        return acc
      },
      { calls: 0, failures: 0, latency: 0 },
    )
    const logs = providerLogs?.logs ?? []
    const failedLogCount = logs.filter(isFailedProviderLog).length
    const observedCalls = Math.max(providerTotals.calls, logs.length)
    const observedFailures = Math.max(providerTotals.failures, failedLogCount)
    const observedCosts = logs
      .map((log) => logMetadataNumber(log, 'estimatedCostUsd'))
      .filter((value): value is number => value !== null)
    const observedCost = observedCosts.length > 0
      ? formatObservedUsd(observedCosts.reduce((total, value) => total + value, 0))
      : '--'

    const errorRate = observedCalls > 0
      ? `${Math.round((observedFailures / observedCalls) * 100)}%`
      : '0%'

    return [
      metric('provider-calls', 'AI provider calls', providerTelemetryAvailable ? observedCalls : '--', '', providerTelemetryAvailable ? 'online' : 'degraded'),
      metric('provider-latency', 'Max provider latency', providerTelemetryAvailable ? `${providerTotals.latency}ms` : '--', '', providerTelemetryAvailable && providerTotals.latency <= 3000 ? 'online' : 'degraded'),
      metric('provider-cost', 'Observed estimated cost', providerTelemetryAvailable ? observedCost : '--', '', providerTelemetryAvailable && observedCosts.length > 0 ? 'online' : 'degraded'),
      metric('provider-error-rate', 'Provider error rate', providerTelemetryAvailable ? errorRate : '--', '', providerTelemetryAvailable && observedFailures === 0 ? 'online' : 'degraded'),
      metric('runtime-workflows', 'Runtime workflows', optionalNumber(runtimeMetrics?.currentWorkflowCount) ?? '--', '', runtimeMetrics ? 'online' : 'degraded'),
    ]
  },
  async listConversationLogs(options: MonitorDataOptions = {}) {
    if (options.includeProviderTelemetry === false) {
      return []
    }
    const response = await getProviderLogs(50)
    return (response.logs ?? []).map((log, index): ConversationLog => {
      const estimatedCostUsd = logMetadataNumber(log, 'estimatedCostUsd')
      const status = isRecoveredProviderFailover(log)
        ? 'warning'
        : log.level === 'error' ? 'failed' : log.level === 'warn' ? 'warning' : 'success'
      return {
        id: stringOr(log.id, `ai-log-${index + 1}`),
        time: stringOr(log.time, stringOr(log.occurredAt, '-')),
        app: stringOr(log.provider, 'AI Provider'),
        user: 'system-service',
        channel: 'api',
        intent: stringOr(log.message, stringOr(log.eventType, 'provider event')),
        status,
        tokens: logMetadataNumber(log, 'totalTokens'),
        cost: estimatedCostUsd === null ? '--' : formatObservedUsd(estimatedCostUsd),
        feedback: 'none',
        reviewRequired: status === 'failed',
        reviewReason: stringOr(log.errorMessage, ''),
        latencyMs: numberOr(log.latencyMillis),
      }
    })
  },
}
