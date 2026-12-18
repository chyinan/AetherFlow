<script setup lang="ts">
// pattern: Imperative Shell
import { Check, Hand, LoaderCircle, X, XCircle } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { toApiError } from '@/api/client/apiError'
import { approveHumanNode, type RuntimeExecutionSnapshot } from '@/api/modules/runtime'
import { useModalFocus } from '@/composables/useModalFocus'
import { humanApprovalTargetKey, pendingHumanApprovalTargets } from './humanApprovalSubmissions'
import type { HumanApprovalDetails } from '@/types/run'

export interface HumanApprovalTarget {
  instanceId: number | string
  nodeId: string
}

export interface HumanApprovalRequestView extends HumanApprovalTarget {
  nodeLabel: string
  details: HumanApprovalDetails
}

const props = withDefaults(defineProps<{
  request: HumanApprovalRequestView
  visible?: boolean
  onCompleted: (completion: { approved: boolean; snapshot: RuntimeExecutionSnapshot }, target: HumanApprovalTarget) => void | Promise<void>
}>(), { visible: true })

const emit = defineEmits<{
  close: []
}>()

const { t } = useI18n()
const panel = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const comment = ref('')
const error = ref<string | null>(null)
let generation = 0
type DisplacedFocus = { action: HTMLButtonElement; fallback: HTMLButtonElement }
let displacedFocus: DisplacedFocus | null = null

function forgetDisplacedFocus() {
  displacedFocus = null
}

const pendingDecision = computed(() => pendingHumanApprovalTargets.get(
  humanApprovalTargetKey(props.request.instanceId, props.request.nodeId),
))
const isSubmitting = computed(() => pendingDecision.value !== undefined)

function recordFocusIntent(event: FocusEvent) {
  if (displacedFocus && event.target !== displacedFocus.fallback) displacedFocus = null
}

// 决策按钮禁用前，把焦点交给仍可用的关闭按钮，并允许滚动使它可见。
watch(isSubmitting, (submitting) => {
  if (!submitting || !panel.value) return
  const focused = document.activeElement
  const fallback = closeButton.value
  if (fallback && focused instanceof HTMLButtonElement && panel.value.contains(focused)
    && focused.matches('[data-action="approve"], [data-action="reject"]')) {
    displacedFocus = { action: focused, fallback }
    fallback.focus()
  }
}, { flush: 'sync' })

// 同一个弹窗可被下一审批复用，意见、等待和回执都必须属于原始目标。
watch([() => String(props.request.instanceId), () => props.request.nodeId], () => {
  generation += 1
  forgetDisplacedFocus()
  comment.value = ''
  error.value = null
}, { flush: 'sync' })

function close() {
  generation += 1
  forgetDisplacedFocus()
  comment.value = ''
  error.value = null
  emit('close')
}

// 首次可见时，等 Teleport 挂载面板后再捕获和接管焦点。
useModalFocus(computed(() => props.visible && panel.value !== null), panel, close)

onBeforeUnmount(() => { generation += 1; forgetDisplacedFocus() })

function errorMessage(value: unknown) {
  return toApiError(value, 'runtime').message
}

async function submit(approved: boolean) {
  const request = props.request
  // Keep this callback across the request even if navigation unmounts this dialog.
  const onCompleted = props.onCompleted
  const target: HumanApprovalTarget = { instanceId: request.instanceId, nodeId: request.nodeId }
  const targetKey = humanApprovalTargetKey(target.instanceId, target.nodeId)
  if (pendingHumanApprovalTargets.has(targetKey)) {
    return
  }

  const current = generation
  const isCurrent = () => current === generation
    && String(props.request.instanceId) === String(target.instanceId)
    && props.request.nodeId === target.nodeId
  forgetDisplacedFocus()
  pendingHumanApprovalTargets.set(targetKey, approved ? 'approve' : 'reject')
  error.value = null
  let retryFocus: DisplacedFocus | null = null
  try {
    const snapshot = await approveHumanNode(target.instanceId, target.nodeId, {
      approved,
      comment: comment.value.trim() || undefined,
      reviewer: request.details.reviewer,
      method: 'webapp',
    })
    // The response remains authoritative for its original node even if this
    // dialog and its page have been unmounted. The handler verifies the selected
    // run and target before reconciling state.
    void onCompleted({ approved, snapshot }, target)
  } catch (cause) {
    if (isCurrent()) {
      error.value = errorMessage(cause)
      retryFocus = displacedFocus
    }
  } finally {
    pendingHumanApprovalTargets.delete(targetKey)
  }
  if (!retryFocus) return
  await nextTick()
  // 只修复被提交暂时挪到「关闭」的焦点，不抢回用户后来选择的焦点。
  if (isCurrent() && props.visible && !isSubmitting.value && displacedFocus === retryFocus
    && document.activeElement === retryFocus.fallback && panel.value?.contains(retryFocus.action)) {
    retryFocus.action.focus()
  }
}
</script>

