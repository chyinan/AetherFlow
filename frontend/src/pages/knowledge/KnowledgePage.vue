<script setup lang="ts">
// pattern: Mixed (needs refactoring)
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Database,
  FileText,
  Layers3,
  Loader2,
  Plus,
  Search,
  Sparkles,
  TriangleAlert,
  Trash2,
  Upload,
  Workflow,
  Zap,
} from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

import StatusBadge from '@/components/ui/StatusBadge.vue'
import { toApiError } from '@/api/client/apiError'
import { knowledgeContentFromFile, useDifyStore } from '@/stores/difyStore'
import { useFileStore } from '@/stores/fileStore'
import type { SurfaceStatus } from '@/types/dify'
import { splitTextForPreview } from '@/utils/textChunkPreview'
import { isSupportedKnowledgeFile, SUPPORTED_KNOWLEDGE_FILE_EXTENSIONS } from '@/utils/knowledgeFileSupport'

type ViewMode = 'datasets' | 'create' | 'documents'
type CreateStep = 1 | 2 | 3
type SourceType = 'file'
type SegmentMode = 'general' | 'parentChild'
type IndexMode = 'quality' | 'economy'

interface DatasetDocumentRow {
  id: string
  name: string
  mode: string
  chars: string
  recalls: number
  uploadedAt: string
  status: 'success' | 'running' | 'warning'
  chunkCount: number
}

const difyStore = useDifyStore()
const fileStore = useFileStore()
const { t } = useI18n()

const viewMode = ref<ViewMode>('datasets')
const createStep = ref<CreateStep>(1)
const sourceType = ref<SourceType>('file')
const segmentMode = ref<SegmentMode>('general')
const indexMode = ref<IndexMode>('economy')
const selectedFileId = ref('')
const searchText = ref('')
const documentSearchText = ref('')
const retrievalQuery = ref('workflow retrieval configuration')
const wizardDatasetName = ref('')
const previewLoaded = ref(false)
const previewLoading = ref(false)
const previewError = ref('')
const previewChunks = ref<Array<{ title: string; text: string }>>([])
const previewChunkCount = ref(0)
const processingProgress = ref(0)
const processingActive = ref(false)
const processingError = ref('')
const pageLoading = ref(true)
const pageError = ref('')
const fileListError = ref('')
const fileListRetrying = ref(false)
type PageRetry = { run: () => Promise<void> }
const lastRetry = shallowRef<PageRetry | null>(null)
const activeRetry = shallowRef<PageRetry | null>(null)
// A pending retry belongs only to the error from which it started.
const retrying = computed(() => Boolean(lastRetry.value && activeRetry.value === lastRetry.value))
const retrievalLoading = ref(false)
const retrievalError = ref('')
let retrievalRequestId = 0
let datasetOpenRequestId = 0
let datasetDetailTargetId = ''
const importing = ref(false)
const saving = ref(false)
const createdDatasetId = ref('')
const chunkDelimiter = ref('\\n\\n')
const maxChunkLength = ref(1024)
const overlapLength = ref(50)
const cleanSpaces = ref(true)
const cleanUrls = ref(false)
const topK = ref(3)
const uploadInput = ref<HTMLInputElement | null>(null)
const failedSourceUpload = shallowRef<{ file: File; message: string } | null>(null)
let sourceUploadRequestId = 0
const deletingDatasetIds = ref<string[]>([])
const deletingDocumentId = ref('')
const MAX_TOP_K = 50
const knowledgeFileAccept = [
  ...SUPPORTED_KNOWLEDGE_FILE_EXTENSIONS.map((extension) => `.${extension}`),
  'text/*',
].join(',')

const selectedDataset = computed(() => difyStore.selectedDataset)
const selectedDatasetDocuments = computed(() => difyStore.selectedDatasetDocuments)
const importableFiles = computed(() => fileStore.files.filter((file) =>
  file.status === 'ready' && isSupportedKnowledgeFile(file),
))
const selectedFile = computed(() => importableFiles.value.find((file) => file.id === selectedFileId.value))
const selectedFileName = computed(() => {
  return selectedFile.value?.name ?? t('knowledge.flow.sampleFileName')
})
const finalDatasetName = computed(() => wizardDatasetName.value.trim() || selectedFileName.value.replace(/\.[^.]+$/, ''))
const createdDataset = computed(() => difyStore.datasets.find((dataset) => dataset.id === createdDatasetId.value))

function errorMessage(error: unknown) {
  const normalized = toApiError(error, 'workflow')
  const status = normalized.status ? `HTTP ${normalized.status} · ` : ''
  return `${status}${normalized.message || t('common.error')}`
}

function setPageError(error: unknown, retry: () => Promise<void>) {
  pageError.value = errorMessage(error)
  lastRetry.value = { run: retry }
}

async function retryLastAction() {
  const retry = lastRetry.value
  if (!retry || activeRetry.value === retry) {
    return
  }

  activeRetry.value = retry
  try {
    await retry.run()
  } finally {
    if (activeRetry.value === retry) activeRetry.value = null
  }
}

function selectAvailableFile() {
  if (!importableFiles.value.some((file) => file.id === selectedFileId.value)) {
    selectedFileId.value = importableFiles.value[0]?.id ?? ''
  }
}

async function retryFileList() {
  if (fileListRetrying.value) {
    return
  }

  fileListRetrying.value = true
  try {
    await fileStore.loadFiles()
    fileListError.value = ''
    selectAvailableFile()
  } catch (error) {
    fileListError.value = errorMessage(error)
  } finally {
    fileListRetrying.value = false
  }
}

const createSteps = computed(() => [
  { id: 1, label: t('knowledge.flow.selectDataSource') },
  { id: 2, label: t('knowledge.flow.segmentAndClean') },
  { id: 3, label: t('knowledge.flow.processAndFinish') },
])

const sourceOptions = computed(() => [
  {
    id: 'file' as const,
    icon: FileText,
    title: t('knowledge.flow.importExistingText'),
    description: t('knowledge.flow.importExistingTextHint'),
  },
])

const indexCards = computed(() => [
  {
    id: 'quality' as const,
    icon: Sparkles,
    title: t('knowledge.flow.highQuality'),
    badge: t('knowledge.flow.recommended'),
    description: t('knowledge.flow.highQualityHint'),
  },
  {
    id: 'economy' as const,
    icon: Zap,
    title: t('knowledge.flow.economy'),
    badge: '',
    description: t('knowledge.flow.economyHint'),
  },
])

const filteredDatasets = computed(() => {
  const text = searchText.value.trim().toLowerCase()
  if (!text) {
    return difyStore.datasets
  }
  return difyStore.datasets.filter((dataset) =>
    `${dataset.name} ${dataset.description} ${dataset.tags.join(' ')}`.toLowerCase().includes(text),
  )
})

