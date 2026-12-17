<script setup lang="ts">
// pattern: Imperative Shell
import { Activity, Bot, Boxes, Edit3, FolderKanban, MessagesSquare, Plus, Trash2, Workflow } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { isNavigationFailure, NavigationFailureType, useRouter, type RouteLocationNormalizedLoaded } from 'vue-router'

import StatusBadge from '@/components/ui/StatusBadge.vue'
import { useModalFocus } from '@/composables/useModalFocus'
import { useDifyStore } from '@/stores/difyStore'
import { useFileStore } from '@/stores/fileStore'
import { useProjectStore } from '@/stores/projectStore'
import { useRunStore } from '@/stores/runStore'
import type { ProjectHealth, ProjectSummary } from '@/types/project'
import type { WorkflowSummary } from '@/types/workflow'
import { observeWorkflowNavigation, pendingWorkflowNavigation } from '@/utils/workflowNavigation'

const projectStore = useProjectStore()
const difyStore = useDifyStore()
const runStore = useRunStore()
const fileStore = useFileStore()
const router = useRouter()
const { t, locale } = useI18n()
const projectDetailsLabels: Record<string, string> = {
  'zh-CN': '项目详情',
  'en-US': 'Project details',
  'ja-JP': 'プロジェクト詳細',
}
const projectDetailsLabel = computed(() => projectDetailsLabels[locale.value] ?? 'Project details')

const totals = computed(() => {
  return projectStore.projects.reduce(
    (acc, project) => {
      const metrics = projectStore.projectMetrics(project.id)
      acc.workflows += metrics?.workflowCount ?? project.workflowCount
      acc.runs += metrics?.activeRunCount ?? project.activeRunCount
      acc.files += metrics?.fileCount ?? project.fileCount
      acc.queueDepth += metrics?.queueDepth ?? project.queueDepth
      acc.knowledge += metrics?.knowledgeCount ?? project.knowledgeCount
      return acc
    },
    { workflows: 0, runs: 0, files: 0, queueDepth: 0, knowledge: 0 },
  )
})

const healthClass: Record<ProjectHealth, string> = {
  healthy: 'border-status-success/20 bg-green-50 text-status-success',
  attention: 'border-status-warning/25 bg-amber-50 text-status-warning',
  idle: 'border-app-border bg-app-muted text-text-secondary',
}

const showCreatePanel = ref(false)
const draftName = ref('')
const draftScenario = ref<ProjectSummary['scenario']>('media')
const creatingProject = ref(false)
const createProjectFailed = ref(false)
const checkingCreatedProjects = ref(false)
const createProjectCheckFailed = ref(false)
const createProjectBusy = computed(() => creatingProject.value || checkingCreatedProjects.value)
let createProjectGeneration = 0
let createdProjectFocusId: string | undefined
const showWorkflowPanel = ref(false)
const workflowDraftName = ref('')
const workflowDraftProjectId = ref('')
const workflowDraftId = ref('')
const renamingWorkflow = ref(false)
const renameWorkflowFailed = ref(false)
const workflowOpenFailed = ref(false)
const workflowEditorOpening = shallowRef<{
  from: RouteLocationNormalizedLoaded
  target: string
  navigation: ReturnType<typeof observeWorkflowNavigation>
} | null>(null)
const workflowDraftBusy = computed(() => renamingWorkflow.value || workflowEditorOpening.value !== null)
type SavedWorkflowTarget = { projectId: string; workflowId: string; name: string; source: 'latest' | 'row' }
type SavedWorkflowOpening = SavedWorkflowTarget & { path: string; phase: 'opening' | 'failed'; showRetry: boolean }
const savedWorkflowOpening = shallowRef<SavedWorkflowOpening | null>(null)
watch(() => pendingWorkflowNavigation(router), (navigation) => {
  if (navigation && savedWorkflowOpening.value && navigation.fullPath !== savedWorkflowOpening.value.path) {
    savedWorkflowOpening.value = null
  }
}, { flush: 'sync' })
onBeforeUnmount(() => { savedWorkflowOpening.value = null })
let workflowPanelGeneration = 0
const projectsLoaded = ref(false)
const projectsHeading = ref<HTMLElement | null>(null)
const emptyProjectCreateButton = ref<HTMLButtonElement | null>(null)
const projectCards = ref<HTMLElement[]>([])
const projectRetryButton = ref<HTMLButtonElement | null>(null)
// store 开始回读就会清除错误；保留旧提示和同一按钮，直到当前列表回读结束。
const projectLoadNotice = computed<string | null>((previous) => (
  projectStore.loadError ?? (projectStore.loading ? previous ?? null : null)
))
const createProjectDialog = ref<HTMLElement | null>(null)
const workflowDialog = ref<HTMLElement | null>(null)
const projectDialogOpen = computed(() => showCreatePanel.value || showWorkflowPanel.value)
type DeleteFocus = { projectId: string; trigger: HTMLButtonElement; row: HTMLElement; release: () => void }
const deleteFocus = new Map<string, DeleteFocus>()

onBeforeUnmount(() => deleteFocus.forEach(focus => focus.release()))

