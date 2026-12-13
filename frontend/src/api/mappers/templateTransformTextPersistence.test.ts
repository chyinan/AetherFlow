import { expect, it } from 'vitest'
import { mapWorkflowToDefinitionDTO } from './workflowMapper'
import { defaultMapping } from '@/utils/structuredMapping'
import { nodeTemplates } from '@/services/mock/workflowMock'
import type { WorkflowDefinition } from '@/types/workflow'

function serialize(config: Record<string, unknown>) {
  return mapWorkflowToDefinitionDTO({
    id: 'workflow', name: '文本模板', edges: [], nodes: [{
      id: 'template', type: 'workflow', position: { x: 0, y: 0 },
      data: { kind: 'template-transform', label: '模板', description: '', config, inputs: [], outputs: [], status: 'idle' },
    }],
  } as WorkflowDefinition).nodes[0]!.config!
}

it.each(['\n  Hello {{ name }}\n', '  固定前后空格  ', '\t第一行\r\n{{ name }}\t', 'Hello {{ name }}'])(
  '文本模板 %j 经过 JSON 请求序列化仍逐字保留', template => {
    const wire = JSON.parse(JSON.stringify(serialize({ template })))
    expect(wire.template).toBe(template)
  },
)

it.each(['', ' \t\n '])('显式空白 %j 不替换成默认模板，由现有服务端必填校验拒绝', template => {
  expect(serialize({ template }).template).toBe(template)
})

it('新建节点和缺省模板的兼容默认值不变', () => {
  const template = nodeTemplates.find(item => item.kind === 'template-transform')!
  expect(serialize(template.config).template).toBe('{{ arg1 }}')
  expect(serialize({}).template).toBe('{{ arg1 }}')
  expect(serialize({ template: null }).template).toBe('{{ arg1 }}')
})

it('结构化模式仍保存映射，并原样保留未使用的文本草稿', () => {
  const mapping = defaultMapping()
  for (const template of ['\n  {{ name }}\n', '', '   ']) {
    expect(serialize({ transformMode: 'structured', mapping, template }))
      .toMatchObject({ transformMode: 'structured', mapping, template, outputVariable: 'mappedValue' })
  }
})
