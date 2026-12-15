// @vitest-environment jsdom
// 通知恢复回归：真实顶栏、Pinia和历史合并；通知API与实时订阅始终使用无网络内存替身。
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const doubles = vi.hoisted(() => ({ list: vi.fn(), mark: vi.fn(), clear: vi.fn(), subscribe: vi.fn() }))
vi.mock('@/api/modules/notify', () => ({
  listNotificationMessages: doubles.list,
  markAllNotificationMessagesRead: doubles.mark,
  clearNotificationMessages: doubles.clear,
}))
vi.mock('@/services/realtime/realtimeClient', () => ({ realtimeClient: { subscribeNotifications: doubles.subscribe } }))

import { i18n } from '@/i18n'
import { useAuthStore } from '@/stores/authStore'
import { useUiStore } from '@/stores/uiStore'
import TopStatusBar from '@/components/layout/TopStatusBar.vue'

type RecordItem = { id: number; channel: string; eventType: string; payload: { title: string; message: string }; status: string; createdAt: string }
type LiveMessage = { eventId?: string; channel: string; eventType: string; payload: { title: string; message: string }; occurredAt: string; status?: string }
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
const record = (id: number, status = 'UNREAD'): RecordItem => ({ id, channel: 'workflow', eventType: 'completed', payload: { title: `合成历史通知${id}`, message: `合成正常消息${id}` }, status, createdAt: `2026-10-16T10:0${id}:00.000Z` })
let releases: (() => void)[] = []
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function gate() { const d = deferred<void>(); releases.push(() => d.resolve()); return d }
let wrapper: VueWrapper | undefined
let server: RecordItem[]
let live: { onOpen?: (transport: 'sse' | 'websocket') => void; onMessage: (message: LiveMessage) => void; onConnectionChange: (state: 'online' | 'offline' | 'reconnecting') => void }
let errors: string[]
let markFailure: boolean
let clearFailure: boolean
let markGate: ReturnType<typeof gate> | undefined
let clearGate: ReturnType<typeof gate> | undefined
const text = (key: string) => i18n.global.t(`notifications.${key}`)
const panel = () => document.querySelector<HTMLElement>('#notification-panel')
const panelText = () => panel()?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const titles = () => [...(panel()?.querySelectorAll('article p.truncate') ?? [])].map(item => item.textContent)
function action(key: 'markAllRead' | 'clear') { return [...(panel()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(button => button.textContent?.trim() === text(key)) }
async function clickAction(key: 'markAllRead' | 'clear') { const button = action(key); if (!button) throw new Error(`缺少操作 ${key}`); button.click(); await flushPromises() }
async function toggle() { await wrapper!.get('[aria-controls="notification-panel"]').trigger('click'); await flushPromises() }
function emitLive(title = '写入确认后到达的新通知', eventId?: string) { live.onMessage({ eventId, channel: 'workflow', eventType: 'completed', payload: { title, message: '合成实时正常消息' }, occurredAt: '2026-10-16T10:20:00.000Z' }) }
function observe(name: string, extra: Record<string, unknown> = {}) {
  const store = useUiStore()
  const entry = { name, server: copy(server), notifications: copy(store.notifications), unread: store.unreadNotificationCount,
    loading: store.notificationsLoading, listCalls: doubles.list.mock.calls.length, markCalls: doubles.mark.mock.calls.length,
    clearCalls: doubles.clear.mock.calls.length, errors: copy(errors), panelText: panelText(), titles: titles(), html: panel()?.outerHTML ?? '',
    actionEnabled: { mark: action('markAllRead') ? !action('markAllRead')!.disabled : null, clear: action('clear') ? !action('clear')!.disabled : null }, ...extra }
  return entry
}
async function setup() {
  const pinia = createPinia(); setActivePinia(pinia); i18n.global.locale.value = 'zh-CN'
  const auth = useAuthStore()
  // 每项只有同一个正常普通USER初始化，无登录、身份切换或权限边界探测。
  auth.user = { id: 'notification-review-user', userId: 7, name: '合成普通用户', workspace: '合成工作区', role: 'operator', roles: ['operator'], rawRoles: ['USER'] }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:pathMatch(.*)*', component: { template: '<main />' } }] })
  await router.push('/home'); await router.isReady()
  wrapper = mount(TopStatusBar, { attachTo: document.body, global: { plugins: [pinia, router, i18n],
    config: { errorHandler: error => errors.push(error instanceof Error ? error.message : String(error)) },
    stubs: { AccountDropdown: { template: '<button>账户占位</button>' } } } })
  await flushPromises()
  return useUiStore()
}
beforeEach(() => {
  // Historical API returns newest first, matching the notify service orderByDesc(createdAt, id).
  localStorage.clear(); releases = []; errors = []; server = [record(2), record(1, 'READ')]
  markFailure = false; clearFailure = false; markGate = undefined; clearGate = undefined
  doubles.list.mockReset().mockImplementation(async () => copy(server))
  doubles.mark.mockReset().mockImplementation(async () => {
    if (markFailure) throw Object.assign(new Error('合成422：服务端明确拒绝全部已读'), { response: { status: 422 } })
    // 正常内存写入先提交，然后可控制ACK迟到；期间发来的新实时项不在该次提交快照中。
    server = server.map(item => ({ ...item, status: 'READ' }))
    if (markGate) await markGate.promise
  })
  doubles.clear.mockReset().mockImplementation(async () => {
    if (clearFailure) throw Object.assign(new Error('合成422：服务端明确拒绝清空'), { response: { status: 422 } })
    server = []
    if (clearGate) await clearGate.promise
  })
  doubles.subscribe.mockReset().mockImplementation((_user: unknown, callbacks: typeof live) => { live = callbacks; return () => undefined })
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('本审查禁止真实fetch') }))
})
afterEach(async () => {
  releases.forEach(release => release()); await flushPromises()
  useUiStore().stopNotificationStream()
  wrapper?.unmount(); wrapper = undefined; document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks()
})

