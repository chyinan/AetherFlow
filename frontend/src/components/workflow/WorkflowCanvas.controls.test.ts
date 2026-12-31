// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Controls } from '@vue-flow/controls'
import { useVueFlow } from '@vue-flow/core'
import { mount } from '@vue/test-utils'
import axe from 'axe-core'
import { Lock, Maximize2, Minus, Plus, Unlock } from 'lucide-vue-next'
import * as Vue from 'vue'
import { compileTemplate } from 'vue/compiler-sfc'
import { createI18n, useI18n } from 'vue-i18n'
import { afterEach, describe, expect, it } from 'vitest'
import { enUS } from '@/i18n/locales/en-US'
import { jaJP } from '@/i18n/locales/ja-JP'
import { zhCN } from '@/i18n/locales/zh-CN'

const source = readFileSync(fileURLToPath(new URL('./WorkflowCanvas.vue', import.meta.url)), 'utf8')
const controlsTemplate = source.match(/<Controls(?:\s[^>]*)?>[\s\S]*?<\/Controls>|<Controls\s*\/>/)?.[0]
if (!controlsTemplate) throw new Error('WorkflowCanvas must render its Controls')
const compiled = compileTemplate({
  source: controlsTemplate,
  filename: 'WorkflowCanvas.vue',
  id: 'canvas-controls-test',
  compilerOptions: { mode: 'function' },
})
if (compiled.errors.length) throw new Error(compiled.errors.map(String).join('\n'))
const render = new Function('Vue', compiled.code)(Vue)
const messages = { 'zh-CN': zhCN, 'en-US': enUS, 'ja-JP': jaJP }
let nextId = 0
const wrappers: ReturnType<typeof mount>[] = []

function mountControls(locale: keyof typeof messages = 'en-US') {
  const i18n = createI18n({ legacy: false, locale, messages })
  let flow!: ReturnType<typeof useVueFlow>
  const wrapper = mount(Vue.defineComponent({
    components: { Controls, Lock, Maximize2, Minus, Plus, Unlock },
    setup() {
      flow = useVueFlow(`canvas-controls-test-${++nextId}`)
      const { t } = useI18n()
      return { t }
    },
    render,
  }), { attachTo: document.body, global: { plugins: [i18n] } })
  wrappers.push(wrapper)
  return { wrapper, flow, i18n }
}

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  document.body.innerHTML = ''
})

describe('workflow canvas control accessibility', () => {
  it.each(['zh-CN', 'en-US', 'ja-JP'] as const)('names all native buttons in %s', async (locale) => {
    const { wrapper } = mountControls(locale)
    const labels = messages[locale].workflow.canvasControls
    expect(wrapper.findAll('button').map(button => button.text())).toEqual([
      labels.zoomIn, labels.zoomOut, labels.fitView, labels.lock,
    ])
    expect(wrapper.findAll('button').every(button => button.attributes('type') === 'button')).toBe(true)
    expect(wrapper.findAll('svg').every(icon => icon.attributes('aria-hidden') === 'true')).toBe(true)
    const result = await axe.run(wrapper.element as HTMLElement, {
      runOnly: { type: 'rule', values: ['button-name'] },
    })
    expect(result.violations).toEqual([])
  })

  it('updates labels when the application language changes', async () => {
    const { wrapper, i18n } = mountControls('zh-CN')
    i18n.global.locale.value = 'ja-JP'
    await Vue.nextTick()
    expect(wrapper.find('.vue-flow__controls-zoomin').text()).toBe(jaJP.workflow.canvasControls.zoomIn)
    expect(wrapper.find('.vue-flow__controls-interactive').text()).toBe(jaJP.workflow.canvasControls.lock)
  })

  it('retains native zoom boundaries and action events', async () => {
    const { wrapper, flow } = mountControls()
    const controls = wrapper.findComponent(Controls)
    await wrapper.find('.vue-flow__controls-zoomin').trigger('click')
    await wrapper.find('.vue-flow__controls-zoomout').trigger('click')
    await wrapper.find('.vue-flow__controls-fitview').trigger('click')
    expect(controls.emitted('zoomIn')).toHaveLength(1)
    expect(controls.emitted('zoomOut')).toHaveLength(1)
    expect(controls.emitted('fitView')).toHaveLength(1)
    flow.viewport.value = { ...flow.viewport.value, zoom: flow.maxZoom.value }
    await Vue.nextTick()
    expect((wrapper.find('.vue-flow__controls-zoomin').element as HTMLButtonElement).disabled).toBe(true)
    flow.viewport.value = { ...flow.viewport.value, zoom: flow.minZoom.value }
    await Vue.nextTick()
    expect((wrapper.find('.vue-flow__controls-zoomout').element as HTMLButtonElement).disabled).toBe(true)
  })

  it('describes the next lock action and keeps the focused native button', async () => {
    const { wrapper, flow } = mountControls()
    const button = wrapper.find('.vue-flow__controls-interactive')
    const element = button.element as HTMLButtonElement
    element.focus()
    await button.trigger('click')
    expect(flow.nodesDraggable.value).toBe(false)
    expect(flow.nodesConnectable.value).toBe(false)
    expect(flow.elementsSelectable.value).toBe(false)
    expect(button.text()).toBe(enUS.workflow.canvasControls.unlock)
    expect(document.activeElement).toBe(element)
    await button.trigger('click')
    expect(flow.nodesDraggable.value).toBe(true)
    expect(flow.nodesConnectable.value).toBe(true)
    expect(flow.elementsSelectable.value).toBe(true)
    expect(button.text()).toBe(enUS.workflow.canvasControls.lock)
    expect(document.activeElement).toBe(element)
  })
})
