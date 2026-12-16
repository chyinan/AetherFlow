// pattern: Functional Core
import { toRaw } from 'vue'
import type { WorkflowDefinitionDTO } from '@/api/modules/workflow'
import type { WorkflowDefinition, WorkflowGraphEdge, WorkflowGraphNode } from '@/types/workflow'
import { classifierRoutes, OutputNameConflictError } from '../../utils/workflowNodeConfig.ts'
import { assertLoopBindingNames } from '../../utils/loopBindingNames.ts'
import { ComfySeedRangeError, hasExplicitComfySeedBinding, parseExactImageSeed, usesExactComfySeed } from '../../utils/comfySeed.ts'

type BackendNodeType =
  | 'START'
  | 'PROMPT'
  | 'IMAGE_GENERATION'
  | 'UPSCALE'
  | 'SAVE_IMAGE'
  | 'UPLOAD'
  | 'FFMPEG'
  | 'OCR'
  | 'URL_FETCH'
  | 'HTTP_REQUEST'
  | 'WHISPER'
  | 'LLM'
  | 'TRANSLATE'
  | 'SUMMARY'
  | 'EMBEDDING'
  | 'KNOWLEDGE_RETRIEVAL'
  | 'NOTIFY'
  | 'EXPORT'
  | 'END'
  | 'CONDITION'
  | 'AGENT'
  | 'QUESTION_UNDERSTAND'
  | 'QUESTION_CLASSIFIER'
  | 'HUMAN'
  | 'ITERATION'
  | 'LOOP'
  | 'SUBWORKFLOW'
  | 'CODE'
  | 'TEMPLATE_TRANSFORM'
  | 'VARIABLE_AGGREGATE'
  | 'VARIABLE_ASSIGNER'
  | 'PARAMETER_EXTRACTOR'

const BACKEND_NODE_TYPE_BY_KIND: Record<string, BackendNodeType> = {
  start: 'START',
  prompt: 'PROMPT',
  'image-generation': 'IMAGE_GENERATION',
  upscale: 'UPSCALE',
  'save-image': 'SAVE_IMAGE',
  'url-fetch': 'URL_FETCH',
  'http-request': 'HTTP_REQUEST',
  whisper: 'WHISPER',
  upload: 'UPLOAD',
  llm: 'LLM',
  translate: 'TRANSLATE',
  summary: 'SUMMARY',
  output: 'END',
  export: 'EXPORT',
  agent: 'AGENT',
  'question-understand': 'QUESTION_UNDERSTAND',
  'question-classifier': 'QUESTION_CLASSIFIER',
  condition: 'CONDITION',
  human: 'HUMAN',
  iteration: 'ITERATION',
  loop: 'LOOP',
  subworkflow: 'SUBWORKFLOW',
  code: 'CODE',
  'template-transform': 'TEMPLATE_TRANSFORM',
  'variable-aggregate': 'VARIABLE_AGGREGATE',
  'document-extractor': 'OCR',
  embedding: 'EMBEDDING',
  'variable-assigner': 'VARIABLE_ASSIGNER',
  'parameter-extractor': 'PARAMETER_EXTRACTOR',
  'knowledge-retrieval': 'KNOWLEDGE_RETRIEVAL',
  notify: 'NOTIFY',
  ffmpeg: 'FFMPEG',
}

const UNSUPPORTED_NODE_HINTS: Record<string, string> = {
  'video-generate': 'VideoGenerate is not available in the backend workflow node catalog yet.',
}

const LEGACY_MOCK_MODEL_VALUES = new Set(['aether-runtime/mock-gpt', 'mock-gpt'])

function toRecord(value: unknown) {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown, fallback = '') {
  if (value === undefined || value === null) {
    return fallback
  }

  const normalized = String(value).trim()
  return normalized || fallback
}

function optionalString(value: unknown) {
  const normalized = stringValue(value)
  return normalized || undefined
}

// 保存边界递归解除普通配置里的 Vue 代理，再由原生克隆校验数据。
// 保留循环引用和非普通对象的克隆语义，不用 JSON 编解码静默丢弃值。
function unwrapConfigValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== 'object') return value
  const raw = toRaw(value)
  if (seen.has(raw)) return seen.get(raw)
  const prototype = Object.getPrototypeOf(raw)
  if (!Array.isArray(raw) && prototype !== Object.prototype && prototype !== null) return raw
  const result = Array.isArray(raw) ? new Array(raw.length) : Object.create(prototype)
  seen.set(raw, result)
  for (const [key, nested] of Object.entries(raw)) {
    Object.defineProperty(result, key, {
      value: unwrapConfigValue(nested, seen),
      enumerable: true, configurable: true, writable: true,
    })
  }
  return result
}

function cloneConfigValue(value: unknown) {
  return structuredClone(unwrapConfigValue(value))
}

// 对象输入继续克隆；文本输入原样保留，避免浏览器解析/序列化导致大整数舍入或 Unicode 改写。
function normalizeWorkflowJson(value: unknown): Record<string, unknown> | string | undefined {
  if (isRecord(value)) return cloneConfigValue(value) as Record<string, unknown>
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    if (!value.trim()) {
      // 明确清空：保留空串以便与"未编辑"区分，
      // 否则保存会丢掉这次清空，预检与执行又会悄悄回退原图。
      return '';
    }
    return value
  }
  // 非字符串旧值沿用原有保存行为。
  return optionalString(value);
}

