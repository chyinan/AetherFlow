// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ getNodeConnections: vi.fn(), createNodeConnection: vi.fn(), updateNodeConnection: vi.fn(), probeNodeConnection: vi.fn(), probeSavedNodeConnection: vi.fn() }))
vi.mock('@/api/modules/nodeConnections', () => mocks)
import { i18n } from '@/i18n'
import type { NodeConnection, NodeConnectionProbe } from '@/api/modules/nodeConnections'
import { focusNodeConfigField } from '@/utils/focusNodeConfig'
import NodeConnectionSelector from './NodeConnectionSelector.vue'
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const saved: NodeConnection = { id: 'saved-comfy', name: 'Studio', provider: 'COMFYUI', baseUrl: 'http://image-service:8188', readOnly: false }
const sd: NodeConnection = { id: 'saved-sd', name: 'WebUI', provider: 'STABLE_DIFFUSION_WEBUI', baseUrl: 'http://sd-service:7860', readOnly: false }
const deployment: NodeConnection = { ...saved, id: 'deployment-comfyui', name: 'Deployment', readOnly: true }
function probe(overrides: Partial<NodeConnectionProbe> = {}): NodeConnectionProbe {
  return { status: 'usable', message: 'Backend service options discovered', detectedFrom: 'backend', models: { checkpoints: ['real.safetensors'], vaes: ['real-vae'], loras: ['real-lora'], samplers: ['euler'], schedulers: ['normal'], upscalers: ['bilinear'] }, capabilities: ['IMAGE_GENERATION', 'UPSCALE'], ...overrides }
}
const wrappers: VueWrapper[] = []
function render(config: Record<string, unknown> = { provider: 'COMFYUI' }, nodeType: 'IMAGE_GENERATION' | 'UPSCALE' = 'IMAGE_GENERATION') {
  const wrapper = mount(NodeConnectionSelector, { attachTo: document.body, props: { nodeId: 'node-a', nodeType, config }, global: { plugins: [i18n], stubs: { Teleport: true } } })
  wrappers.push(wrapper); return wrapper
}
async function openForm(wrapper: VueWrapper) {
  await wrapper.get('[data-testid="add-connection"]').trigger('click')
  await wrapper.get('[data-testid="connection-name"]').setValue('New connection')
  await wrapper.get('[data-testid="connection-url"]').setValue('http://new-service:8188')
}
async function testForm(wrapper: VueWrapper) { await wrapper.get('[data-testid="test-connection"]').trigger('click'); await flushPromises() }

