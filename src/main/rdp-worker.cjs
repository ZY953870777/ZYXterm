// FreeRDP RDP 会话 Worker（Electron utility process）
//
// 在独立进程中加载 freerdp.node 并建立 RDP 会话，通过 process.parentPort
// 与主进程通信。即使 addon / FreeRDP 在连接时崩溃（如 Windows 0xc0000005），
// 也只崩溃本 utility 进程，主进程与 UI 保持稳定。
//
// 消息协议（与主进程 RDPSession2 约定）：
//   主进程 → worker: { cmd: 'init', config } | { cmd: 'input', input }
//                     | { cmd: 'shutdown' }
//   worker → 主进程: { type, payload }
//     type: 'status' | 'error' | 'frame' | 'resize'
//     frame payload: { x, y, width, height, data(Buffer RGBA) }
//     error payload: 字符串，或 { message, code }（含 FreeRDP 错误码，
//       供主进程判定是否值得自动重试）
'use strict'

const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

// 崩溃诊断日志：写入临时目录文件，崩溃后可供分析（无需重编 addon，仅需重新打包）
const LOG_PATH = path.join(os.tmpdir(), 'zyxterm-rdp-worker.log')

// 主进程请求优雅断开后置 true：RDP 会话真正断开时退出本进程，
// 使主进程收到 exit 事件（避免长时间占用已无用的 utility 进程）。
let shuttingDown = false
function log(msg) {
  try {
    fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + msg + '\n')
  } catch {
    /* ignore */
  }
  try {
    console.error('[rdp-worker] ' + msg)
  } catch {
    /* ignore */
  }
}

function findAddon() {
  const res = process.resourcesPath
  const dev = path.join(process.cwd(), 'native', 'freerdp', 'build', 'Release', 'freerdp.node')
  // Linux/macOS 打包时 resources/freerdp/ 根目录可能误带其它平台产物
  // （如 Windows PE freerdp.node），加载会报格式错误。因此 Linux/macOS 优先
  // 选择 build/Release 的 ELF/Mach-O 版；Windows 优先根目录的 PE 版。
  const cands =
    process.platform === 'linux' || process.platform === 'darwin'
      ? [
          path.join(res, 'freerdp', 'build', 'Release', 'freerdp.node'),
          dev
        ]
      : [
          path.join(res, 'freerdp', 'freerdp.node'),
          path.join(res, 'freerdp', 'build', 'Release', 'freerdp.node'),
          dev
        ]
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return null
}

