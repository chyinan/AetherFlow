<script setup lang="ts">
// pattern: Imperative Shell
import {
  BookOpen,
  Brain,
  Braces,
  CheckCircle2,
  Code2,
  Copy,
  Database,
  Film,
  FileText,
  GitBranch,
  Hand,
  Languages,
  MessageSquare,
  Mic,
  Plus,
  Repeat2,
  RotateCcw,
  Send,
  Sparkles,
  Split,
  Trash2,
  Upload,
  Variable,
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Handle, Position } from '@vue-flow/core'

import { normalizeIterationConcurrency, normalizeLoopMaxIterations } from '@/api/mappers/workflowMapper'
import StatusBadge from '@/components/ui/StatusBadge.vue'
import type { WorkflowNodeData, WorkflowNodeKind } from '@/types/workflow'
import { workflowNodeLabel } from '@/utils/workflowNodeLabel'

const props = defineProps<{
  id: string
  data: WorkflowNodeData
  selected?: boolean
}>()

const emit = defineEmits<{
  addAfter: [nodeId: string, event: MouseEvent]
  select: [nodeId: string]
  duplicateNode: [nodeId: string]
  deleteNode: [nodeId: string]
}>()

const { t } = useI18n()

const iconMap: Record<WorkflowNodeKind, Component> = {
  start: Upload,
  prompt: Sparkles,
  'image-generation': Sparkles,
  upscale: Film,
  'save-image': FileText,
  'url-fetch': BookOpen,
  'http-request': Send,
  upload: Upload,
  whisper: Mic,
  llm: Brain,
  ffmpeg: Film,
  translate: Languages,
  summary: MessageSquare,
  embedding: Database,
  'knowledge-retrieval': BookOpen,
  notify: Send,
  export: FileText,
  output: MessageSquare,
  agent: Brain,
  'question-understand': MessageSquare,
  'question-classifier': Split,
  condition: GitBranch,
  human: Hand,
  iteration: Repeat2,
  loop: RotateCcw,
  subworkflow: GitBranch,
  code: Code2,
  'template-transform': FileText,
  'variable-aggregate': Database,
  'document-extractor': FileText,
  'variable-assigner': Variable,
  'parameter-extractor': Braces,
}

const icon = computed(() => iconMap[props.data.kind])
const isActive = computed(() => props.selected || props.data.status === 'running')
const displayLabel = computed(() => workflowNodeLabel(props.data, t(`workflow.catalog.items.${props.data.kind}.label`)))
const displayDescription = computed(() => t(`workflow.catalog.items.${props.data.kind}.description`))

function configText(key: string, fallback: string) {
  const value = props.data.config[key]
  return typeof value === 'string' && value.trim() ? value : fallback
}

const nodeRows = computed(() => {
  switch (props.data.kind) {
    case 'iteration':
    case 'loop': {
      const kind = props.data.kind
      const body = Array.isArray(props.data.config.bodyNodes) ? props.data.config.bodyNodes : []
      const labels = body.slice(0, 3).map((node: Record<string, unknown>, index: number) => `${index + 1}. ${String(node.displayName ?? node.nodeType ?? '步骤')}`)
      return [
        t(kind === 'iteration' ? 'workflow.nodeCard.iterationSaveSummary' : 'workflow.nodeCard.loopSaveSummary', {
          steps: body.length,
          limit: normalizeLoopMaxIterations(kind, props.data.config.maxIterations),
        }),
        ...(kind === 'iteration'
          ? [t('workflow.nodeCard.iterationSaveConcurrency', { limit: normalizeIterationConcurrency(props.data.config.concurrency) })]
          : []),
        ...labels,
        ...(body.length > 3 ? [`另 ${body.length - 3} 步…`] : []),
      ]
    }
    case 'question-classifier':
      return [
        configText('class1', t('workflow.nodeCard.class', { index: 1 })),
        configText('class2', t('workflow.nodeCard.class', { index: 2 })),
      ]
    case 'condition':
      return [
        t('workflow.nodeCard.conditionMatched', { branch: String(props.data.config.trueBranch ?? 'true') }),
        t('workflow.nodeCard.conditionUnmatched', { branch: String(props.data.config.falseBranch ?? 'false') }),
      ]
    case 'agent':
      {
        const strategy = configText('strategy', '')
        return [strategy
          ? t('workflow.nodeCard.agentStrategy', { strategy })
          : t('workflow.nodeCard.agentNotSet')]
      }
    default:
      return []
  }
})
</script>