describe('节点连接向导', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetAllMocks()
    mocks.getNodeConnections.mockResolvedValue({ connections: [deployment, saved, sd] })
    mocks.probeSavedNodeConnection.mockResolvedValue(probe()); mocks.probeNodeConnection.mockResolvedValue(probe())
    mocks.createNodeConnection.mockResolvedValue({ ...saved, id: 'new-profile' }); mocks.updateNodeConnection.mockResolvedValue(saved)
  })
  afterEach(() => { wrappers.splice(0).forEach((wrapper) => wrapper.unmount()) })
  it('插件专用图的测试与保存携带相同类型，失败后可恢复且不改原图', async () => {
    const graph=JSON.stringify({ n:{class_type:'PluginCustom',inputs:{text:'synthetic'}} })
    const config={provider:'COMFYUI',mode:'workflow',workflow:graph}
    const pluginProbe=probe({ models:{checkpoints:[],vaes:[],loras:[],samplers:[],schedulers:[],upscalers:[]},capabilities:['IMAGE_GENERATION'],warnings:['插件和模型未验证'] })
    mocks.probeNodeConnection.mockResolvedValueOnce(probe({status:'unconfigured',capabilities:[]})).mockResolvedValueOnce(pluginProbe)
    mocks.createNodeConnection.mockRejectedValueOnce(new Error('synthetic save failure')).mockResolvedValueOnce({...saved,id:'plugin-profile'})
    const wrapper=render(config);await flushPromises();await openForm(wrapper)
    await testForm(wrapper)
    expect(wrapper.get('[data-testid="save-connection"]').attributes('disabled')).toBeDefined()
    expect(mocks.createNodeConnection).not.toHaveBeenCalled()
    await testForm(wrapper)
    expect(mocks.probeNodeConnection).toHaveBeenLastCalledWith({provider:'COMFYUI',baseUrl:'http://new-service:8188',workflowNodeTypes:['PluginCustom']})
    await wrapper.get('[data-testid="save-connection"]').trigger('click');await flushPromises()
    expect(wrapper.get('[data-testid="form-error"]').text()).toContain('synthetic save failure')
    expect(wrapper.emitted('apply')).toBeUndefined()
    await wrapper.get('[data-testid="save-connection"]').trigger('click');await flushPromises()
    const request={name:'New connection',provider:'COMFYUI',baseUrl:'http://new-service:8188',workflowNodeTypes:['PluginCustom']}
    expect(mocks.createNodeConnection).toHaveBeenNthCalledWith(1,request)
    expect(mocks.createNodeConnection).toHaveBeenNthCalledWith(2,request)
    expect(wrapper.emitted('apply')).toHaveLength(1)
    expect(config.workflow).toBe(graph);expect(wrapper.emitted('updateConfig')).toBeUndefined()
    expect(mocks.probeSavedNodeConnection).toHaveBeenCalledWith('deployment-comfyui',undefined,undefined,['PluginCustom'])
  })
  it('从 Stable Diffusion 节点切换到 ComfyUI 时向导仍按导入图类型探测并保存', async () => {
    const graph = JSON.stringify({ n: { class_type: 'PluginCustom', inputs: { text: 'synthetic' } } })
    const wrapper = render({ provider: 'STABLE_DIFFUSION_WEBUI', mode: 'workflow', workflowJson: graph })
    await flushPromises()
    await openForm(wrapper)
    await wrapper.get('[data-testid="connection-provider"]').setValue('COMFYUI')
    await testForm(wrapper)

    const workflowNodeTypes = ['PluginCustom']
    expect(mocks.probeNodeConnection).toHaveBeenLastCalledWith({ provider: 'COMFYUI', baseUrl: 'http://new-service:8188', workflowNodeTypes })
    await wrapper.get('[data-testid="save-connection"]').trigger('click')
    await flushPromises()
    expect(mocks.createNodeConnection).toHaveBeenCalledWith({ name: 'New connection', provider: 'COMFYUI', baseUrl: 'http://new-service:8188', workflowNodeTypes })
  })
  it('导入 API 图的探测结果仍提供服务 Checkpoint 目录供显式选择', async () => {
    const graph = JSON.stringify({ plugin: { class_type: 'PluginCustom', inputs: { checkpoint: 'graph-default' } } })
    mocks.probeSavedNodeConnection.mockResolvedValueOnce(probe({
      models: { ...probe().models, checkpoints: ['graph-default', 'model-b.safetensors'] },
      capabilities: ['IMAGE_GENERATION'],
    }))
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id, mode: 'workflow', workflowJson: graph })
    await flushPromises()

    expect(mocks.probeSavedNodeConnection).toHaveBeenCalledWith(saved.id, undefined, undefined, ['PluginCustom'])
    const checkpoint = wrapper.get('[data-testid="model-checkpoint"]')
    expect(checkpoint.text()).toContain('model-b.safetensors')
    await checkpoint.setValue('model-b.safetensors')
    expect(wrapper.emitted('updateConfig')).toEqual([['checkpoint', 'model-b.safetensors']])
  })
  it('导入 ComfyUI API 图不提供无法应用的外层 LoRA 编辑，返回普通生图仍保留原配置', async () => {
    const workflowJson = JSON.stringify({ lora: { class_type: 'LoraLoader', inputs: { lora_name: 'graph.safetensors' } } })
    const lora = [{ name: 'real-lora', weight: 0.75 }]
    const config = { provider: 'COMFYUI', connectionId: saved.id, checkpoint: 'real.safetensors', lora }
    const wrapper = render({ ...config, mode: 'workflow', workflowJson })
    await flushPromises()

    expect(wrapper.find('[data-config-field="lora.0.name"]').exists()).toBe(false)
    expect(wrapper.find('[data-config-field="lora.0.weight"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="imported-api-model-hint"]').text()).toContain('LoRA')
    expect(wrapper.get('[data-testid="model-checkpoint"]').text()).toContain('real.safetensors')

    await wrapper.setProps({ config: { ...config, mode: 'txt2img' } })
    await flushPromises()

    expect(wrapper.find('[data-testid="imported-api-model-hint"]').exists()).toBe(false)
    expect((wrapper.get('[data-config-field="lora.0.name"]').element as HTMLSelectElement).value).toBe('real-lora')
    expect((wrapper.get('[data-config-field="lora.0.weight"]').element as HTMLInputElement).value).toBe('0.75')
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it('定位导入 API 图的 LoRA 错误时聚焦执行图修改说明', async () => {
    const workflowJson = { lora: { class_type: 'LoraLoader', inputs: { lora_name: 'graph.safetensors' } } }
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id, mode: 'workflow', workflowJson })
    wrapper.element.setAttribute('data-node-inspector', 'node-a')
    await flushPromises()

    expect(focusNodeConfigField('node-a', 'lora')).toBe(true)
    expect(document.activeElement).toBe(wrapper.get('[data-testid="imported-api-model-hint"]').element)
  })
  it('打开、测试、取消不保存或修改节点；重开清空状态', async () => {
    const wrapper = render({}); await flushPromises()
    expect(mocks.probeSavedNodeConnection).toHaveBeenCalledWith('deployment-sd', 'IMAGE_GENERATION', undefined)
    await openForm(wrapper); await testForm(wrapper)
    expect(mocks.probeNodeConnection).toHaveBeenCalledWith({ provider: 'STABLE_DIFFUSION_WEBUI', baseUrl: 'http://new-service:8188', nodeType: 'IMAGE_GENERATION' })
    await wrapper.get('[data-testid="cancel-connection"]').trigger('click')
    expect(mocks.createNodeConnection).not.toHaveBeenCalled(); expect(mocks.updateNodeConnection).not.toHaveBeenCalled()
    expect(wrapper.emitted('apply')).toBeUndefined(); expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.get('[data-testid="add-connection"]').trigger('click')
    expect((wrapper.get('[data-testid="connection-url"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('[data-testid="form-status"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="save-connection"]').attributes('disabled')).toBeDefined()
  })
  it('保存成功才同时应用 ID 与 Provider', async () => {
    const pending = deferred<NodeConnection>(); mocks.createNodeConnection.mockReturnValue(pending.promise)
    const wrapper = render(); await flushPromises(); await openForm(wrapper); await testForm(wrapper)
    await wrapper.get('[data-testid="save-connection"]').trigger('click'); expect(wrapper.emitted('apply')).toBeUndefined()
    pending.resolve({ ...sd, id: 'new-profile' }); await flushPromises()
    expect(wrapper.emitted('apply')).toEqual([[{ connectionId: 'new-profile', provider: 'STABLE_DIFFUSION_WEBUI' }, 'node-a']])
    expect(wrapper.emitted('saved')).toHaveLength(1); expect(wrapper.find('[data-testid="connection-dialog"]').exists()).toBe(false)
  })
  it('URL 或 Provider 改动清除测试结果并拒绝迟到响应', async () => {
    const pending = deferred<NodeConnectionProbe>(); mocks.probeNodeConnection.mockReturnValueOnce(pending.promise)
    const wrapper = render(); await flushPromises(); await openForm(wrapper)
    await wrapper.get('[data-testid="test-connection"]').trigger('click')
    await wrapper.get('[data-testid="connection-url"]').setValue('http://changed-service:8188')
    pending.resolve(probe({ message: 'stale URL response' })); await flushPromises()
    expect(wrapper.find('[data-testid="form-status"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="save-connection"]').attributes('disabled')).toBeDefined()
    await testForm(wrapper); expect(wrapper.find('[data-testid="form-status"]').exists()).toBe(true)
    await wrapper.get('[data-testid="connection-provider"]').setValue('STABLE_DIFFUSION_WEBUI')
    expect(wrapper.find('[data-testid="form-status"]').exists()).toBe(false)
  })
  it('取消重开后旧测试不能覆盖新测试', async () => {
    const first = deferred<NodeConnectionProbe>(); const second = deferred<NodeConnectionProbe>()
    mocks.probeNodeConnection.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const wrapper = render(); await flushPromises(); await openForm(wrapper)
    await wrapper.get('[data-testid="test-connection"]').trigger('click'); await wrapper.get('[data-testid="cancel-connection"]').trigger('click')
    await openForm(wrapper); await wrapper.get('[data-testid="test-connection"]').trigger('click')
    second.resolve(probe({ message: 'current response' })); await flushPromises()
    first.resolve(probe({ status: 'unreachable', message: 'stale response' })); await flushPromises()
    expect(wrapper.get('[data-testid="form-status"]').text()).toContain('current response'); expect(wrapper.text()).not.toContain('stale response')
  })
  it('切换节点关闭并清空向导，不接受旧测试', async () => {
    const pending = deferred<NodeConnectionProbe>(); mocks.probeNodeConnection.mockReturnValueOnce(pending.promise)
    const wrapper = render(); await flushPromises(); await openForm(wrapper); await wrapper.get('[data-testid="test-connection"]').trigger('click')
    await wrapper.setProps({ nodeId: 'node-b', config: { provider: sd.provider, connectionId: sd.id } })
    expect(wrapper.find('[data-testid="connection-dialog"]').exists()).toBe(false)
    pending.resolve(probe({ message: 'old node response' })); await flushPromises()
    await wrapper.get('[data-testid="add-connection"]').trigger('click')
    expect(wrapper.find('[data-testid="form-status"]').exists()).toBe(false); expect(wrapper.emitted('apply')).toBeUndefined()
  })
  it('保存中切换节点或导航卸载不会将结果应用给新节点', async () => {
    const pending = deferred<NodeConnection>(); mocks.createNodeConnection.mockReturnValueOnce(pending.promise)
    const wrapper = render(); await flushPromises(); await openForm(wrapper); await testForm(wrapper)
    await wrapper.get('[data-testid="save-connection"]').trigger('click'); await wrapper.setProps({ nodeId: 'node-b' })
    pending.resolve({ ...saved, id: 'saved-for-a' }); await flushPromises(); expect(wrapper.emitted('apply')).toBeUndefined()
    const navigation = deferred<NodeConnection>(); mocks.createNodeConnection.mockReturnValueOnce(navigation.promise)
    await openForm(wrapper); await testForm(wrapper); await wrapper.get('[data-testid="save-connection"]').trigger('click')
    wrapper.unmount(); navigation.resolve({ ...saved, id: 'after-navigation' }); await flushPromises(); expect(wrapper.emitted('apply')).toBeUndefined()
  })
  it('编辑失败保留旧 profile 和模型值', async () => {
    mocks.updateNodeConnection.mockRejectedValue(new Error('Backend rejected unreachable URL'))
    const config = { provider: 'COMFYUI', connectionId: saved.id, checkpoint: 'old.safetensors' }
    const wrapper = render(config); await flushPromises(); await wrapper.get('[data-testid="edit-connection"]').trigger('click')
    await wrapper.get('[data-testid="connection-url"]').setValue('http://changed-service:8188'); await testForm(wrapper)
    await wrapper.get('[data-testid="save-connection"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[data-testid="form-error"]').text()).toContain('Backend rejected'); expect(wrapper.emitted('apply')).toBeUndefined()
    expect(config.connectionId).toBe(saved.id); expect(config.checkpoint).toBe('old.safetensors')
    await wrapper.get('[data-testid="cancel-connection"]').trigger('click'); await wrapper.get('[data-testid="edit-connection"]').trigger('click')
    expect((wrapper.get('[data-testid="connection-url"]').element as HTMLInputElement).value).toBe(saved.baseUrl)
  })
  it.each(['http://name:secret@service:8188', 'https://service.test?token=secret', 'https://service.test/#secret', 'file:///tmp/service'])('拒绝有凭据或不支持的 URL %s', async (url) => {
    const wrapper = render(); await flushPromises(); await openForm(wrapper); await wrapper.get('[data-testid="connection-url"]').setValue(url); await testForm(wrapper)
    expect(mocks.probeNodeConnection).not.toHaveBeenCalled(); expect(wrapper.find('[data-testid="form-error"]').exists()).toBe(true)
  })
  it('缺失的显式 profile 不回退部署默认', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: 'deleted-profile' }); await flushPromises()
    expect(wrapper.find('[data-testid="missing-connection"]').exists()).toBe(true); expect(mocks.probeSavedNodeConnection).not.toHaveBeenCalled()
    expect(wrapper.emitted('apply')).toBeUndefined()
  })
  it('选择保存连接同步 Provider，返回默认清除 connectionId', async () => {
    const wrapper = render(); await flushPromises(); await wrapper.get('[data-testid="connection-select"]').setValue(sd.id)
    expect(wrapper.emitted('apply')?.[0]).toEqual([{ connectionId: sd.id, provider: sd.provider }, 'node-a'])
    await wrapper.setProps({ config: { connectionId: sd.id, provider: sd.provider } }); await flushPromises()
    await wrapper.get('[data-testid="connection-select"]').setValue('')
    expect(wrapper.emitted('apply')?.[1]).toEqual([{ connectionId: undefined, provider: sd.provider }, 'node-a'])
  })
  it('只展示当前服务目录并可见保留不支持旧值，不静默替换', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id, checkpoint: 'old.safetensors', sampler: 'legacy sampler' }); await flushPromises()
    expect(wrapper.get('[data-testid="model-checkpoint"]').findAll('option').map((option) => option.attributes('value'))).toEqual(['', 'old.safetensors', 'real.safetensors'])
    expect(wrapper.get('[data-testid="unsupported-checkpoint"]').text()).toContain('old.safetensors')
    expect(wrapper.get('[data-testid="unsupported-sampler"]').text()).toContain('legacy sampler'); expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.get('[data-testid="model-checkpoint"]').setValue('real.safetensors'); expect(wrapper.emitted('updateConfig')).toEqual([['checkpoint', 'real.safetensors']])
  })
  it('Comfy Checkpoint 显式必填，但不自动选第一个', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id }); await flushPromises()
    expect(wrapper.find('[data-testid="checkpoint-required"]').exists()).toBe(true)
    expect((wrapper.get('[data-testid="model-checkpoint"]').element as HTMLSelectElement).value).toBe(''); expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it('目录未知不是空目录，并显示后端 warning', async () => {
    mocks.probeSavedNodeConnection.mockResolvedValue(probe({ unavailableCatalogs: ['vaes'], warnings: ['VAE discovery not supported'], models: { ...probe().models, vaes: [], loras: [] } }))
    const wrapper = render(); await flushPromises(); const label = wrapper.get('[data-testid="model-vae"]').element.parentElement!
    expect(label.textContent).toContain('目录未知'); expect(label.textContent).not.toContain('服务返回的目录为空')
    expect(wrapper.text()).toContain('服务返回的目录为空'); expect(wrapper.text()).toContain('VAE discovery not supported')
  })
  it('新连接的目录不被上一连接的迟到响应覆盖', async () => {
    const first = deferred<NodeConnectionProbe>(); const second = deferred<NodeConnectionProbe>()
    mocks.probeSavedNodeConnection.mockImplementation((id: string) => id === saved.id ? first.promise : second.promise)
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id }); await flushPromises()
    await wrapper.setProps({ config: { provider: sd.provider, connectionId: sd.id } })
    second.resolve(probe({ message: 'new catalog', models: { ...probe().models, checkpoints: ['sd-model'] } })); await flushPromises()
    first.resolve(probe({ message: 'old catalog', models: { ...probe().models, checkpoints: ['old-model'] } })); await flushPromises()
    expect(wrapper.get('[data-testid="selected-status"]').text()).toContain('new catalog')
    expect(wrapper.get('[data-testid="model-checkpoint"]').text()).toContain('sd-model'); expect(wrapper.text()).not.toContain('old-model')
  })
  it('只读部署项无编辑入口，放大列出服务算法', async () => {
    const wrapper = render({ provider: 'COMFYUI' }, 'UPSCALE'); await flushPromises()
    expect(wrapper.find('[data-testid="edit-connection"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="model-upscaler"]').text()).toContain('bilinear'); expect(wrapper.find('[data-testid="model-checkpoint"]').exists()).toBe(false)
  })
  it('同 ID 编辑保存后重读服务目录，旧地址响应不能覆盖新地址', async () => {
    const oldProbe = deferred<NodeConnectionProbe>(); const newProbe = deferred<NodeConnectionProbe>()
    mocks.probeSavedNodeConnection.mockReturnValueOnce(oldProbe.promise).mockReturnValueOnce(newProbe.promise)
    mocks.updateNodeConnection.mockResolvedValue({ ...saved, baseUrl: 'http://new-host:8188' })
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id }); await flushPromises()
    await wrapper.get('[data-testid="edit-connection"]').trigger('click')
    await wrapper.get('[data-testid="connection-url"]').setValue('http://new-host:8188'); await testForm(wrapper)
    await wrapper.get('[data-testid="save-connection"]').trigger('click'); await flushPromises()
    expect(mocks.probeSavedNodeConnection).toHaveBeenCalledTimes(2)
    newProbe.resolve(probe({ message: 'new endpoint', models: { ...probe().models, checkpoints: ['new-host-model'] } })); await flushPromises()
    oldProbe.resolve(probe({ message: 'old endpoint', models: { ...probe().models, checkpoints: ['old-host-model'] } })); await flushPromises()
    expect(wrapper.get('[data-testid="selected-status"]').text()).toContain('new endpoint')
    expect(wrapper.get('[data-testid="model-checkpoint"]').text()).toContain('new-host-model')
    expect(wrapper.text()).not.toContain('old-host-model')
  })
  it('没有 ID 的旧节点只读保留模型参数；显式选部署连接才可编辑', async () => {
    const wrapper = render({ provider: 'COMFYUI', sampler: 'legacy' }); await flushPromises()
    expect(wrapper.get('[data-testid="model-sampler"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="legacy-model-hint"]').exists()).toBe(true)
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.get('[data-testid="connection-select"]').setValue(deployment.id)
    expect(wrapper.emitted('apply')?.[0]).toEqual([{ connectionId: deployment.id, provider: 'COMFYUI' }, 'node-a'])
    await wrapper.setProps({ config: { provider: 'COMFYUI', connectionId: deployment.id, sampler: 'legacy' } }); await flushPromises()
    expect(wrapper.get('[data-testid="model-sampler"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-testid="model-sampler"]').setValue('euler')
    expect(wrapper.emitted('updateConfig')).toEqual([['sampler', 'euler']])
  })

  it('Escape 不冒泡到父页面，关闭后恢复触发按钮焦点', async () => {
    const wrapper = render(); await flushPromises()
    const opener = wrapper.get('[data-testid="add-connection"]')
    ;(opener.element as HTMLButtonElement).focus(); await opener.trigger('click')
    expect(document.activeElement).toBe(wrapper.get('[data-testid="connection-name"]').element)
    const bubbled = vi.fn(); window.addEventListener('keydown', bubbled)
    await wrapper.get('[data-testid="connection-dialog"]').trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('[data-testid="connection-dialog"]').exists()).toBe(false)
    expect(document.activeElement).toBe(opener.element); expect(bubbled).not.toHaveBeenCalled()
    window.removeEventListener('keydown', bubbled)
  })
  it('名称长度与后端 80 字符限制一致，超长时不会测试或保存', async () => {
    const wrapper = render(); await flushPromises(); await openForm(wrapper)
    expect(wrapper.get('[data-testid="connection-name"]').attributes('maxlength')).toBe('80')
    await wrapper.get('[data-testid="connection-name"]').setValue('x'.repeat(81)); await testForm(wrapper)
    expect(wrapper.get('[data-testid="form-error"]').text()).toContain('80')
    expect(mocks.probeNodeConnection).not.toHaveBeenCalled(); expect(mocks.createNodeConnection).not.toHaveBeenCalled()
  })

  it('保存成功使旧的在途列表失效，新 profile 不被迟到列表抹掉', async () => {
    const oldList = deferred<{ connections: NodeConnection[] }>()
    mocks.getNodeConnections.mockReturnValueOnce(oldList.promise)
    const wrapper = render(); await openForm(wrapper); await testForm(wrapper)
    await wrapper.get('[data-testid="save-connection"]').trigger('click'); await flushPromises()
    await wrapper.setProps({ config: { provider: 'COMFYUI', connectionId: 'new-profile' } }); await flushPromises()
    expect(wrapper.get('[data-testid="connection-select"]').attributes('disabled')).toBeUndefined()
    oldList.resolve({ connections: [deployment] }); await flushPromises()
    expect(wrapper.find('[data-testid="missing-connection"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="connection-select"]').find('option[value="new-profile"]').text()).toContain('Studio')
  })
  it('旧节点空 Provider 按既有序列化规则：图像为 SD、放大为 Comfy', async () => {
    const image = render({}); const upscale = render({}, 'UPSCALE'); await flushPromises()
    expect((image.get('[data-testid="default-provider"]').element as HTMLSelectElement).value).toBe('STABLE_DIFFUSION_WEBUI')
    expect((upscale.get('[data-testid="default-provider"]').element as HTMLSelectElement).value).toBe('COMFYUI')
    expect(image.emitted('apply')).toBeUndefined(); expect(upscale.emitted('apply')).toBeUndefined()
  })

  it('清单定位真实 checkpoint 下拉框，仅显式点击采用探测值', async () => {
    const config = { provider: 'COMFYUI', connectionId: saved.id }
    const wrapper = render(config); await flushPromises()
    expect(wrapper.get('[data-testid="connection-checklist"]').text()).toContain('Checkpoint 尚未选择')
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.get('[data-testid="locate-checkpoint-field-required"]').trigger('click')
    expect(document.activeElement).toBe(wrapper.get('[data-testid="model-checkpoint"]').element)
    await wrapper.get('[data-testid="apply-checkpoint-field-required"]').trigger('click')
    expect(wrapper.emitted('updateConfig')).toEqual([['checkpoint', 'real.safetensors']])
    expect(config).toEqual({ provider: 'COMFYUI', connectionId: saved.id })
    await wrapper.setProps({ config: { ...config, checkpoint: 'real.safetensors' } }); await flushPromises()
    expect(wrapper.find('[data-testid="checklist-checkpoint-field-required"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="checklist-clear"]').exists()).toBe(true)
  })
  it('采样器和调度器分别定位、分别显式采用，不联动替换其他旧参数', async () => {
    const config = { provider: 'COMFYUI', connectionId: saved.id, checkpoint: 'real.safetensors', sampler: 'DPM++ 2M', scheduler: 'legacy' }
    const wrapper = render(config); await flushPromises()
    for (const field of ['sampler', 'scheduler']) {
      await wrapper.get(`[data-testid="locate-${field}-field-unsupported"]`).trigger('click')
      expect(document.activeElement).toBe(wrapper.get(`[data-testid="model-${field}"]`).element)
    }
    await wrapper.get('[data-testid="apply-sampler-field-unsupported"]').trigger('click')
    expect(wrapper.emitted('updateConfig')).toEqual([['sampler', 'euler']])
    expect(config.scheduler).toBe('legacy'); expect(config.sampler).toBe('DPM++ 2M')
  })
  it('默认部署清单要求显式选连接，不自动迁移旧节点或提供禁用字段的假定位', async () => {
    const wrapper = render({ provider: 'COMFYUI', sampler: 'old' }); await flushPromises()
    expect(wrapper.find('[data-testid="checklist-checkpoint-field-defaultUnsupported"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="apply-sampler-field-unsupported"]').exists()).toBe(false)
    await wrapper.get('[data-testid="locate-sampler-field-unsupported"]').trigger('click')
    expect(document.activeElement).toBe(wrapper.get('[data-testid="connection-select"]').element)
    expect(wrapper.emitted('apply')).toBeUndefined(); expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.get('[data-testid="connection-select"]').setValue(deployment.id)
    await wrapper.setProps({ config: { provider: 'COMFYUI', connectionId: deployment.id, sampler: 'old' } }); await flushPromises()
    expect(wrapper.find('[data-testid="apply-sampler-field-unsupported"]').exists()).toBe(true)
  })
  it('未知/空目录不产生假建议，并保留所有旧值', async () => {
    mocks.probeSavedNodeConnection.mockResolvedValue(probe({ unavailableCatalogs: ['samplers'], models: { ...probe().models, samplers: [], schedulers: [] } }))
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id, checkpoint: 'real.safetensors', sampler: 'old', scheduler: 'legacy' }); await flushPromises()
    expect(wrapper.get('[data-testid="checklist-sampler-field-unknown"]').text()).toContain('目录未知')
    expect(wrapper.get('[data-testid="checklist-scheduler-field-empty"]').text()).toContain('没有可用选项')
    expect(wrapper.find('[data-testid^="apply-"]').exists()).toBe(false)
    expect((wrapper.get('[data-testid="model-sampler"]').element as HTMLSelectElement).value).toBe('old')
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it('LoRA 清单定位对应行，采用名称仍保留权重和其他行', async () => {
    const lora = [{ name: 'real-lora', weight: 0.2 }, { name: 'old-lora', weight: 0.7, extension: 'keep' }]
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id, checkpoint: 'real.safetensors', lora }); await flushPromises()
    await wrapper.get('[data-testid="locate-lora-1-unsupported"]').trigger('click')
    expect(document.activeElement?.getAttribute('data-config-field')).toBe('lora.1.name')
    await wrapper.get('[data-testid="apply-lora-1-unsupported"]').trigger('click')
    expect(wrapper.emitted('updateConfig')).toEqual([['lora', [lora[0], { ...lora[1], name: 'real-lora' }]]])
    expect(lora[1]?.name).toBe('old-lora')
  })
  it('不支持的 SD workflow 模式交给父面板定位并附带节点 ID', async () => {
    const wrapper = render({ provider: sd.provider, connectionId: sd.id, mode: 'workflow' }); await flushPromises()
    await wrapper.get('[data-testid="locate-mode-field-unsupportedMode"]').trigger('click')
    expect(wrapper.emitted('locateConfig')).toEqual([['mode', 'node-a']])
    expect(wrapper.find('[data-testid="apply-mode-field-unsupportedMode"]').exists()).toBe(false)
  })
  it('放大清单定位真实算法字段，没有图像生成必填提示', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id, upscaler: 'legacy' }, 'UPSCALE'); await flushPromises()
    await wrapper.get('[data-testid="locate-upscaler-field-unsupported"]').trigger('click')
    expect(document.activeElement).toBe(wrapper.get('[data-testid="model-upscaler"]').element)
    await wrapper.get('[data-testid="apply-upscaler-field-unsupported"]').trigger('click')
    expect(wrapper.emitted('updateConfig')).toEqual([['upscaler', 'bilinear']])
    expect(wrapper.find('[data-testid="checkpoint-required"]').exists()).toBe(false)
  })
  it('向导测试展示保存后的待办预览，但测试/取消不应用兼容值', async () => {
    const wrapper = render({ provider: 'COMFYUI', checkpoint: 'old', sampler: 'old' }); await flushPromises()
    await openForm(wrapper); await testForm(wrapper)
    expect(wrapper.get('[data-testid="form-checklist"]').text()).toContain('Checkpoint“old”不在当前服务目录')
    expect(wrapper.get('[data-testid="form-checklist"]').find('button').exists()).toBe(false)
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.get('[data-testid="cancel-connection"]').trigger('click'); await openForm(wrapper)
    expect(wrapper.find('[data-testid="form-checklist"]').exists()).toBe(false)
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it('当前连接取消后立即可重试，迟到结果不能覆盖新清单', async () => {
    const old = deferred<NodeConnectionProbe>(); const current = deferred<NodeConnectionProbe>()
    mocks.probeSavedNodeConnection.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id }); await flushPromises()
    await wrapper.get('[data-testid="cancel-current-test"]').trigger('click')
    expect(wrapper.text()).toContain('本次测试已取消')
    expect(wrapper.get('[data-testid="refresh-connection"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-testid="refresh-connection"]').trigger('click')
    current.resolve(probe({ models: { ...probe().models, checkpoints: ['current-model'] } })); await flushPromises()
    old.resolve(probe({ models: { ...probe().models, checkpoints: ['old-model'] } })); await flushPromises()
    expect(wrapper.get('[data-testid="apply-checkpoint-field-required"]').text()).toContain('current-model')
    expect(wrapper.text()).not.toContain('old-model'); expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it.each(['目录失败', '诊断失败', '诊断成功'] as const)('主动重测时保留键盘入口且不重复读取：%s', async (outcome) => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id })
    await flushPromises()
    const catalog = deferred<{ connections: NodeConnection[] }>()
    const diagnostic = deferred<NodeConnectionProbe>()
    mocks.getNodeConnections.mockReturnValueOnce(catalog.promise)
    if (outcome !== '目录失败') mocks.probeSavedNodeConnection.mockReturnValueOnce(diagnostic.promise)

    const refresh = wrapper.get<HTMLButtonElement>('[data-testid="refresh-connection"]').element
    const other = wrapper.get<HTMLButtonElement>('[data-testid="add-connection"]').element
    refresh.focus()
    refresh.click()
    await flushPromises()

    function verifyPending() {
      expect.soft(refresh.disabled).toBe(false)
      expect.soft(refresh.getAttribute('aria-disabled')).toBe('true')
      // jsdom 不执行 Tab 默认动作；确认用户离开之后还能再次聚焦这个原生按钮。
      other.focus()
      refresh.focus()
      expect.soft(document.activeElement).toBe(refresh)
      for (const key of ['Enter', ' ']) {
        const activation = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        refresh.dispatchEvent(activation)
        expect.soft(activation.defaultPrevented).toBe(true)
      }
      // 模拟已经排队的点击，验证处理器而非 DOM 渲染阻止重复请求。
      refresh.click()
      refresh.click()
      expect(mocks.getNodeConnections).toHaveBeenCalledTimes(2)
    }

    verifyPending()
    if (outcome === '目录失败') {
      catalog.reject(new Error('目录暂不可用'))
    } else {
      catalog.resolve({ connections: [saved] })
      await flushPromises()
      expect(wrapper.find('[data-testid="cancel-current-test"]').exists()).toBe(true)
      verifyPending()
      if (outcome === '诊断失败') diagnostic.reject(new Error('诊断暂不可用'))
      else {
        other.focus()
        diagnostic.resolve(probe({ message: '当前诊断成功' }))
      }
    }
    await flushPromises()

    expect(wrapper.text()).toContain({
      目录失败: '目录暂不可用', 诊断失败: '诊断暂不可用', 诊断成功: '当前诊断成功',
    }[outcome])
    expect(document.activeElement).toBe(outcome === '诊断成功' ? other : refresh)
    expect(refresh.getAttribute('aria-disabled')).toBeNull()
    expect(mocks.probeSavedNodeConnection).toHaveBeenCalledTimes(outcome === '目录失败' ? 1 : 2)
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(wrapper.emitted('updateConfig')).toBeUndefined()

    if (outcome !== '诊断成功') {
      const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
      refresh.dispatchEvent(held)
      expect(held.defaultPrevented).toBe(true)
      const fresh = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      refresh.dispatchEvent(fresh)
      expect(fresh.defaultPrevented).toBe(false)
      refresh.click()
      await flushPromises()
      expect(mocks.getNodeConnections).toHaveBeenCalledTimes(3)
      expect(wrapper.get('[data-testid="selected-status"]').text()).toContain(probe().message)
    }
  })
  it.each(['取消', '成功', '失败'] as const)('当前连接测试%s后，焦点从移除的取消按钮回到重测按钮', async (outcome) => {
    const pending = deferred<NodeConnectionProbe>()
    mocks.probeSavedNodeConnection.mockReturnValueOnce(pending.promise)
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id })
    await flushPromises()

    const retry = wrapper.get<HTMLButtonElement>('[data-testid="refresh-connection"]').element
    const cancel = wrapper.get<HTMLButtonElement>('[data-testid="cancel-current-test"]').element
    expect(retry.getAttribute('aria-disabled')).toBe('true')
    cancel.focus()
    expect(document.activeElement).toBe(cancel)

    if (outcome === '取消') cancel.click()
    else if (outcome === '成功') pending.resolve(probe())
    else pending.reject(new Error('temporary diagnostics failure'))
    await flushPromises()

    expect(cancel.isConnected).toBe(false)
    expect(retry.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(retry)
    if (outcome === '取消') {
      expect(wrapper.text()).toContain('本次测试已取消')
      retry.click()
      await flushPromises()
      expect(mocks.probeSavedNodeConnection).toHaveBeenCalledTimes(2)
      pending.resolve(probe({ message: 'stale cancelled diagnostics' }))
      await flushPromises()
      expect(wrapper.text()).not.toContain('stale cancelled diagnostics')
    }
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })

  it('连接诊断结束时不会从用户已选的其他控件夺回焦点', async () => {
    const pending = deferred<NodeConnectionProbe>()
    mocks.probeSavedNodeConnection.mockReturnValueOnce(pending.promise)
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id })
    await flushPromises()

    const cancel = wrapper.get<HTMLButtonElement>('[data-testid="cancel-current-test"]').element
    const other = wrapper.get<HTMLButtonElement>('[data-testid="add-connection"]').element
    cancel.focus()
    other.focus()
    expect(document.activeElement).toBe(other)

    pending.resolve(probe())
    await flushPromises()

    expect(cancel.isConnected).toBe(false)
    expect(document.activeElement).toBe(other)
  })

  it('快速切换 A→B→A 后旧 A 探测及旧按钮不能写入当前节点', async () => {
    const first = deferred<NodeConnectionProbe>(); const second = deferred<NodeConnectionProbe>(); const third = deferred<NodeConnectionProbe>()
    mocks.probeSavedNodeConnection.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id }); await flushPromises()
    await wrapper.setProps({ nodeId: 'node-b' }); await flushPromises()
    await wrapper.setProps({ nodeId: 'node-a' }); await flushPromises()
    third.resolve(probe({ models: { ...probe().models, checkpoints: ['new-a'] } })); await flushPromises()
    first.resolve(probe({ models: { ...probe().models, checkpoints: ['old-a'] } }))
    second.resolve(probe({ models: { ...probe().models, checkpoints: ['old-b'] } })); await flushPromises()
    const staleButton = wrapper.get('[data-testid="apply-checkpoint-field-required"]')
    expect(staleButton.text()).toContain('new-a')
    await wrapper.setProps({ nodeId: 'node-c' }); await flushPromises()
    await staleButton.trigger('click')
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it('重测开始立即撤销旧建议，旧按钮事件不应用值', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: saved.id }); await flushPromises()
    const staleButton = wrapper.get('[data-testid="apply-checkpoint-field-required"]')
    const next = deferred<NodeConnectionProbe>(); mocks.probeSavedNodeConnection.mockReturnValueOnce(next.promise)
    await wrapper.get('[data-testid="refresh-connection"]').trigger('click')
    await staleButton.trigger('click')
    expect(wrapper.find('[data-testid="connection-checklist"]').exists()).toBe(false)
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
    next.resolve(probe()); await flushPromises()
    await wrapper.get('[data-testid="apply-checkpoint-field-required"]').trigger('click')
    expect(wrapper.emitted('updateConfig')).toEqual([['checkpoint', 'real.safetensors']])
  })
  it('配置与保存连接 Provider 不一致时明确提示同步，不猜测模型默认', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: sd.id }); await flushPromises()
    expect(wrapper.get('[data-testid="connection-checklist"]').text()).toContain('Provider 与连接不一致')
    expect(wrapper.find('[data-testid^="apply-"]').exists()).toBe(false)
    await wrapper.get('[data-testid="locate-connectionId-field-providerMismatch"]').trigger('click')
    expect(document.activeElement).toBe(wrapper.get('[data-testid="connection-select"]').element)
  })

  it.each([
    ['workflow', 'invalid legacy JSON', 'ignoredWorkflowAlias'],
    ['workflowJson', '{invalid', 'ignoredWorkflowJson'],
  ] as const)('未生效的 %s 导入继续检查默认值并准确请求外部字段定位', async (field, value, reason) => {
    mocks.probeSavedNodeConnection.mockResolvedValue(probe({ models: { ...probe().models, samplers: ['custom'], schedulers: ['custom'] } }))
    const config = { provider: 'COMFYUI', mode: 'workflow', [field]: value }
    const wrapper = render(config); await flushPromises()
    expect(wrapper.find('[data-testid="checklist-sampler-field-defaultUnsupported"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="checklist-scheduler-field-defaultUnsupported"]').exists()).toBe(true)
    await wrapper.get(`[data-testid="locate-${field}-field-${reason}"]`).trigger('click')
    expect(wrapper.emitted('locateConfig')).toEqual([[field, 'node-a']])
    expect(config[field]).toEqual(value); expect(wrapper.emitted('updateConfig')).toBeUndefined()
  })
  it('显式同步当前保存连接 Provider 可实际恢复，并完整保留模型参数', async () => {
    const config = { provider: 'COMFYUI', connectionId: sd.id, checkpoint: 'old-model', sampler: 'old-sampler', scheduler: 'old-scheduler' }
    const wrapper = render(config); await flushPromises()
    expect(wrapper.emitted('apply')).toBeUndefined()
    await wrapper.get('[data-testid="sync-connection-provider"]').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[{ connectionId: sd.id, provider: sd.provider }, 'node-a']])
    expect(wrapper.emitted('updateConfig')).toBeUndefined()
    await wrapper.setProps({ config: { ...config, ...(wrapper.emitted('apply')![0]![0] as object) } }); await flushPromises()
    expect(wrapper.find('[data-testid="checklist-connectionId-field-providerMismatch"]').exists()).toBe(false)
    expect((wrapper.get('[data-testid="model-checkpoint"]').element as HTMLSelectElement).value).toBe('old-model')
    expect((wrapper.get('[data-testid="model-sampler"]').element as HTMLSelectElement).value).toBe('old-sampler')
    expect((wrapper.get('[data-testid="model-scheduler"]').element as HTMLSelectElement).value).toBe('old-scheduler')
  })
  it('切换节点后旧同步 Provider 按钮不能把新节点应用成旧连接', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: sd.id }); await flushPromises()
    const oldButton = wrapper.get('[data-testid="sync-connection-provider"]')
    await wrapper.setProps({ nodeId: 'node-b', config: { provider: sd.provider, connectionId: saved.id } }); await flushPromises()
    await oldButton.trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    await wrapper.get('[data-testid="sync-connection-provider"]').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[{ connectionId: saved.id, provider: saved.provider }, 'node-b']])
  })
  it('重测期间或打开向导时不能使用旧 Provider 同步操作', async () => {
    const wrapper = render({ provider: 'COMFYUI', connectionId: sd.id }); await flushPromises()
    const oldButton = wrapper.get('[data-testid="sync-connection-provider"]')
    await openForm(wrapper); await oldButton.trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    await wrapper.get('[data-testid="cancel-connection"]').trigger('click')
    const pending = deferred<NodeConnectionProbe>(); mocks.probeSavedNodeConnection.mockReturnValueOnce(pending.promise)
    await wrapper.get('[data-testid="refresh-connection"]').trigger('click'); await oldButton.trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    pending.resolve(probe()); await flushPromises()
    await wrapper.get('[data-testid="sync-connection-provider"]').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[{ connectionId: sd.id, provider: sd.provider }, 'node-a']])
  })

})
