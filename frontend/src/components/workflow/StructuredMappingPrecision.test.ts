// @vitest-environment jsdom
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import StructuredMappingEditor from './StructuredMappingEditor.vue'
import { defaultMapping } from '@/utils/structuredMapping'

const wrappers: VueWrapper[] = []
const precisionMessage = "JSON 数字无法原样保存或预览；精确 ID 请使用与上游一致的字符串，数字比较请使用可无损表示的数字"
const testId = (name: string) => `[data-testid="${name}"]`
function render() {
  const config = { mapping: defaultMapping(), outputVariable: 'saved' }
  const wrapper = mount(StructuredMappingEditor, { props: { nodeId: 'mapper-precision', config } })
  wrappers.push(wrapper)
  return { wrapper, config }
}
afterEach(() => wrappers.splice(0).forEach(wrapper => wrapper.unmount()))

type Surface = 'field' | 'value' | 'filter'
async function edit(wrapper: VueWrapper, surface: Surface, text: string) {
  if (surface === 'field') {
    await wrapper.get(testId('mapping-operation')).setValue('object')
    await wrapper.get('[aria-label="取值方式 1"]').setValue('literal')
    await wrapper.get('[aria-label="字段值 1"]').setValue(text)
    return '[aria-label="字段值 1"]'
  }
  if (surface === 'value') {
    await wrapper.get(testId('mapping-shape')).setValue('value')
    await wrapper.get(testId('mapping-value-type')).setValue('literal')
    await wrapper.get(testId('mapping-value')).setValue(text)
    return testId('mapping-value')
  }
  await wrapper.get(testId('mapping-operation')).setValue('filter')
  await wrapper.get(testId('mapping-filter-enabled')).setValue(true)
  await wrapper.get(testId('mapping-filter-path')).setValue('id')
  await wrapper.get(testId('mapping-filter-operator')).setValue('equals')
  await wrapper.get(testId('mapping-filter-value')).setValue(text)
  return testId('mapping-filter-value')
}

describe('结构化映射的 JSON 数字原值', () => {
  for (const surface of ['field', 'value', 'filter'] as const) {
    it.each([
      '9007199254740993',
      '{"id":9007199254740993}',
      '0.10000000000000001',
      '1e400',
      '1e-400',
    ])(`${surface} 拒绝会被改写的 JSON 数字 %s，并保留草稿和已应用配置`, async text => {
      const { wrapper, config } = render()
      const original = JSON.stringify(config)
      const selector = await edit(wrapper, surface, text)
      expect(wrapper.get(testId('mapping-config-error')).text()).toBe(precisionMessage)
      expect(wrapper.get(testId('apply-mapping')).attributes()).toHaveProperty('disabled')
      await wrapper.get(testId('apply-mapping')).trigger('click')
      expect(wrapper.emitted('apply')).toBeUndefined()
      expect((wrapper.get(selector).element as HTMLInputElement).value).toBe(text)
      expect(JSON.stringify(config)).toBe(original)
      await wrapper.get(testId('mapping-preview-input')).setValue('{"segments":[{"id":1,"text":"unchanged"}]}')
      await wrapper.get(testId('preview-mapping')).trigger('click')
      expect(wrapper.find(testId('mapping-preview-output')).exists()).toBe(false)
      expect(wrapper.get(testId('mapping-preview-error')).text()).toBe(precisionMessage)
    })
  }

  it.each([
    '9007199254740992',
    '"9007199254740993"',
    '{"id":"9007199254740993","score":0.1}',
    '[null,false,1.25e2,"9007199254740993"]',
  ])('仍按原 JSON 类型应用可原样保存的固定值 %s', async text => {
    const { wrapper } = render()
    await edit(wrapper, 'field', text)
    expect(wrapper.find(testId('mapping-config-error')).exists()).toBe(false)
    await wrapper.get(testId('apply-mapping')).trigger('click')
    expect(wrapper.emitted('apply')![0]![0]).toMatchObject({
      mapping: { fields: [{ type: 'literal', value: JSON.parse(text) }] },
    })
  })

  it('相邻数字 ID 的预览明确拒绝精度变化，修正为同类型字符串后只选中目标', async () => {
    const { wrapper } = render()
    await edit(wrapper, 'filter', '9007199254740992')
    const sample = '{"segments":[{"id":9007199254740992,"tag":"A"},{"id":9007199254740993,"tag":"B"}]}'
    await wrapper.get(testId('mapping-preview-input')).setValue(sample)
    await wrapper.get(testId('preview-mapping')).trigger('click')
    expect(wrapper.find(testId('mapping-preview-output')).exists()).toBe(false)
    expect(wrapper.get(testId('mapping-preview-error')).text()).toBe(precisionMessage)
    expect((wrapper.get(testId('mapping-preview-input')).element as HTMLTextAreaElement).value).toBe(sample)
    expect(wrapper.emitted('apply')).toBeUndefined()

    await wrapper.get(testId('mapping-filter-value')).setValue('"9007199254740993"')
    await wrapper.get(testId('mapping-preview-input')).setValue('{"segments":[{"id":"9007199254740992","tag":"A"},{"id":"9007199254740993","tag":"B"}]}')
    expect(wrapper.find(testId('mapping-preview-error')).exists()).toBe(false)
    await wrapper.get(testId('preview-mapping')).trigger('click')
    expect(JSON.parse(wrapper.get(testId('mapping-preview-output')).text())).toEqual([{ id: '9007199254740993', tag: 'B' }])
    await wrapper.get(testId('apply-mapping')).trigger('click')
    expect(wrapper.emitted('apply')![0]![0]).toMatchObject({ mapping: { filter: { value: '9007199254740993' } } })
  })

  it('未启用的筛选草稿和未使用的固定值不阻止有效操作', async () => {
    const { wrapper } = render()
    await edit(wrapper, 'filter', '9007199254740993')
    await wrapper.get(testId('mapping-filter-enabled')).setValue(false)
    await wrapper.get(testId('mapping-operation')).setValue('select')
    expect(wrapper.find(testId('mapping-config-error')).exists()).toBe(false)
    await wrapper.get(testId('apply-mapping')).trigger('click')
    expect(wrapper.emitted('apply')![0]![0]).toMatchObject({ mapping: { operation: 'select', filter: { enabled: false, value: '' } } })
  })
})