useModalFocus(showWorkflowPanel, workflowDialog, dismissWorkflowPanel)

watch(projectLoadNotice, (notice) => {
  const button = projectRetryButton.value
  // 只在成功移除重试条前接回它仍持有的焦点，不干扰其他控件或弹框。
  if (!notice && button && document.activeElement === button && document.hasFocus() && !projectDialogOpen.value) {
    projectsHeading.value?.focus()
  }
})

const firstProject = computed(() => projectStore.projects[0])

function projectCreationFocusTarget(projectId = firstProject.value?.id) {
  if (projectDialogOpen.value) return
  // 卡片不会响应长按 Enter 的重复事件，下一次 Tab 才进入该项目的操作。
  return projectCards.value.find(card => card.dataset.projectId === projectId) ?? projectsHeading.value
}

useModalFocus(showCreatePanel, createProjectDialog, closeCreateProject, (opener) => {
  if (opener?.dataset.action === 'create-project') return projectCreationFocusTarget(createdProjectFocusId)
})

watch(firstProject, (project, previous) => {
  const opener = emptyProjectCreateButton.value
  if (!project || previous || !opener || projectDialogOpen.value || document.activeElement !== opener) return
  // 等待时关闭可还原入口，但较晚的成功仍可能让空状态和入口一起消失。
  void nextTick(() => {
    if (!opener.isConnected && document.activeElement === document.body && document.hasFocus()) {
      projectCreationFocusTarget(project.id)?.focus()
    }
  })
})
const workflowCount = computed(() => {
  if (projectStore.workflowSummaries.length > 0) {
    return projectStore.workflowSummaries.length
  }
  return projectStore.projects.reduce((count, project) => count + workflowsFor(project).length, 0)
})
const showNoProjects = computed(() => (
  projectsLoaded.value
  && !projectStore.loading
  && !projectStore.loadError
  && projectStore.projects.length === 0
))
const showNoWorkflows = computed(() => (
  projectsLoaded.value
  && !projectStore.loading
  && !projectStore.loadError
  && projectStore.projects.length > 0
  && workflowCount.value === 0
))

function metricsFor(project: ProjectSummary) {
  return projectStore.projectMetrics(project.id) ?? {
    workflowCount: project.workflowCount,
    activeRunCount: project.activeRunCount,
    fileCount: project.fileCount,
    queueDepth: project.queueDepth,
    knowledgeCount: project.knowledgeCount,
    lastRunStatus: project.lastRunStatus,
  }
}

function workflowsFor(project: ProjectSummary) {
  return projectStore.projectWorkflows(project.id)
}

function openCreateProject() {
  createProjectGeneration += 1
  createdProjectFocusId = undefined
  creatingProject.value = false
  checkingCreatedProjects.value = false
  createProjectCheckFailed.value = false
  createProjectFailed.value = false
  draftName.value = t('projects.defaultProjectName')
  draftScenario.value = 'media'
  showCreatePanel.value = true
}

function closeCreateProject() {
  createProjectGeneration += 1
  showCreatePanel.value = false
  creatingProject.value = false
  checkingCreatedProjects.value = false
  createProjectCheckFailed.value = false
  createProjectFailed.value = false
}
onBeforeUnmount(closeCreateProject)

function openCreateWorkflow(project: ProjectSummary) {
  dismissWorkflowPanel()
  workflowDraftProjectId.value = project.id
  workflowDraftId.value = ''
  workflowDraftName.value = `${project.name}${t('projects.workflowSuffix')}`
  projectStore.selectProject(project.id)
  showWorkflowPanel.value = true
}

function openRenameWorkflow(project: ProjectSummary, workflow: WorkflowSummary) {
  dismissWorkflowPanel()
  workflowDraftProjectId.value = project.id
  workflowDraftId.value = workflow.id
  workflowDraftName.value = workflow.name
  projectStore.selectProject(project.id)
  showWorkflowPanel.value = true
}

function closeWorkflowPanel() {
  workflowPanelGeneration += 1
  showWorkflowPanel.value = false
  renamingWorkflow.value = false
  renameWorkflowFailed.value = false
  workflowEditorOpening.value = null
  workflowOpenFailed.value = false
}
onBeforeUnmount(closeWorkflowPanel)

function dismissWorkflowPanel() {
  const opening = workflowEditorOpening.value
  closeWorkflowPanel()
  if (!opening || router.currentRoute.value !== opening.from) return
  const pending = opening.navigation.pending
  // 重选当前地址仅撤销本草稿尚未提交的路由，不增加历史条目，也不覆盖更晚的目的地。
  if (!pending || pending.fullPath === opening.target) {
    void router.replace(opening.from.fullPath).catch(() => {})
  }
}

