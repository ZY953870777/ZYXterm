import { appendFileSync, existsSync, writeFileSync } from 'fs'
import os from 'node:os'
import path from 'path'
import { app, utilityProcess, UtilityProcess } from 'electron'
import { ConnectionProfile, ConnectionStatus } from '@shared/types'
import { BaseSession, SendFn } from './types'

interface RdpInputMsg {
  type: 'mouse' | 'xmouse' | 'key' | 'unicode'
  x?: number
  y?: number
  flags?: number
  scancode?: number
  code?: number
  pressed?: boolean
}

/** keepAwake：判定"空闲"的阈值（2 分钟无输入） */
const KEEP_AWAKE_IDLE_MS = 2 * 60 * 1000
/** keepAwake：检查周期 */
const KEEP_AWAKE_CHECK_MS = 30 * 1000
/** keepAwake：注入的按键扫描码 —— 左 Ctrl（0x1D），按下即抬起，无副作用 */
const KEEP_AWAKE_SCANCODE = 0x1d

/**
 * 首次连接前等待渲染进程上报真实容器尺寸的上限。
 * 会话创建时尺寸还是默认 1280x720，若直接登录、随后又被 resize 杀掉重连，
 * 服务端会连续收到两次登录（第一次还是被中途掐断的半开会话），进而返回
 * "Remote Desktop Services is currently busy"。故首连先等真实尺寸。
 */
const INITIAL_SIZE_TIMEOUT_MS = 1500
/**
 * 两次 RDP 登录之间的最小间隔。RDS 在会话创建/注销未完成时再次登录会报
 * "currently busy"，因此必须留出服务端清理会话的时间。
 */
const MIN_CONNECT_INTERVAL_MS = 2000
/** 优雅关闭：请求 worker 内部断开 RDP 的等待上限，超时则强制 terminate */
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 1500
/** 连接失败（服务端繁忙/传输层抖动）后的自动重试间隔 */
const RETRY_DELAYS_MS = [2000, 5000, 10000]

/** 重试没有意义的连接错误码（认证/权限/DNS/服务器模式不支持） */
const NON_RETRYABLE_CONNECT_CODES = new Set<number>([
  0x00020004, // ERRCONNECT_DNS_ERROR
  0x00020005, // ERRCONNECT_DNS_NAME_NOT_FOUND
  0x00020009, // ERRCONNECT_AUTHENTICATION_FAILED
  0x0002000a, // ERRCONNECT_INSUFFICIENT_PRIVILEGES
  0x0002000e // ERRCONNECT_SERVER_MODE_NOT_SUPPORTED
])

/** 可重试错误的文本特征（服务端繁忙 / 传输层抖动） */
const RETRYABLE_MESSAGE_HINTS = ['busy', 'currently busy', 'temporarily', 'transport']

/** 连接失败是否值得自动重试 */
function isRetryableConnectError(message: string, code: number): boolean {
  if (code && NON_RETRYABLE_CONNECT_CODES.has(code)) return false
  const s = message.toLowerCase()
  if (RETRYABLE_MESSAGE_HINTS.some((h) => s.includes(h))) return true
  // POST_CONNECT_FAILED / CONNECT_TRANSPORT_FAILED：多为服务端中途丢弃连接
  // （含 RDS 繁忙、旧会话尚未清理），延迟重试通常能成功
  return code === 0x00020003 || code === 0x0002000d
}

/** utility process worker 脚本路径（打包用 extraResources，开发用源码目录） */
function workerScriptPath(): string {
  const packed = path.join(process.resourcesPath, 'rdp-worker.cjs')
  if (existsSync(packed)) return packed
  return path.join(process.cwd(), 'src', 'main', 'rdp-worker.cjs')
}

/** FreeRDP addon 是否可用（供 UI 检测） */
export function isAddonAvailable(): boolean {
  const res = process.resourcesPath
  const candidates = [
    path.join(res, 'freerdp', 'freerdp.node'),
    path.join(res, 'freerdp', 'build', 'Release', 'freerdp.node'),
    path.join(process.cwd(), 'native', 'freerdp', 'build', 'Release', 'freerdp.node')
  ]
  return candidates.some((c) => {
    try {
      return existsSync(c)
    } catch {
      return false
    }
  })
}

/**
 * RDP 会话（FreeRDP 3 嵌入式方案，独立进程隔离）
 *
 * addon 在 **utility process** 中运行（src/main/rdp-worker.cjs），通过
 * process.parentPort 与主进程通信；即使 FreeRDP 连接时崩溃（如 Windows
 * 0xc0000005），只崩溃该 utility 进程，主进程与 UI 保持稳定。
 */