describe('正常与既有合并契约对照', () => {
  it('成功历史读取后打开可见真实合成列表及未读数', async () => {
    const store = await setup(); await toggle()
    expect(titles()).toEqual(['合成历史通知2', '合成历史通知1']); expect(store.unreadNotificationCount).toBe(1)
    expect(doubles.list).toHaveBeenCalledTimes(2); expect(errors).toEqual([]); observe('正常历史打开')
  })
  it('成功空历史才展示真实空列表', async () => {
    server = []; await setup(); await toggle()
    expect(panelText()).toContain(text('empty')); expect(titles()).toEqual([]); observe('正常空历史')
  })
  it('全部已读成功使服务端与本地一致，关闭重开保持结果', async () => {
    const store = await setup(); await toggle(); await clickAction('markAllRead')
    expect(server.every(item => item.status === 'READ')).toBe(true); expect(store.unreadNotificationCount).toBe(0)
    await toggle(); await toggle(); expect(store.unreadNotificationCount).toBe(0); expect(titles()).toHaveLength(2); observe('正常已读重开')
  })
  it('清空成功使服务端与本地一致，关闭重开仍为空', async () => {
    const store = await setup(); await toggle(); await clickAction('clear')
    expect(server).toEqual([]); expect(store.notifications).toEqual([]); expect(panelText()).toContain(text('empty'))
    await toggle(); await toggle(); expect(titles()).toEqual([]); expect(doubles.clear).toHaveBeenCalledTimes(1); observe('正常清空重开')
  })
  it('刷新失败保留已显示历史，关闭重开读取可恢复', async () => {
    const store = await setup(); doubles.list.mockRejectedValueOnce(new Error('合成历史读取失败')); await toggle()
    expect(titles()).toHaveLength(2); expect(store.unreadNotificationCount).toBe(1); expect(store.notificationsLoading).toBe(false)
    server = [record(3)]; await toggle(); await toggle(); expect(titles()).toEqual(['合成历史通知3']); observe('有缓存刷新失败及重开恢复')
  })
  it.each(['offline', 'online'] as const)('满20条历史时重新打开面板仍保留最新的 %s 连接提示', async state => {
    const historicalTime = Date.parse('2026-10-16T09:00:00.000Z')
    server = Array.from({ length: 20 }, (_, index) => ({
      ...record(20 - index),
      payload: { title: `合成历史通知${20 - index}`, message: 'notifications.connectionUnknown' },
      createdAt: new Date(historicalTime - index * 60_000).toISOString(),
    }))
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-16T10:00:00.000Z'))
    const store = await setup()
    live.onConnectionChange('offline')
    if (state === 'online') live.onConnectionChange('online')
    const messageKey = state === 'offline' ? 'notifications.connectionIssue' : 'notifications.realtimeRestored'
    const notice = store.notifications[0]!
    expect(notice.messageKey).toBe(messageKey)
    expect(notice.read).toBe(false)

    await toggle()
    expect(titles()).toHaveLength(20)
    expect(store.notifications.find(item => item.id === notice.id)).toMatchObject({ messageKey, read: false })
    expect(titles()[0]).toBe('Realtime')
    expect(store.notifications.at(-1)?.id).toBe('record-2')

    await toggle()
    await toggle()
    expect(titles()[0]).toBe('Realtime')
    expect(store.notifications[0]?.id).toBe(notice.id)
    expect(doubles.list).toHaveBeenCalledTimes(3)
  })
  it('正常历史替换旧后端记录，同时保留新实时项及本地连接合成项', async () => {
    const store = await setup(); await toggle(); emitLive('历史刷新期间的合成实时项'); live.onConnectionChange('offline')
    server = [record(3)]; await store.loadNotificationMessages(); await nextTick()
    expect(store.notifications.map(item => item.id).filter(id => id.startsWith('record-'))).toEqual(['record-3'])
    expect(store.notifications.some(item => item.title === '历史刷新期间的合成实时项')).toBe(true)
    expect(store.notifications.some(item => item.messageKey === 'notifications.connectionIssue')).toBe(true)
    server = []; await store.loadNotificationMessages(); await nextTick()
    expect(store.notifications).toHaveLength(2); expect(titles()).toContain('历史刷新期间的合成实时项'); observe('正常合并保持非后端项')
  })
})