async function submitWorkflowDraft() {
  const name = workflowDraftName.value.trim()
  const projectId = workflowDraftProjectId.value
  const workflowId = workflowDraftId.value
  if (!showWorkflowPanel.value || !name || !projectId || workflowDraftBusy.value) {
    return
  }

  if (workflowId) {
    const generation = workflowPanelGeneration
    renamingWorkflow.value = true
    renameWorkflowFailed.value = false
    try {
      await projectStore.renameProjectWorkflow(projectId, workflowId, name, { backgroundRefresh: true })
      // 关闭或重开不取消已提交的保存；旧回执不能接管当前草稿。
      if (generation === workflowPanelGeneration) closeWorkflowPanel()
    } catch {
      if (generation === workflowPanelGeneration) renameWorkflowFailed.value = true
    } finally {
      if (generation === workflowPanelGeneration) renamingWorkflow.value = false
    }
    return
  }

  const target = { path: '/workflows/new', query: { projectId, name } }
  const opening = {
    from: router.currentRoute.value,
    target: router.resolve(target).fullPath,
    navigation: observeWorkflowNavigation(router),
  }
  workflowEditorOpening.value = opening
  workflowOpenFailed.value = false
  try {
    const failure = await router.push(target)
    if (workflowEditorOpening.value !== opening) return
    if (!failure && router.currentRoute.value.fullPath === opening.target) closeWorkflowPanel()
    else if (router.currentRoute.value === opening.from) workflowOpenFailed.value = true
  } catch {
    if (workflowEditorOpening.value === opening && router.currentRoute.value === opening.from) {
      workflowOpenFailed.value = true
    }
  } finally {
    if (workflowEditorOpening.value === opening) workflowEditorOpening.value = null
  }
}

function parkDeleteFocus(projectId: string, workflowId: string, trigger: HTMLButtonElement) {
  const row = trigger.closest<HTMLElement>('[data-workflow-row]')
  if (!row) return
  // 删除按钮等待时会禁用；将焦点停在非操作的行上，避免持续按 Enter 激活另一个控件。
  row.focus()
  if (document.activeElement !== row) return

  const focus: DeleteFocus = {
    projectId,
    trigger,
    row,
    release: () => {
      row.removeEventListener('blur', focus.release)
      if (deleteFocus.get(workflowId) === focus) deleteFocus.delete(workflowId)
    },
  }
  deleteFocus.set(workflowId, focus)
  row.addEventListener('blur', focus.release, { once: true })
  return focus
}

function moveFocusBeforeWorkflowRowRemoval(project: ProjectSummary, workflowId: string) {
  // 独立的列表更新可能先移除本行；不能将它当成本次删除成功。
  if (projectStore.deletingWorkflowIds[workflowId] || projectStore.workflowDeleteErrors[workflowId]) return
  const focus = deleteFocus.get(workflowId)
  if (!focus || focus.projectId !== project.id || document.activeElement !== focus.row || !document.hasFocus()) return
  const card = focus.row.closest('article')
  if (!card) return

  const rows = [...card.querySelectorAll<HTMLElement>('[data-workflow-row]')]
  const index = rows.indexOf(focus.row)
  const survivingIds = new Set(workflowsFor(project).map(workflow => workflow.id))
  // 此时旧行仍在 DOM；只在同一卡片中查找更新后仍可继续操作的行。
  const neighbor = [...rows.slice(index + 1), ...rows.slice(0, index).reverse()].find(item => {
    const id = item.dataset.workflowRow
    return id && survivingIds.has(id) && !projectStore.deletingWorkflowIds[id]
  })
  const target = neighbor ?? card
  target.focus()
}

function preventRepeatedWorkflowDelete(event: KeyboardEvent) {
  // 请求已失败并恢复焦点时，重试应等待一次新的按键，而不是长按 Enter 的重复事件。
  if (event.repeat) event.preventDefault()
}

async function deleteWorkflow(project: ProjectSummary, workflow: WorkflowSummary, event: MouseEvent) {
  if (projectStore.deletingWorkflowIds[workflow.id]) return
  const trigger = event.currentTarget
  const triggerHadFocus = trigger instanceof HTMLButtonElement && trigger === document.activeElement
  const confirmed = window.confirm(t('projects.deleteWorkflowConfirm', { name: workflow.name }))
  if (!confirmed) return

  const focus = triggerHadFocus && (document.activeElement === trigger || document.activeElement === document.body)
    ? parkDeleteFocus(project.id, workflow.id, trigger)
    : undefined
  let failed = false
  try {
    await projectStore.deleteProjectWorkflow(project.id, workflow.id)
    const opening = savedWorkflowOpening.value
    if (opening?.projectId === project.id && opening.workflowId === workflow.id) {
      savedWorkflowOpening.value = null
      if (opening.phase === 'opening' && pendingWorkflowNavigation(router)?.fullPath === opening.path) {
        // 已确认删除，只取消仍在等待的同目标导航，不影响用户较新的其他跳转。
        await router.replace(router.currentRoute.value.fullPath)
      }
    }
  } catch {
    // store 保留目标行及可重试提示；离页后的失败也不泄漏到组件事件边界。
    failed = true
  } finally {
    if (focus) {
      await nextTick()
      if (failed && deleteFocus.get(workflow.id) === focus && document.activeElement === focus.row
        && document.hasFocus() && focus.trigger.isConnected && !focus.trigger.disabled) {
        focus.trigger.focus()
      }
      focus.release()
    }
  }
}

