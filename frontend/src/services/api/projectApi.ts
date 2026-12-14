import { apiClient } from '@/api/client/apiClient'
import type { ProjectHealth, ProjectSummary } from '@/types/project'
import { formatDateTime as formatLocaleDateTime } from '@/utils/localeFormat'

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

interface ProjectSummaryResponse {
  id?: string
  name?: string
  description?: string
  owner?: string
  environment?: string
  health?: string
  scenario?: string
  slaTarget?: string
  queueDepth?: number
  knowledgeCount?: number
  lastRunStatus?: string
  workflowCount?: number
  activeRunCount?: number
  fileCount?: number
  updatedAt?: string
  workflows?: Array<{
    id?: string
    name?: string
    status?: string
    updatedAt?: string
  }>
}

interface CreateProjectPayload {
  name: string
  scenario: ProjectSummary['scenario']
  description?: string
}

const healthValues: ProjectHealth[] = ['healthy', 'attention', 'idle']
const scenarioValues: ProjectSummary['scenario'][] = ['media', 'document', 'knowledge', 'support']
const runStatusValues: ProjectSummary['lastRunStatus'][] = ['queued', 'running', 'success', 'failed', 'paused']
const workflowStatusValues: ProjectSummary['workflows'][number]['status'][] = ['draft', 'ready', 'running']

function stringOr(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function numberOr(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T) {
  return typeof value === 'string' && options.includes(value as T) ? value as T : fallback
}

function formatDateTime(value?: string) {
  if (!value) {
    return '-'
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }

  return formatLocaleDateTime(date)
}

function mapProject(project: ProjectSummaryResponse): ProjectSummary {
  const id = stringOr(project.id, 'project-unknown')
  const workflows = Array.isArray(project.workflows) ? project.workflows : []

  return {
    id,
    name: stringOr(project.name, 'Untitled project'),
    description: stringOr(project.description, ''),
    owner: stringOr(project.owner, 'aether.operator'),
    environment: oneOf(project.environment, ['dev', 'staging', 'prod'] as const, 'dev'),
    health: oneOf(project.health, healthValues, 'idle'),
    scenario: oneOf(project.scenario, scenarioValues, 'media'),
    slaTarget: stringOr(project.slaTarget, '-'),
    queueDepth: numberOr(project.queueDepth),
    knowledgeCount: numberOr(project.knowledgeCount),
    lastRunStatus: oneOf(project.lastRunStatus, runStatusValues, 'paused'),
    workflowCount: numberOr(project.workflowCount, workflows.length),
    activeRunCount: numberOr(project.activeRunCount),
    fileCount: numberOr(project.fileCount),
    updatedAt: formatDateTime(project.updatedAt),
    workflows: workflows.map((workflow, index) => ({
      id: stringOr(workflow.id, `${id}-workflow-${index + 1}`),
      name: stringOr(workflow.name, 'Untitled workflow'),
      status: oneOf(workflow.status, workflowStatusValues, 'draft'),
      updatedAt: formatDateTime(workflow.updatedAt),
    })),
  }
}

export const projectApi = {
  async listProjects() {
    const records = await listAllPages((page, pageSize) => apiClient.get<PageResult<ProjectSummaryResponse>>('/projects', {
      params: { page, size: pageSize },
      source: 'workflow',
    }))
    const seen = new Set<string>()
    return records.filter(project => {
      // 偏移分页期间有项目更新或创建时，后页可能再次包含上一页边界。
      const id = stringOr(project.id, '')
      if (!id) return true
      if (seen.has(id)) return false
      seen.add(id)
      return true
    }).map(mapProject)
  },
  async getProject(projectId: string) {
    const project = await apiClient.get<ProjectSummaryResponse>(
      `/projects/${encodeURIComponent(projectId)}`,
      { source: 'workflow' },
    )
    return mapProject(project)
  },
  async createProject(payload: CreateProjectPayload) {
    const project = await apiClient.post<ProjectSummaryResponse>(
      '/projects',
      {
        name: payload.name,
        description: payload.description ?? '',
        scenario: payload.scenario,
        environment: 'dev',
        health: 'idle',
        ownerName: 'aether.operator',
        slaTarget: '< 10 min',
        queueDepth: 0,
        knowledgeCount: 0,
        lastRunStatus: 'paused',
        workflowCount: 0,
        activeRunCount: 0,
        fileCount: 0,
      },
      { source: 'workflow' },
    )
    return mapProject(project)
  },
}