describe('失败结果与可恢复操作', () => {
  it('全部已读被明确拒绝时保留未读事实并显示可重试失败', async () => {
    const store = await setup(); await toggle(); markFailure = true; await clickAction('markAllRead')
    const failed = observe('全部已读明确拒绝')
    expect.soft(server[0]!.status).toBe('UNREAD'); expect.soft(store.unreadNotificationCount).toBe(1)
    expect.soft(panelText()).toMatch(/失败|未完成|重试/)
    markFailure = false; await clickAction('markAllRead'); expect(store.unreadNotificationCount).toBe(0)
    expect(doubles.mark).toHaveBeenCalledTimes(2); observe('全部已读显式重试成功', { originalUnread: failed.unread })
  })
  it('清空被明确拒绝时保留列表和直接重试入口，重开可再读取', async () => {
    const store = await setup(); await toggle(); clearFailure = true; await clickAction('clear')
    observe('清空明确拒绝')
    expect.soft(server).toHaveLength(2); expect.soft(store.notifications).toHaveLength(2)
    expect.soft(titles()).toHaveLength(2); expect.soft(panelText()).toMatch(/失败|未完成|重试/)
    expect.soft(Boolean(action('clear')) || /重试/.test(panelText())).toBe(true)
    clearFailure = false; await toggle(); await toggle(); expect(titles()).toHaveLength(2)
    await clickAction('clear'); expect(server).toEqual([]); expect(store.notifications).toEqual([]); observe('清空失败重开再试成功')
  })
  it('冷启动等待和历史失败区别于确实无消息，并能重开恢复', async () => {
    server = []; const loading = gate(); doubles.list.mockImplementation(async () => { await loading.promise; throw new Error('合成历史暂不可用') })
    const store = await setup(); await toggle(); const pending = observe('冷启动读取等待')
    expect.soft(store.notificationsLoading).toBe(true); expect.soft(panelText()).toMatch(/加载|正在|读取/)
    expect.soft(panelText()).not.toContain(text('empty'))
    loading.resolve(); await flushPromises(); const failed = observe('冷启动读取失败')
    expect.soft(panelText()).toMatch(/失败|不可用|重试/); expect.soft(panelText()).not.toContain(text('empty'))
    doubles.list.mockResolvedValue([record(3)]); await toggle(); await toggle()
    expect(titles()).toEqual(['合成历史通知3']); observe('冷启动失败重开恢复', { pending: pending.panelText, failed: failed.panelText })
  })
  it.each(['markAllRead', 'clear'] as const)('%s 等待时重复点击只有一个内存写请求，并向用户说明正在处理', async key => {
    await setup(); await toggle(); const waiting = gate()
    if (key === 'markAllRead') markGate = waiting; else clearGate = waiting
    await clickAction(key); await clickAction(key); observe(`${key}在途重复点击`)
    const fn = key === 'markAllRead' ? doubles.mark : doubles.clear
    expect.soft(fn).toHaveBeenCalledTimes(1)
    expect.soft(action(key)?.disabled === true || /处理中|正在|清空中|标记中/.test(panelText())).toBe(true)
    waiting.resolve(); await flushPromises(); observe(`${key}重复点击后确认完成`)
  })
})

describe('写入和迟到读取', () => {
  it('旧历史在全部已读确认并重开后返回，不能把成功已读回滚成未读', async () => {
    const store = await setup(); await toggle(); const stale = copy(server); const waiting = deferred<RecordItem[]>(); releases.push(() => waiting.resolve(stale))
    doubles.list.mockImplementationOnce(() => waiting.promise); const read = store.loadNotificationMessages()
    await clickAction('markAllRead'); expect(store.unreadNotificationCount).toBe(0)
    await toggle(); await toggle(); expect(store.unreadNotificationCount).toBe(0)
    waiting.resolve(stale); await read; await nextTick(); observe('旧历史覆盖已读确认后的重开')
    expect(store.unreadNotificationCount).toBe(0)
  })
  it('旧历史在清空确认并重开后返回，不能复活已经成功清空的记录', async () => {
    const store = await setup(); await toggle(); const stale = copy(server); const waiting = deferred<RecordItem[]>(); releases.push(() => waiting.resolve(stale))
    doubles.list.mockImplementationOnce(() => waiting.promise); const read = store.loadNotificationMessages()
    await clickAction('clear'); expect(store.notifications).toEqual([])
    await toggle(); await toggle(); expect(store.notifications).toEqual([])
    waiting.resolve(stale); await read; await nextTick(); observe('旧历史复活清空确认后的重开')
    expect(server).toEqual([]); expect(store.notifications).toEqual([]); expect(titles()).toEqual([])
  })
  it('打开触发的新读取已显示后，挂载时更旧的读取不能覆盖较新列表', async () => {
    const oldSnapshot = copy(server); const old = deferred<RecordItem[]>(); releases.push(() => old.resolve(oldSnapshot))
    doubles.list.mockImplementationOnce(() => old.promise); const store = await setup()
    server = [record(3)]; await toggle(); expect(titles()).toEqual(['合成历史通知3'])
    const latest = observe('最新历史先返回', { olderPending: true }); old.resolve(oldSnapshot); await flushPromises(); observe('挂载旧历史晚到', { latestTitles: latest.titles })
    expect(store.notifications.map(item => item.id)).toEqual(['record-3']); expect(titles()).toEqual(['合成历史通知3'])
  })
  it.each(['markAllRead', 'clear'] as const)('%s 服务端已提交而ACK迟到时，新实时通知保持存在且未读', async key => {
    const store = await setup(); await toggle(); const waiting = gate()
    if (key === 'markAllRead') markGate = waiting; else clearGate = waiting
    await clickAction(key); emitLive(); await nextTick(); const fresh = store.notifications.find(item => item.title === '写入确认后到达的新通知')!
    expect(fresh.read).toBe(false); observe(`${key}已提交ACK前新实时项`, { commitBeforeLive: true })
    waiting.resolve(); await flushPromises(); observe(`${key}迟到ACK后的新实时项`, { freshId: fresh.id })
    const retained = store.notifications.find(item => item.id === fresh.id)
    expect(retained).toBeDefined(); expect(retained?.read).toBe(false); expect(titles()).toContain('写入确认后到达的新通知')
  })
})