async function submitCreate() {
  const name = draftName.value.trim()
  if (!name || createProjectBusy.value) {
    return
  }
  const generation = createProjectGeneration
  creatingProject.value = true
  createProjectCheckFailed.value = false
  createProjectFailed.value = false
  try {
    const project = await projectStore.createProject({ name, scenario: draftScenario.value })
    // 已提交请求仍可能创建成功；旧回执只补充列表，不接管新弹框或页面选择。
    if (generation !== createProjectGeneration) return
    projectStore.selectProject(project.id)
    createdProjectFocusId = project.id
    showCreatePanel.value = false
  } catch {
    if (generation === createProjectGeneration) createProjectFailed.value = true
  } finally {
    if (generation === createProjectGeneration) creatingProject.value = false
  }
}

async function checkCreatedProjects() {
  if (!createProjectFailed.value || createProjectBusy.value) return
  const generation = createProjectGeneration
  checkingCreatedProjects.value = true
  createProjectCheckFailed.value = false
  try {
    // 创建回执丢失不代表未创建；这里只回读目录，不按名称猜测身份或再次提交。
    const requestId = projectStore.loadRequestId + 1
    await projectStore.loadProjects()
    if (generation !== createProjectGeneration || requestId !== projectStore.loadRequestId) return
    // 项目目录成功即可查看；附带的工作流目录警告由列表原有提示继续展示。
    showCreatePanel.value = false
  } catch {
    if (generation === createProjectGeneration) createProjectCheckFailed.value = true
  } finally {
    if (generation === createProjectGeneration) {
      checkingCreatedProjects.value = false
      projectsLoaded.value = true
    }
  }
}

async function openSavedWorkflow(target: SavedWorkflowTarget, showRetry = false) {
  const route = { path: `/workflows/${target.workflowId}` }
  const path = router.resolve(route).fullPath
  if (savedWorkflowOpening.value?.phase === 'opening' && savedWorkflowOpening.value.path === path) return

  const from = router.currentRoute.value
  observeWorkflowNavigation(router)
  const opening: SavedWorkflowOpening = { ...target, path, phase: 'opening', showRetry }
  savedWorkflowOpening.value = opening
  projectStore.selectProject(target.projectId)

  function finish(failed: boolean) {
    if (savedWorkflowOpening.value !== opening) return
    savedWorkflowOpening.value = failed && router.currentRoute.value === from
      ? { ...opening, phase: 'failed', showRetry: true } : null
  }

  try {
    const failure = await router.push(route)
    finish(isNavigationFailure(failure, NavigationFailureType.aborted))
  } catch {
    // 懒加载失败时留在原入口；更新的导航或离页后不再回写错误。
    finish(true)
  }
}

function openLatestWorkflow(project: ProjectSummary) {
  const workflow = workflowsFor(project)[0]
  if (workflow) {
    void openSavedWorkflow({ projectId: project.id, workflowId: workflow.id, name: workflow.name, source: 'latest' })
  }
}

function openWorkflowLink(event: MouseEvent, project: ProjectSummary, workflow: WorkflowSummary) {
  // 保留原生修饰键/非主键点击；新标签页不改变本页的项目选择。
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
  event.preventDefault()
  void openSavedWorkflow({ projectId: project.id, workflowId: workflow.id, name: workflow.name, source: 'row' })
}

onMounted(() => {
  void Promise.allSettled([
    projectStore.loadProjects().finally(() => {
      // 空状态只依赖项目和工作流列表，不等待补充指标。
      projectsLoaded.value = true
    }),
    runStore.loadRuns(),
    fileStore.loadFiles(),
    difyStore.loadSurface({ includeProviderTelemetry: false }),
  ])
})

async function retryLoadProjects() {
  if (!projectLoadNotice.value || projectStore.loading) return
  try {
    await projectStore.loadProjects()
  } catch {
    // store 保留失败提示；不要让用户主动重试的错误冒到 Vue 事件边界。
  } finally {
    projectsLoaded.value = true
  }
}
</script>