export class RDPSession2 implements BaseSession {
  readonly sessionId: string
  readonly profile: ConnectionProfile
  status: ConnectionStatus = 'connecting'
  error?: string

  private child: UtilityProcess | null = null
  private disposed = false
  /** 是否正在执行 resize 重连（等待旧 worker 退出），用于防并发 */
  private resizing = false
  private readonly send: SendFn
  /** 当前会话分辨率（由渲染进程容器尺寸驱动，重连时应用） */
  private size: { width: number; height: number } = { width: 1280, height: 720 }
  /** keepAwake：最近一次用户输入时间（Date.now()） */
  private lastInputAt = Date.now()
  /** keepAwake：空闲检查定时器 */
  private keepAwakeTimer: NodeJS.Timeout | null = null

  /** 首次连接是否已发起（首连需先等渲染进程上报真实尺寸） */
  private firstConnectDone = false
  /** 正在等待渲染进程上报首次尺寸 */
  private initialPending = false
  private initialTimer: NodeJS.Timeout | null = null
  private initialResolve: (() => void) | null = null
  /** 上一次发起登录的时间（用于保证两次登录的最小间隔） */
  private lastConnectAt = 0
  /** 连接失败自动重试计数 */
  private retryAttempt = 0
  private retryTimer: NodeJS.Timeout | null = null
  /** 最近一次连接失败是否因认证/密码错误 */
  private authFailed = false

  constructor(sessionId: string, profile: ConnectionProfile, send: SendFn) {
    this.sessionId = sessionId
    this.profile = profile
    this.send = send
  }

  /** 调整分辨率：更新目标尺寸；已连接则重连以应用（跟随容器铺满） */
  async resize(width: number, height: number): Promise<void> {
    if (width <= 0 || height <= 0) return
    const w = Math.round(width)
    const h = Math.round(height)
    const same = w === this.size.width && h === this.size.height
    this.size = { width: w, height: h }
    // 首次登录还没发起：放行首连（即使尺寸恰好等于默认值也要放行，否则
    // 下面的"尺寸未变"分支会提前 return，首连要白等到超时）。这样首连就用
    // 真实容器尺寸，不会出现"先按 1280x720 登录 → 被 resize 杀掉 → 再登录
    // 一次"，后者会在服务端留下半开会话并触发 RDS "currently busy"。
    if (this.initialPending) {
      this.initialResolve?.()
      return
    }
    // 尺寸未变：跳过（避免 ResizeObserver 重复上报导致反复 kill + 重连）
    if (same) return
    if (this.disposed) return // 已关闭：不重连
    if (this.resizing) return // 已有 resize 在等待退出/连接：仅更新 size（防并发）
    const old = this.child
    this.child = null // 先断开引用，旧 worker exit 不误报状态
    if (old) {
      // 有活动 worker：先请求 worker 内部走 FreeRDP 正常断开（服务端看到的是
      // 正常注销而非 TCP 重置，会话不会残留在"正在注销"状态），等其真正退出
      // 再连接，避免新旧 worker 帧重叠导致画面错乱
      this.resizing = true
      this.setStatus('connecting', '调整分辨率…')
      try {
        await this.stopWorker(old)
      } finally {
        this.resizing = false
      }
      if (this.disposed) return
    }
    // old 为 null（如切走标签期间后台 worker 已断开退出）或等退出完成 →
    // 用最新尺寸重新连接。修复"切走再回来时黑屏"（断开的会话无法自动恢复）
    await this.connect().catch(() => {
      /* 状态已通过事件上报 */
    })
  }

