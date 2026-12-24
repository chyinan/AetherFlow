// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import type { ProjectSummary } from '@/types/project'
import type { WorkflowRun } from '@/types/run'

import { useProjectStore } from './projectStore'
import { useRunStore } from './runStore'

function run(status: WorkflowRun['status'], backendStatus?: string): WorkflowRun {
  return {
    id: 'run-101',
    workflowId: 'workflow-1',
    workflowName: 'Project workflow',
    backendStatus,
    status,
    startedAt: '2026-12-24 10:00:00',
    durationMs: 0,
    trigger: 'manual',
    owner: 'operator',
    traceId: 'trace-101',
    queueName: 'workflow-runtime',
    progress: 0,
    nodeStates: [],
    artifactNames: [],
  }
}

function setup() {
  const projectStore = useProjectStore()
  const runStore = useRunStore()
  const project: ProjectSummary = {
    id: '1',
    name: 'Project',
    description: '',
    owner: 'operator',
    environment: 'dev',
    health: 'healthy',
    scenario: 'media',
    slaTarget: '-',
    queueDepth: 2,
    knowledgeCount: 0,
    lastRunStatus: 'success',
    workflowCount: 1,
    activeRunCount: 7,
    fileCount: 0,
    updatedAt: '2026-12-24 10:00:00',
    workflows: [{ id: 'workflow-1', name: 'Project workflow', status: 'ready', updatedAt: '-' }],
  }
  projectStore.projects = [project]
  projectStore.workflowSummaries = [{ ...project.workflows[0]!, projectId: Number(project.id) }]
  return { projectStore, runStore }
}

function counts(projectStore: ReturnType<typeof useProjectStore>) {
  const metrics = projectStore.projectMetrics('1')
  return { activeRunCount: metrics?.activeRunCount, queueDepth: metrics?.queueDepth }
}

describe('project run metric status semantics', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it.each([
    ['PENDING', 'queued', 1, 1],
    ['RUNNING', 'running', 1, 0],
    ['RETRYING', 'running', 1, 1],
    ['WAITING', 'waiting', 1, 0],
    ['SUCCESS', 'success', 0, 0],
    ['FAILED', 'failed', 0, 0],
    ['CANCELLED', 'cancelled', 0, 0],
  ] as const)('uses backend %s for active and queued counts', (backendStatus, status, activeRunCount, queueDepth) => {
    const { projectStore, runStore } = setup()
    runStore.runs = [run(status, backendStatus)]

    expect(counts(projectStore)).toEqual({ activeRunCount, queueDepth })
  })

  it.each([
    ['queued', 1, 1],
    ['running', 1, 0],
    ['waiting', 1, 0],
    ['paused', 0, 0],
    ['success', 0, 0],
    ['failed', 0, 0],
    ['cancelled', 0, 0],
  ] as const)('retains a derived-status fallback for %s without backend metadata', (status, activeRunCount, queueDepth) => {
    const { projectStore, runStore } = setup()
    runStore.runs = [run(status)]

    expect(counts(projectStore)).toEqual({ activeRunCount, queueDepth })
  })

  it.each([
    ['PENDING', 'running', 1, 1],
    ['RETRYING', 'success', 1, 1],
    ['WAITING', 'success', 1, 0],
    ['SUCCESS', 'running', 0, 0],
  ] as const)('keeps backend %s authoritative over a derived %s status', (backendStatus, status, activeRunCount, queueDepth) => {
    const { projectStore, runStore } = setup()
    runStore.runs = [run(status, backendStatus)]

    expect(counts(projectStore)).toEqual({ activeRunCount, queueDepth })
  })

  it('retains the project snapshot while no runtime runs are loaded', () => {
    const { projectStore } = setup()

    expect(counts(projectStore)).toEqual({ activeRunCount: 7, queueDepth: 2 })
  })

  it('updates counts reactively through queue, execution, retry, wait and completion', () => {
    const { projectStore, runStore } = setup()
    runStore.runs = [run('running', 'PENDING')]

    for (const [backendStatus, status, activeRunCount, queueDepth] of [
      ['PENDING', 'running', 1, 1],
      ['RUNNING', 'running', 1, 0],
      ['RETRYING', 'running', 1, 1],
      ['WAITING', 'waiting', 1, 0],
      ['RUNNING', 'running', 1, 0],
      ['SUCCESS', 'success', 0, 0],
    ] as const) {
      Object.assign(runStore.runs[0]!, { backendStatus, status })
      expect(counts(projectStore)).toEqual({ activeRunCount, queueDepth })
    }
  })
})