<template>
  <Teleport v-if="props.visible" to="body">
    <div
      class="fixed inset-0 z-[80] grid place-items-center bg-slate-950/55 p-4 backdrop-blur-sm"
      role="presentation"
      @click.self="close"
    >
      <section
        ref="panel"
        class="max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto overscroll-contain rounded-2xl border border-app-border bg-white shadow-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="human-approval-title"
        tabindex="-1"
        @focusin="recordFocusIntent"
      >
        <header class="flex items-start justify-between gap-4 border-b border-app-border px-5 py-4">
          <div class="flex min-w-0 items-start gap-3">
            <span class="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary">
              <Hand class="h-5 w-5" />
            </span>
            <div class="min-w-0">
              <p id="human-approval-title" class="text-base font-semibold text-text-primary">{{ t('runs.approval.title') }}</p>
              <p class="mt-1 truncate text-sm text-text-secondary">{{ props.request.nodeLabel }}</p>
            </div>
          </div>
          <button
            ref="closeButton"
            type="button"
            class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-text-muted transition hover:bg-app-bg2 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            :aria-label="t('runs.approval.close')"
            @click="close"
          >
            <X class="h-4 w-4" />
          </button>
        </header>

        <div class="space-y-4 p-5">
          <div class="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
            <p class="text-sm font-semibold text-amber-900">{{ t('runs.approval.pending') }}</p>
            <p class="mt-1 text-xs leading-5 text-amber-800">{{ t('runs.approval.pendingHint') }}</p>
          </div>

          <dl class="grid grid-cols-2 gap-3 rounded-xl border border-app-border bg-app-bg2 p-4 text-sm">
            <div>
              <dt class="text-xs text-text-muted">{{ t('runs.approval.reviewer') }}</dt>
              <dd class="mt-1 font-medium text-text-primary">{{ props.request.details.reviewer || t('runs.approval.unassigned') }}</dd>
            </div>
            <div>
              <dt class="text-xs text-text-muted">{{ t('runs.approval.method') }}</dt>
              <dd class="mt-1 font-medium text-text-primary">{{ props.request.details.method || 'webapp' }}</dd>
            </div>
          </dl>

          <label class="block">
            <span class="mb-2 block text-sm font-medium text-text-secondary">{{ t('runs.approval.comment') }}</span>
            <textarea
              v-model="comment"
              rows="3"
              maxlength="2000"
              class="w-full resize-y rounded-lg border border-app-border bg-white px-3 py-2 text-sm text-text-primary outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20"
              :placeholder="t('runs.approval.commentPlaceholder')"
            />
          </label>

          <p v-if="error" role="alert" class="rounded-lg border border-status-error/30 bg-red-50 px-3 py-2 text-sm text-status-error">
            {{ error }}
          </p>
        </div>

        <footer class="flex flex-wrap justify-end gap-2 border-t border-app-border px-5 py-4">
          <button
            type="button"
            data-action="reject"
            class="inline-flex items-center gap-2 rounded-lg border border-status-error/30 bg-white px-3 py-2 text-sm font-semibold text-status-error transition hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="isSubmitting"
            @click="submit(false)"
          >
            <LoaderCircle v-if="pendingDecision === 'reject'" class="h-4 w-4 animate-spin" />
            <XCircle v-else class="h-4 w-4" />
            {{ t(pendingDecision === 'reject' ? 'runs.approval.submittingReject' : 'runs.approval.reject') }}
          </button>
          <button
            type="button"
            data-action="approve"
            class="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-white transition hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="isSubmitting"
            @click="submit(true)"
          >
            <LoaderCircle v-if="pendingDecision === 'approve'" class="h-4 w-4 animate-spin" />
            <Check v-else class="h-4 w-4" />
            {{ t(pendingDecision === 'approve' ? 'runs.approval.submittingApprove' : 'runs.approval.approve') }}
          </button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>
