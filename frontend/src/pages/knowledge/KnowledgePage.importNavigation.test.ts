// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'

import { i18n } from '@/i18n'
import type { KnowledgeDataset, KnowledgeDocument } from '@/types/dify'
import KnowledgePage from './KnowledgePage.vue'

const api = vi.hoisted(() => ({
  catalogs: vi.fn(), documents: vi.fn(), enqueue: vi.fn(), retrieval: vi.fn(),
}))
vi.mock('@/services/api/difyApi', () => ({
  difyApi: {
    listKnowledgeDatasets: api.catalogs,
    listDatasetDocuments: api.documents,
    enqueueKnowledgeDocument: api.enqueue,
    runKnowledgeRetrievalTest: api.retrieval,
    listMonitorMetrics: async () => [],
    listConversationLogs: async () => [],
  },
}))
// Pre-existing file metadata only: no upload, byte reads, or external API.
vi.mock('@/stores/fileStore', () => ({
  useFileStore: () => ({
    files: [{ id: 'fixture-text', name: 'synthetic.txt', type: 'document', status: 'ready', mime: 'text/plain', source: 'input' }],
    uploading: false, loadFiles: async () => {},
  }),
}))

const datasets: KnowledgeDataset[] = ['a', 'b'].map((id) => ({
  id, name: `Dataset ${id.toUpperCase()}`, description: '', status: 'ready',
  documentCount: 1, chunkCount: 2, tags: [], processingDocumentCount: 0,
  failedChunkCount: 0, hitRate: 0, embeddingModel: 'keyword sparse index',
  retrievalMode: 'inverted index', owner: 'synthetic', updatedAt: '',
}))
function makeDocument(id: string, name = `Example document ${id}`): KnowledgeDocument {
  return { id: `doc-${id}`, datasetId: id, name, status: 'ready', mode: 'general',
    chars: 20, chunkCount: 2, recallCount: 0, uploadedAt: '', sourceType: 'input' }
}
function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
let page: VueWrapper
let router: ReturnType<typeof createRouter>
const cards = '[data-action="open-dataset"]'
const retry = '[data-action="retry-knowledge"]'
const retrieval = '[data-action="retrieval-test"]'

async function render() {
  router = createRouter({
    history: createMemoryHistory(), routes: [
      { path: '/knowledge', component: KnowledgePage },
      { path: '/elsewhere', component: { render: () => null } },
    ],
  })
  await router.push('/knowledge')
  page = mount(RouterView, { global: { plugins: [createPinia(), router, i18n] } })
  await flushPromises()
}
function button(key: string) {
  return page.findAll('button').find((item) => item.text() === i18n.global.t(key))!
}
async function open(id: 'a' | 'b') {
  await page.findAll(cards).find((card) => card.text().includes(`Dataset ${id.toUpperCase()}`))!.trigger('click')
  await flushPromises()
}
async function back() {
  await button('knowledge.flow.backToKnowledge').trigger('click')
  await flushPromises()
}
async function startImport(id: 'a' | 'b' = 'a', call = 1) {
  const action = button('knowledge.importSelected')
  expect(action.attributes('disabled')).toBeUndefined()
  await action.trigger('click')
  await flushPromises()
  expect(api.enqueue).toHaveBeenCalledTimes(call)
  expect(api.enqueue.mock.calls[call - 1]?.[0]).toBe(id)
}
function expectDetails(id: 'a' | 'b') {
  expect(page.get('aside p').text()).toBe(`Dataset ${id.toUpperCase()}`)
  expect(page.find(retrieval).exists()).toBe(true)
}

beforeEach(() => {
  vi.resetAllMocks()
  i18n.global.locale.value = 'zh-CN'
  api.catalogs.mockResolvedValue(datasets)
  api.documents.mockImplementation(async (id: string) => [makeDocument(id)])
  api.enqueue.mockResolvedValue(makeDocument('a', 'synthetic.txt'))
  api.retrieval.mockResolvedValue([])
})
afterEach(() => { page?.unmount() })

it('leaves the newer dataset usable when the old import fails after navigation', async () => {
  const old = pending<KnowledgeDocument>()
  api.enqueue.mockReturnValueOnce(old.promise)
  await render(); await open('a'); await startImport(); await back(); await open('b')
  expectDetails('b')
  old.reject(new Error('Dataset A temporary import failure'))
  await flushPromises()
  expect(page.find(retry).exists()).toBe(false)
  expectDetails('b')
  expect(api.enqueue.mock.calls.map(([id]) => id)).toEqual(['a'])
})

