import { LIMITS, UI_CHANNEL } from '../../contract/types/contract.js'
import type * as C from '../../contract/types/contract.js'
import { validateUiRequest } from './input.js'
import { wireValue } from './wire.js'
import { HostError, SdkError } from './error.js'
import type { BeforeCloseHandler, NoticeListener, PageContext, RequestOptions } from './types.js'

export class PageUi {
  private sequence = 0
  private readonly pending = new Map<string, { resolve: (value: C.UiValue) => void; reject: (error: unknown) => void; cleanup: () => void }>()
  private readonly listeners = new Set<NoticeListener>()
  private readonly closeHandlers = new Set<BeforeCloseHandler>()
  private readonly backHandlers: Array<{ close: () => void | Promise<void> }> = []
  private backReportedDepth = 0
  private backConsumptionSequence = 0
  private backSyncing = false
  private backSyncRequested = false
  private backSupported = true
  private dialog = false
  private closed = false
  private readonly receive: (event: MessageEvent) => void
  private readonly pageHistoryBaseline: number
  constructor(private readonly frame: Window, private readonly context: PageContext) {
    this.pageHistoryBaseline = frame.history.length
    this.receive = event => {
      if (event.source !== frame.parent || event.origin !== context.host_origin || !event.data || typeof event.data !== 'object') return
      const incoming = event.data as C.UiMessage
      if (incoming.channel !== UI_CHANNEL || incoming.nonce !== context.ui_nonce) return
      let message: C.UiMessage
      try { message = wireValue('UiMessage', incoming) } catch { return }
      if (message.type === 'response') {
        const request = this.pending.get(message.id)
        if (!request || !message.result || !['ok', 'error'].includes(message.result.status)) return
        this.pending.delete(message.id); request.cleanup()
        if (message.result.status === 'error') request.reject(new HostError(0, message.result.error))
        else request.resolve(message.result.value)
      } else if (message.type === 'notice' && message.notice && typeof message.notice === 'object') {
        for (const listener of this.listeners) void Promise.resolve().then(() => listener(message.notice)).catch(() => {})
        if (message.notice.event === 'ui.before_close') void this.beforeCloseNotice(message.notice.data)
        if (message.notice.event === 'ui.back') this.handleBackNotice()
      }
    }
    frame.addEventListener('message', this.receive)
  }