describe('恢复入口与请求边界', () => {
  it('首次历史失败后可以在当前面板显式重试读取', async () => {
    doubles.list.mockRejectedValue(new Error('合成读取拒绝'))
    await setup(); await toggle()
    expect(panelText()).not.toContain(text('empty'))
    doubles.list.mockResolvedValue([record(3)])
    const retry = [...panel()!.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === text('retryLoad'))
    expect(retry).toBeDefined(); retry!.click(); await flushPromises()
    expect(titles()).toEqual(['合成历史通知3'])
    expect(useUiStore().notificationLoadError ?? false).toBe(false)
  })
  it('键盘激活历史重试后，等待、失败和成功均不丢失通知区域内的焦点', async () => {
    doubles.list.mockRejectedValue(new Error('合成读取拒绝'))
    const store = await setup()
    const bell = wrapper!.get<HTMLButtonElement>('[aria-controls="notification-panel"]').element
    bell.focus()
    await toggle()
    expect(document.activeElement).toBe(panel())
    const retryButton = () => [...panel()!.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === text('retryLoad'))!
    const initialRetry = retryButton()
    const rejected = gate()
    doubles.list.mockImplementationOnce(async () => {
      await rejected.promise
      throw new Error('合成重试暂不可用')
    })
    initialRetry.focus()
    expect(document.activeElement).toBe(initialRetry)
    initialRetry.click()
    await flushPromises()
    expect(initialRetry.isConnected).toBe(false)
    expect(panel()?.querySelector('[role="status"]')?.textContent?.trim()).toBe(text('loading'))
    expect.soft(document.activeElement?.id).toBe('notification-panel')
    rejected.resolve()
    await flushPromises()
    const nextRetry = retryButton()
    expect(nextRetry).toBeDefined()
    expect.soft(document.activeElement === nextRetry).toBe(true)
    const recovered = gate()
    const before = doubles.list.mock.calls.length
    doubles.list.mockImplementationOnce(async () => {
      await recovered.promise
      return [record(3)]
    })
    nextRetry.click()
    await flushPromises()
    expect(doubles.list).toHaveBeenCalledTimes(before + 1)
    expect.soft(document.activeElement?.id).toBe('notification-panel')
    recovered.resolve()
    await flushPromises()
    expect(titles()).toEqual(['合成历史通知3'])
    expect(store.notificationLoadError).toBe(false)
    expect.soft(document.activeElement?.id).toBe('notification-panel')
    expect(panel()?.querySelector('button')?.textContent?.trim()).toBe(text('markAllRead'))
    expect(doubles.mark).not.toHaveBeenCalled()
    expect(doubles.clear).not.toHaveBeenCalled()
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(bell)
  })

  it('历史重试等待中按 Escape，迟到的数据不会重新打开或抢走焦点', async () => {
    doubles.list.mockRejectedValue(new Error('合成读取拒绝'))
    const store = await setup()
    const bell = wrapper!.get<HTMLButtonElement>('[aria-controls="notification-panel"]').element
    bell.focus()
    await toggle()
    const retry = [...panel()!.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === text('retryLoad'))!
    const waiting = gate()
    doubles.list.mockImplementationOnce(async () => {
      await waiting.promise
      return [record(3)]
    })
    retry.focus()
    retry.click()
    await flushPromises()
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(bell)
    waiting.resolve()
    await flushPromises()
    expect(store.notifications.map(item => item.id)).toEqual(['record-3'])
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(bell)
  })

  it('历史重试失败时，不从用户已选中的面板内控件抢回焦点', async () => {
    await setup()
    doubles.list.mockRejectedValueOnce(new Error('合成缓存刷新失败'))
    await toggle()
    const retry = [...panel()!.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === text('retryLoad'))!
    const waiting = gate()
    doubles.list.mockImplementationOnce(async () => {
      await waiting.promise
      throw new Error('合成重试仍不可用')
    })
    retry.focus()
    retry.click()
    await flushPromises()
    const markAll = action('markAllRead')!
    markAll.focus()
    waiting.resolve()
    await flushPromises()
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain(text('loadFailed'))
    expect(document.activeElement).toBe(markAll)
    expect(doubles.mark).not.toHaveBeenCalled()
  })

  it.each(['markAllRead', 'clear'] as const)('%s 操作重试等待和结束后保留通知区域焦点', async key => {
    const store = await setup(); await toggle()
    markFailure = key === 'markAllRead'
    clearFailure = key === 'clear'
    await clickAction(key)
    const retryButton = () => [...panel()!.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === text('retryAction'))!
    const firstRetry = retryButton()
    const writing = key === 'clear' ? doubles.clear : doubles.mark
    const failed = gate()
    writing.mockImplementationOnce(async () => {
      await failed.promise
      throw Object.assign(new Error('合成操作仍未确认'), { response: { status: 422 } })
    })
    firstRetry.focus()
    expect(document.activeElement).toBe(firstRetry)
    firstRetry.click()
    await flushPromises()
    expect(firstRetry.isConnected).toBe(false)
    expect.soft(document.activeElement === panel()).toBe(true)
    failed.resolve()
    await flushPromises()
    const nextRetry = retryButton()
    expect(nextRetry).toBeDefined()
    expect.soft(document.activeElement === nextRetry).toBe(true)
    markFailure = false; clearFailure = false
    nextRetry.click()
    await flushPromises()
    expect(writing).toHaveBeenCalledTimes(3)
    expect(store.unreadNotificationCount).toBe(0)
    expect(titles()).toHaveLength(key === 'clear' ? 0 : 2)
    expect.soft(document.activeElement === panel()).toBe(true)
  })

  it('操作重试等待中关闭并重开后，旧回执不抢新面板焦点', async () => {
    await setup(); await toggle()
    markFailure = true
    await clickAction('markAllRead')
    const oldPanel = panel()!
    const retry = [...oldPanel.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === text('retryAction'))!
    const waiting = gate()
    doubles.mark.mockImplementationOnce(async () => {
      await waiting.promise
      throw Object.assign(new Error('合成操作失败'), { response: { status: 422 } })
    })
    retry.focus()
    retry.click()
    await flushPromises()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(panel()).toBeNull()
    const bell = wrapper!.get<HTMLButtonElement>('[aria-controls="notification-panel"]').element
    expect(document.activeElement).toBe(bell)
    await toggle()
    expect(panel()).not.toBe(oldPanel)
    expect(document.activeElement).toBe(panel())
    waiting.resolve()
    await flushPromises()
    expect(panelText()).toContain(text('markReadFailed'))
    expect(document.activeElement).toBe(panel())
  })

  it('操作重试等待中主动将焦点移到通知铃铛后不被回执打断', async () => {
    await setup(); await toggle()
    clearFailure = true
    await clickAction('clear')
    const retry = [...panel()!.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === text('retryAction'))!
    const waiting = gate()
    doubles.clear.mockImplementationOnce(async () => {
      await waiting.promise
      throw Object.assign(new Error('合成操作仍失败'), { response: { status: 422 } })
    })
    retry.focus()
    retry.click()
    await flushPromises()
    const bell = wrapper!.get<HTMLButtonElement>('[aria-controls="notification-panel"]').element
    bell.focus()
    expect(document.activeElement).toBe(bell)
    waiting.resolve()
    await flushPromises()
    expect(panelText()).toContain(text('clearFailed'))
    expect(document.activeElement).toBe(bell)
  })

  it('清空明确失败后原动作重试只再次派发清空', async () => {
    await setup(); await toggle(); clearFailure = true; await clickAction('clear')
    expect(titles()).toHaveLength(2)
    const retry = [...panel()!.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === text('retryAction'))
    expect(retry).toBeDefined(); clearFailure = false; retry!.click(); await flushPromises()
    expect(doubles.clear).toHaveBeenCalledTimes(2); expect(doubles.mark).not.toHaveBeenCalled()
    expect(titles()).toEqual([]); expect(panelText()).toContain(text('empty'))
  })
  it.each(['markAllRead', 'clear'] as const)('%s 在途时store也互斥另一个写动作，不能靠绕过按钮重复派发', async key => {
    const store = await setup(); await toggle(); const waiting = gate()
    if (key === 'markAllRead') markGate = waiting; else clearGate = waiting
    const first = key === 'markAllRead' ? store.markAllNotificationsRead() : store.clearNotifications()
    await Promise.resolve()
    const repeated = [store.markAllNotificationsRead(), store.clearNotifications()]
    const dispatched = { mark: doubles.mark.mock.calls.length, clear: doubles.clear.mock.calls.length }
    waiting.resolve(); await Promise.all([first, ...repeated])
    expect(dispatched.mark).toBe(key === 'markAllRead' ? 1 : 0)
    expect(dispatched.clear).toBe(key === 'clear' ? 1 : 0)
  })
  it.each(['markAllRead', 'clear'] as const)('%s 在途不发新GET，完成后新的历史仍有权替换本地结果', async key => {
    const store = await setup(); await toggle(); const waiting = gate()
    if (key === 'markAllRead') markGate = waiting; else clearGate = waiting
    const writing = key === 'markAllRead' ? store.markAllNotificationsRead() : store.clearNotifications()
    const calls = doubles.list.mock.calls.length
    await store.loadNotificationMessages(); expect(doubles.list).toHaveBeenCalledTimes(calls)
    waiting.resolve(); await writing
    server = [record(3)]; await store.loadNotificationMessages(); await nextTick()
    expect(titles()).toEqual(['合成历史通知3']); expect(store.unreadNotificationCount).toBe(1)
  })
  it.each(['markAllRead', 'clear'] as const)('%s 确认后无需重开也拒绝写前旧GET', async key => {
    const store = await setup(); await toggle(); const stale = copy(server); const old = deferred<RecordItem[]>()
    releases.push(() => old.resolve(stale)); doubles.list.mockImplementationOnce(() => old.promise)
    const reading = store.loadNotificationMessages()
    await clickAction(key); old.resolve(stale); await reading; await nextTick()
    expect(store.unreadNotificationCount).toBe(0)
    expect(titles()).toHaveLength(key === 'markAllRead' ? 2 : 0)
    expect(store.notificationsLoading).toBe(false)
  })
  it('旧读取的失败不能覆盖较新成功读取或显示过时错误', async () => {
    const store = await setup(); const old = deferred<RecordItem[]>()
    releases.push(() => old.resolve([])); doubles.list.mockImplementationOnce(() => old.promise)
    const first = store.loadNotificationMessages().catch(() => undefined)
    server = [record(3)]; await store.loadNotificationMessages()
    old.reject(new Error('合成旧读取失败')); await first; await toggle()
    expect(titles()).toEqual(['合成历史通知3']); expect(store.notificationLoadError ?? false).toBe(false)
    expect(panelText()).not.toContain(text('loadFailed'))
  })
  it('旧读取结束不能提前结束最新读取的等待状态', async () => {
    const store = await setup(); const older = gate(); const latest = gate()
    doubles.list.mockImplementationOnce(async () => { await older.promise; return [] })
      .mockImplementationOnce(async () => { await latest.promise; return [record(3)] })
    const first = store.loadNotificationMessages(); const second = store.loadNotificationMessages()
    older.resolve(); await first; expect(store.notificationsLoading).toBe(true)
    latest.resolve(); await second; expect(store.notificationsLoading).toBe(false)
    expect(store.notifications.map(item => item.id)).toEqual(['record-3'])
  })
  it('缓存写入不可用不会把已确认服务端写入改报为操作失败', async () => {
    const store = await setup(); await toggle()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('合成缓存已满') })
    await clickAction('markAllRead')
    expect(server.every(item => item.status === 'READ')).toBe(true)
    expect(store.unreadNotificationCount).toBe(0); expect(errors).toEqual([])
    expect(store.notificationMutationError ?? null).toBeNull()
    expect(store.notificationMutation ?? null).toBeNull()
  })
  it('同ID连接合成项在写等待时被新状态替换，旧ACK不标读这次新事件', async () => {
    const store = await setup(); await toggle(); live.onConnectionChange('offline')
    const original = store.notifications.find(item => item.source === 'realtime')!
    const waiting = gate(); markGate = waiting
    const writing = store.markAllNotificationsRead(); await Promise.resolve()
    live.onConnectionChange('online')
    const renewed = store.notifications.find(item => item.id === original.id)!
    expect(renewed.messageKey).toBe('notifications.realtimeRestored')
    waiting.resolve(); await writing; expect(renewed.read).toBe(false)
    expect(store.notifications.find(item => item.id === original.id)?.read).toBe(false)
  })
})