it.each(['catalog', 'wizard'] as const)('does not leave the current %s after the old import resolves', async (destination) => {
  const old = pending<KnowledgeDocument>()
  api.enqueue.mockReturnValueOnce(old.promise)
  await render(); await open('a'); await startImport(); await back()
  if (destination === 'wizard') await page.get('[data-action="create-knowledge"]').trigger('click')
  old.resolve(makeDocument('a', 'synthetic.txt'))
  await flushPromises()
  expect(page.find(retrieval).exists()).toBe(false)
  if (destination === 'catalog') expect(page.findAll(cards)).toHaveLength(2)
  else expect(page.find('[data-action="next-source"]').exists()).toBe(true)
})

it('does not preempt the newer document read or retrieve against its dataset after refreshing the old import', async () => {
  const catalog = pending<KnowledgeDataset[]>()
  const documentsB = pending<KnowledgeDocument[]>()
  api.catalogs.mockResolvedValueOnce(datasets).mockReturnValueOnce(catalog.promise)
  api.documents.mockImplementation(async (id: string) => id === 'b' ? documentsB.promise : [makeDocument(id)])
  await render(); await open('a'); await startImport()
  expect(api.catalogs).toHaveBeenCalledTimes(2)
  await back(); await open('b')
  expect(api.documents.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
  catalog.resolve(datasets)
  await flushPromises()
  documentsB.resolve([makeDocument('b')])
  await flushPromises()
  expectDetails('b')
  expect(page.text()).toContain('Example document b')
  expect(api.documents.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
  expect(api.retrieval).not.toHaveBeenCalled()
})

it('still retries an active failed import in the same dataset with its original idempotency key', async () => {
  api.enqueue.mockRejectedValueOnce(new Error('Dataset A temporary import failure'))
  await render(); await open('a'); await startImport()
  expect(page.get('[role="alert"]').text()).toContain('Dataset A temporary import failure')
  await page.get(retry).trigger('click')
  await flushPromises()
  expectDetails('a')
  expect(api.enqueue.mock.calls.map(([id]) => id)).toEqual(['a', 'a'])
  expect(api.enqueue.mock.calls[1]?.[1].idempotencyKey).toBe(api.enqueue.mock.calls[0]?.[1].idempotencyKey)
  expect(api.retrieval.mock.calls.map(([id]) => id)).toEqual(['a'])
})

it('does not start polling a late running receipt after opening another dataset', async () => {
  const enqueueA = pending<KnowledgeDocument>()
  const documentsB = pending<KnowledgeDocument[]>()
  api.enqueue.mockReturnValueOnce(enqueueA.promise)
  api.documents.mockImplementation(async (id: string) => id === 'b' ? documentsB.promise : [makeDocument(id)])
  await render(); await open('a'); await startImport(); await back(); await open('b')
  enqueueA.resolve({ ...makeDocument('a', 'synthetic.txt'), status: 'running' })
  await flushPromises()
  documentsB.resolve([makeDocument('b')])
  await flushPromises()
  expectDetails('b')
  expect(page.text()).toContain('Example document b')
  expect(api.documents.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
  expect(api.retrieval).not.toHaveBeenCalled()
})

it('preserves the new import retry key if an older enqueue fails after leaving and re-entering', async () => {
  const enqueueA = pending<KnowledgeDocument>()
  const enqueueB = pending<KnowledgeDocument>()
  api.enqueue.mockReturnValueOnce(enqueueA.promise).mockReturnValueOnce(enqueueB.promise)
  api.enqueue.mockResolvedValue(makeDocument('b', 'synthetic.txt'))
  await render(); await open('a'); await startImport()
  await router.push('/elsewhere')
  await flushPromises()
  await router.push('/knowledge')
  await flushPromises()
  await open('b'); await startImport('b', 2)
  enqueueA.reject(new Error('Old dataset A import failure'))
  await flushPromises()
  enqueueB.reject(new Error('Dataset B temporary import failure'))
  await flushPromises()
  expect(page.get('[role="alert"]').text()).toContain('Dataset B temporary import failure')
  await page.get(retry).trigger('click')
  await flushPromises()
  expectDetails('b')
  expect(api.enqueue.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'b'])
  expect(api.enqueue.mock.calls[2]?.[1].idempotencyKey).toBe(api.enqueue.mock.calls[1]?.[1].idempotencyKey)
})