const datasetDocuments = computed<DatasetDocumentRow[]>(() => {
  const text = documentSearchText.value.trim().toLowerCase()
  return selectedDatasetDocuments.value
    .filter((document) => !text || `${document.name} ${document.mode} ${document.sourceType}`.toLowerCase().includes(text))
    .map((document) => ({
      id: document.id,
      name: document.name,
      mode: document.mode,
      chars: document.chars >= 1000 ? `${(document.chars / 1000).toFixed(1)}k` : String(document.chars),
      recalls: document.recallCount,
      uploadedAt: document.uploadedAt,
      status: statusTone(document.status),
      chunkCount: document.chunkCount,
    }))
})

function statusTone(status?: SurfaceStatus): 'success' | 'running' | 'warning' {
  if (status === 'running') return 'running'
  if (status === 'warning' || status === 'disabled') return 'warning'
  return 'success'
}

function openCreateFlow(preferredSource: SourceType = 'file', targetDatasetId = '') {
  datasetOpenRequestId += 1
  datasetDetailTargetId = ''
  pageError.value = ''
  lastRetry.value = null
  clearSourceUpload()
  difyStore.pendingWizardDatasetId = targetDatasetId
  difyStore.pendingWizardPersistenceComplete = false
  difyStore.pendingWizardDataset = targetDatasetId ? selectedDataset.value ?? null : null
  difyStore.pendingWizardIdempotencyKey = ''
  difyStore.pendingWizardDocumentIdempotencyKey = ''
  viewMode.value = 'create'
  createStep.value = 1
  sourceType.value = preferredSource
  previewLoaded.value = false
  previewChunks.value = []
  previewChunkCount.value = 0
  previewError.value = ''
  processingProgress.value = 0
  createdDatasetId.value = ''
  selectedFileId.value = selectedFileId.value || importableFiles.value[0]?.id || ''
  wizardDatasetName.value = selectedFileName.value.replace(/\.[^.]+$/, '')
}

function resetRetrievalState() {
  // 离开或重新打开详情后，旧请求不再拥有当前页面的等待和错误状态。
  retrievalRequestId += 1
  retrievalLoading.value = false
  retrievalError.value = ''
}

function backToList() {
  datasetOpenRequestId += 1
  datasetDetailTargetId = ''
  pageError.value = ''
  lastRetry.value = null
  resetRetrievalState()
  clearSourceUpload()
  viewMode.value = 'datasets'
  createStep.value = 1
}

async function openDataset(datasetId: string) {
  const requestId = ++datasetOpenRequestId
  datasetDetailTargetId = datasetId
  resetRetrievalState()
  pageError.value = ''
  lastRetry.value = null
  try {
    await difyStore.selectDataset(datasetId)
    // Store 可以正常结束已被替代的读取，不代表这次打开仍属于当前页面意图。
    if (requestId === datasetOpenRequestId) viewMode.value = 'documents'
  } catch (error) {
    if (requestId === datasetOpenRequestId) setPageError(error, () => openDataset(datasetId))
  }
}

function continueFromSource() {
  if (!selectedFile.value) {
    return
  }
  clearSourceUpload()
  wizardDatasetName.value = finalDatasetName.value
  createStep.value = 2
}

function resetSegmentation() {
  segmentMode.value = 'general'
  indexMode.value = 'economy'
  chunkDelimiter.value = '\\n\\n'
  maxChunkLength.value = 1024
  overlapLength.value = 50
  cleanSpaces.value = true
  cleanUrls.value = false
  topK.value = 3
  previewLoaded.value = false
}

async function previewSegments() {
  if (!selectedFile.value) {
    previewError.value = t('knowledge.fileContentUnavailable')
    return
  }
  previewLoading.value = true
  previewError.value = ''
  try {
    const content = await knowledgeContentFromFile(selectedFile.value)
    const chunks = splitTextForPreview(content, maxChunkLength.value, overlapLength.value, {
      delimiter: chunkDelimiter.value,
      cleanSpaces: cleanSpaces.value,
      cleanUrls: cleanUrls.value,
    })
    previewChunkCount.value = chunks.length
    previewChunks.value = chunks
      .slice(0, 20)
      .map((text, index) => ({
        title: t('knowledge.flow.previewChunkTitle', { index: index + 1 }),
        text,
      }))
    previewLoaded.value = true
  } catch (error) {
    previewLoaded.value = false
    previewChunks.value = []
    previewChunkCount.value = 0
    previewError.value = errorMessage(error)
  } finally {
    previewLoading.value = false
  }
}

async function saveAndProcess() {
  if (saving.value) {
    return
  }
  if (!selectedFile.value) {
    processingError.value = t('knowledge.fileContentUnavailable')
    return
  }
  createStep.value = 3
  processingProgress.value = 0
  processingActive.value = true
  saving.value = true
  processingError.value = ''
  try {
    const dataset = await difyStore.createDatasetFromWizard({
      name: finalDatasetName.value,
      sourceName: selectedFileName.value,
      file: selectedFile.value,
      preview: selectedFile.value?.result,
      segmentMode: segmentMode.value,
      indexingMode: indexMode.value === 'economy' ? t('knowledge.flow.economy') : t('knowledge.flow.highQuality'),
      retrievalMode: t('knowledge.flow.invertedIndex'),
      embeddingModel: indexMode.value === 'quality' ? 'nomic-embed-text' : 'keyword sparse index',
      chunkSize: maxChunkLength.value,
      overlap: overlapLength.value,
      delimiter: chunkDelimiter.value,
      cleanSpaces: cleanSpaces.value,
      cleanUrls: cleanUrls.value,
      datasetId: difyStore.pendingWizardDatasetId || undefined,
    })
    createdDatasetId.value = dataset.id
    processingProgress.value = 100
  } catch (error) {
    processingError.value = errorMessage(error)
  } finally {
    processingActive.value = false
    saving.value = false
  }
}

async function runRetrievalTest() {
  const query = retrievalQuery.value.trim()
  if (!query) {
    difyStore.retrievalResults = []
    retrievalError.value = t('knowledge.queryRequired')
    return
  }
  const requestId = ++retrievalRequestId
  retrievalLoading.value = true
  retrievalError.value = ''
  pageError.value = ''
  lastRetry.value = null
  try {
    retrievalQuery.value = query
    const normalizedTopK = Math.min(MAX_TOP_K, Math.max(1, Math.floor(Number(topK.value) || 3)))
    topK.value = normalizedTopK
    await difyStore.runRetrievalTest(query, normalizedTopK)
  } catch (error) {
    if (requestId === retrievalRequestId) {
      retrievalError.value = errorMessage(error)
    }
  } finally {
    if (requestId === retrievalRequestId) {
      retrievalLoading.value = false
    }
  }
}

async function goToCreatedDocuments() {
  if (createdDatasetId.value) {
    await openDataset(createdDatasetId.value)
  }
}

async function createEmptyDataset() {
  pageError.value = ''
  lastRetry.value = null
  try {
    const dataset = await difyStore.createDatasetFromWizard({
      name: t('knowledge.flow.emptyKnowledgeName'),
      empty: true,
    })
    await openDataset(dataset.id)
  } catch (error) {
    setPageError(error, createEmptyDataset)
  }
}