<template>
  <section class="grid h-full grid-rows-[56px_minmax(0,1fr)]">
    <header :inert="projectDialogOpen ? true : undefined" class="flex items-center justify-between border-b border-app-border bg-white px-5">
      <div class="flex items-center gap-2">
        <FolderKanban class="h-4 w-4 text-primary" />
        <div>
          <h1 ref="projectsHeading" tabindex="-1" class="rounded-sm text-sm font-semibold text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">{{ t('projects.title') }}</h1>
          <p class="text-xs text-text-muted">{{ t('projects.subtitle') }}</p>
        </div>
      </div>
      <button class="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node" @click="openCreateProject">
        <Plus class="h-4 w-4" />
        {{ t('projects.new') }}
      </button>
    </header>

    <main :inert="projectDialogOpen ? true : undefined" class="min-h-0 overflow-y-auto bg-app-bg px-4 py-5 sm:px-5 lg:px-6">
      <div class="w-full space-y-5">
        <div v-if="projectLoadNotice" role="status" class="flex items-center justify-between gap-3 rounded-md border border-status-warning/30 bg-amber-50 px-3 py-2 text-sm text-status-warning">
          <span>{{ projectLoadNotice }}</span>
          <button ref="projectRetryButton" type="button" class="shrink-0 rounded border border-status-warning/40 bg-white px-2 py-1 text-xs font-medium hover:bg-amber-100 aria-disabled:cursor-wait aria-disabled:opacity-60" :aria-disabled="projectStore.loading" @click="retryLoadProjects">
            {{ projectStore.loading ? t('common.loading') : t('common.retry') }}
          </button>
        </div>
        <section v-if="showNoProjects" data-state="no-projects" role="status" class="flex flex-col items-start justify-between gap-4 rounded-xl border border-dashed border-primary/30 bg-primary/5 p-6 sm:flex-row sm:items-center">
          <div>
            <p class="text-base font-semibold text-text-primary">{{ t('projects.emptyProjectsTitle') }}</p>
            <p class="mt-1 text-sm leading-6 text-text-secondary">{{ t('projects.emptyProjectsHint') }}</p>
          </div>
          <button ref="emptyProjectCreateButton" data-action="create-project" type="button" class="inline-flex shrink-0 items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node" @click="openCreateProject">
            <Plus class="h-4 w-4" />
            {{ t('projects.createProject') }}
          </button>
        </section>
        <section v-else-if="showNoWorkflows" data-state="no-workflows" role="status" class="flex flex-col items-start justify-between gap-4 rounded-xl border border-dashed border-status-warning/35 bg-amber-50 p-6 sm:flex-row sm:items-center">
          <div>
            <p class="text-base font-semibold text-text-primary">{{ t('projects.emptyWorkflowsTitle') }}</p>
            <p class="mt-1 text-sm leading-6 text-text-secondary">{{ t('projects.emptyWorkflowsHint') }}</p>
          </div>
          <button v-if="firstProject" data-action="create-first-workflow" type="button" class="inline-flex shrink-0 items-center gap-2 rounded-md border border-primary/20 bg-white px-3 py-2 text-sm font-medium text-primary shadow-sm transition hover:border-primary/40 hover:bg-primary-soft" @click="openCreateWorkflow(firstProject)">
            <Plus class="h-4 w-4" />
            {{ t('projects.createFirstWorkflow') }}
          </button>
        </section>
        <section class="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          <div class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
            <div class="flex items-center gap-2 text-text-muted">
              <Workflow class="h-4 w-4 text-primary" />
              <span class="text-xs font-medium">{{ t('projects.workflows') }}</span>
            </div>
            <p class="mt-3 text-2xl font-semibold text-text-primary">{{ totals.workflows }}</p>
          </div>
          <div class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
            <div class="flex items-center gap-2 text-text-muted">
              <Activity class="h-4 w-4 text-status-running" />
              <span class="text-xs font-medium">{{ t('projects.activeRuns') }}</span>
            </div>
            <p class="mt-3 text-2xl font-semibold text-text-primary">{{ totals.runs }}</p>
          </div>
          <div class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
            <div class="flex items-center gap-2 text-text-muted">
              <Boxes class="h-4 w-4 text-ai" />
              <span class="text-xs font-medium">{{ t('projects.filesAndArtifacts') }}</span>
            </div>
            <p class="mt-3 text-2xl font-semibold text-text-primary">{{ totals.files }}</p>
          </div>
          <div class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
            <div class="flex items-center gap-2 text-text-muted">
              <Bot class="h-4 w-4 text-status-warning" />
              <span class="text-xs font-medium">{{ t('projects.queueDepth') }}</span>
            </div>
            <p class="mt-3 text-2xl font-semibold text-text-primary">{{ totals.queueDepth }}</p>
          </div>
          <div class="rounded-lg border border-app-border bg-white p-4 shadow-sm">
            <div class="flex items-center gap-2 text-text-muted">
              <MessagesSquare class="h-4 w-4 text-status-success" />
              <span class="text-xs font-medium">{{ t('projects.knowledgeBases') }}</span>
            </div>
            <p class="mt-3 text-2xl font-semibold text-text-primary">{{ totals.knowledge }}</p>
          </div>
        </section>

        <section class="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <article
            v-for="project in projectStore.projects"
            :key="project.id"
            ref="projectCards"
            :data-project-id="project.id"
            :aria-label="project.name"
            tabindex="-1"
            class="flex min-h-[320px] flex-col rounded-lg border bg-white shadow-sm transition hover:border-primary/30 hover:shadow-node focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
            :class="projectStore.currentProjectId === project.id ? 'border-primary/40 ring-2 ring-primary/10' : 'border-app-border'"
          >
            <div class="border-b border-app-border p-4">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="truncate text-base font-semibold text-text-primary">{{ project.name }}</p>
                  <p class="mt-2 min-h-10 text-sm leading-5 text-text-secondary">{{ project.description }}</p>
                </div>
                <span class="inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md border px-2 py-1 text-[11px] font-medium" :class="healthClass[project.health]">
                  {{ t(`projects.health.${project.health}`) }}
                </span>
              </div>
              <div class="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded-md border border-primary/20 bg-primary-soft px-2.5 py-1.5 text-xs font-medium text-primary transition hover:border-primary/40 hover:bg-primary-soft/80"
                  @click.stop="openCreateWorkflow(project)"
                >
                  <Plus class="h-3.5 w-3.5" />
                  {{ t('projects.newWorkflow') }}
                </button>
                <button
                  v-if="workflowsFor(project).length > 0"
                  type="button"
                  class="inline-flex items-center gap-1 rounded-md border border-app-border bg-white px-2.5 py-1.5 text-xs text-text-secondary transition hover:border-primary/30 hover:text-primary"
                  @click.stop="openLatestWorkflow(project)"
                >
                  {{ t('projects.openLatestWorkflow') }}
                </button>
              </div>
              <div v-if="savedWorkflowOpening?.source === 'latest' && savedWorkflowOpening.projectId === project.id" data-workflow-open-feedback class="mt-2 flex flex-wrap items-center gap-2 text-xs [overflow-wrap:anywhere]">
                <p v-if="savedWorkflowOpening.phase === 'opening'" role="status" class="text-text-muted">{{ t('projects.savedWorkflowOpeningHint', { name: savedWorkflowOpening.name }) }}</p>
                <p v-else role="alert" class="text-status-warning">{{ t('projects.savedWorkflowOpenFailedHint', { name: savedWorkflowOpening.name }) }}</p>
                <button v-if="savedWorkflowOpening.showRetry" type="button" class="rounded border border-app-border bg-white px-2 py-1 font-medium text-primary" :aria-disabled="savedWorkflowOpening.phase === 'opening'" :aria-label="t('projects.retrySavedWorkflow', { name: savedWorkflowOpening.name })" @click="openSavedWorkflow(savedWorkflowOpening, true)">{{ t('common.retry') }}</button>
              </div>
              <div data-section="project-summary" class="mt-4 flex flex-wrap items-center gap-2 text-xs">
                <span class="inline-flex items-center gap-1.5 rounded-md bg-app-bg2 px-2 py-1.5">
                  <span class="text-text-muted">{{ t('projects.env') }}</span>
                  <span class="font-semibold text-text-primary">{{ t(`settings.environmentOptions.${project.environment}`) }}</span>
                </span>
                <span class="inline-flex items-center gap-1.5 rounded-md bg-app-bg2 px-2 py-1.5">
                  <span class="text-text-muted">{{ t('projects.activeRuns') }}</span>
                  <span class="font-semibold text-text-primary">{{ metricsFor(project).activeRunCount }}</span>
                </span>
                <span v-if="metricsFor(project).queueDepth > 0" data-metric="active-queue" class="inline-flex items-center gap-1.5 rounded-md bg-app-bg2 px-2 py-1.5">
                  <span class="text-text-muted">{{ t('projects.queueDepth') }}</span>
                  <span class="font-semibold text-text-primary">{{ metricsFor(project).queueDepth }}</span>
                </span>
                <span class="inline-flex items-center gap-1.5 rounded-md bg-app-bg2 px-2 py-1.5">
                  <span class="text-text-muted">{{ t('projects.lastRun') }}</span>
                  <StatusBadge :status="metricsFor(project).lastRunStatus" />
                </span>
              </div>
            </div>

            <div class="min-h-0 flex-1 space-y-2 p-3">
              <p v-if="workflowsFor(project).length === 0" class="rounded-md border border-dashed border-app-border bg-app-bg2 p-4 text-sm text-text-muted">
                {{ t('projects.noProjectWorkflows') }}
              </p>
              <div
                v-for="workflow in workflowsFor(project)"
                :key="workflow.id"
                :data-workflow-row="workflow.id"
                :aria-label="workflow.name"
                role="group"
                tabindex="-1"
                @vue:before-unmount="moveFocusBeforeWorkflowRowRemoval(project, workflow.id)"
                class="flex flex-wrap items-center gap-2 rounded-md border border-app-border bg-app-bg2 transition hover:border-primary/30 hover:bg-primary-soft/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              >
                <RouterLink :to="`/workflows/${workflow.id}`" custom v-slot="{ href }">
                  <a
                    :href="href"
                    class="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-l-md py-2 pl-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                    @click.stop="openWorkflowLink($event, project, workflow)"
                  >
                    <div class="min-w-0 [overflow-wrap:anywhere]">
                      <p class="truncate text-sm font-medium text-text-primary">{{ workflow.name }}</p>
                      <p class="mt-1 text-[11px] text-text-muted">{{ workflow.updatedAt }}</p>
                      <p v-if="projectStore.deletingWorkflowIds[workflow.id]" role="status" class="mt-1 text-xs text-text-muted">{{ t('projects.deletingWorkflowHint', { name: workflow.name }) }}</p>
                      <p v-if="projectStore.workflowDeleteErrors[workflow.id]" role="alert" class="mt-1 text-xs text-status-warning">{{ t('projects.deleteWorkflowFailedHint', { name: workflow.name }) }}</p>
                    </div>
                    <StatusBadge class="shrink-0" :status="workflow.status === 'draft' ? 'idle' : workflow.status === 'ready' ? 'success' : 'running'" />
                  </a>
                </RouterLink>
                <div class="flex shrink-0 items-center gap-2 pr-3">
                  <button
                    type="button"
                    class="grid h-7 w-7 place-items-center rounded-md border border-app-border bg-white text-text-muted transition hover:border-primary/30 hover:text-primary"
                    :title="t('projects.renameWorkflow')"
                    :aria-label="`${t('projects.renameWorkflow')}: ${workflow.name}`"
                    :disabled="projectStore.deletingWorkflowIds[workflow.id]"
                    @click="openRenameWorkflow(project, workflow)"
                  >
                    <Edit3 class="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    class="grid h-7 w-7 place-items-center rounded-md border border-app-border bg-white text-text-muted transition hover:border-status-error/30 hover:text-status-error disabled:cursor-wait disabled:opacity-60"
                    :title="t('projects.deleteWorkflow')"
                    :aria-label="`${t('projects.deleteWorkflow')}: ${workflow.name}`"
                    :disabled="projectStore.deletingWorkflowIds[workflow.id]"
                    :aria-busy="Boolean(projectStore.deletingWorkflowIds[workflow.id])"
                    @keydown.enter="preventRepeatedWorkflowDelete"
                    @click="deleteWorkflow(project, workflow, $event)"
                  >
                    <Trash2 class="h-3.5 w-3.5" />
                  </button>
                </div>
                <div v-if="savedWorkflowOpening?.source === 'row' && savedWorkflowOpening.projectId === project.id && savedWorkflowOpening.workflowId === workflow.id" data-workflow-open-feedback class="flex basis-full flex-wrap items-center gap-2 px-3 pb-2 text-xs [overflow-wrap:anywhere]">
                  <p v-if="savedWorkflowOpening.phase === 'opening'" role="status" class="text-text-muted">{{ t('projects.savedWorkflowOpeningHint', { name: savedWorkflowOpening.name }) }}</p>
                  <p v-else role="alert" class="text-status-warning">{{ t('projects.savedWorkflowOpenFailedHint', { name: savedWorkflowOpening.name }) }}</p>
                  <button v-if="savedWorkflowOpening.showRetry" type="button" class="rounded border border-app-border bg-white px-2 py-1 font-medium text-primary" :aria-disabled="savedWorkflowOpening.phase === 'opening'" :aria-label="t('projects.retrySavedWorkflow', { name: savedWorkflowOpening.name })" @click="openSavedWorkflow(savedWorkflowOpening, true)">{{ t('common.retry') }}</button>
                </div>
              </div>
            </div>
            <details data-section="project-details" class="mx-3 mb-3 rounded-md border border-app-border bg-app-bg2">
              <summary class="cursor-pointer rounded-md px-3 py-2 text-xs font-medium text-text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                {{ projectDetailsLabel }}
              </summary>
              <div class="grid grid-cols-2 gap-3 border-t border-app-border p-3 text-xs">
                <div>
                  <p class="text-text-muted">{{ t('projects.owner') }}</p>
                  <p class="mt-1 break-words font-semibold text-text-primary">{{ project.owner }}</p>
                </div>
                <div>
                  <p class="text-text-muted">{{ t('projects.scenario') }}</p>
                  <p class="mt-1 break-words font-semibold text-text-primary">{{ t(`projects.scenarios.${project.scenario}`) }}</p>
                </div>
                <div>
                  <p class="text-text-muted">{{ t('projects.sla') }}</p>
                  <p class="mt-1 break-words font-semibold text-text-primary">{{ project.slaTarget }}</p>
                </div>
                <div>
                  <p class="text-text-muted">{{ t('projects.files') }}</p>
                  <p class="mt-1 font-semibold text-text-primary">{{ metricsFor(project).fileCount }}</p>
                </div>
                <div>
                  <p class="text-text-muted">{{ t('projects.knowledgeBases') }}</p>
                  <p class="mt-1 font-semibold text-text-primary">{{ metricsFor(project).knowledgeCount }}</p>
                </div>
                <div>
                  <p class="text-text-muted">{{ t('projects.queueDepth') }}</p>
                  <p class="mt-1 font-semibold text-text-primary">{{ metricsFor(project).queueDepth }}</p>
                </div>
              </div>
            </details>
          </article>
        </section>
      </div>
    </main>

    <div v-if="showCreatePanel" class="fixed inset-0 z-40 grid place-items-center bg-slate-950/30 p-4">
      <form ref="createProjectDialog" role="dialog" aria-modal="true" aria-labelledby="create-project-dialog-title" aria-describedby="create-project-dialog-hint" tabindex="-1" class="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-lg border border-app-border bg-white p-5 shadow-panel" :aria-busy="createProjectBusy" @submit.prevent="submitCreate">
        <div class="mb-4 flex items-center justify-between gap-3">
          <div>
            <p id="create-project-dialog-title" class="text-sm font-semibold text-text-primary">{{ t('projects.createProjectTitle') }}</p>
            <p id="create-project-dialog-hint" class="text-xs text-text-muted">{{ t('projects.createPanelHint') }}</p>
          </div>
          <button type="button" class="rounded-md border border-app-border px-2 py-1 text-xs text-text-secondary" @click="closeCreateProject">
            {{ t('common.close') }}
          </button>
        </div>

        <label class="block">
          <span class="mb-1 block text-sm font-medium text-text-secondary">{{ t('projects.nameLabel') }}</span>
          <input v-model="draftName" :disabled="createProjectBusy" class="w-full rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-60" />
        </label>

        <label class="mt-4 block">
          <span class="mb-1 block text-sm font-medium text-text-secondary">{{ t('projects.scenario') }}</span>
          <select v-model="draftScenario" :disabled="createProjectBusy" class="w-full rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-60">
            <option value="media">{{ t('projects.scenarios.media') }}</option>
            <option value="document">{{ t('projects.scenarios.document') }}</option>
            <option value="knowledge">{{ t('projects.scenarios.knowledge') }}</option>
            <option value="support">{{ t('projects.scenarios.support') }}</option>
          </select>
        </label>

        <p v-if="createProjectFailed" role="alert" class="mt-4 text-sm text-status-warning">{{ t('projects.createFailedHint') }}</p>
        <button v-if="createProjectFailed" type="button" data-testid="project-create-check-list" :aria-disabled="createProjectBusy" class="mt-2 rounded-md border border-primary/30 px-3 py-2 text-sm text-primary aria-disabled:cursor-wait aria-disabled:opacity-60" @click="checkCreatedProjects">
          {{ checkingCreatedProjects ? t('projects.checkingCreatedProjects') : t('projects.checkCreatedProjects') }}
        </button>
        <p v-if="createProjectCheckFailed" data-testid="project-create-check-error" role="alert" class="mt-2 text-sm text-status-warning">{{ t('projects.checkCreatedProjectsFailed') }}</p>
        <p v-if="checkingCreatedProjects" role="status" class="mt-2 text-sm text-text-muted">{{ t('projects.checkingCreatedProjects') }}</p>
        <p v-if="creatingProject" role="status" class="mt-4 text-sm text-text-muted">{{ t('projects.creatingHint') }}</p>

        <div class="mt-5 flex justify-end gap-2">
          <button type="button" class="rounded-md border border-app-border px-3 py-2 text-sm text-text-secondary" @click="closeCreateProject">
            {{ t('common.close') }}
          </button>
          <button type="submit" :disabled="createProjectBusy || !draftName.trim()" class="rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node disabled:opacity-60">
            {{ creatingProject ? t('common.loading') : t('projects.createProject') }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="showWorkflowPanel" class="fixed inset-0 z-40 grid place-items-center bg-slate-950/30 p-4">
      <form ref="workflowDialog" role="dialog" aria-modal="true" aria-labelledby="project-workflow-dialog-title" aria-describedby="project-workflow-dialog-hint" tabindex="-1" class="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-lg border border-app-border bg-white p-5 shadow-panel" @submit.prevent="submitWorkflowDraft">
        <div class="mb-4 flex items-center justify-between gap-3">
          <div>
            <p id="project-workflow-dialog-title" class="text-sm font-semibold text-text-primary">
              {{ workflowDraftId ? t('projects.renameWorkflow') : t('projects.createWorkflowTitle') }}
            </p>
            <p id="project-workflow-dialog-hint" class="text-xs text-text-muted">{{ t('projects.workflowPanelHint') }}</p>
          </div>
          <button type="button" class="rounded-md border border-app-border px-2 py-1 text-xs text-text-secondary" @click="dismissWorkflowPanel">
            {{ t('common.close') }}
          </button>
        </div>

        <label class="block">
          <span class="mb-1 block text-sm font-medium text-text-secondary">{{ t('projects.workflowNameLabel') }}</span>
          <input v-model="workflowDraftName" :disabled="workflowDraftBusy" class="w-full rounded-md border border-app-border px-3 py-2 text-sm outline-none focus:border-primary" />
        </label>

        <p v-if="renameWorkflowFailed" role="alert" class="mt-4 text-sm text-status-warning">{{ t('projects.renameFailedHint') }}</p>
        <p v-if="renamingWorkflow" role="status" class="mt-4 text-sm text-text-muted">{{ t('projects.renamingHint') }}</p>
        <p v-if="workflowEditorOpening" role="status" class="mt-4 text-sm text-text-muted">{{ t('projects.workflowOpeningHint') }}</p>
        <p v-if="workflowOpenFailed" role="alert" class="mt-4 text-sm text-status-warning">{{ t('projects.workflowOpenFailedHint') }}</p>

        <div class="mt-5 flex justify-end gap-2">
          <button type="button" class="rounded-md border border-app-border px-3 py-2 text-sm text-text-secondary" @click="dismissWorkflowPanel">
            {{ t('common.close') }}
          </button>
          <button type="submit" :disabled="workflowDraftBusy || !workflowDraftName.trim()" class="rounded-md bg-primary px-3 py-2 text-sm font-medium text-white shadow-node disabled:opacity-60">
            {{ workflowDraftBusy ? t('common.loading') : workflowDraftId ? t('common.save') : workflowOpenFailed ? t('common.retry') : t('projects.createWorkflow') }}
          </button>
        </div>
      </form>
    </div>
  </section>
</template>
