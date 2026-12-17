import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkflowDefinition } from '@/types/workflow'

const saveWorkflow = vi.hoisted(() => vi.fn())
vi.mock('@/services/api/workflowApi', () => ({
  getBackendDefinitionId: (id: string) => /^\d+$/.test(id) ? Number(id) : null,
  workflowApi: { saveWorkflow },
}))

type Store = ReturnType<(typeof import('./workflowStore'))['useWorkflowStore']>
let store: Store

async function coldStore() {
  vi.resetModules()
  const { createPinia, setActivePinia } = await import('pinia')
  const { useWorkflowStore } = await import('./workflowStore')
  setActivePinia(createPinia())
  return useWorkflowStore()
}

function diamond() {
  const start = store.addNodeFromTemplate(store.templates.find(t => t.kind === 'start')!, { x: 0, y: 0 })!
  const template = store.templates.find(t => t.kind === 'template-transform')!
  const left = store.addNodeAfter(start.id, template)!
  const right = store.addNodeFromTemplate(template, { x: 300, y: 200 })!
  const join = store.addNodeFromTemplate(template, { x: 600, y: 100 })!
  ;[left, right, join].forEach((node, index) => store.updateNodeConfig(node.id, 'outputVariable', `out${index}`))
  store.addConnection({ source: start.id, target: right.id })
  store.addConnection({ source: right.id, target: join.id })
  store.addConnection({ source: left.id, target: join.id })
  return { start, left, right, join }
}

const pairs = (value: Store) => value.edges.map(edge => [edge.source, edge.target])
const expectUniqueEdges = (value: Store) => expect(new Set(value.edges.map(edge => edge.id)).size).toBe(value.edges.length)
function snapshot(): WorkflowDefinition {
  return {
    id: '501', name: 'Diamond', backendDefinitionId: 501, backendVersion: 1,
    nodes: JSON.parse(JSON.stringify(store.nodes)),
    edges: JSON.parse(JSON.stringify(store.edges)),
  }
}

describe('manual and add-after connection identity', () => {
  beforeEach(async () => {
    saveWorkflow.mockReset()
    store = await coldStore()
  })

  it('allocates unique IDs for a normal four-node diamond', () => {
    diamond()
    expect(store.edges).toHaveLength(4)
    expectUniqueEdges(store)
  })

  it('keeps every endpoint addressable in the real VueFlow lookup', async () => {
    diamond()
    const { useVueFlow } = await import('@vue-flow/core')
    const flow = useVueFlow('edge-identity')
    flow.setNodes(JSON.parse(JSON.stringify(store.nodes)))
    flow.setEdges(JSON.parse(JSON.stringify(store.edges)))
    expect(flow.getEdges.value).toHaveLength(4)
    for (const edge of store.edges) {
      expect(flow.findEdge(edge.id)).toMatchObject({ source: edge.source, target: edge.target })
    }
  })

  it('targets the right edge in the VueFlow change boundary and preserves undo', async () => {
    const { left, join } = diamond()
    const before = pairs(store)
    const { applyEdgeChanges, useVueFlow } = await import('@vue-flow/core')
    const flow = useVueFlow('edge-removal-identity')
    flow.setNodes(JSON.parse(JSON.stringify(store.nodes)))
    flow.setEdges(JSON.parse(JSON.stringify(store.edges)))
    const edge = flow.getEdges.value.at(-1)!
    const remaining = applyEdgeChanges([{
      type: 'remove', id: edge.id, source: edge.source, target: edge.target,
      sourceHandle: edge.sourceHandle ?? null, targetHandle: edge.targetHandle ?? null,
    }], [...flow.getEdges.value])
    store.setEdges(remaining.map(({ id, source, target, animated, label }) => ({
      id, source, target, animated, label: typeof label === 'string' ? label : undefined,
    })))
    expect(pairs(store)).toEqual(before.slice(0, -1))
    expect(store.edges.some(edge => edge.source === left.id && edge.target === join.id)).toBe(false)
    expect(store.undo()).toBe(true)
    expect(pairs(store)).toEqual(before)
    expectUniqueEdges(store)
  })

  it('preserves the manual connection across undo and redo', () => {
    diamond()
    const before = JSON.stringify(store.edges)
    expect(store.undo()).toBe(true)
    expect(store.edges).toHaveLength(3)
    expect(store.redo()).toBe(true)
    expect(JSON.stringify(store.edges)).toBe(before)
    expectUniqueEdges(store)
  })

  it('does not reuse a saved edge ID when the editor starts cold', async () => {
    const { join } = diamond()
    const saved = snapshot()
    store = await coldStore()
    store.applyWorkflowDefinition(saved)
    const output = store.addNodeFromTemplate(store.templates.find(t => t.kind === 'output')!, { x: 900, y: 0 })!
    store.addConnection({ source: join.id, target: output.id })
    expect(store.edges).toHaveLength(5)
    expectUniqueEdges(store)
  })

  it('preserves topology through a controlled save receipt and reopen', async () => {
    diamond()
    const before = pairs(store)
    let saved!: WorkflowDefinition
    saveWorkflow.mockImplementation(async (workflow: WorkflowDefinition) => {
      saved = { ...JSON.parse(JSON.stringify(workflow)), id: '501', backendDefinitionId: 501, backendVersion: 1 }
      return saved
    })
    await store.saveCurrentWorkflow()
    expect(saveWorkflow).toHaveBeenCalledOnce()
    expect(store.dirty).toBe(false)
    store = await coldStore()
    store.applyWorkflowDefinition(saved)
    expect(pairs(store)).toEqual(before)
    expectUniqueEdges(store)
    const last = store.edges.at(-1)!
    store.setEdges(store.edges.filter(edge => edge.id !== last.id))
    expect(store.undo()).toBe(true)
    expect(pairs(store)).toEqual(before)
    expect(store.redo()).toBe(true)
    expect(store.edges).toHaveLength(3)
  })

  it('leaves incomplete connection events unchanged', () => {
    const revision = store.editRevision
    store.addConnection({ source: '', target: 'absent' })
    expect(store.edges).toHaveLength(0)
    expect(store.historyPast).toHaveLength(0)
    expect(store.editRevision).toBe(revision)
  })

  it('keeps existing condition branch labels', () => {
    const condition = store.addNodeFromTemplate(store.templates.find(t => t.kind === 'condition')!, { x: 0, y: 0 })!
    const output = store.templates.find(t => t.kind === 'output')!
    store.addNodeAfter(condition.id, output)
    const second = store.addNodeFromTemplate(output, { x: 300, y: 200 })!
    store.addConnection({ source: condition.id, target: second.id })
    expect(store.edges.map(edge => edge.label)).toEqual(['true', 'false'])
    expectUniqueEdges(store)
  })
})