describe('备用 WebSocket 重连历史恢复', () => {
  it('连接重新打开后从持久历史补回断线期间的通知', async () => {
    const store = await setup()
    server = [record(3), record(2), record(1, 'READ')]

    // 断线期间的服务端事件已持久化，但客户端没有收到实时推送。
    expect(store.notifications.map(item => item.id)).toEqual(['record-2', 'record-1'])
    expect(store.unreadNotificationCount).toBe(1)
    expect(live.onOpen).toBeTypeOf('function')

    live.onOpen?.('websocket')
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(store.notifications.map(item => item.id)).toEqual(['record-3', 'record-2', 'record-1'])
    expect(store.unreadNotificationCount).toBe(2)
  })

  it('普通加载在 WS 恢复 GET 进行时等待并复用该结果', async () => {
    const store = await setup()
    const waiting = deferred<RecordItem[]>()
    const recovered = [record(3), record(2), record(1, 'READ')]
    doubles.list.mockImplementationOnce(() => waiting.promise)
    server = recovered

    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)
    const panelOpenRead = store.loadNotificationMessages()
    expect(doubles.list).toHaveBeenCalledTimes(2)

    waiting.resolve(copy(recovered))
    await panelOpenRead
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(store.notifications.map(item => item.id)).toContain('record-3')
  })

  it('WS 恢复会等待已在进行的普通历史 GET，保持普通读取并发胜者语义', async () => {
    const store = await setup()
    const waiting = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => waiting.promise)
    const oldHistory = [record(2), record(1, 'READ')]
    server = [record(3), record(2), record(1, 'READ')]

    const ordinaryRead = store.loadNotificationMessages()
    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)

    waiting.resolve(copy(oldHistory))
    await ordinaryRead
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(3)
    expect(store.notifications.map(item => item.id)).toContain('record-3')
  })

  it('WS 恢复在通知 mutation 期间排队，mutation 完成后再读历史', async () => {
    const store = await setup()
    server = [record(3), record(2), record(1, 'READ')]
    const waiting = gate()
    markGate = waiting

    const mutation = store.markAllNotificationsRead()
    await Promise.resolve()
    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(1)

    waiting.resolve()
    await mutation
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(store.notifications.map(item => item.id)).toContain('record-3')
  })

  it.each(['markAllRead', 'clear'] as const)('%s 会让在途恢复 GET 过期，mutation 完成后当前代次会补读', async action => {
    const store = await setup()
    server = [record(3), record(2), record(1, 'READ')]
    const staleSnapshot = copy(server)
    const recovery = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => recovery.promise)

    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)

    const waiting = gate()
    if (action === 'markAllRead') markGate = waiting
    else clearGate = waiting
    const mutation = action === 'markAllRead'
      ? store.markAllNotificationsRead()
      : store.clearNotifications()
    await Promise.resolve()

    recovery.resolve(staleSnapshot)
    await flushPromises()
    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(store.notifications.map(item => item.id)).not.toContain('record-3')

    waiting.resolve()
    await mutation
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(3)
    if (action === 'markAllRead') {
      expect(store.notifications.map(item => item.id)).toContain('record-3')
      expect(store.notifications.every(item => item.read)).toBe(true)
    } else {
      expect(server).toEqual([])
      expect(store.notifications).toEqual([])
    }
  })

  it.each(['SSE 接管', '通知流停止'] as const)('%s 会取消 mutation 使恢复 GET 过期后的重读', async outcome => {
    const store = await setup()
    server = [record(3), record(2), record(1, 'READ')]
    const staleSnapshot = copy(server)
    const recovery = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => recovery.promise)

    live.onOpen?.('websocket')
    const waiting = gate()
    clearGate = waiting
    const mutation = store.clearNotifications()
    await Promise.resolve()
    recovery.resolve(staleSnapshot)
    await flushPromises()
    expect(doubles.list).toHaveBeenCalledTimes(2)

    if (outcome === 'SSE 接管') live.onOpen?.('sse')
    else store.stopNotificationStream()
    waiting.resolve()
    await mutation
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(store.notifications).toEqual([])
  })

  it.each(['SSE 接管', '通知流停止'] as const)('%s 会取消 mutation 期间排队的过期恢复读取', async outcome => {
    const store = await setup()
    const waiting = gate()
    markGate = waiting
    const mutation = store.markAllNotificationsRead()
    await Promise.resolve()
    live.onOpen?.('websocket')

    if (outcome === 'SSE 接管') live.onOpen?.('sse')
    else store.stopNotificationStream()

    waiting.resolve()
    await mutation
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(1)
  })

  it('重连读取失败后下一次打开可重试，实时/历史交错仍按稳定 ID 合并', async () => {
    const store = await setup()
    const waiting = deferred<RecordItem[]>()
    releases.push(() => waiting.resolve(copy(server)))
    doubles.list.mockImplementationOnce(() => waiting.promise)
    server = [{ ...record(3), payload: { title: '断线补回后与历史共享身份', message: '合成实时正常消息' } }, record(2), record(1, 'READ')]

    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(live.onOpen).toBeTypeOf('function')
    emitLive('断线补回后与历史共享身份', '3')
    waiting.resolve(copy(server))
    await flushPromises()

    expect(store.notifications.filter(item => item.title === '断线补回后与历史共享身份')).toHaveLength(1)
    expect(store.notifications.map(item => item.id)).toContain('record-3')
    expect(store.notifications.filter(item => item.id === 'record-3')).toHaveLength(1)

    doubles.list.mockRejectedValueOnce(new Error('合成重连历史暂不可用'))
    live.onOpen?.('websocket')
    await flushPromises()
    expect(store.notificationLoadError).toBe(true)

    server = [record(4), record(3), record(2), record(1, 'READ')]
    live.onOpen?.('websocket')
    await flushPromises()
    expect(store.notificationLoadError).toBe(false)
    expect(store.notifications.map(item => item.id)).toEqual(['record-4', 'record-3', 'record-2', 'record-1'])
  })

  it('打开期间再次连上只串行补读一次，SSE 接管后取消待执行的补读', async () => {
    const store = await setup()
    const waiting = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => waiting.promise)
    server = [record(3), record(2), record(1, 'READ')]

    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)
    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)

    live.onOpen?.('sse')
    waiting.resolve(copy(server))
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(2)
    expect(store.notifications.map(item => item.id)).toContain('record-3')
  })

  it('读取期间再次打开会在当前请求结束后串行补读', async () => {
    await setup()
    const waiting = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => waiting.promise)
    server = [record(3), record(2), record(1, 'READ')]

    live.onOpen?.('websocket')
    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)

    waiting.resolve(copy(server))
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(3)
  })

  it('通知流停止后使尚未启动的补读失效', async () => {
    const store = await setup()
    const waiting = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => waiting.promise)
    server = [record(3), record(2), record(1, 'READ')]

    live.onOpen?.('websocket')
    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)

    store.stopNotificationStream()
    waiting.resolve(copy(server))
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(2)
  })

  it('旧代次恢复结束不清除新代次恢复的在途标记', async () => {
    const store = await setup()
    const recoveryA = deferred<RecordItem[]>()
    const recoveryB = deferred<RecordItem[]>()
    doubles.list.mockImplementationOnce(() => recoveryA.promise).mockImplementationOnce(() => recoveryB.promise)
    server = [record(3), record(2), record(1, 'READ')]

    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)
    live.onOpen?.('sse')
    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(2)

    recoveryA.resolve(copy(server))
    await flushPromises()
    expect(doubles.list).toHaveBeenCalledTimes(3)

    live.onOpen?.('websocket')
    expect(doubles.list).toHaveBeenCalledTimes(3)
    server = [record(4), record(3), record(2), record(1, 'READ')]
    recoveryB.resolve(copy(server))
    await flushPromises()

    expect(doubles.list).toHaveBeenCalledTimes(4)
    expect(store.notifications.map(item => item.id)).toContain('record-4')
  })
})