// Windows 下把 resources/freerdp 根目录的 DLL 复制到 addon 同目录，保证可加载
function ensureDlls(addonPath) {
  if (process.platform !== 'win32') return
  try {
    const dir = path.dirname(addonPath)
    const resDir = path.join(process.resourcesPath, 'freerdp')
    if (!fs.existsSync(resDir)) return
    if (fs.realpathSync(resDir) === fs.realpathSync(dir)) return
    for (const f of fs.readdirSync(resDir)) {
      if (f.toLowerCase().endsWith('.dll')) {
        const src = path.join(resDir, f)
        const dst = path.join(dir, f)
        if (!fs.existsSync(dst)) {
          try {
            fs.copyFileSync(src, dst)
          } catch {
            /* ignore */
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
}

// Windows 加载 .node 报 "The specified module could not be found" 时，错误码是
// 126（ERROR_MOD_NOT_FOUND），含义是**依赖的 DLL 找不到**，而不是 .node 文件本身
// 缺失——所以才会出现「文件明明存在却加载失败」。这里探测同目录是否缺关键 DLL，
// 并给出可操作提示。最常见元凶是 MSVC 运行库 VCRUNTIME140.dll：FreeRDP 的
// freerdp3.dll/winpr3.dll/libcrypto-3-x64.dll/z.dll 等均由 MSVC 编译且动态链接它，
// 而 vcruntime140.dll 不是 Windows 自带组件（来自 VC++ 2015-2022 Redistributable）。
function diagnoseLoadFailure(addonPath) {
  if (process.platform !== 'win32') return ''
  const dir = path.dirname(addonPath)
  let files = []
  try {
    files = fs.readdirSync(dir).map((f) => f.toLowerCase())
  } catch {
    /* ignore */
  }
  const required = ['freerdp3.dll', 'winpr3.dll', 'vcruntime140.dll']
  const missing = required.filter((n) => !files.includes(n))
  const parts = []
  if (missing.length) parts.push('同目录缺少文件: ' + missing.join('、'))
  if (missing.includes('vcruntime140.dll')) {
    parts.push(
      '请安装「Microsoft Visual C++ 2015-2022 Redistributable (x64)」，' +
        '或把 vcruntime140.dll 复制到 ' + dir
    )
  }
  if (!missing.length) {
    parts.push(
      '同目录关键 DLL 齐全，可能是某个间接依赖 DLL 缺失；' +
        '可在 Windows 用 Dependencies.exe 打开 ' + addonPath + ' 查看完整依赖'
    )
  }
  return parts.length ? '；' + parts.join('；') : ''
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).join(', ')
  } catch {
    return '(无法读取)'
  }
}

function send(type, payload) {
  try {
    process.parentPort.postMessage({ type, payload })
  } catch {
    /* ignore */
  }
}

let session = null

// 打码敏感字段后再记日志，避免密码泄露到 rdp-worker.log
function sanitizeConfig(config) {
  const c = Object.assign({}, config)
  if ('password' in c) c.password = c.password ? '***' : ''
  return c
}

function start(config) {
  log('start config=' + JSON.stringify(sanitizeConfig(config)))
  log('addonPath=' + (findAddon() || 'null'))
  const addonPath = findAddon()
  if (!addonPath) {
    send('error', 'FreeRDP 原生模块未找到（resources/freerdp/ 下无 freerdp.node）')
    return
  }
  ensureDlls(addonPath)
  log('dll ensured')
  // OpenSSL 3 LEGACY provider（md4/rc4）用于 NTLM 认证与 RDP licensing：
  // 仅设 OPENSSL_MODULES 不够，还需 OPENSSL_CONF 显式启用 default + legacy，
  // 否则 Windows 上 "LEGACY provider failed to load" → licensing RC4 失败 → ERRBASE_UNKNOWN。
  // OPENSSL_MODULES 仅 Windows 需要（随包 legacy.dll）；Linux 用系统默认
  // ossl-modules 目录（legacy.so 在系统路径），设错会致 legacy 加载失败 → NLA 失败
  try {
    const modulesDir = path.dirname(addonPath)
    if (process.platform === 'win32' || process.platform === 'darwin') {
      // Windows: 随包 legacy.dll；macOS: 随包 ossl-modules/*.dylib
      process.env.OPENSSL_MODULES = modulesDir
    }
    const confPath = path.join(os.tmpdir(), 'zyxterm-openssl.cnf')
    if (!fs.existsSync(confPath)) {
      const conf = [
        'openssl_conf = openssl_init',
        '',
        '[openssl_init]',
        'providers = provider_sect',
        '',
        '[provider_sect]',
        'default = default_sect',
        'legacy = legacy_sect',
        '',
        '[default_sect]',
        'activate = 1',
        '',
        '[legacy_sect]',
        'activate = 1',
        ''
      ].join('\n')
      fs.writeFileSync(confPath, conf, 'utf8')
    }
    process.env.OPENSSL_CONF = confPath
    log('OPENSSL_MODULES=' + modulesDir + ' OPENSSL_CONF=' + confPath)
  } catch (e) {
    log('openssl conf err: ' + (e && e.message ? e.message : e))
  }
  let addon
  try {
    addon = require(addonPath)
  } catch (e) {
    const dir = path.dirname(addonPath)
    log('addon load error: ' + (e && e.stack ? e.stack : e))
    // 记录同目录完整文件清单：便于在无法远程操作时定位「依赖 DLL 缺失」
    log('addon dir (' + dir + '): ' + listDir(dir))
    send(
      'error',
      'FreeRDP 原生模块加载失败: ' +
        (e && e.message ? e.message : e) +
        diagnoseLoadFailure(addonPath)
    )
    return
  }
  log('addon loaded')
  try {
    session = new addon.RdpSession(
      {
        host: config.host,
        port: config.port,
        username: config.username || '',
        password: config.password || '',
        domain: config.domain || '',
        width: config.width || 1280,
        height: config.height || 720
      },
      (type, payload) => {
        // 事件摘要（frame/pointer 只记尺寸，避免把巨大 Buffer 写入日志导致
        // 日志 I/O 阻塞 worker 线程，进而卡住 FreeRDP 事件循环导致连接断开）
        if (type === 'frame' && payload)
          log('event frame ' + payload.width + 'x' + payload.height)
        else if (type === 'pointer' && payload)
          log('event pointer ' + payload.width + 'x' + payload.height)
        else
          log('event ' + type + ' ' + (typeof payload === 'string' ? payload : JSON.stringify(payload)))
        send(type, payload)
        // 优雅关闭流程：后台线程已完成 freerdp_disconnect → 退出进程
        if (shuttingDown && type === 'status' && payload === 'disconnected') {
          log('graceful shutdown done')
          setTimeout(() => process.exit(0), 0)
        }
      }
    )
    log('RdpSession created')
    session.connect()
    log('connect() returned')
  } catch (e) {
    log('session error: ' + (e && e.stack ? e.stack : e))
    send('error', 'RDP 会话创建失败: ' + (e && e.message ? e.message : e))
  }
}

// parentPort 是 MessagePortMain：'message' 事件的回调参数是 MessageEvent，
// 实际消息在 event.data
process.parentPort.on('message', (e) => {
  const msg = e && e.data !== undefined ? e.data : e
  if (!msg || typeof msg !== 'object') return
  if (msg.cmd === 'init') {
    start(msg.config || {})
  } else if (msg.cmd === 'shutdown') {
    // 优雅断开：请求后台线程走 FreeRDP 正常 disconnect，服务端看到的是正常
    // 会话注销而非 TCP 重置。直接 kill 会让会话停留在"正在注销"，随后再次
    // 登录会返回 "Remote Desktop Services is currently busy"。
    // 注意必须用 requestDisconnect（非阻塞）：disconnect() 内部 join 工作线程，
    // 而工作线程退出时会 BlockingCall 投递 status，两者互相等待会死锁。
    if (session) {
      log('shutdown requested')
      shuttingDown = true
      try {
        if (typeof session.requestDisconnect === 'function') session.requestDisconnect()
        else session.disconnect()
      } catch (err) {
        log('disconnect error: ' + (err && err.message ? err.message : err))
      }
      // 兜底：若后台线程已不在运行（连接失败/尚未连上，不会再有
      // "disconnected" 事件），上面的完成回调不会触发，这里主动退出，
      // 避免把重试/重连拖到主进程的超时。
      setTimeout(() => {
        log('shutdown timeout fallback, exiting')
        process.exit(0)
      }, 1200)
    } else {
      process.exit(0)
    }
  } else if (msg.cmd === 'input' && session) {
    const i = msg.input || {}
    try {
      if (i.type === 'mouse') session.sendMouse(i.x || 0, i.y || 0, i.flags || 0)
      // 扩展鼠标按键（侧键 后退/前进）：PTR_XFLAGS_*，独立 API
      // （旧版 addon 无此方法时静默跳过，避免报错）
      else if (i.type === 'xmouse' && typeof session.sendExtendedMouse === 'function')
        session.sendExtendedMouse(i.x || 0, i.y || 0, i.flags || 0)
      else if (i.type === 'key') session.sendKey(i.scancode || 0, !!i.pressed)
      else if (i.type === 'unicode') session.sendUnicode(i.code || 0, !!i.pressed)
    } catch (err) {
      send('error', '输入注入失败: ' + (err && err.message ? err.message : err))
    }
  }
})
// MessagePort 需显式 start 才开始接收主进程消息
try {
  process.parentPort.start()
} catch (e) {
  console.error('[rdp-worker] parentPort.start 失败:', e && e.message ? e.message : e)
}

// 兜底：捕获未处理异常（业务错误不崩溃进程；真正的崩溃仍由 OS 终止）
process.on('uncaughtException', (err) => {
  send('error', '未捕获异常: ' + (err && err.message ? err.message : err))
})
process.on('unhandledRejection', (err) => {
  send('error', '未处理拒绝: ' + (err && err.message ? err.message : err))
})

// 启动就绪信号：确保主进程收到后再发 init（避免 fork 后消息丢失）
setImmediate(() => {
  try {
    process.parentPort.postMessage({ type: 'ready' })
  } catch (e) {
    console.error('[rdp-worker] ready 发送失败:', e && e.message ? e.message : e)
  }
})