function clearSourceUpload() {
  sourceUploadRequestId += 1
  failedSourceUpload.value = null
}

async function uploadKnowledgeSource(file: File) {
  if (fileStore.uploading || viewMode.value !== 'create' || createStep.value !== 1) {
    return
  }
  const requestId = ++sourceUploadRequestId
  failedSourceUpload.value = null
  // 已发出的上传仍会更新共享文件列表，但过期回执不能覆盖向导的新选择或提示。
  const isCurrent = () => requestId === sourceUploadRequestId && viewMode.value === 'create' && createStep.value === 1
  try {
    const uploaded = await fileStore.upload(file)
    if (!isCurrent()) return
    selectedFileId.value = uploaded.id
    wizardDatasetName.value = file.name.replace(/\.[^.]+$/, '')
  } catch (error) {
    if (isCurrent()) failedSourceUpload.value = { file, message: errorMessage(error) }
  }
}

function retrySourceUpload() {
  const file = failedSourceUpload.value?.file
  if (file) void uploadKnowledgeSource(file)
}

async function handleSourceUpload(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    input.value = ''
    await uploadKnowledgeSource(file)
  }
}

async function importSelectedFileToDataset() {
  const datasetId = selectedDataset.value?.id
  if (!selectedFile.value || !datasetId || importing.value || viewMode.value !== 'documents') {
    return
  }
  pageError.value = ''
  lastRetry.value = null
  importing.value = true
  const intent = datasetOpenRequestId
  const ownsPage = () => intent === datasetOpenRequestId
    && viewMode.value === 'documents' && selectedDataset.value?.id === datasetId
  try {
    await difyStore.importFileToSelectedDataset(selectedFile.value, {
      chunkSize: maxChunkLength.value,
      overlap: overlapLength.value,
      mode: segmentMode.value,
      delimiter: chunkDelimiter.value,
      cleanSpaces: cleanSpaces.value,
      cleanUrls: cleanUrls.value,
    })
  } catch (error) {
    if (ownsPage()) setPageError(error, importSelectedFileToDataset)
  } finally {
    importing.value = false
  }
}

async function deleteSelectedDataset() {
  await deleteDatasetById(selectedDataset.value?.id)
}

async function deleteDatasetById(datasetId?: string) {
  const dataset = difyStore.datasets.find((item) => item.id === datasetId)
  if (!dataset || deletingDatasetIds.value.includes(dataset.id)) {
    return
  }
  const confirmed = window.confirm(t('knowledge.confirmDeleteDataset', { name: dataset.name }))
  if (!confirmed) {
    return
  }

  const intent = datasetOpenRequestId
  const ownsPage = () => intent === datasetOpenRequestId && viewMode.value === 'documents'
  pageError.value = ''
  lastRetry.value = null
  deletingDatasetIds.value.push(dataset.id)
  try {
    await difyStore.deleteDataset(dataset.id)
    // 已提交删除仍更新对应库；旧回执不接管后来打开的详情或向导。
    // 重新打开同一库也不能在它删除后显示 store 回退选中的其他库。
    if (datasetDetailTargetId === dataset.id) backToList()
  } catch (error) {
    if (ownsPage()) setPageError(error, () => deleteDatasetById(dataset.id))
  } finally {
    deletingDatasetIds.value = deletingDatasetIds.value.filter((id) => id !== dataset.id)
  }
}

async function deleteDocument(document: DatasetDocumentRow) {
  if (deletingDocumentId.value || !window.confirm(t('knowledge.confirmDeleteDocument', { name: document.name }))) {
    return
  }
  const intent = datasetOpenRequestId
  pageError.value = ''
  lastRetry.value = null
  deletingDocumentId.value = document.id
  try {
    await difyStore.deleteDocument(document.id)
  } catch (error) {
    if (intent === datasetOpenRequestId && viewMode.value === 'documents') {
      setPageError(error, () => deleteDocument(document))
    }
  } finally {
    if (deletingDocumentId.value === document.id) deletingDocumentId.value = ''
  }
}

async function loadPage() {
  pageLoading.value = true
  pageError.value = ''
  lastRetry.value = null
  try {
    const [knowledgeResult, fileListResult] = await Promise.allSettled([
      difyStore.loadSurface({ includeProviderTelemetry: false, includeSelectedDatasetContent: false }),
      fileStore.loadFiles(),
    ])
    if (knowledgeResult.status === 'rejected') {
      throw knowledgeResult.reason
    }
    fileListError.value = fileListResult.status === 'rejected'
      ? errorMessage(fileListResult.reason)
      : ''
    selectAvailableFile()
  } catch (error) {
    setPageError(error, loadPage)
  } finally {
    pageLoading.value = false
  }
}

onMounted(loadPage)
onBeforeUnmount(() => {
  datasetOpenRequestId += 1
  datasetDetailTargetId = ''
  clearSourceUpload()
  difyStore.cancelIngestionRequests?.()
})

</script>