describe('清空等待期间同一持久记录的状态回放', () => {
  it.each(['成功', '失败'] as const)('READ 回放替换对象后，清空%s仍按原有记录身份处理', async result => {
    const store = await setup(); await toggle(); const waiting = gate()
    doubles.clear.mockImplementationOnce(async () => {
      if (result === '成功') server = []
      await waiting.promise
      if (result === '失败') throw new Error('合成清空失败')
    })
    await clickAction('clear')
    // 另一个普通客户端先标读，重连查询取得的 READ 快照排队到本次清空等待中才送达。
    live.onMessage({
      eventId: '2', channel: 'workflow', eventType: 'completed',
      payload: { title: '合成历史通知2', message: '合成正常消息2' },
      occurredAt: '2026-10-16T10:02:00.000Z', status: 'READ',
    })
    emitLive('清空提交后新建的持久通知', '3')
    await flushPromises()
    expect(store.notifications.find(item => item.id === 'record-2')?.read).toBe(true)
    waiting.resolve(); await flushPromises()
    expect(store.notifications.map(item => item.id)).toEqual(result === '成功'
      ? ['record-3'] : ['record-3', 'record-2', 'record-1'])
    expect(store.notifications.find(item => item.id === 'record-3')?.read).toBe(false)
    expect(store.notificationMutationError).toBe(result === '成功' ? null : 'clear')
    const cached = JSON.parse(localStorage.getItem('aetherflow.notifications.7') ?? '[]')
    expect(cached.map((item: { id: string }) => item.id)).toEqual(store.notifications.map(item => item.id))
    expect(doubles.clear).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])
  })
})