function optionalModel(value: unknown) {
  const normalized = optionalString(value)
  if (!normalized || LEGACY_MOCK_MODEL_VALUES.has(normalized)) {
    return undefined
  }
  return normalized
}

function booleanValue(value: unknown, fallback = false) {
  if (typeof value === 'boolean') {
    return value
  }

  if (value === undefined || value === null || value === '') {
    return fallback
  }

  return String(value).toLowerCase() === 'true'
}

function numberValue(value: unknown, fallback: number) {
  if (typeof value === 'string' && value.trim() === '') {
    return fallback
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function optionalNumber(value: unknown) {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function validCanvasPosition(value: WorkflowGraphNode['position']) {
  return Number.isFinite(value.x) && Number.isFinite(value.y)
    ? { x: value.x, y: value.y }
    : undefined
}

function stringList(value: unknown) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean)
  }
  if (typeof value !== 'string') {
    return []
  }
  const normalized = stringValue(value)
  if (!normalized) {
    return []
  }
  return normalized.split(',').map((item) => item.trim()).filter(Boolean)
}

interface BranchRoutingConfig {
  branches: Record<string, string>
  defaultNext?: string
}

function withNextNodes(
  config: Record<string, unknown>,
  nextNodes: string[],
  branchRouting?: BranchRoutingConfig,
) {
  return {
    ...config,
    nextNodes: [...nextNodes],
    ...(branchRouting && Object.keys(branchRouting.branches).length > 0
      ? {
          branches: branchRouting.branches,
          ...(branchRouting.defaultNext ? { defaultNext: branchRouting.defaultNext } : {}),
        }
      : {}),
  }
}

function toBackendNodeType(node: WorkflowGraphNode): BackendNodeType {
  const kind = String(node.data.kind)
  const nodeType = BACKEND_NODE_TYPE_BY_KIND[kind]
  if (nodeType) {
    return nodeType
  }

  const hint = UNSUPPORTED_NODE_HINTS[kind] ?? 'Use a backend-supported node or add a backend executor/catalog entry first.'
  throw new Error(`Unsupported workflow node "${node.data.label}" (${kind}). ${hint}`)
}

function normalizeUploadConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const fileId = optionalNumber(config.fileId)
  return withNextNodes({
    ...(fileId === undefined ? {} : { fileId }),
    fileIdVariable: stringValue(config.fileIdVariable, 'fileId'),
  }, nextNodes)
}

function normalizeFfmpegConfig(config: Record<string, unknown>, nextNodes: string[]) {
  return withNextNodes({
    ...(optionalString(config.fileUrl) ? { fileUrl: optionalString(config.fileUrl) } : {}),
    fileUrlVariable: stringValue(config.fileUrlVariable, 'fileUrl'),
    operation: stringValue(config.operation, 'extract-audio'),
    outputFormat: stringValue(config.outputFormat, 'wav'),
    timeoutSeconds: Math.min(1800, Math.max(1, Math.floor(numberValue(config.timeoutSeconds, 120)))),
  }, nextNodes)
}

function normalizeStartConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const variables = {
    ...toRecord(config.variables),
  }
  if ('fileId' in config) {
    delete variables.fileId
  }
  const fileId = optionalNumber(config.fileId) ?? optionalString(config.fileId)
  if (fileId !== undefined) {
    variables.fileId = fileId
  }

  return withNextNodes({
    variables,
    output: toRecord(config.output),
  }, nextNodes)
}

function normalizeOcrConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const fileId = optionalNumber(config.fileId)
  const mock = booleanValue(config.mock, false)

  return withNextNodes({
    ...(fileId === undefined ? {} : { fileId }),
    fileIdVariable: stringValue(config.fileIdVariable ?? config.file, 'fileId'),
    language: stringValue(config.language, 'auto'),
    enableTable: booleanValue(config.enableTable, true),
    enableLayout: booleanValue(config.enableLayout, false),
    mock,
    provider: stringValue(config.provider, mock ? 'mock' : 'auto'),
  }, nextNodes)
}

function normalizeWhisperConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const fileId = optionalNumber(config.fileId)
  return withNextNodes({
    ...(optionalString(config.fileUrl) ? { fileUrl: optionalString(config.fileUrl) } : {}),
    fileUrlVariable: stringValue(config.fileUrlVariable, 'fileUrl'),
    ...(fileId === undefined ? {} : { fileId }),
    fileIdVariable: stringValue(config.fileIdVariable, 'fileId'),
    language: stringValue(config.language, 'auto'),
    prompt: stringValue(config.prompt, ''),
  }, nextNodes)
}

function normalizeUrlFetchConfig(config: Record<string, unknown>, nextNodes: string[]) {
  return withNextNodes({
    ...(optionalString(config.url) ? { url: optionalString(config.url) } : {}),
    urlVariable: stringValue(config.urlVariable, 'websiteUrl'),
    maxChars: Math.max(1000, Math.floor(numberValue(config.maxChars, 20000))),
    outputVariable: stringValue(config.outputVariable, 'urlText'),
  }, nextNodes)
}