<template>
  <div
    class="group relative w-[244px] rounded-lg border bg-white shadow-sm transition"
    :class="isActive ? 'border-primary shadow-node' : 'border-app-border hover:border-primary/30 hover:shadow-node'"
    @click.stop="emit('select', id)"
  >
    <Handle type="target" :position="Position.Left" class="!h-3 !w-3 !border-2 !border-white !bg-primary" />
    <div class="border-b border-app-border p-3">
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-primary-soft text-primary">
            <component :is="icon" class="h-4 w-4" />
          </span>
          <div class="min-w-0">
            <p class="truncate text-sm font-semibold text-text-primary">{{ displayLabel }}</p>
            <p class="truncate text-[11px] text-text-muted">{{ data.kind }}</p>
          </div>
        </div>
        <StatusBadge :status="data.status" />
      </div>
      <p class="mt-2 line-clamp-2 text-xs leading-5 text-text-secondary">{{ displayDescription }}</p>
    </div>

    <div class="space-y-2 p-3">
      <template v-if="nodeRows.length > 0">
        <div v-for="row in nodeRows" :key="row" class="rounded-md bg-app-muted px-2 py-1.5 text-xs font-semibold text-text-secondary">
          {{ row }}
        </div>
      </template>
      <template v-else>
        <div class="flex items-center justify-between text-[11px] text-text-muted">
          <span>{{ t('common.inputs') }}</span>
          <span>{{ data.inputs.length }}</span>
        </div>
        <div class="flex flex-wrap gap-1">
          <span v-for="input in data.inputs" :key="input" class="rounded bg-app-muted px-1.5 py-0.5 text-[11px] text-text-secondary">
            {{ input }}
          </span>
        </div>
      </template>
      <div class="flex items-center gap-1 text-[11px] text-text-secondary">
        <CheckCircle2 class="h-3 w-3 text-status-success" />
        <span class="truncate">{{ data.runtime?.lastResult ?? t('workflow.waiting') }}</span>
      </div>
    </div>

    <div class="flex items-center justify-between border-t border-app-border px-2 py-1.5 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100">
      <button
        type="button"
        class="nokey grid h-7 w-7 place-items-center rounded text-text-muted hover:bg-app-muted hover:text-primary"
        :title="t('workflow.addNextNode')"
        :aria-label="t('workflow.addNextNode')"
        @click.stop="emit('addAfter', id, $event)"
      >
        <Plus class="h-3.5 w-3.5" />
      </button>
      <div class="flex items-center gap-1">
        <button
          type="button"
          class="nokey grid h-7 w-7 place-items-center rounded text-text-muted hover:bg-app-muted hover:text-primary"
          :title="t('workflow.duplicateNode')"
          :aria-label="t('workflow.duplicateNode')"
          @click.stop="emit('duplicateNode', id)"
        >
          <Copy class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="nokey grid h-7 w-7 place-items-center rounded text-text-muted hover:bg-red-50 hover:text-status-error"
          :title="t('workflow.deleteNode')"
          :aria-label="t('workflow.deleteNode')"
          @click.stop="emit('deleteNode', id)"
        >
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
    <Handle type="source" :position="Position.Right" class="!h-3 !w-3 !border-2 !border-white !bg-primary" />
  </div>
</template>