it.each(['SENT', 'READ'])('清空确认后迟到的已知 %s 回放不复活，新的持久 ID 仍正常显示', async status => {
  const store = await setup(); await toggle(); await clickAction('clear')
  expect(store.notifications).toEqual([])
  live.onMessage({ eventId: '2', channel: 'workflow', eventType: 'completed',
    payload: { title: '旧清空记录', message: 'notifications.connectionUnknown' },
    occurredAt: '2026-10-16T10:02:00.000Z', status })
  emitLive('真正新建的持久通知', '3')
  await flushPromises()
  expect(store.notifications.map(item => item.id)).toEqual(['record-3'])
  expect(titles()).toEqual(['真正新建的持久通知'])
  expect(store.unreadNotificationCount).toBe(1)
  expect(doubles.clear).toHaveBeenCalledTimes(1)
})

it('排队回放去重只保留最近20个明确清空ID，停止通知流后释放', async () => {
  const store = await setup(); await toggle()
  store.notifications = Array.from({length:20}, (_, i) => ({...store.notifications[0]!, id: `record-${119-i}`}))
  await clickAction('clear')
  store.addNotifyMessage({eventId:'200', channel:'workflow', eventType:'completed',payload:{title:'下一次清空',message:'notifications.connectionUnknown'}})
  await flushPromises()
  await clickAction('clear')
  expect(store.clearedNotificationRecordIds).toHaveLength(20)
  expect(store.clearedNotificationRecordIds).toContain('record-200')
  expect(store.clearedNotificationRecordIds).not.toContain('record-100')
  store.stopNotificationStream()
  expect(store.clearedNotificationRecordIds).toEqual([])
  store.addNotifyMessage({eventId:'200',channel:'workflow',eventType:'completed',payload:{title:'新流范围不沿用去重',message:'notifications.connectionUnknown'}})
  expect(store.notifications.map(item=>item.id)).toEqual(['record-200'])
})
