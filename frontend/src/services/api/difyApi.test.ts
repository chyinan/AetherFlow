import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  getProviderLogs: vi.fn(),
  getProviderMetrics: vi.fn(),
  getRuntimeMetrics: vi.fn(),
}))

vi.mock('@/api/client/apiClient', () => ({
  apiClient: { get: mocks.apiGet, post: mocks.apiPost },
}))

vi.mock('@/api/modules/ai', () => ({
  getProviderLogs: mocks.getProviderLogs,
  getProviderMetrics: mocks.getProviderMetrics,
}))
vi.mock('@/api/modules/runtime', () => ({ getRuntimeMetrics: mocks.getRuntimeMetrics }))

import { difyApi } from './difyApi'

describe('monitoring API mappings', () => {
  beforeEach(() => {
    mocks.apiGet.mockReset()
    mocks.apiPost.mockReset()
    mocks.getProviderMetrics.mockResolvedValue({ metrics: {} })
    mocks.getRuntimeMetrics.mockResolvedValue({ currentWorkflowCount: 0 })
    mocks.getProviderLogs.mockResolvedValue({ logs: [] })
  })

  it('loads all dataset chunks through the batch endpoint', async () => {
    mocks.apiGet.mockResolvedValue({
      records: [{
        id: 'chunk-1',
        datasetId: '42',
        documentId: '7',
        source: 'guide.md',
        preview: 'pricing',
        status: 'ready',
      }],
      total: 1,
    })

    const chunks = await difyApi.listDatasetChunks('42')

    expect(chunks).toHaveLength(1)
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(mocks.apiGet).toHaveBeenCalledWith('/knowledge/datasets/42/chunks', {
      params: { page: 1, pageSize: 100 },
      source: 'workflow',
    })
  })

  it('forwards idempotency keys for dataset and document creation', async () => {
    mocks.apiPost
      .mockResolvedValueOnce({ id: 'dataset-1', name: 'Knowledge' })
      .mockResolvedValueOnce({ id: 'document-1', datasetId: 'dataset-1', name: 'guide.md' })

    await difyApi.createKnowledgeDataset({ name: 'Knowledge', idempotencyKey: 'dataset-op-1' })
    await difyApi.createKnowledgeDocument('dataset-1', {
      sourceName: 'guide.md',
      content: 'guide',
      idempotencyKey: 'document-op-1',
    })

    expect(mocks.apiPost).toHaveBeenNthCalledWith(1, '/knowledge/datasets', {
      name: 'Knowledge',
      idempotencyKey: 'dataset-op-1',
    }, { source: 'workflow' })
    expect(mocks.apiPost).toHaveBeenNthCalledWith(2, '/knowledge/datasets/dataset-1/documents', {
      sourceName: 'guide.md',
      content: 'guide',
      idempotencyKey: 'document-op-1',
    }, { source: 'workflow', timeout: 10 * 60 * 1000 })
  })

  it('loads a backend-extracted source preview for binary documents', async () => {
    mocks.apiGet.mockResolvedValue({ text: 'docx body', detectedContentType: 'application/docx', chars: 9 })

    const preview = await difyApi.previewKnowledgeSource('91')

    expect(preview.text).toBe('docx body')
    expect(mocks.apiGet).toHaveBeenCalledWith('/knowledge/documents/source-preview', {
      params: { fileId: '91' },
      source: 'workflow',
      timeout: 60_000,
    })
  })

  it('marks cost as unavailable instead of fabricating zero cost', async () => {
    const metrics = await difyApi.listMonitorMetrics()
    expect(metrics.find((metric) => metric.id === 'provider-cost')).toMatchObject({ value: '--', tone: 'degraded' })
  })

  it('marks absent token and cost telemetry as unavailable', async () => {
    mocks.getProviderLogs.mockResolvedValue({ logs: [{ id: '1', provider: 'ollama', message: 'ok', latencyMillis: 8 }] })
    const [log] = await difyApi.listConversationLogs()
    expect(log).toMatchObject({ user: 'system-service', tokens: null, cost: '--' })
  })

  it('does not call administrator-only provider telemetry for an operator', async () => {
    mocks.getProviderMetrics.mockClear()
    mocks.getProviderLogs.mockClear()
    mocks.getRuntimeMetrics.mockClear()
    const metrics = await difyApi.listMonitorMetrics({ includeProviderTelemetry: false })

    expect(mocks.getRuntimeMetrics).not.toHaveBeenCalled()
    expect(mocks.getProviderMetrics).not.toHaveBeenCalled()
    expect(mocks.getProviderLogs).not.toHaveBeenCalled()
    expect(metrics.find((metric) => metric.id === 'provider-calls')).toMatchObject({ value: '--', tone: 'degraded' })
  })

  it('shows only cost and tokens backed by inference metadata', async () => {
    mocks.getProviderLogs.mockResolvedValue({
      logs: [{
        id: '1',
        provider: 'openai',
        message: 'ok',
        latencyMillis: 8,
        metadata: { totalTokens: 150, estimatedCostUsd: '0.00042' },
      }],
    })

    const metrics = await difyApi.listMonitorMetrics()
    const [log] = await difyApi.listConversationLogs()

    expect(metrics.find((metric) => metric.id === 'provider-cost')).toMatchObject({ value: '$0.00042', tone: 'online' })
    expect(log).toMatchObject({ tokens: 150, cost: '$0.00042' })
  })

  it.each(['RETRY', 'SKIP', 'CIRCUIT_SKIP', 'DEGRADED'])('keeps %s warnings out of successful conversation logs', async (eventType) => {
    mocks.getProviderLogs.mockResolvedValue({
      logs: [{ id: 'warn-1', provider: 'ollama', eventType, level: 'warn', message: 'provider warning' }],
    })

    const [log] = await difyApi.listConversationLogs()

    expect(log).toMatchObject({ status: 'warning', reviewRequired: false })
  })

  it('counts only the completed request as successful after a retry', async () => {
    mocks.getProviderLogs.mockResolvedValue({
      logs: [
        { id: 'retry-1', provider: 'ollama', eventType: 'RETRY', level: 'warn', message: 'retrying provider' },
        { id: 'success-1', provider: 'ollama', eventType: 'SUCCESS', level: 'info', message: 'request completed' },
      ],
    })

    const logs = await difyApi.listConversationLogs()

    expect(logs.map((log) => log.status)).toEqual(['warning', 'success'])
    expect(logs.filter((log) => log.status === 'success')).toHaveLength(1)
    expect(logs.every((log) => !log.reviewRequired)).toBe(true)
  })

  it('keeps recovered failover as a warning and retains review for actual errors', async () => {
    mocks.getProviderLogs.mockResolvedValue({
      logs: [
        { id: 'recovered-1', provider: 'backup', eventType: 'FAILOVER', level: 'error', message: 'fallback completed' },
        { id: 'failed-1', provider: 'ollama', eventType: 'ERROR', level: 'error', errorMessage: 'request failed' },
        { id: 'retry-error', provider: 'ollama', eventType: 'RETRY', level: 'error', errorMessage: 'retry failed' },
        { id: 'failover-error', provider: 'backup', eventType: 'FAILOVER', level: 'error', errorMessage: 'fallback failed' },
      ],
    })

    const logs = await difyApi.listConversationLogs()

    expect(logs[0]).toMatchObject({ status: 'warning', reviewRequired: false })
    expect(logs[1]).toMatchObject({ status: 'failed', reviewRequired: true, reviewReason: 'request failed' })
    expect(logs[2]).toMatchObject({ status: 'failed', reviewRequired: true, reviewReason: 'retry failed' })
    expect(logs[3]).toMatchObject({ status: 'failed', reviewRequired: true, reviewReason: 'fallback failed' })
  })
})
