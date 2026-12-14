import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nodeTemplates } from '@/services/mock/workflowMock'
import type { WorkflowDefinition } from '@/types/workflow'

const api = vi.hoisted(() => ({ saveWorkflow: vi.fn(), getWorkflow: vi.fn(), readWorkflowDefinition: vi.fn() }))
vi.mock('@/services/api/workflowApi', async original => ({
  ...await original<typeof import('@/services/api/workflowApi')>(),
  workflowApi: api,
}))
import { useWorkflowStore } from './workflowStore'

function definition(): WorkflowDefinition {
  const template = nodeTemplates.find(item => item.kind === 'summary')!
  return {
    id: '201', name: '已保存工作流', description: '', projectId: 11,
    backendDefinitionId: 201, backendVersion: 5,
    nodes: [{
      id: 'summary-1', type: 'workflow', position: { x: 0, y: 0 },
      data: { ...template, config: { ...template.config, prompt: 'A' }, status: 'idle' },
    }],
    edges: [],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.resetAllMocks()
  api.saveWorkflow.mockImplementation(async (workflow: WorkflowDefinition) => ({
    ...workflow, backendVersion: (workflow.backendVersion ?? 0) + 1,
  }))
})

function setup() {
  const store = useWorkflowStore()
  store.applyWorkflowDefinition(definition())
  return store
}

function httpError(status: number) {
  return { isAxiosError: true, message: '请求失败', response: { status, data: {}, headers: {} } }
}

describe('保存基线与撤销重做', () => {
  it('保存 B 后撤销到 A 为脏，重做到保存的 B 恢复已保存', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    await store.saveCurrentWorkflow()
    expect(store.dirty).toBe(false)
    store.undo()
    expect(store.nodes[0]!.data.config.prompt).toBe('A')
    expect(store.dirty).toBe(true)
    store.redo()
    expect(store.nodes[0]!.data.config.prompt).toBe('B')
    expect(store.dirty).toBe(false)
    expect(api.saveWorkflow).toHaveBeenCalledTimes(1)
  })

  it('尚未保存的名称不会因恢复图内容而被当成已保存', () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    store.workflowName = '新名称'
    store.markDirty()
    store.undo()
    expect(store.dirty).toBe(true)
  })

  it('恢复选中或运行态不改变已保存图的判断', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    await store.saveCurrentWorkflow()
    store.nodes[0]!.selected = true
    store.nodes[0]!.data.status = 'success'
    store.undo()
    store.redo()
    expect(store.dirty).toBe(false)
  })

  it('在途保存 B 期间编辑 C，回执之后撤销到 B 恢复已保存而不是旧 A', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    const pending = deferred<WorkflowDefinition>()
    let request!: WorkflowDefinition
    api.saveWorkflow.mockImplementationOnce((workflow: WorkflowDefinition) => {
      request = workflow
      return pending.promise
    })
    const save = store.saveCurrentWorkflow()
    store.updateNodeConfig('summary-1', 'prompt', 'C')
    pending.resolve({ ...request, backendVersion: 6 })
    await save
    expect(store.dirty).toBe(true)
    store.undo()
    expect(store.nodes[0]!.data.config.prompt).toBe('B')
    expect(store.dirty).toBe(false)
    store.undo()
    expect(store.nodes[0]!.data.config.prompt).toBe('A')
    expect(store.dirty).toBe(true)
  })

  it('明确失败的保存不把 B 立为已保存基线，撤销到原 A 仍为已保存', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    api.saveWorkflow.mockRejectedValueOnce(httpError(400))
    await expect(store.saveCurrentWorkflow()).rejects.toThrow()
    store.undo()
    expect(store.dirty).toBe(false)
    store.redo()
    expect(store.dirty).toBe(true)
  })

  it('结果不确定时不能用旧 A 基线把撤销后的图标为已保存', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    api.saveWorkflow.mockRejectedValueOnce(httpError(503))
    api.readWorkflowDefinition.mockResolvedValueOnce({ version: 5 })
    await expect(store.saveCurrentWorkflow()).rejects.toThrow()
    store.undo()
    expect(store.nodes[0]!.data.config.prompt).toBe('A')
    expect(store.dirty).toBe(true)
  })

  it('放弃在途保存后迟到的成功回执不能复用旧基线', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    const pending = deferred<WorkflowDefinition>()
    let request!: WorkflowDefinition
    api.saveWorkflow.mockImplementationOnce((workflow: WorkflowDefinition) => {
      request = workflow
      return pending.promise
    })
    const saving = store.saveCurrentWorkflow()
    store.discardCurrentWorkflowSave()
    store.undo()
    expect(store.dirty).toBe(true)
    pending.resolve({ ...request, backendVersion: 6 })
    await saving
    expect(store.backendVersion).toBe(6)
    store.redo()
    store.undo()
    expect(store.nodes[0]!.data.config.prompt).toBe('A')
    expect(store.dirty).toBe(true)
  })

  it('冲突后远端版本前进，不能把旧 A 当成已保存远端内容', async () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    api.saveWorkflow.mockRejectedValueOnce(httpError(409))
    api.readWorkflowDefinition.mockResolvedValueOnce({ version: 7 })
    await expect(store.saveCurrentWorkflow()).rejects.toThrow()
    expect(store.backendVersion).toBe(7)
    store.undo()
    expect(store.dirty).toBe(true)
  })

  it('换工作流后不会复用上一张图的基线', () => {
    const store = setup()
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    store.markSaved()
    store.applyWorkflowDefinition({ ...definition(), id: '202', backendDefinitionId: 202 })
    store.updateNodeConfig('summary-1', 'prompt', 'B')
    store.undo()
    expect(store.dirty).toBe(false)
  })
})