<template>
  <section class="grid h-full grid-rows-[56px_minmax(0,1fr)] overflow-hidden bg-white">
    <header class="flex min-w-0 items-center justify-between border-b border-app-border bg-white px-5">
      <div class="flex min-w-0 items-center gap-3">
        <BookOpen class="h-4 w-4 shrink-0 text-primary" />
        <div class="min-w-0">
          <p class="truncate text-sm font-semibold text-text-primary">{{ t('knowledge.title') }}</p>
          <p class="truncate text-xs text-text-muted">{{ t('knowledge.subtitle') }}</p>
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <button data-action="create-knowledge" class="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node" @click="openCreateFlow()">
          <Plus class="h-4 w-4" />
          {{ t('knowledge.flow.createKnowledge') }}
        </button>
      </div>
    </header>

    <main class="min-h-0 overflow-hidden bg-white px-4 sm:px-5 lg:px-6">
      <div v-if="pageLoading" class="flex h-full items-center justify-center p-8">
        <div class="flex items-center gap-2 text-sm text-text-muted">
          <Loader2 class="h-4 w-4 animate-spin text-primary" />
          {{ t('common.loading') }}
        </div>
      </div>

      <div v-else-if="pageError" class="flex h-full items-center justify-center p-8">
        <div class="w-full max-w-lg rounded-lg border border-status-error/30 bg-red-50 p-5 text-center">
          <p role="alert" class="text-sm font-medium text-status-error">{{ pageError }}</p>
          <button
            data-action="retry-knowledge"
            type="button"
            class="mt-4 inline-flex items-center gap-2 rounded-md border border-status-error/30 bg-white px-3 py-2 text-sm font-medium text-status-error disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="retrying"
            @click="retryLastAction"
          >
            <Loader2 v-if="retrying" class="h-4 w-4 animate-spin" />
            {{ retrying ? t('common.loading') : t('common.retry') }}
          </button>
          <button v-if="viewMode !== 'datasets'" data-action="dismiss-knowledge-error" type="button" class="mt-4 ml-3 text-sm font-medium text-primary hover:underline" @click="backToList">
            {{ t('knowledge.flow.backToKnowledge') }}
          </button>
        </div>
      </div>

      <template v-else>
      <section v-if="viewMode === 'datasets'" class="h-full min-h-0 overflow-y-auto p-5">
          <details class="mb-4 text-xs text-text-secondary">
            <summary class="w-fit cursor-pointer rounded-md py-1 font-medium transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">{{ t('knowledge.flow.didYouKnow') }}</summary>
            <p class="mt-2 max-w-3xl leading-5">{{ t('knowledge.flow.knowledgeTip') }}</p>
          </details>
          <div class="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <span class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary">
                {{ t('knowledge.flow.allDatasets') }}
              </span>
              <div class="flex min-w-[220px] items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2">
                <Search class="h-4 w-4 text-text-muted" />
                <input v-model="searchText" class="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-text-muted" :placeholder="t('knowledge.flow.searchKnowledge')" :aria-label="t('knowledge.flow.searchKnowledge')" />
              </div>
            </div>
          </div>

          <div class="mt-5 grid gap-4 xl:grid-cols-2 2xl:grid-cols-3">
            <button
              v-for="dataset in filteredDatasets"
              :key="dataset.id"
              data-action="open-dataset"
              type="button"
              class="min-w-0 rounded-lg border border-app-border bg-white p-4 text-left shadow-sm transition hover:border-primary/30 hover:shadow-node"
              @click="openDataset(dataset.id)"
            >
              <div class="flex items-start justify-between gap-3">
                <div class="flex min-w-0 items-start gap-3">
                  <span class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
                    <Database class="h-5 w-5" />
                  </span>
                  <div class="min-w-0">
                    <p class="truncate text-sm font-semibold text-text-primary">{{ dataset.name }}</p>
                    <p class="mt-1 line-clamp-2 text-xs leading-5 text-text-secondary">{{ dataset.description }}</p>
                  </div>
                </div>
                <StatusBadge :status="statusTone(dataset.status)" />
              </div>
              <div class="mt-4 grid grid-cols-3 gap-2 text-xs">
                <div class="rounded-md bg-app-bg2 p-2">
                  <p class="text-text-muted">{{ t('knowledge.documents') }}</p>
                  <p class="mt-1 font-semibold text-text-primary">{{ dataset.documentCount }}</p>
                </div>
                <div class="rounded-md bg-app-bg2 p-2">
                  <p class="text-text-muted">{{ t('knowledge.chunks') }}</p>
                  <p class="mt-1 font-semibold text-text-primary">{{ dataset.chunkCount }}</p>
                </div>
                <div class="rounded-md bg-app-bg2 p-2">
                  <p class="text-text-muted">{{ t('knowledge.hitRate') }}</p>
                  <p class="mt-1 font-semibold text-text-primary">{{ dataset.hitRate }}%</p>
                </div>
              </div>
              <div class="mt-3 flex flex-wrap gap-2">
                <span v-for="tag in dataset.tags" :key="tag" class="rounded bg-app-muted px-2 py-0.5 text-[11px] text-text-secondary">{{ tag }}</span>
              </div>
            </button>
          </div>

          <div v-if="filteredDatasets.length === 0" class="mt-8 rounded-lg border border-dashed border-app-border bg-app-bg2 p-8 text-center text-sm text-text-muted">
            {{ t('common.noResult') }}
          </div>
      </section>

      <section v-else-if="viewMode === 'create'" class="grid h-full min-h-0 grid-rows-[64px_minmax(0,1fr)]">
        <div class="flex min-w-0 items-center gap-4 overflow-x-auto border-b border-app-border px-5">
          <button type="button" class="inline-flex shrink-0 items-center gap-2 text-sm font-medium text-text-secondary hover:text-primary" @click="backToList">
            <ArrowLeft class="h-4 w-4" />
            {{ t('knowledge.flow.backToKnowledge') }}
          </button>
          <div class="mx-auto flex min-w-max items-center gap-3">
            <template v-for="step in createSteps" :key="step.id">
              <div class="flex items-center gap-2 text-sm">
                <span
                  class="flex h-7 min-w-7 items-center justify-center rounded-full border text-xs font-semibold"
                  :class="createStep === step.id ? 'border-primary bg-primary px-3 text-white' : createStep > step.id ? 'border-primary/20 bg-primary-soft text-primary' : 'border-app-border bg-white text-text-muted'"
                >
                  <template v-if="createStep === step.id">STEP {{ step.id }}</template>
                  <template v-else>{{ step.id }}</template>
                </span>
                <span :class="createStep === step.id ? 'font-semibold text-primary' : 'text-text-secondary'">{{ step.label }}</span>
              </div>
              <span v-if="step.id !== 3" class="h-px w-9 bg-app-border" />
            </template>
          </div>
        </div>

        <div class="min-h-0 overflow-y-auto">
          <div v-if="createStep === 1" class="mx-auto w-full max-w-5xl px-5 py-7">
            <p class="text-xl font-semibold text-text-primary">{{ t('knowledge.flow.selectDataSource') }}</p>
            <div class="mt-5 grid gap-3 lg:grid-cols-3">
              <button
                v-for="option in sourceOptions"
                :key="option.id"
                type="button"
                class="flex min-w-0 items-start gap-3 rounded-lg border p-4 text-left transition"
                :class="[
                  sourceType === option.id ? 'border-primary bg-primary-soft/30 shadow-sm' : 'border-app-border bg-white',
                  'hover:border-primary/30',
                ]"
                @click="sourceType = option.id"
              >
                <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-app-bg2 text-primary">
                  <component :is="option.icon" class="h-5 w-5" />
                </span>
                <span class="min-w-0">
                  <span class="block text-sm font-semibold text-text-primary">{{ option.title }}</span>
                  <span class="mt-1 block text-xs leading-5 text-text-muted">{{ option.description }}</span>
                </span>
              </button>
            </div>

            <div class="mt-6 rounded-lg border border-dashed border-primary/30 bg-primary-soft/20 p-8 text-center">
              <Upload class="mx-auto h-8 w-8 text-primary" />
              <p class="mt-3 text-sm font-semibold text-text-primary">{{ t('knowledge.flow.uploadTextFile') }}</p>
              <p class="mt-1 text-xs text-text-muted">{{ t('knowledge.flow.dragOrChoose') }}</p>
               <input ref="uploadInput" type="file" :accept="knowledgeFileAccept" class="hidden" @change="handleSourceUpload" />
               <button type="button" class="mt-4 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary disabled:cursor-not-allowed disabled:opacity-60" :disabled="fileStore.uploading || retrying" @click="uploadInput?.click()">
                {{ t('knowledge.flow.chooseFile') }}
              </button>
              <div v-if="fileStore.uploading" class="mx-auto mt-4 max-w-sm">
                <div
                  class="h-2 overflow-hidden rounded-full bg-white"
                  role="progressbar"
                  :aria-label="t('knowledge.flow.uploadTextFile')"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  :aria-valuenow="fileStore.uploadProgress"
                >
                  <div class="h-full rounded-full bg-primary transition-[width]" :style="{ width: `${fileStore.uploadProgress}%` }" />
                </div>
                <p class="mt-1 text-xs text-text-muted">{{ fileStore.uploadProgress }}%</p>
              </div>
              <div v-if="failedSourceUpload" class="mx-auto mt-4 flex max-w-2xl flex-wrap items-center justify-between gap-3 rounded-md border border-status-error/30 bg-red-50 px-3 py-2 text-left text-sm text-status-error">
                <p role="alert" class="min-w-0 break-words">{{ failedSourceUpload.message }}</p>
                <button
                  data-action="retry-source-upload"
                  type="button"
                  class="shrink-0 rounded border border-status-error/30 bg-white px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-60"
                  :disabled="fileStore.uploading"
                  :aria-label="`${t('common.retry')} · ${t('knowledge.flow.uploadTextFile')}`"
                  @click="retrySourceUpload"
                >
                  {{ t('common.retry') }}
                </button>
              </div>
              <p class="mx-auto mt-4 max-w-2xl text-xs leading-5 text-text-muted">{{ t('knowledge.flow.supportedTypes') }}</p>
            </div>

            <div class="mt-5 grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
              <label class="min-w-0">
                <span class="mb-1 block text-sm font-medium text-text-secondary">{{ t('knowledge.importFromFiles') }}</span>
                <select v-model="selectedFileId" class="w-full rounded-md border border-app-border bg-white px-3 py-2 text-sm outline-none focus:border-primary" @change="clearSourceUpload">
                  <option v-for="file in importableFiles" :key="file.id" :value="file.id">
                    {{ file.name }} · {{ file.workflowName ?? file.workflowId ?? t('common.none') }}
                  </option>
                </select>
              </label>
              <button
                data-action="next-source"
                type="button"
                class="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white shadow-node disabled:cursor-not-allowed disabled:opacity-50"
                  :disabled="!selectedFile || importing"
                @click="continueFromSource"
              >
                {{ t('knowledge.flow.nextStep') }}
              </button>
            </div>

            <div v-if="fileListError" class="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-status-error/30 bg-red-50 px-3 py-2 text-sm text-status-error">
              <p role="alert">{{ fileListError }}</p>
              <button
                data-action="retry-file-list"
                type="button"
                class="inline-flex shrink-0 items-center gap-2 rounded border border-status-error/30 bg-white px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-60"
                :disabled="fileListRetrying"
                @click="retryFileList"
              >
                <Loader2 v-if="fileListRetrying" class="h-3 w-3 animate-spin" />
                {{ fileListRetrying ? t('common.loading') : t('common.retry') }}
              </button>
            </div>

            <button type="button" class="mt-6 text-sm font-medium text-primary hover:underline" @click="createEmptyDataset">
              {{ t('knowledge.flow.createEmptyKnowledge') }}
            </button>
          </div>

          <div v-else-if="createStep === 2" class="grid min-h-full lg:grid-cols-[minmax(0,1fr)_480px]">
            <section class="min-w-0 border-r border-app-border p-5">
              <div class="mx-auto max-w-3xl">
                <p class="text-lg font-semibold text-text-primary">{{ t('knowledge.flow.segmentSettings') }}</p>
                <div class="mt-4 grid gap-3">
                  <button
                    type="button"
                    :aria-pressed="segmentMode === 'general'"
                    class="flex items-start gap-3 rounded-lg border p-4 text-left transition"
                    :class="segmentMode === 'general' ? 'border-primary bg-primary-soft/30 shadow-sm' : 'border-app-border bg-white hover:border-primary/30'"
                    @click="segmentMode = 'general'"
                  >
                    <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white text-primary shadow-sm">
                      <Layers3 class="h-5 w-5" />
                    </span>
                    <span>
                      <span class="block text-sm font-semibold text-text-primary">{{ t('knowledge.flow.generalMode') }}</span>
                      <span class="mt-1 block text-xs leading-5 text-text-muted">{{ t('knowledge.flow.generalModeHint') }}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    :aria-pressed="segmentMode === 'parentChild'"
                    class="flex items-start gap-3 rounded-lg border p-4 text-left transition"
                    :class="segmentMode === 'parentChild' ? 'border-primary bg-primary-soft/30 shadow-sm' : 'border-app-border bg-white hover:border-primary/30'"
                    @click="segmentMode = 'parentChild'"
                  >
                    <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white text-primary shadow-sm">
                      <Workflow class="h-5 w-5" />
                    </span>
                    <span>
                      <span class="block text-sm font-semibold text-text-primary">{{ t('knowledge.flow.parentChildMode') }}</span>
                      <span class="mt-1 block text-xs leading-5 text-text-muted">{{ t('knowledge.flow.parentChildHint') }}</span>
                    </span>
                  </button>
                </div>

                <div class="mt-5 rounded-lg border border-primary bg-white p-4 shadow-sm">
                  <div class="grid gap-3 md:grid-cols-3">
                    <label>
                      <span class="mb-1 block text-xs font-medium text-text-muted">{{ t('knowledge.flow.segmentIdentifier') }}</span>
                      <input v-model="chunkDelimiter" class="w-full rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary" />
                    </label>
                    <label>
                      <span class="mb-1 block text-xs font-medium text-text-muted">{{ t('knowledge.flow.maxSegmentLength') }}</span>
                      <input v-model.number="maxChunkLength" type="number" class="w-full rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary" />
                    </label>
                    <label>
                      <span class="mb-1 block text-xs font-medium text-text-muted">{{ t('knowledge.flow.overlapLength') }}</span>
                      <input v-model.number="overlapLength" type="number" class="w-full rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary" />
                    </label>
                  </div>

                  <div class="mt-4 space-y-3 border-t border-app-border pt-4">
                    <p class="text-sm font-semibold text-text-primary">{{ t('knowledge.flow.textPreprocess') }}</p>
                    <label class="flex items-center gap-2 text-sm text-text-secondary">
                      <input v-model="cleanSpaces" type="checkbox" class="h-4 w-4 rounded border-app-border text-primary" />
                      {{ t('knowledge.flow.cleanSpaces') }}
                    </label>
                    <label class="flex items-center gap-2 text-sm text-text-secondary">
                      <input v-model="cleanUrls" type="checkbox" class="h-4 w-4 rounded border-app-border text-primary" />
                      {{ t('knowledge.flow.cleanUrls') }}
                    </label>
                    <div class="flex flex-wrap gap-2 pt-1">
                      <button type="button" class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm font-medium text-primary disabled:opacity-60" :disabled="previewLoading" @click="previewSegments">
                        <Search class="h-4 w-4" />
                        {{ previewLoading ? t('common.loading') : t('knowledge.flow.previewChunks') }}
                      </button>
                      <button type="button" class="rounded-md px-3 py-2 text-sm text-text-secondary hover:bg-app-bg2" @click="resetSegmentation">
                        {{ t('common.reset') }}
                      </button>
                    </div>
                  </div>
                </div>

                <p v-if="previewError" role="alert" class="mt-3 text-sm text-status-error">{{ previewError }}</p>

                <div class="mt-6">
                  <p class="text-sm font-semibold text-text-primary">{{ t('knowledge.flow.indexMethod') }}</p>
                  <div class="mt-3 grid gap-3 md:grid-cols-2">
                    <button
                      v-for="card in indexCards"
                      :key="card.id"
                      type="button"
                      :aria-pressed="indexMode === card.id"
                      class="flex min-w-0 items-start gap-3 rounded-lg border p-4 text-left transition"
                      :class="indexMode === card.id ? 'border-primary bg-primary-soft/30 shadow-sm' : 'border-app-border bg-white hover:border-primary/30'"
                      @click="indexMode = card.id"
                    >
                      <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-app-bg2 text-primary">
                        <component :is="card.icon" class="h-5 w-5" />
                      </span>
                      <span class="min-w-0">
                        <span class="flex items-center gap-2 text-sm font-semibold text-text-primary">
                          {{ card.title }}
                          <span v-if="card.badge" class="rounded border border-primary/20 bg-primary-soft px-1.5 py-0.5 text-[10px] text-primary">{{ card.badge }}</span>
                        </span>
                        <span class="mt-1 block text-xs leading-5 text-text-muted">{{ card.description }}</span>
                      </span>
                    </button>
                  </div>
                </div>

                <div class="mt-6 rounded-lg border border-primary bg-white p-4">
                  <p class="text-sm font-semibold text-text-primary">{{ t('knowledge.flow.retrievalSettings') }}</p>
                  <p class="mt-1 text-xs text-text-muted">{{ t('knowledge.flow.retrievalSettingsHint') }}</p>
                  <div class="mt-4">
                    <label id="knowledge-top-k-label" for="knowledge-top-k" class="mb-2 block text-xs font-medium text-text-muted">Top K</label>
                    <div class="flex items-center gap-4">
                      <input id="knowledge-top-k" v-model.number="topK" type="number" min="1" max="50" class="w-20 rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary" />
                      <input v-model.number="topK" type="range" min="1" max="50" aria-labelledby="knowledge-top-k-label" class="min-w-0 flex-1 accent-primary" />
                    </div>
                  </div>
                </div>

                <div class="mt-6 flex justify-between">
                  <button type="button" class="rounded-md border border-app-border bg-white px-4 py-2 text-sm text-text-secondary" @click="createStep = 1">
                    {{ t('knowledge.flow.previousStep') }}
                  </button>
                <button
                  data-action="save-knowledge"
                    type="button"
                    class="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white shadow-node disabled:cursor-not-allowed disabled:opacity-50"
                    :disabled="!selectedFile || saving"
                    @click="saveAndProcess"
                  >
                    {{ saving ? t('common.loading') : t('knowledge.flow.saveAndProcess') }}
                  </button>
                </div>
              </div>
            </section>

            <aside class="min-h-[420px] bg-white p-5">
              <div class="h-full rounded-lg border border-app-border bg-white">
                <div class="border-b border-app-border p-4">
                  <p class="text-sm font-semibold text-primary">{{ t('knowledge.flow.preview') }}</p>
                  <div class="mt-2 flex min-w-0 items-center gap-2">
                    <FileText class="h-4 w-4 shrink-0 text-primary" />
                    <p class="truncate text-sm font-semibold text-text-primary">{{ selectedFileName }}</p>
                    <span class="rounded-md border border-app-border bg-app-bg2 px-2 py-0.5 text-xs text-text-muted">
                      {{ previewLoaded ? previewChunkCount : 0 }} {{ t('knowledge.flow.estimatedChunks') }}
                    </span>
                  </div>
                </div>
                <div v-if="previewLoaded" class="space-y-3 p-4">
                  <article v-for="chunk in previewChunks" :key="chunk.title" class="rounded-lg border border-app-border bg-app-bg2 p-3">
                    <p class="text-xs font-semibold text-text-primary">{{ chunk.title }}</p>
                    <p class="mt-2 text-xs leading-5 text-text-secondary">{{ chunk.text }}</p>
                  </article>
                </div>
                <div v-else class="flex h-[calc(100%-76px)] min-h-[280px] flex-col items-center justify-center px-8 text-center">
                  <Search class="h-10 w-10 text-slate-300" />
                  <p class="mt-3 text-sm text-text-muted">{{ t('knowledge.flow.previewEmpty') }}</p>
                </div>
              </div>
            </aside>
          </div>

          <div v-else class="mx-auto grid w-full max-w-6xl gap-8 px-5 py-8 lg:grid-cols-[minmax(0,1fr)_360px]">
            <section>
              <div class="flex items-start gap-4">
                <span class="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
                  <BookOpen class="h-7 w-7" />
                </span>
                <div class="min-w-0 flex-1">
                  <p class="text-xl font-semibold text-text-primary">{{ t('knowledge.flow.knowledgeCreated') }}</p>
                  <p class="mt-1 text-sm text-text-muted">{{ t('knowledge.flow.knowledgeCreatedHint') }}</p>
                  <label class="mt-5 block max-w-2xl">
                    <span class="mb-1 block text-sm font-medium text-text-primary">{{ t('knowledge.flow.knowledgeName') }}</span>
                    <input v-model="wizardDatasetName" class="w-full rounded-md border border-app-border bg-app-bg2 px-3 py-2 text-sm font-medium outline-none focus:border-primary" />
                  </label>
                </div>
              </div>

              <div class="mt-8 border-t border-app-border pt-6">
                <div
                  class="mb-3 flex items-center gap-2 text-sm font-semibold"
                  :class="processingError ? 'text-status-error' : 'text-text-primary'"
                  :data-status="processingError ? 'processing-error' : undefined"
                >
                  <Loader2 v-if="processingActive" class="h-4 w-4 animate-spin text-primary" />
                  <TriangleAlert v-else-if="processingError" class="h-4 w-4 text-status-error" />
                  <CheckCircle2 v-else class="h-4 w-4 text-status-success" />
                  {{ processingActive ? t('knowledge.flow.embeddingProcessing') : processingError ? t('knowledge.flow.processingFailed') : t('knowledge.flow.embeddingComplete') }}
                </div>
                <div class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
                  <div class="mb-3 flex items-center justify-between gap-3 rounded-lg bg-primary-soft/30 p-3 text-sm">
                    <span class="font-medium text-text-primary">{{ t('knowledge.flow.processSpeedHint') }}</span>
                    <span class="rounded-md bg-white px-2 py-1 text-xs text-primary">{{ t('knowledge.flow.standard') }}</span>
                  </div>
                  <div class="overflow-hidden rounded-full bg-app-bg2">
                    <div class="h-3 rounded-full transition-[width]" :class="processingActive ? 'w-1/3 animate-pulse bg-primary' : processingError ? 'w-1/3 bg-status-error' : 'w-full bg-primary'" />
                  </div>
                  <div class="mt-2 text-right text-xs font-medium text-text-secondary">
                    {{ processingActive ? t('knowledge.flow.processingIndeterminate') : processingError ? t('knowledge.flow.processingFailed') : t('knowledge.flow.embeddingComplete') }}
                  </div>
                  <div v-if="processingError" class="mt-3 flex flex-wrap items-center gap-3">
                    <p role="alert" class="text-sm text-status-error">{{ processingError }}</p>
                    <button
                      data-action="retry-processing"
                      type="button"
                      class="rounded-md border border-status-error/30 bg-white px-3 py-1.5 text-sm font-medium text-status-error"
                      @click="saveAndProcess"
                    >
                      {{ t('common.retry') }}
                    </button>
                  </div>
                </div>

                <dl class="mt-6 grid gap-3 text-sm md:grid-cols-2">
                  <div class="rounded-lg bg-app-bg2 p-3">
                    <dt class="text-xs text-text-muted">{{ t('knowledge.flow.segmentModeLabel') }}</dt>
                    <dd class="mt-1 font-medium text-text-primary">{{ segmentMode === 'general' ? t('knowledge.flow.generalMode') : t('knowledge.flow.parentChildMode') }}</dd>
                  </div>
                  <div class="rounded-lg bg-app-bg2 p-3">
                    <dt class="text-xs text-text-muted">{{ t('knowledge.flow.maxSegmentLength') }}</dt>
                    <dd class="mt-1 font-medium text-text-primary">{{ maxChunkLength }}</dd>
                  </div>
                  <div class="rounded-lg bg-app-bg2 p-3">
                    <dt class="text-xs text-text-muted">{{ t('knowledge.flow.textPreprocess') }}</dt>
                    <dd class="mt-1 font-medium text-text-primary">{{ cleanSpaces ? t('knowledge.flow.cleanSpacesShort') : t('common.none') }}</dd>
                  </div>
                  <div class="rounded-lg bg-app-bg2 p-3">
                    <dt class="text-xs text-text-muted">{{ t('knowledge.flow.indexMethod') }}</dt>
                    <dd class="mt-1 font-medium text-text-primary">{{ indexMode === 'economy' ? t('knowledge.flow.economy') : t('knowledge.flow.highQuality') }}</dd>
                  </div>
                  <div class="rounded-lg bg-app-bg2 p-3">
                    <dt class="text-xs text-text-muted">{{ t('knowledge.flow.retrievalSettings') }}</dt>
                    <dd class="mt-1 font-medium text-text-primary">{{ t('knowledge.flow.invertedIndex') }} · Top K {{ topK }}</dd>
                  </div>
                  <div class="rounded-lg bg-app-bg2 p-3">
                    <dt class="text-xs text-text-muted">{{ t('knowledge.documents') }}</dt>
                    <dd class="mt-1 font-medium text-text-primary">{{ createdDataset?.documentCount ?? 1 }}</dd>
                  </div>
                </dl>

                <div class="mt-6 flex flex-wrap gap-3">
                  <button class="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white shadow-node" @click="goToCreatedDocuments">
                    {{ t('knowledge.flow.goDocuments') }}
                  </button>
                </div>
              </div>
            </section>

            <aside class="self-start rounded-lg bg-app-bg2 p-6">
              <BookOpen class="h-8 w-8 text-primary" />
              <p class="mt-5 text-lg font-semibold text-text-primary">{{ t('knowledge.flow.nextThings') }}</p>
              <p class="mt-3 text-sm leading-6 text-text-secondary">{{ t('knowledge.flow.nextThingsHint') }}</p>
            </aside>
          </div>
        </div>
      </section>

      <section v-else class="grid h-full min-h-0 lg:grid-cols-[312px_minmax(0,1fr)]">
        <aside class="flex min-h-0 flex-col border-r border-app-border bg-app-bg2 p-4">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <span class="flex h-14 w-14 items-center justify-center rounded-xl bg-primary-soft text-primary">
                <BookOpen class="h-7 w-7" />
              </span>
              <p class="mt-4 truncate text-lg font-semibold text-text-primary">{{ selectedDataset?.name }}</p>
              <p class="mt-2 line-clamp-3 text-sm leading-6 text-text-secondary">{{ selectedDataset?.description }}</p>
            </div>
            <button
              type="button"
              class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-text-muted transition hover:bg-white hover:text-status-error disabled:cursor-not-allowed disabled:opacity-50"
              :title="t('knowledge.deleteDataset')"
              :aria-label="t('knowledge.deleteDataset')"
              :disabled="Boolean(selectedDataset && deletingDatasetIds.includes(selectedDataset.id))"
              @click.stop="deleteSelectedDataset"
            >
              <Loader2 v-if="selectedDataset && deletingDatasetIds.includes(selectedDataset.id)" class="h-4 w-4 animate-spin" />
              <Trash2 v-else class="h-4 w-4" />
            </button>
          </div>

          <nav class="mt-6 space-y-1">
            <div class="flex w-full items-center gap-3 rounded-md bg-primary-soft px-3 py-2 text-sm font-medium text-primary">
              <FileText class="h-4 w-4" />
              {{ t('knowledge.flow.documentsTab') }}
            </div>
          </nav>

          <div class="mt-auto grid grid-cols-2 gap-3 pt-5 text-sm">
            <div>
              <p class="text-lg font-semibold text-text-primary">{{ selectedDataset?.documentCount ?? 0 }}</p>
              <p class="text-xs text-text-muted">{{ t('knowledge.documents') }}</p>
            </div>
            <div>
              <p class="text-lg font-semibold text-text-primary">{{ selectedDataset?.hitRate ?? 0 }}%</p>
              <p class="text-xs text-text-muted">{{ t('knowledge.hitRate') }}</p>
            </div>
            <div class="col-span-2 flex items-center justify-between rounded-md border border-app-border bg-white px-3 py-2 text-sm font-medium text-text-secondary">
              {{ selectedDataset?.status === 'ready' ? t('knowledge.flow.backendReady') : t('knowledge.flow.backendUnavailable') }}
              <span class="h-2 w-2 rounded-full" :class="selectedDataset?.status === 'ready' ? 'bg-status-success' : 'bg-status-error'" />
            </div>
          </div>
        </aside>

        <section class="min-h-0 overflow-y-auto p-5">
          <button type="button" class="mb-4 inline-flex items-center gap-2 text-sm font-medium text-text-secondary hover:text-primary" @click="backToList">
            <ArrowLeft class="h-4 w-4" />
            {{ t('knowledge.flow.backToKnowledge') }}
          </button>

          <div class="flex flex-col gap-3 xl:flex-row xl:items-end xl:justify-between">
            <div class="min-w-0">
              <p class="text-xl font-semibold text-text-primary">{{ t('knowledge.flow.documentsTitle') }}</p>
              <p class="mt-1 text-sm leading-6 text-text-secondary">{{ t('knowledge.flow.documentsHint') }}</p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <button class="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node" @click="openCreateFlow('file', selectedDataset?.id ?? '')">
                <Plus class="h-4 w-4" />
                {{ t('knowledge.flow.addFile') }}
              </button>
            </div>
          </div>

          <div class="mt-5 flex flex-col gap-3 xl:flex-row xl:items-center">
            <span class="inline-flex items-center rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary xl:w-44">
              {{ t('common.all') }}
            </span>
            <div class="flex min-w-[240px] items-center gap-2 rounded-md border border-app-border bg-app-bg2 px-3 py-2">
              <Search class="h-4 w-4 text-text-muted" />
              <input v-model="documentSearchText" class="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-text-muted" :placeholder="t('common.search')" :aria-label="t('common.search')" />
            </div>
            <span class="inline-flex items-center gap-2 rounded-md border border-app-border bg-white px-3 py-2 text-sm text-text-secondary">
              {{ t('knowledge.flow.sortUploadTime') }}
              <ChevronDown class="h-4 w-4" />
            </span>
          </div>

          <div class="mt-5 overflow-x-auto rounded-lg border border-app-border bg-white">
            <div class="grid min-w-[876px] grid-cols-[56px_minmax(0,1.4fr)_160px_140px_120px_150px_140px_64px] bg-app-bg2 px-4 py-3 text-xs font-semibold text-text-muted">
              <span>#</span>
              <span>{{ t('settings.name') }}</span>
              <span>{{ t('knowledge.flow.segmentModeLabel') }}</span>
              <span>{{ t('knowledge.flow.characters') }}</span>
              <span>{{ t('knowledge.flow.recallCount') }}</span>
              <span>{{ t('knowledge.flow.uploadTime') }}</span>
              <span>{{ t('knowledge.state') }}</span>
              <span aria-hidden="true"></span>
            </div>
            <div
              v-for="(document, index) in datasetDocuments"
              :key="document.id"
              class="grid min-w-[876px] grid-cols-[56px_minmax(0,1.4fr)_160px_140px_120px_150px_140px_64px] items-center border-t border-app-border px-4 py-3 text-sm"
            >
              <span class="text-text-muted">{{ index + 1 }}</span>
              <span class="flex min-w-0 items-center gap-2">
                <FileText class="h-4 w-4 shrink-0 text-primary" />
                <span class="truncate font-medium text-text-primary">{{ document.name }}</span>
              </span>
              <span><span class="rounded-md border border-app-border bg-app-bg2 px-2 py-1 text-xs text-text-secondary">{{ document.mode }}</span></span>
              <span class="text-text-secondary">{{ document.chars }}</span>
              <span class="text-text-secondary">{{ document.recalls }}</span>
              <span class="text-text-secondary">{{ document.uploadedAt }}</span>
              <span><StatusBadge :status="document.status" /></span>
              <button
                type="button"
                class="grid h-8 w-8 place-items-center rounded-md text-text-muted transition hover:bg-red-50 hover:text-status-error disabled:cursor-not-allowed disabled:opacity-50"
                :title="t('knowledge.deleteDocument')"
                :aria-label="t('knowledge.deleteDocument')"
                :disabled="deletingDocumentId === document.id"
                @click="deleteDocument(document)"
              >
                <Loader2 v-if="deletingDocumentId === document.id" class="h-4 w-4 animate-spin" />
                <Trash2 v-else class="h-4 w-4" />
              </button>
            </div>
            <div v-if="datasetDocuments.length === 0" class="min-w-[860px] border-t border-app-border px-4 py-12 text-center text-sm text-text-muted">
              {{ t('knowledge.flow.noDocuments') }}
            </div>
          </div>

          <section class="mt-5 grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            <article class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
              <label for="knowledge-retrieval-query" class="block text-sm font-semibold text-text-primary">{{ t('knowledge.retrievalTest') }}</label>
              <form data-action="retrieval-test" class="mt-4 flex gap-2" @submit.prevent="runRetrievalTest">
                <input
                  id="knowledge-retrieval-query"
                  v-model="retrievalQuery"
                  class="min-w-0 flex-1 rounded-md border border-app-border bg-app-bg2 px-3 py-2 text-sm text-text-primary outline-none placeholder:text-text-muted focus:border-primary/50"
                  :placeholder="t('knowledge.queryPlaceholder')"
                />
                <button type="submit" class="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-60" :disabled="retrievalLoading || !retrievalQuery.trim()">
                  <Loader2 v-if="retrievalLoading" class="h-4 w-4 animate-spin" />
                  {{ retrievalLoading ? t('common.loading') : t('common.search') }}
                </button>
              </form>
              <p v-if="retrievalError" data-action="retrieval-local-error" role="alert" class="mt-2 text-sm text-status-error">{{ retrievalError }}</p>
              <div class="mt-4 space-y-2 font-mono text-xs leading-6">
                <p v-for="segment in difyStore.retrievalResults" :key="segment.id" class="rounded bg-app-bg2 px-2 py-1 text-text-secondary">
                  <span class="text-primary">{{ segment.score.toFixed(2) }}</span>
                  <span class="mx-2 text-text-muted">{{ segment.source }}</span>
                  <span>{{ segment.preview }}</span>
                </p>
                <p v-if="difyStore.retrievalResults.length === 0" class="rounded bg-app-bg2 px-2 py-1 text-text-muted">
                  {{ t('common.noResult') }}
                </p>
              </div>
            </article>

            <article class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
              <p class="text-sm font-semibold text-text-primary">{{ t('knowledge.embeddingSettings') }}</p>
              <div class="mt-4 grid gap-3 text-sm">
                <div class="rounded-lg bg-app-bg2 p-3">
                  <p class="text-xs text-text-muted">{{ t('knowledge.embeddingModel') }}</p>
                  <p class="mt-1 text-text-primary">{{ selectedDataset?.embeddingModel }}</p>
                </div>
                <div class="rounded-lg bg-app-bg2 p-3">
                  <p class="text-xs text-text-muted">{{ t('knowledge.retrievalMode') }}</p>
                  <p class="mt-1 text-text-primary">{{ selectedDataset?.retrievalMode }}</p>
                </div>
                <button
                  class="rounded-md border border-app-border px-3 py-2 text-sm font-medium text-text-secondary disabled:cursor-not-allowed disabled:opacity-50"
                    :disabled="!selectedFile || saving || importing"
                  @click="importSelectedFileToDataset"
                >
                  {{ importing ? t('common.loading') : t('knowledge.importSelected') }}
                </button>
              </div>
            </article>
          </section>
        </section>
      </section>
      </template>
    </main>
  </section>
</template>