function normalizeHttpRequestConfig(config: Record<string, unknown>, nextNodes: string[], branchRouting?: BranchRoutingConfig) {
  return withNextNodes({
    ...(optionalString(config.url) ? { url: optionalString(config.url) } : {}),
    urlVariable: stringValue(config.urlVariable, 'requestUrl'),
    method: stringValue(config.method, 'GET').toUpperCase(),
    ...(optionalString(config.bodyJson) ? { bodyJson: optionalString(config.bodyJson) } : {}),
    ...(optionalString(config.bodyVariable) ? { bodyVariable: optionalString(config.bodyVariable) } : {}),
    errorStrategy: stringValue(config.errorStrategy, 'FAIL').toUpperCase(),
    outputVariable: stringValue(config.outputVariable, 'httpResponse'),
  }, nextNodes, branchRouting)
}

/** LLM 提示词变量的统一默认值：与执行器回落的第一顺位一致。 */
export const LLM_PROMPT_VARIABLE_DEFAULT = 'question'

/**
 * 运行表单与保存共用同一个规范化：清空 promptVariable 时两边都认 question，
 * 否则保存落库 question、运行却按别的变量名采集，服务端取不到提示词。
 */
export function normalizeLlmPromptVariable(value: unknown): string {
  return stringValue(value, LLM_PROMPT_VARIABLE_DEFAULT)
}

function normalizeLlmConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const model = optionalModel(config.model)
  const fixedContext = optionalString(config.context ?? config.contextText)
  return withNextNodes({
    ...(optionalString(config.prompt) ? { prompt: optionalString(config.prompt) } : {}),
    promptVariable: normalizeLlmPromptVariable(config.promptVariable),
    ...(fixedContext ? { context: fixedContext } : {}),
    ...(optionalString(config.contextVariable) ? { contextVariable: optionalString(config.contextVariable) } : {}),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
    temperature: numberValue(config.temperature, 0.3),
    maxTokens: Math.max(0, Math.floor(numberValue(config.maxTokens, 1200))),
    structuredOutput: booleanValue(config.structuredOutput, false),
    reasoningTags: booleanValue(config.reasoningTags, false),
  }, nextNodes)
}

function normalizeTranslateConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const model = optionalModel(config.model)
  return withNextNodes({
    ...(optionalString(config.text) ? { text: optionalString(config.text) } : {}),
    textVariable: stringValue(config.textVariable ?? config.sourceVariable, 'transcription'),
    sourceLanguage: stringValue(config.sourceLanguage, 'auto'),
    targetLanguage: stringValue(config.targetLanguage, 'English'),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
    ...(optionalString(config.promptVersion) ? { promptVersion: optionalString(config.promptVersion) } : {}),
  }, nextNodes)
}

function normalizeSummaryConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const model = optionalModel(config.model)
  return withNextNodes({
    ...(optionalString(config.text) ? { text: optionalString(config.text) } : {}),
    textVariable: stringValue(config.textVariable ?? config.context, 'transcription'),
    language: stringValue(config.language, 'Chinese'),
    prompt: stringValue(config.prompt, 'Focus on action items'),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
    ...(optionalString(config.promptVersion) ? { promptVersion: optionalString(config.promptVersion) } : {}),
  }, nextNodes)
}

function normalizeEmbeddingConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const chunkSize = Math.max(1, Math.floor(numberValue(config.chunkSize, 512)))
  const overlap = Math.min(Math.max(0, Math.floor(numberValue(config.overlap, 128))), chunkSize - 1)

  return withNextNodes({
    provider: stringValue(config.provider, 'ollama'),
    model: stringValue(config.model, 'nomic-embed-text'),
    ...(optionalString(config.text) ? { text: optionalString(config.text) } : {}),
    textVariable: stringValue(config.textVariable, 'ocrText'),
    chunkSize,
    overlap,
    vectorStoreProvider: stringValue(config.vectorStoreProvider, 'memory'),
    vectorCollection: stringValue(config.vectorCollection ?? config.dataset, 'workflow-embeddings'),
  }, nextNodes)
}

function normalizePromptConfig(config: Record<string, unknown>, nextNodes: string[]) {
  return withNextNodes({
    prompt: stringValue(config.prompt, ''),
    negativePrompt: stringValue(config.negativePrompt, ''),
    ...(optionalString(config.stylePreset) ? { stylePreset: optionalString(config.stylePreset) } : {}),
    ...(optionalString(config.promptVersion) ? { promptVersion: optionalString(config.promptVersion) } : {}),
    ...(Array.isArray(config.tags) ? { tags: config.tags } : {}),
  }, nextNodes)
}

function normalizeImageGenerationConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const workflowJson = normalizeWorkflowJson(config.workflowJson)
  const sourceWorkflow = normalizeWorkflowJson(config.workflow)
  let seed = usesExactComfySeed(config) ? parseExactImageSeed(config.seed) : numberValue(config.seed, -1)
  if (seed === undefined) {
    if (hasExplicitComfySeedBinding(config)) throw new ComfySeedRangeError()
    // 没有绑定时旧数字不影响原图；无效的文本草稿也不得悄悄变成舍入过的固定种子。
    if (typeof config.seed === 'number') seed = numberValue(config.seed, -1)
  }
  return withNextNodes({
    ...(optionalString(config.connectionId) ? { connectionId: optionalString(config.connectionId) } : {}),
    provider: stringValue(config.provider, 'SD_WEBUI'),
    mode: stringValue(config.mode, 'txt2img'),
    ...(optionalString(config.prompt) ? { prompt: optionalString(config.prompt) } : {}),
    promptVariable: stringValue(config.promptVariable, 'prompt'),
    ...(optionalString(config.negativePrompt) ? { negativePrompt: optionalString(config.negativePrompt) } : {}),
    negativePromptVariable: stringValue(config.negativePromptVariable, 'negativePrompt'),
    ...(optionalString(config.sourceImage) ? { sourceImage: optionalString(config.sourceImage) } : {}),
    ...(optionalString(config.sourceImageVariable) ? { sourceImageVariable: optionalString(config.sourceImageVariable) } : {}),
    ...(seed === undefined ? {} : { seed }),
    steps: Math.max(1, Math.floor(numberValue(config.steps, 30))),
    cfgScale: numberValue(config.cfgScale, 7.5),
    // 可选枚举空白值统一为"未指定"：保留用户原值以保证保存往返无损，
    // 校验与执行载荷层按未指定处理。
    sampler: stringValue(config.sampler, ''),
    scheduler: stringValue(config.scheduler, ''),
    width: Math.max(64, Math.floor(numberValue(config.width, 1024))),
    height: Math.max(64, Math.floor(numberValue(config.height, 1024))),
    batchSize: Math.max(1, Math.floor(numberValue(config.batchSize, 1))),
    denoiseStrength: numberValue(config.denoiseStrength, 0.65),
    ...(optionalString(config.checkpoint) ? { checkpoint: optionalString(config.checkpoint) } : {}),
    ...(optionalString(config.vae) ? { vae: optionalString(config.vae) } : {}),
    ...(Array.isArray(config.lora) ? { lora: config.lora } : {}),
    ...(sourceWorkflow === undefined ? {} : { workflow: sourceWorkflow }),
    ...(workflowJson === undefined ? {} : { workflowJson }),
    ...(config.workflowBindings === undefined ? {} : { workflowBindings: cloneConfigValue(config.workflowBindings) }),
    ...(isRecord(config.comfyImport) ? { comfyImport: cloneConfigValue(config.comfyImport) } : {}),
    ...(optionalNumber(config.timeoutSeconds) ? { timeoutSeconds: optionalNumber(config.timeoutSeconds) } : {}),
    ...(isRecord(config.options) ? { options: config.options } : {}),
  }, nextNodes)
}

function normalizeUpscaleConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const workflowJson = normalizeWorkflowJson(config.workflowJson)
  let options = isRecord(config.options)
    ? cloneConfigValue(config.options) as Record<string, unknown>
    : undefined
  // 非空顶层绑定优先；顶层为 null/缺省时回退旧 options 格式，与后端一致。
  const workflowBindings = config.workflowBindings ?? options?.workflowBindings ?? config.workflowBindings
  if (workflowBindings !== undefined) {
    (options ??= {}).workflowBindings = cloneConfigValue(workflowBindings)
  }
  return withNextNodes({
    ...(optionalString(config.connectionId) ? { connectionId: optionalString(config.connectionId) } : {}),
    provider: stringValue(config.provider, 'COMFYUI'),
    ...(optionalString(config.sourceImage) ? { sourceImage: optionalString(config.sourceImage) } : {}),
    sourceImageVariable: stringValue(config.sourceImageVariable, 'sourceImage'),
    scale: Math.max(1, Math.floor(numberValue(config.scale, 2))),
    ...(optionalString(config.upscaler) ? { upscaler: optionalString(config.upscaler) } : {}),
    ...(isRecord(config.workflow) ? { workflow: config.workflow } : {}),
    ...(workflowJson === undefined ? {} : { workflowJson }),
    ...(workflowBindings === undefined ? {} : { workflowBindings: cloneConfigValue(workflowBindings) }),
    ...(optionalNumber(config.timeoutSeconds) ? { timeoutSeconds: optionalNumber(config.timeoutSeconds) } : {}),
    ...(options === undefined ? {} : { options }),
  }, nextNodes)
}

function normalizeSaveImageConfig(config: Record<string, unknown>, nextNodes: string[]) {
  return withNextNodes({
    imagesVariable: stringValue(config.imagesVariable, 'images'),
    ...(Array.isArray(config.images) ? { images: config.images } : {}),
  }, nextNodes)
}

function normalizeExportConfig(
  config: Record<string, unknown>,
  nextNodes: string[],
  deliveryConfig: Record<string, unknown> = {},
) {
  const requestedFormat = stringValue(config.format, 'MARKDOWN').toUpperCase()
  const format = requestedFormat === 'TXT' || requestedFormat === 'JSON' ? requestedFormat : 'MARKDOWN'
  const defaultFileName = format === 'JSON'
    ? 'workflow-summary.json'
    : format === 'TXT'
      ? 'workflow-summary.txt'
      : 'workflow-summary.md'
  const outputDirectory = optionalString(deliveryConfig.outputDirectory) ?? optionalString(config.outputDirectory)

  return withNextNodes({
    format,
    sourceVariable: stringValue(config.sourceVariable, 'summary'),
    fileName: stringValue(config.fileName, defaultFileName),
    ...(outputDirectory ? { outputDirectory } : {}),
  }, nextNodes)
}

function normalizeKnowledgeRetrievalConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const metadataFilter = optionalString(config.metadataFilter)
  if (metadataFilter) {
    try {
      const parsed = JSON.parse(metadataFilter) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('metadataFilter must be a JSON object')
      }
    } catch (error) {
      throw new Error(`knowledge retrieval metadataFilter is invalid: ${error instanceof Error ? error.message : 'invalid JSON'}`)
    }
  }
  return withNextNodes({
    datasetId: stringValue(config.datasetId ?? config.dataset, ''),
    ...(optionalString(config.queryText) ? { queryText: optionalString(config.queryText) } : {}),
    queryVariable: stringValue(config.queryVariable ?? config.query, 'question'),
    topK: Math.min(50, Math.max(1, Math.floor(numberValue(config.topK, 3)))),
    outputVariable: stringValue(config.outputVariable, 'retrievalContext'),
    ...(metadataFilter ? { metadataFilter } : {}),
  }, nextNodes)
}

function normalizeEndConfig(config: Record<string, unknown>, nextNodes: string[]) {
  if (typeof config.outputNameDraft === 'string') {
    throw new OutputNameConflictError()
  }
  const output = toRecord(config.output)
  const outputName = stringValue(config.outputName, 'result')
  const outputValue = config.outputValue !== undefined ? config.outputValue : config.value
  const editorOutputValue = outputValue === undefined || outputValue === '' ? 'completed' : outputValue
  const selectedOutputName = typeof config.outputName === 'string' && Object.hasOwn(output, config.outputName)
    ? config.outputName : outputName
  const editorFieldsPresent = config.outputName !== undefined
    || config.outputValue !== undefined
    || config.value !== undefined
  const editorMatchesPersistedOutput = Object.hasOwn(output, selectedOutputName)
    && (sameConfigValue(outputValue, output[selectedOutputName]) || sameConfigValue(editorOutputValue, output[selectedOutputName]))
  const outputToPersist = isRecord(config.output)
    && (!editorFieldsPresent || editorMatchesPersistedOutput)
    ? output
    : { [outputName]: editorOutputValue }

  return withNextNodes({
    output: outputToPersist,
    variables: toRecord(config.variables),
  }, nextNodes)
}

function sameConfigValue(left: unknown, right: unknown) {
  if (Object.is(left, right)) {
    return true
  }
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

function normalizeConditionConfig(
  config: Record<string, unknown>,
  nextNodes: string[],
  branchRouting?: BranchRoutingConfig,
) {
  return withNextNodes({
    variable: stringValue(config.variable ?? config.input, 'summary'),
    operator: stringValue(config.operator, 'EQUALS'),
    ...(config.value === undefined ? {} : { value: config.value }),
    trueBranch: stringValue(config.trueBranch, 'true'),
    falseBranch: stringValue(config.falseBranch, 'false'),
  }, nextNodes, branchRouting)
}

function normalizeAgentConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const model = optionalModel(config.model)
  return withNextNodes({
    ...(optionalString(config.task) ? { task: optionalString(config.task) } : {}),
    taskVariable: stringValue(config.taskVariable, 'question'),
    strategy: stringValue(config.strategy, 'plan'),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
    temperature: numberValue(config.temperature, 0.2),
    memory: booleanValue(config.memory, true),
  }, nextNodes)
}

function normalizeQuestionUnderstandConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const model = optionalModel(config.model)
  return withNextNodes({
    ...(optionalString(config.input) ? { input: optionalString(config.input) } : {}),
    inputVariable: stringValue(config.inputVariable, 'question'),
    language: stringValue(config.language, 'auto'),
    mode: stringValue(config.mode, 'intent'),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
  }, nextNodes)
}

function normalizeQuestionClassifierConfig(
  config: Record<string, unknown>,
  nextNodes: string[],
  branchRouting?: BranchRoutingConfig,
) {
  const model = optionalModel(config.model)

  return withNextNodes({
    inputVariable: stringValue(config.inputVariable ?? config.input, 'question'),
    routes: classifierRoutes(config),
    threshold: numberValue(config.threshold, 0.5),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
  }, nextNodes, branchRouting)
}

function normalizeHumanConfig(config: Record<string, unknown>, nextNodes: string[]) {
  return withNextNodes({
    reviewer: stringValue(config.reviewer, 'ops'),
    methods: stringValue(config.methods, 'webapp,telegram'),
    autoApprove: booleanValue(config.autoApprove, false),
  }, nextNodes)
}

export function normalizeLoopMaxIterations(kind: 'loop' | 'iteration', value: unknown) {
  return Math.max(0, Math.floor(numberValue(value, kind === 'iteration' ? 12 : 10)))
}

export function normalizeIterationConcurrency(value: unknown) {
  return Math.min(8, Math.max(1, Math.floor(numberValue(value, 1))))
}

function normalizeIterationConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const normalized = withNextNodes({
    ...(Array.isArray(config.bodyNodes) ? { bodyNodes: cloneConfigValue(config.bodyNodes) } : {}),
    itemVariable: stringValue(config.itemVariable, 'item'),
    indexVariable: stringValue(config.indexVariable, 'iterationIndex'),
    concurrency: normalizeIterationConcurrency(config.concurrency),
    failureStrategy: stringValue(config.failureStrategy, 'STOP'),
    inputVariable: stringValue(config.inputVariable ?? config.input, 'items'),
    outputVariable: stringValue(config.outputVariable ?? config.output, 'iterationItems'),
    maxIterations: normalizeLoopMaxIterations('iteration', config.maxIterations),
    parallel: booleanValue(config.parallel, true),
    maxParallelism: Math.max(1, Math.floor(numberValue(config.maxParallelism, 10))),
    errorMode: stringValue(config.errorMode, 'stop'),
    flattenOutput: booleanValue(config.flattenOutput, true),
  }, nextNodes)
  assertLoopBindingNames('ITERATION', normalized)
  return normalized
}

function normalizeLoopConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const normalized = withNextNodes({
    ...(Array.isArray(config.bodyNodes) ? { bodyNodes: cloneConfigValue(config.bodyNodes) } : {}),
    indexVariable: stringValue(config.indexVariable, 'loopIteration'),
    inputVariable: stringValue(config.inputVariable ?? config.input, 'state'),
    outputVariable: stringValue(config.outputVariable ?? config.output, 'loopState'),
    maxIterations: normalizeLoopMaxIterations('loop', config.maxIterations),
    stopWhen: stringValue(config.stopWhen, 'done'),
    parallel: booleanValue(config.parallel, true),
    maxParallelism: Math.max(1, Math.floor(numberValue(config.maxParallelism, 10))),
    errorMode: stringValue(config.errorMode, 'stop'),
    flattenOutput: booleanValue(config.flattenOutput, true),
  }, nextNodes)
  assertLoopBindingNames('LOOP', normalized)
  return normalized
}

function normalizeCodeConfig(config: Record<string, unknown>, nextNodes: string[]) {
  return withNextNodes({
    language: stringValue(config.language, 'python3'),
    code: stringValue(config.code, ''),
    outputVariable: stringValue(config.outputVariable, 'codeResult'),
  }, nextNodes)
}

function normalizeTemplateTransformConfig(config: Record<string, unknown>, nextNodes: string[]) {
  if (config.transformMode === 'structured') {
    return withNextNodes({
      transformMode: 'structured',
      mapping: toRecord(config.mapping),
      outputVariable: stringValue(config.outputVariable, 'mappedValue'),
      ...(typeof config.template === 'string' ? { template: config.template } : {}),
    }, nextNodes)
  }
  return withNextNodes({
    // 文本模板的边界空白也是输出内容；显式清空交给现有必填校验，不伪装成默认模板。
    template: typeof config.template === 'string' ? config.template : stringValue(config.template, '{{ arg1 }}'),
    outputVariable: stringValue(config.outputVariable, 'renderedText'),
    ...(config.mapping ? { transformMode: 'text', mapping: config.mapping } : {}),
  }, nextNodes)
}

function normalizeVariableAggregateConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const variables = stringList(config.variables)
  const fallbackVariable = optionalString(config.variable)

  return withNextNodes({
    variables: variables.length > 0 ? variables : fallbackVariable ? [fallbackVariable] : [],
    outputVariable: stringValue(config.outputVariable, 'merged'),
    strategy: stringValue(config.strategy, 'merge'),
  }, nextNodes)
}

/**
 * VARIABLE_ASSIGNER 的保存值。JSON 模式以编辑器里的最新原始文本为准：
 * 保存值必须是这段文本的解析结果；解析失败就阻止保存，绝不回落到内存里的
 * 旧 config.value，否则界面上写坏的 JSON 会被静默替换成上一次的合法值。
 * 没有原始文本的旧配置与导入数据继续沿用 config.value。
 */
function normalizeVariableAssignerValue(config: Record<string, unknown>) {
  const isJsonMode = typeof config.valueType === 'string' && config.valueType.trim().toUpperCase() === 'JSON'
  if (!isJsonMode || typeof config.valueJsonText !== 'string') {
    return config.value === undefined ? undefined : cloneConfigValue(config.value)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(config.valueJsonText)
  } catch {
    throw new Error('VARIABLE_ASSIGNER value must be valid JSON')
  }
  return cloneConfigValue(parsed)
}

function normalizeVariableAssignerConfig(config: Record<string, unknown>, nextNodes: string[]) {
  if (optionalString(config.valueValidationError)) {
    throw new Error('VARIABLE_ASSIGNER value must be valid JSON')
  }
  const value = normalizeVariableAssignerValue(config)
  return withNextNodes({
    variable: stringValue(config.variable, 'result'),
    ...(config.valueMode === undefined ? {} : { valueMode: stringValue(config.valueMode, '') }),
    ...(config.valueType === undefined ? {} : { valueType: stringValue(config.valueType, '') }),
    ...(value === undefined ? {} : { value }),
    ...(optionalString(config.sourceVariable) ? { sourceVariable: optionalString(config.sourceVariable) } : {}),
  }, nextNodes)
}

function normalizeParameterExtractorConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const model = optionalModel(config.model)
  return withNextNodes({
    ...(optionalString(config.input) ? { input: optionalString(config.input) } : {}),
    inputVariable: stringValue(config.inputVariable, 'text'),
    instruction: stringValue(config.instruction, 'Extract named parameters'),
    mode: stringValue(config.mode, 'structured'),
    ...(optionalString(config.provider) ? { provider: optionalString(config.provider) } : {}),
    ...(model ? { model } : {}),
  }, nextNodes)
}

function normalizeNotifyConfig(config: Record<string, unknown>, nextNodes: string[]) {
  const userId = optionalNumber(config.userId)
  return withNextNodes({
    ...(userId !== undefined && userId > 0 ? { userId } : {}),
    channel: stringValue(config.channel, 'WORKFLOW'),
    eventType: stringValue(config.eventType, 'WORKFLOW_COMPLETED'),
    payload: toRecord(config.payload),
  }, nextNodes)
}

function normalizeNodeConfig(
  node: WorkflowGraphNode,
  nodeType: BackendNodeType,
  nextNodes: string[],
  branchRouting?: BranchRoutingConfig,
  deliveryConfig: Record<string, unknown> = {},
) {
  const config = toRecord(node.data.config)

  if (Object.hasOwn(config, 'customDefinition')) {
    if (nodeType !== 'HTTP_REQUEST' && nodeType !== 'CODE') throw new Error('自定义模板只能用于 API 或代码节点')
    return withNextNodes({ customDefinition: cloneConfigValue(config.customDefinition),
      customInputs: cloneConfigValue(config.customInputs ?? {}), customValues: cloneConfigValue(config.customValues ?? {}),
      inputBindings: cloneConfigValue(config.inputBindings ?? {}),
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.maxOutputBytes !== undefined ? { maxOutputBytes: config.maxOutputBytes } : {}) }, nextNodes)
  }

  switch (nodeType) {
    case 'START':
      return normalizeStartConfig(config, nextNodes)
    case 'UPLOAD':
      return normalizeUploadConfig(config, nextNodes)
    case 'FFMPEG':
      return normalizeFfmpegConfig(config, nextNodes)
    case 'OCR':
      return normalizeOcrConfig(config, nextNodes)
    case 'HTTP_REQUEST':
      return normalizeHttpRequestConfig(config, nextNodes, branchRouting)
    case 'URL_FETCH':
      return normalizeUrlFetchConfig(config, nextNodes)
    case 'WHISPER':
      return normalizeWhisperConfig(config, nextNodes)
    case 'LLM':
      return normalizeLlmConfig(config, nextNodes)
    case 'TRANSLATE':
      return normalizeTranslateConfig(config, nextNodes)
    case 'SUMMARY':
      return normalizeSummaryConfig(config, nextNodes)
    case 'EMBEDDING':
      return normalizeEmbeddingConfig(config, nextNodes)
    case 'KNOWLEDGE_RETRIEVAL':
      return normalizeKnowledgeRetrievalConfig(config, nextNodes)
    case 'NOTIFY':
      return normalizeNotifyConfig(config, nextNodes)
    case 'PROMPT':
      return normalizePromptConfig(config, nextNodes)
    case 'IMAGE_GENERATION':
      return normalizeImageGenerationConfig(config, nextNodes)
    case 'UPSCALE':
      return normalizeUpscaleConfig(config, nextNodes)
    case 'SAVE_IMAGE':
      return normalizeSaveImageConfig(config, nextNodes)
    case 'EXPORT':
      return normalizeExportConfig(config, nextNodes, deliveryConfig)
    case 'END':
      return normalizeEndConfig(config, nextNodes)
    case 'CONDITION':
      return normalizeConditionConfig(config, nextNodes, branchRouting)
    case 'AGENT':
      return normalizeAgentConfig(config, nextNodes)
    case 'QUESTION_UNDERSTAND':
      return normalizeQuestionUnderstandConfig(config, nextNodes)
    case 'QUESTION_CLASSIFIER':
      return normalizeQuestionClassifierConfig(config, nextNodes, branchRouting)
    case 'HUMAN':
      return normalizeHumanConfig(config, nextNodes)
    case 'ITERATION':
      return normalizeIterationConfig(config, nextNodes)
    case 'LOOP':
      return normalizeLoopConfig(config, nextNodes)
    case 'SUBWORKFLOW':
      return {
        definitionId: numberValue(config.definitionId, 0),
        definitionVersion: numberValue(config.definitionVersion, 0),
        inputMappings: config.inputMappings ?? {},
        outputMappings: config.outputMappings ?? {},
        nextNodes,
      }
    case 'CODE':
      return normalizeCodeConfig(config, nextNodes)
    case 'TEMPLATE_TRANSFORM':
      return normalizeTemplateTransformConfig(config, nextNodes)
    case 'VARIABLE_AGGREGATE':
      return normalizeVariableAggregateConfig(config, nextNodes)
    case 'VARIABLE_ASSIGNER':
      return normalizeVariableAssignerConfig(config, nextNodes)
    case 'PARAMETER_EXTRACTOR':
      return normalizeParameterExtractorConfig(config, nextNodes)
  }
}

function buildNextNodeIndex(workflow: WorkflowDefinition) {
  return workflow.edges.reduce<Record<string, string[]>>((acc, edge) => {
    if (!edge.source || !edge.target) {
      return acc
    }

    acc[edge.source] = [...(acc[edge.source] ?? []), edge.target]
    return acc
  }, {})
}