  async request(request: C.UiRequest, options: RequestOptions = {}): Promise<C.UiValue> {
    if (this.closed) throw new SdkError('界面通道已关闭')
    options.signal?.throwIfAborted()
    request = validateUiRequest(request)
    if (this.pending.size >= LIMITS.MAX_UI_REQUESTS) throw new SdkError('待应答界面请求已达上限')
    const dialog = ['ui.pick_directory', 'ui.request_scope'].includes(request.method)
    if (dialog && this.dialog) throw new SdkError('同一时间只能打开一个目录或授权窗口')
    if (dialog) this.dialog = true
    const id = `ui-${++this.sequence}`
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); if (dialog) this.dialog = false }
      const cancel = (error: unknown) => { this.pending.delete(id); cleanup(); reject(error) }
      const abort = () => cancel(options.signal?.reason)
      const timer = setTimeout(() => cancel(new SdkError('界面请求超时')), LIMITS.UI_TIMEOUT_SECONDS * 1000)
      this.pending.set(id, { resolve, reject, cleanup })
      options.signal?.addEventListener('abort', abort, { once: true })
      const message: C.UiMessage = { type: 'request', channel: UI_CHANNEL, nonce: this.context.ui_nonce, id, request }
      try { this.frame.parent.postMessage(message, this.context.host_origin) } catch { cancel(new SdkError('界面消息发送失败')) }
    })
  }
  /** 登记一个应用内层的返回处理器；调用释放函数表示应用自身已经关闭此层。 */
  registerBackHandler(close: () => void | Promise<void>): () => void {
    if (this.closed) return () => {}
    if (this.backHandlers.length >= LIMITS.MAX_UI_BACK_DEPTH) throw new SdkError('应用内返回层级超过契约上限')
    const entry = { close }
    this.backHandlers.push(entry)
    this.syncBackDepth()
    let released = false
    return () => {
      if (released) return
      released = true
      const index = this.backHandlers.indexOf(entry)
      if (index < 0) return
      this.backHandlers.splice(index, 1)
      this.syncBackDepth()
    }
  }
  async setImmersive(params: C.ImmersiveRequest, options?: RequestOptions): Promise<void> { await this.ack({ method: 'ui.set_immersive', params }, options) }
  async setTitle(params: C.TitleRequest, options?: RequestOptions): Promise<void> { await this.ack({ method: 'ui.set_title', params }, options) }
  async pickDirectory(params: C.PickDirectoryRequest, options?: RequestOptions): Promise<C.FileNode | null> {
    const value = await this.request({ method: 'ui.pick_directory', params }, options)
    if (value.type !== 'directory') throw new SdkError('目录选择响应无效')
    return value.directory
  }
  async requestScope(params: C.ScopeAuthorizationRequest, options?: RequestOptions): Promise<C.ScopeInfo | null> {
    const value = await this.request({ method: 'ui.request_scope', params }, options)
    if (value.type !== 'authorization') throw new SdkError('目录授权响应无效')
    return value.scope
  }
  async task(params: C.TaskProgress, options?: RequestOptions): Promise<void> { await this.ack({ method: 'ui.task', params }, options) }
  async close(options?: RequestOptions): Promise<void> { await this.ack({ method: 'ui.close' }, options) }
  async closedAck(closeId: string, options?: RequestOptions): Promise<void> { await this.ack({ method: 'ui.closed', params: { close_id: closeId } }, options) }
  onNotice(listener: NoticeListener): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  beforeClose(handler: BeforeCloseHandler): () => void { this.closeHandlers.add(handler); return () => this.closeHandlers.delete(handler) }
  dispose(): void {
    this.closed = true; this.frame.removeEventListener('message', this.receive)
    for (const request of this.pending.values()) { request.cleanup(); request.reject(new SdkError('界面通道已关闭')) }
    this.pending.clear(); this.listeners.clear(); this.closeHandlers.clear(); this.backHandlers.length = 0
  }
  private syncBackDepth(): void {
    if (this.closed || !this.backSupported) return
    this.backSyncRequested = true
    if (this.backSyncing) return
    this.backSyncing = true
    void this.flushBackDepth()
  }
  private async flushBackDepth(): Promise<void> {
    try {
      while (this.backSyncRequested && !this.closed && this.backSupported) {
        this.backSyncRequested = false
        const depth = this.backHandlers.length
        if (depth === this.backReportedDepth) continue
        const consumedBeforeRequest = this.backConsumptionSequence
        try {
          await this.ack({ method: 'ui.set_back_depth', params: { depth } }, { signal: AbortSignal.timeout(2000) })
          this.backReportedDepth = Math.max(0, depth - (this.backConsumptionSequence - consumedBeforeRequest))
        } catch (error) {
          if (error instanceof HostError && error.code === 'capability_unavailable') this.backSupported = false
          break
        }
        if (this.backHandlers.length !== depth) this.backSyncRequested = true
      }
    } finally {
      this.backSyncing = false
      if (this.backSyncRequested && !this.closed && this.backSupported) this.syncBackDepth()
    }
  }
  private handleBackNotice(): void {
    this.backConsumptionSequence++
    this.backReportedDepth = Math.max(0, this.backReportedDepth - 1)
    const entry = this.backHandlers.pop()
    if (!entry) return
    this.syncBackDepth()
    void Promise.resolve().then(entry.close).catch(() => {})
  }
  private async ack(request: C.UiRequest, options?: RequestOptions): Promise<void> {
    const value = await this.request(request, options)
    if (value.type !== 'acknowledged') throw new SdkError('界面应答类型无效')
  }
  private async beforeCloseNotice(notice: { close_id: string; deadline_ms: number }): Promise<void> {
    if (typeof notice.close_id !== 'string' || !Number.isSafeInteger(notice.deadline_ms) || notice.deadline_ms < 0) return
    const signal = AbortSignal.timeout(Math.min(notice.deadline_ms, LIMITS.UI_CLOSE_GRACE_MILLIS))
    const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    await Promise.race([Promise.allSettled([...this.closeHandlers].map(handler => Promise.resolve().then(() => handler(signal)))), aborted])
    if (signal.aborted || this.closed) return
    await this.restorePageHistory(signal)
    if (!signal.aborted && !this.closed) await this.closedAck(notice.close_id).catch(() => {})
  }
  /** 清理仅由本 iframe 创建的 pushState 项，避免关闭后变成宿主的无效返回步骤。 */
  private async restorePageHistory(signal: AbortSignal): Promise<void> {
    const depth = this.frame.history.length - this.pageHistoryBaseline
    if (depth <= 0) return
    await new Promise<void>(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true; clearTimeout(timer)
        this.frame.removeEventListener('popstate', onPopState)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const onPopState = () => finish()
      const timer = setTimeout(finish, 250)
      this.frame.addEventListener('popstate', onPopState, { once: true })
      signal.addEventListener('abort', finish, { once: true })
      try { this.frame.history.go(-depth) } catch { finish() }
    })
  }
}