  /**
   * 让 worker 优雅退出：先请求其内部断开 RDP，超时再强制 terminate。
   * 直接 kill 会让服务端看到 TCP 重置、会话停留在"正在注销"，紧接着的
   * 登录就会返回 "Remote Desktop Services is currently busy"。
   */
  private async stopWorker(worker: UtilityProcess): Promise<void> {
    await new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      worker.once('exit', finish)
      try {
        worker.postMessage({ cmd: 'shutdown' })
      } catch {
        finish()
        return
      }
      setTimeout(() => {
        try {
          worker.kill()
        } catch {
          /* ignore */
        }
        finish()
      }, GRACEFUL_SHUTDOWN_TIMEOUT_MS)
    })
  }

  /**
   * 首次连接前等待渲染进程上报真实容器尺寸：
   * 收到 resize 立即返回，超时（如渲染进程未挂载）则用当前尺寸兜底。
   */
  private waitInitialSize(): Promise<void> {
    this.initialPending = true
    return new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        this.initialPending = false
        this.initialResolve = null
        if (this.initialTimer) {
          clearTimeout(this.initialTimer)
          this.initialTimer = null
        }
        resolve()
      }
      this.initialResolve = done
      this.initialTimer = setTimeout(done, INITIAL_SIZE_TIMEOUT_MS)
    })
  }

  /** 保证两次登录之间有最小间隔（给服务端时间清理上一条会话） */
  private waitMinConnectInterval(): Promise<void> {
    const wait = MIN_CONNECT_INTERVAL_MS - (Date.now() - this.lastConnectAt)
    if (!this.lastConnectAt || wait <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => setTimeout(resolve, wait))
  }

  /** 连接失败后按退避策略自动重试（仅限服务端繁忙/传输层类错误） */
  private maybeScheduleRetry(message: string, code: number): void {
    if (this.disposed || this.retryTimer) return
    if (!isRetryableConnectError(message, code) || this.retryAttempt >= RETRY_DELAYS_MS.length) {
      this.retryAttempt = 0
      return
    }
    const delayMs = RETRY_DELAYS_MS[this.retryAttempt]
    this.retryAttempt++
    this.setStatus(
      'connecting',
      `服务端繁忙，${Math.round(delayMs / 1000)} 秒后自动重试（${this.retryAttempt}/${RETRY_DELAYS_MS.length}）`
    )
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void (async () => {
        if (this.disposed) return
        // 连接失败的 worker 进程仍存活（仅 RDP 连接失败，进程本身没退出），
        // 必须先停掉，否则 startWorker() 会因 this.child 非空直接返回，
        // 重试等于空转。
        const old = this.child
        this.child = null
        if (old) await this.stopWorker(old)
        if (this.disposed) return
        await this.connect().catch(() => {
          /* 状态已通过事件上报 */
        })
      })()
    }, delayMs)
  }

  async connect(): Promise<void> {
    if (this.disposed) return
    const cfg = this.profile.rdp
    if (!cfg) {
      this.setStatus('error', '缺少 RDP 配置')
      throw new Error('缺少 RDP 配置')
    }
    // 首次连接先等渲染进程上报真实容器尺寸，避免"按默认尺寸登录一次 →
    // 被 resize 杀掉 → 再登录一次"的连续两次登录（触发 RDS currently busy）
    if (!this.firstConnectDone) {
      this.firstConnectDone = true
      await this.waitInitialSize()
      if (this.disposed) return
    }
    await this.startWorker()
  }

  /** fork worker 并建立连接（此时尺寸已确定） */
  private async startWorker(): Promise<void> {
    if (this.disposed || this.child) return
    this.authFailed = false
    const cfg = this.profile.rdp
    if (!cfg) return
    // 与上一次登录保持最小间隔：RDS 在会话创建/注销未完成时再次登录会报
    // "Remote Desktop Services is currently busy"
    await this.waitMinConnectInterval()
    if (this.disposed || this.child) return
    this.lastConnectAt = Date.now()
    const width = this.size.width
    const height = this.size.height
    const wp = workerScriptPath()
    if (!existsSync(wp)) {
      this.setStatus('error', 'RDP worker 脚本未找到（rdp-worker.cjs）')
      throw new Error('RDP worker 脚本未找到')
    }
    // Windows 上 OpenSSL 3 LEGACY provider（md4/rc4）用于 NTLM 与 RDP licensing：
    // 在 worker 进程 env 中指定模块目录 + 配置文件（进程启动即生效，早于任何
    // OpenSSL 初始化），规避 "LEGACY provider failed to load" → ERRBASE_UNKNOWN
    const freerdpRoot = path.join(process.resourcesPath, 'freerdp')
    // OPENSSL_MODULES：仅 Windows 需要——随包目录含 legacy.dll（md4/rc4 用于
    // NTLM 认证与 RDP licensing）。Linux 不设置，使用系统默认 ossl-modules
    // 目录（legacy.so 在 /usr/lib/.../ossl-modules）；指向 freerdp 目录会因
    // 没有 legacy.so 导致 legacy provider 加载失败 → NLA/TLS 协商失败。
    let opensslModules: string | undefined
    if (process.platform === 'win32') {
      opensslModules = existsSync(freerdpRoot)
        ? freerdpRoot
        : path.join(process.cwd(), 'native', 'freerdp', 'build', 'Release')
    }
    const confPath = path.join(os.tmpdir(), 'zyxterm-openssl.cnf')
    if (!existsSync(confPath)) {
      try {
        writeFileSync(
          confPath,
          [
            'openssl_conf = openssl_init', '',
            '[openssl_init]', 'providers = provider_sect', '',
            '[provider_sect]', 'default = default_sect', 'legacy = legacy_sect', '',
            '[default_sect]', 'activate = 1', '',
            '[legacy_sect]', 'activate = 1', ''
          ].join('\n'),
          'utf8'
        )
      } catch {
        /* ignore */
      }
    }
    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      // Linux 不设 OPENSSL_MODULES（undefined 不能作为 env 值，否则
      // utilityProcess.fork 报 "Invalid value for env"），用系统 ossl-modules
      ...(opensslModules ? { OPENSSL_MODULES: opensslModules } : {}),
      OPENSSL_CONF: confPath
    }
    // 注意：不在这里设 LD_LIBRARY_PATH 指向随包 freerdp 目录——它会全局影响
    // utility 进程（Electron）的动态库搜索，若目录内的 .so（如 libssl/libicu）
    // 与 Electron 依赖冲突会导致 utility 进程 exec 失败（退出码 32512）。
    // Linux 随包 freerdp 依赖改为在打包时用 patchelf 给 freerdp3.so 设 rpath=$ORIGIN。
    try {
      this.child = utilityProcess.fork(wp, [], {
        serviceName: 'zyxterm-rdp',
        // 收集 worker 的 stderr（含 FreeRDP WLog 详细日志）到 userData，便于排障
        stdio: ['ignore', 'pipe', 'pipe'],
        env: workerEnv
      })
    } catch (e) {
      this.setStatus('error', (e as Error).message)
      throw e
    }
    const rdpLog = path.join(app.getPath('userData'), 'rdp-worker.log')
    if (this.child.stderr) {
      this.child.stderr.on('data', (d: Buffer) => {
        try {
          appendFileSync(rdpLog, d.toString())
        } catch {
          /* ignore */
        }
      })
    }
    const worker = this.child
    worker.on('message', (e) => {
      // 只处理当前 active worker 的消息。resize()/重连替换 this.child 后，
      // 旧 worker 在终止过程中可能迟到 status disconnected 等消息，若不丢弃
      // 会覆盖新 worker 的 connected 状态 → 标签进入 disconnected 闪烁
      if (this.child !== worker) return
      this.onWorkerMessage(e)
    })
    worker.on('exit', (code) => {
      // 仅当该 worker 仍是当前 active 时才更新状态。
      // resize()/重连会替换 this.child：旧 worker 的 exit 触发时 this.child
      // 已指向新 worker，若不加守卫会误清引用 → 之后 sendInput 全丢（鼠标/
      // 键盘无反应）且 resize 重连被破坏。
      if (this.child !== worker) return
      this.child = null
      // utility 进程退出：正常断开 code=0；异常（含崩溃）code 非 0
      this.setStatus(
        code === 0 ? 'disconnected' : 'error',
        code === 0 ? '已断开' : `RDP 会话进程异常退出（代码 ${code}）`
      )
    })
    this.child.postMessage({
      cmd: 'init',
      config: {
        host: cfg.host,
        port: cfg.port,
        username: cfg.username ?? '',
        password: cfg.password ?? '',
        domain: cfg.domain ?? '',
        width,
        height
      }
    })
    if (cfg.keepAwake) this.startKeepAwake()
  }

  sendInput(input: RdpInputMsg): void {
    this.lastInputAt = Date.now()
    this.child?.postMessage({ cmd: 'input', input })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.initialResolve?.()
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.stopKeepAwake()
    this.setStatus('disconnected')
    const child = this.child
    this.child = null
    // 优雅断开：让服务端看到正常注销，避免会话残留导致下次打开报繁忙
    if (child) await this.stopWorker(child)
  }

  /** keepAwake：开启防锁定 —— 周期检查空闲，超阈值注入一次左 Ctrl 按下/抬起
   *  重置远端空闲计时（远端组策略"闲置限制"仅统计输入事件，不含画面更新） */
  private startKeepAwake(): void {
    if (this.keepAwakeTimer) return
    this.lastInputAt = Date.now()
    this.keepAwakeTimer = setInterval(() => {
      if (this.disposed || this.status !== 'connected' || !this.child) return
      if (Date.now() - this.lastInputAt < KEEP_AWAKE_IDLE_MS) return
      // 注入左 Ctrl 按下 → 100ms 后抬起（成对，避免修饰键卡住影响用户后续输入）
      this.child.postMessage({
        cmd: 'input',
        input: { type: 'key', scancode: KEEP_AWAKE_SCANCODE, pressed: true }
      })
      setTimeout(() => {
        this.child?.postMessage({
          cmd: 'input',
          input: { type: 'key', scancode: KEEP_AWAKE_SCANCODE, pressed: false }
        })
      }, 100)
      this.lastInputAt = Date.now() // 注入本身也算活动，避免连续触发
    }, KEEP_AWAKE_CHECK_MS)
  }

  private stopKeepAwake(): void {
    if (this.keepAwakeTimer) {
      clearInterval(this.keepAwakeTimer)
      this.keepAwakeTimer = null
    }
  }

  private onWorkerMessage(e: unknown): void {
    const msg = e as { type?: string; payload?: unknown }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
    const p = msg.payload
    switch (msg.type) {
      case 'status':
        if (p === 'connecting') this.setStatus('connecting', '正在连接…')
        else if (p === 'connected') {
          // 连接成功：清空重试状态
          this.retryAttempt = 0
          this.authFailed = false
          if (this.retryTimer) {
            clearTimeout(this.retryTimer)
            this.retryTimer = null
          }
          this.setStatus('connected', '已连接')
        } else if (p === 'disconnected') this.setStatus('disconnected', '已断开')
        break
      case 'error': {
        // 原生层会附带 freerdp 错误码（字符串形式为旧版 addon 的兼容路径）
        const obj =
          typeof p === 'object' && p !== null
            ? (p as { message?: string; code?: number })
            : null
        const message =
          obj && typeof obj.message === 'string'
            ? obj.message
            : typeof p === 'string'
              ? p
              : 'RDP 错误'
        const code = obj ? Number(obj.code) || 0 : 0
        // ERRCONNECT_AUTHENTICATION_FAILED 或文本明确提示认证失败
        this.authFailed =
          code === 0x00020009 ||
          /authentication failed|authentication failure|认证失败/i.test(message)
        // 可自动重试的临时错误（服务端繁忙/传输抖动）不当作最终失败上报，
        // 避免渲染层过早弹出“连接失败”，而主进程随后又自动重连成功。
        const willRetry =
          !this.authFailed &&
          isRetryableConnectError(message, code) &&
          this.retryAttempt < RETRY_DELAYS_MS.length
        if (willRetry) {
          this.maybeScheduleRetry(message, code)
        } else {
          this.retryAttempt = 0
          this.setStatus('error', message)
        }
        break
      }
      case 'frame': {
        const f = p as { x?: number; y?: number; width?: number; height?: number; data?: Buffer }
        if (f && f.data) {
          this.send('rdp:frame', this.sessionId, {
            x: f.x ?? 0,
            y: f.y ?? 0,
            width: f.width ?? 0,
            height: f.height ?? 0,
            data: f.data
          })
        }
        break
      }
      case 'resize':
        this.send('rdp:resize', this.sessionId, typeof p === 'string' ? p : '')
        break
      case 'pointer': {
        const q = p as { x?: number; y?: number; width?: number; height?: number; data?: Buffer }
        if (q && q.data) {
          this.send('rdp:pointer', this.sessionId, {
            x: q.x ?? 0,
            y: q.y ?? 0,
            width: q.width ?? 0,
            height: q.height ?? 0,
            data: q.data
          })
        }
        break
      }
      default:
        break
    }
  }

  private setStatus(status: ConnectionStatus, message?: string): void {
    this.status = status
    this.error = message
    // 调试辅助：记录状态变化（不含敏感信息），便于排查连接/闪烁问题
    try {
      appendFileSync(
        path.join(app.getPath('userData'), 'rdp-status.log'),
        `[${new Date().toISOString()}] ${this.sessionId} → ${status}${
          message ? ' ' + message : ''
        }\n`
      )
    } catch {
      /* ignore */
    }
    this.send('connection:status', {
      sessionId: this.sessionId,
      profileId: this.profile.id,
      name: this.profile.name,
      protocol: this.profile.protocol,
      status,
      message,
      authFailed: this.authFailed || undefined
    })
  }
}