function normalizedBranchLabel(value: unknown) {
  return stringValue(value).toLowerCase()
}

function branchKeysForNode(node: WorkflowGraphNode) {
  const config = toRecord(node.data.config)
  switch (node.data.kind) {
    case 'http-request':
      return stringValue(config.errorStrategy, 'FAIL').toUpperCase() === 'BRANCH' ? ['success', 'error'] : []
    case 'condition':
      return [
        stringValue(config.trueBranch, 'true'),
        stringValue(config.falseBranch, 'false'),
      ]
    case 'question-classifier':
      return classifierRoutes(config)
    default:
      return []
  }
}

function assignBranches(branchKeys: string[], edges: WorkflowGraphEdge[]) {
  const branches: Record<string, string> = {}
  const usedEdgeIndexes = new Set<number>()

  for (const branchKey of branchKeys) {
    const matchIndex = edges.findIndex((edge, index) =>
      !usedEdgeIndexes.has(index)
      && Boolean(edge.target)
      && normalizedBranchLabel(edge.label) === normalizedBranchLabel(branchKey))
    if (matchIndex >= 0) {
      branches[branchKey] = edges[matchIndex].target
      usedEdgeIndexes.add(matchIndex)
    }
  }

  let edgeIndex = 0
  for (const branchKey of branchKeys) {
    if (branches[branchKey]) {
      continue
    }
    while (edgeIndex < edges.length && usedEdgeIndexes.has(edgeIndex)) {
      edgeIndex += 1
    }
    const edge = edges[edgeIndex]
    if (edge?.target) {
      branches[branchKey] = edge.target
      usedEdgeIndexes.add(edgeIndex)
      edgeIndex += 1
    }
  }

  return branches
}

function buildBranchRoutingIndex(workflow: WorkflowDefinition) {
  const edgesBySource = workflow.edges.reduce<Record<string, WorkflowGraphEdge[]>>((acc, edge) => {
    if (!edge.source || !edge.target) {
      return acc
    }
    acc[edge.source] = [...(acc[edge.source] ?? []), edge]
    return acc
  }, {})

  return workflow.nodes.reduce<Record<string, BranchRoutingConfig>>((acc, node) => {
    const branchKeys = branchKeysForNode(node)
    if (branchKeys.length === 0) {
      return acc
    }
    const outgoingEdges = edgesBySource[node.id] ?? []
    const branches = node.data.kind === 'http-request'
      ? Object.fromEntries(branchKeys.flatMap((key) => {
          const matches = outgoingEdges.filter((edge) => normalizedBranchLabel(edge.label) === key)
          if (matches.length > 1) throw new Error(`HTTP ${key} 分支只能连接一个目标`)
          return matches.length === 1 ? [[key, matches[0]!.target]] : []
        }))
      : assignBranches(branchKeys, outgoingEdges)
    if (Object.keys(branches).length === 0) {
      return acc
    }
    acc[node.id] = {
      branches,
      ...(node.data.kind !== 'http-request' && outgoingEdges[0]?.target ? { defaultNext: outgoingEdges[0].target } : {}),
    }
    return acc
  }, {})
}

function buildExportDeliveryConfigIndex(workflow: WorkflowDefinition) {
  const nodesById = Object.fromEntries(workflow.nodes.map((node) => [node.id, node]))
  return workflow.edges.reduce<Record<string, Record<string, unknown>>>((acc, edge) => {
    const sourceNode = nodesById[edge.source]
    const targetNode = nodesById[edge.target]
    if (sourceNode?.data.kind !== 'export' || targetNode?.data.kind !== 'output') {
      return acc
    }

    const outputConfig = toRecord(targetNode.data.config)
    acc[sourceNode.id] = {
      ...(optionalString(outputConfig.outputDirectory) ? { outputDirectory: optionalString(outputConfig.outputDirectory) } : {}),
    }
    return acc
  }, {})
}

export function mapWorkflowToDefinitionDTO(workflow: WorkflowDefinition): WorkflowDefinitionDTO {
  const nextNodeIndex = buildNextNodeIndex(workflow)
  const branchRoutingIndex = buildBranchRoutingIndex(workflow)
  const exportDeliveryConfigIndex = buildExportDeliveryConfigIndex(workflow)

  return {
    name: workflow.name,
    description: workflow.description,
    ...(typeof workflow.projectId === 'number' && Number.isInteger(workflow.projectId) && workflow.projectId > 0
      ? { projectId: workflow.projectId }
      : {}),
    ...(typeof workflow.backendVersion === 'number' && Number.isInteger(workflow.backendVersion) && workflow.backendVersion > 0
      ? { version: workflow.backendVersion }
      : {}),
    nodes: workflow.nodes.map((node) => {
      const nodeType = toBackendNodeType(node)
      return {
        nodeId: node.id,
        nodeType,
        displayName: node.data.label,
        ...(validCanvasPosition(node.position) ? { position: validCanvasPosition(node.position) } : {}),
        config: normalizeNodeConfig(
          node,
          nodeType,
          nextNodeIndex[node.id] ?? [],
          branchRoutingIndex[node.id],
          exportDeliveryConfigIndex[node.id],
        ),
      }
    }),
  }
}
