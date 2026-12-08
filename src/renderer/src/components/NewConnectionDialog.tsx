import { useEffect, useState } from 'react'
import {
  BAUD_RATES,
  ConnectionProfile,
  NewProfileInput,
  ProtocolType,
  SerialPortInfo,
  SSHProfile,
  SerialProfile,
  VNCProfile,
  VNCScaleMode,
  VNCKeyMapping,
  RDPProfile
} from '@shared/types'
import {
  DEFAULT_KEY_MAPPINGS,
  eventToSourceSpec,
  eventToTargetSpec,
  isModifierKeyboardEvent
} from '../keyMapping'
import TerminalHighlightDialog from './TerminalHighlightDialog'

interface Props {
  editProfile: ConnectionProfile | null
  /** 新建时预选的协议类型 */
  initialProtocol?: ProtocolType
  onClose: () => void
  onSave: (input: NewProfileInput, connectNow: boolean) => void
}

const PROTOCOLS: { key: ProtocolType; label: string }[] = [
  { key: 'ssh', label: 'SSH' },
  { key: 'serial', label: '串口' },
  { key: 'vnc', label: 'VNC' },
  { key: 'rdp', label: 'RDP' }
]

const DEFAULT_SSH: SSHProfile = {
  host: '',
  port: 22,
  username: '',
  authType: 'password',
  password: '',
  privateKeyPath: '',
  passphrase: '',
  startupCommand: ''
}

const DEFAULT_SERIAL: SerialProfile = {
  path: '',
  mode: 'local',
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
  flowControl: 'none'
}

const DEFAULT_VNC: VNCProfile = {
  host: '',
  port: 5900,
  password: '',
  viewOnly: false,
  scaleView: true,
  quality: 6,
  scaleMode: 'fill',
  // 默认把鼠标侧键映射为 VS Code 的“后退/前进”；可按需增删任意映射
  keyMappings: [...DEFAULT_KEY_MAPPINGS]
}

const DEFAULT_RDP: RDPProfile = {
  host: '',
  port: 3389,
  username: '',
  password: '',
  domain: ''
}

/**
 * 解析 VNC 地址（ip:port）。ip 支持域名 / IPv4 / 带括号的 IPv6。
 * port 规则：
 * - 5900-5999：原样作为 TCP 端口；
 * - 0-99：视为 VNC 显示号，实际 TCP 端口 = 5900 + xx（如 1 → 5901）；
 * - 其它：原样作为 TCP 端口。
 * 省略 port 时默认 5900。
 */
function parseVncAddress(input: string): {
  host: string
  port: number
  error?: string
} {
  let s = input.trim()
  if (!s) return { host: '', port: 5900 }
  // 兼容 vnc://host:port 以及末尾路径
  s = s.replace(/^vnc:\/\//i, '').split('/')[0]

  let host = ''
  let portStr = ''
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end < 0) return { host: '', port: 5900, error: 'IPv6 地址缺少右括号 ]' }
    host = s.slice(1, end).trim()
    const rest = s.slice(end + 1).trim()
    portStr = rest.startsWith(':') ? rest.slice(1).trim() : ''
  } else {
    const idx = s.lastIndexOf(':')
    if (idx < 0) {
      host = s.trim()
    } else {
      host = s.slice(0, idx).trim()
      portStr = s.slice(idx + 1).trim()
    }
  }

  if (!host) return { host: '', port: 5900, error: '请输入主机/IP' }
  if (!portStr) return { host, port: 5900 }
  if (!/^\d+$/.test(portStr)) return { host, port: 5900, error: '端口必须是数字' }

  const n = Number(portStr)
  if (n < 0 || n > 65535) return { host, port: 5900, error: '端口需在 0-65535 之间' }
  const port = n < 100 ? 5900 + n : n
  if (port > 65535) return { host, port: 5900, error: '解析后的端口超过 65535' }
  return { host, port }
}

export default function NewConnectionDialog({
  editProfile,
  initialProtocol,
  onClose,
  onSave
}: Props) {
  const [protocol, setProtocol] = useState<ProtocolType>(
    editProfile?.protocol ?? initialProtocol ?? 'ssh'
  )
  const [name, setName] = useState(editProfile?.name ?? '')
  const [ssh, setSsh] = useState<SSHProfile>(editProfile?.ssh ?? DEFAULT_SSH)
  const [serial, setSerial] = useState<SerialProfile>(
    editProfile?.serial ?? DEFAULT_SERIAL
  )
  const [vnc, setVnc] = useState<VNCProfile>(editProfile?.vnc ?? DEFAULT_VNC)
  const [vncAddress, setVncAddress] = useState<string>(() => {
    const v = editProfile?.vnc
    if (!v) return ''
    if (v.address) return v.address
    return v.host ? `${v.host}:${v.port}` : ''
  })
  // 兼容旧配置：地址未改动时沿用原 host/port，避免把 <100 的原始端口误判为显示号
  const [vncAddressEdited, setVncAddressEdited] = useState(false)
  const [rdp, setRdp] = useState<RDPProfile>(editProfile?.rdp ?? DEFAULT_RDP)
  const [connectNow, setConnectNow] = useState(true)
  const [ports, setPorts] = useState<SerialPortInfo[]>([])
  const [error, setError] = useState('')
  // 全局终端关键字高亮规则配置（SSH 页面入口，多窗口共享同一份 localStorage）
  const [highlightOpen, setHighlightOpen] = useState(false)

  const refreshPorts = async (): Promise<void> => {
    const list = await window.api.listSerialPorts()
    setPorts(list)
    if (list.length === 0) {
      setError('未检测到串口设备')
    } else {
      setError('')
    }
  }

  useEffect(() => {
    if (protocol === 'serial') refreshPorts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [protocol])

  const pickFile = async (): Promise<void> => {
    const path = await window.api.selectFile()
    if (path) setSsh((prev) => ({ ...prev, privateKeyPath: path }))
  }

  /** Address 输入变化：同步解析出只读的 host/port 供连接使用 */
  const changeVncAddress = (value: string): void => {
    setVncAddress(value)
    setVncAddressEdited(true)
    const parsed = parseVncAddress(value)
    setVnc((prev) => ({ ...prev, host: parsed.host, port: parsed.port }))
  }

  /** 名称留空时按协议自动生成默认名：SSH/VNC/RDP → host:port；串口本机 →
   *  串口设备路径、网络(TCP) → hostIP:port */
  const autoName = (): string => {
    if (protocol === 'serial') {
      if (serial.mode === 'tcp') return `${(serial.host ?? '').trim()}:${serial.port ?? ''}`
      return serial.path.trim()
    }
    if (protocol === 'ssh') return `${ssh.host.trim()}:${ssh.port}`
    if (protocol === 'vnc') return vncAddress.trim()
    if (protocol === 'rdp') return `${rdp.host.trim()}:${rdp.port}`
    return ''
  }

  const submit = (): void => {
    // 先校验各协议必填项（名称允许留空，留空则保存时自动生成）
    if (protocol === 'ssh' && !ssh.host.trim()) {
      setError('请输入主机地址')
      return
    }
    if (protocol === 'serial') {
      if (serial.mode === 'tcp') {
        if (!serial.host?.trim()) {
          setError('请输入主机/IP')
          return
        }
        if (!serial.port) {
          setError('请输入端口')
          return
        }
      } else if (!serial.path.trim()) {
        setError('请选择串口设备')
        return
      }
    }
    if (protocol === 'vnc') {
      if (!vncAddressEdited) {
        if (!vnc.host.trim()) {
          setError('请输入 VNC 地址（格式 ip:port）')
          return
        }
      } else {
        const parsed = parseVncAddress(vncAddress)
        if (!parsed.host) {
          setError('请输入 VNC 地址（格式 ip:port）')
          return
        }
        if (parsed.error) {
          setError(`VNC 地址无效：${parsed.error}`)
          return
        }
      }
    }
    if (protocol === 'rdp' && !rdp.host.trim()) {
      setError('请输入 RDP 主机地址')
      return
    }
    const finalName = name.trim() || autoName()
    if (!finalName) {
      setError('请输入连接名称')
      return
    }
    // VNC 以 Address 为准；未改动地址时保留原 host/port（兼容旧配置）
    let vncOut: VNCProfile | undefined
    if (protocol === 'vnc') {
      if (vncAddressEdited) {
        const parsed = parseVncAddress(vncAddress)
        vncOut = {
          ...vnc,
          address: vncAddress.trim(),
          host: parsed.host,
          port: parsed.port
        }
      } else {
        vncOut = { ...vnc, address: vncAddress.trim() }
      }
    }
    onSave(
      {
        name: finalName,
        protocol,
        ssh: protocol === 'ssh' ? ssh : undefined,
        serial: protocol === 'serial' ? serial : undefined,
        vnc: vncOut,
        rdp: protocol === 'rdp' ? rdp : undefined
      },
      connectNow
    )
  }

  const field = (
    label: string,
    control: React.ReactNode,
    full = false
  ): React.ReactNode => (
    <label className={`form-field${full ? ' full' : ''}`}>
      <span className="form-label">{label}</span>
      {control}
    </label>
  )

  // ---------- VNC 自定义按键映射（可增删任意条） ----------
  // 录制状态：{ 行号, 字段 }
  const [recording, setRecording] = useState<{
    index: number
    field: 'from' | 'to'
  } | null>(null)

  const keyMappings = vnc.keyMappings ?? DEFAULT_VNC.keyMappings ?? []
  const setKeyMappings = (list: VNCKeyMapping[]): void =>
    setVnc({ ...vnc, keyMappings: list })
  const addKeyMapping = (): void => {
    setRecording(null)
    setKeyMappings([...keyMappings, { from: '', to: '' }])
  }
  const updateKeyMapping = (i: number, patch: Partial<VNCKeyMapping>): void =>
    setKeyMappings(keyMappings.map((m, idx) => (idx === i ? { ...m, ...patch } : m)))
  const removeKeyMapping = (i: number): void => {
    setRecording(null)
    setKeyMappings(keyMappings.filter((_, idx) => idx !== i))
  }

  // 录制时在 window 捕获阶段直接识别按下的键盘组合/鼠标键
  useEffect(() => {
    if (!recording) return
    const { index, field } = recording
    const commit = (spec: string): void => {
      setVnc((prev) => {
        const list = prev.keyMappings ?? DEFAULT_VNC.keyMappings ?? []
        return {
          ...prev,
          keyMappings: list.map((m, i) => {
            if (i !== index) return m
            return field === 'from' ? { ...m, from: spec } : { ...m, to: spec }
          })
        }
      })
      setRecording(null)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setRecording(null)
        return
      }
      if (isModifierKeyboardEvent(e)) {
        // 只按了修饰键：等待主键，同时阻止快捷键触发
        e.preventDefault()
        e.stopPropagation()
        return
      }
      const spec =
        field === 'from' ? eventToSourceSpec(e) : eventToTargetSpec(e)
      if (!spec) return
      e.preventDefault()
      e.stopPropagation()
      commit(spec)
    }
    const onMouseDown = (e: MouseEvent): void => {
      // 目标只能是键盘组合；左键保留给正常 UI 操作（中键/右键/侧键可录制）
      if (field !== 'from' || e.button === 0) return
      const spec = eventToSourceSpec(e)
      if (!spec) return
      e.preventDefault()
      e.stopPropagation()
      // 录制结束后的 mouseup/auxclick/contextmenu 仍可能触发浏览器行为，
      // 用一次性捕获监听把它们吞掉
      const blockOnce = (ev: Event): void => {
        ev.preventDefault()
        ev.stopPropagation()
      }
      window.addEventListener('mouseup', blockOnce, { capture: true, once: true })
      window.addEventListener('auxclick', blockOnce, { capture: true, once: true })
      window.addEventListener('contextmenu', blockOnce, { capture: true, once: true })
      commit(spec)
    }
    // 录制鼠标键时屏蔽右键菜单与侧键的浏览器前进/后退行为
    const onContextMenu = (e: MouseEvent): void => {
      if (field !== 'from') return
      e.preventDefault()
      e.stopPropagation()
    }
    const onAuxClick = (e: MouseEvent): void => {
      if (field !== 'from') return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('contextmenu', onContextMenu, true)
    window.addEventListener('auxclick', onAuxClick, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('contextmenu', onContextMenu, true)
      window.removeEventListener('auxclick', onAuxClick, true)
    }
  }, [recording])

  // 切到其它协议时结束录制，避免继续吞全局按键
  useEffect(() => {
    if (protocol !== 'vnc' && recording) setRecording(null)
  }, [protocol, recording])

  return (
    <>
    <div className="dialog-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog">
        <div className="dialog-header">
          <h2>{editProfile ? '编辑连接' : '新建连接'}</h2>
          <button className="dialog-close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="proto-tabs">
          {PROTOCOLS.map((p) => (
            <button
              key={p.key}
              className={`proto-tab ${protocol === p.key ? 'active' : ''}`}
              onClick={() => {
                setProtocol(p.key)
                setError('')
              }}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="dialog-body">
          {field(
            '连接名称',
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="留空自动用 主机:端口 命名（串口用设备路径）"
            />,
            true
          )}

          {protocol === 'ssh' && (
            <>
              <div className="form-row">
                {field(
                  '主机',
                  <input
                    value={ssh.host}
                    onChange={(e) => setSsh({ ...ssh, host: e.target.value })}
                    placeholder="192.168.1.100"
                  />
                )}
                {field(
                  '端口',
                  <input
                    type="number"
                    value={ssh.port}
                    onChange={(e) =>
                      setSsh({ ...ssh, port: Number(e.target.value) || 22 })
                    }
                  />
                )}
              </div>
              <div className="form-row">
                {field(
                  '用户名',
                  <input
                    value={ssh.username}
                    onChange={(e) => setSsh({ ...ssh, username: e.target.value })}
                    placeholder="root"
                  />
                )}
                {field(
                  '认证方式',
                  <select
                    value={ssh.authType}
                    onChange={(e) =>
                      setSsh({
                        ...ssh,
                        authType: e.target.value as SSHProfile['authType']
                      })
                    }
                  >
                    <option value="password">密码</option>
                    <option value="privateKey">私钥</option>
                  </select>
                )}
              </div>
              {ssh.authType === 'password' ? (
                field(
                  '密码',
                  <input
                    type="password"
                    value={ssh.password}
                    onChange={(e) => setSsh({ ...ssh, password: e.target.value })}
                    placeholder="SSH 密码"
                  />,
                  true
                )
              ) : (
                <>
                  {field(
                    '私钥文件',
                    <div className="file-pick">
                      <input
                        readOnly
                        value={ssh.privateKeyPath}
                        placeholder="选择或输入私钥路径"
                        onChange={(e) =>
                          setSsh({ ...ssh, privateKeyPath: e.target.value })
                        }
                      />
                      <button type="button" onClick={pickFile}>
                        浏览…
                      </button>
                    </div>,
                    true
                  )}
                  {field(
                    '私钥口令 (可选)',
                    <input
                      type="password"
                      value={ssh.passphrase}
                      onChange={(e) =>
                        setSsh({ ...ssh, passphrase: e.target.value })
                      }
                    />,
                    true
                  )}
                </>
              )}
              {field(
                '连接后自动执行命令 (可选)',
                <input
                  value={ssh.startupCommand ?? ''}
                  onChange={(e) =>
                    setSsh({ ...ssh, startupCommand: e.target.value })
                  }
                  placeholder="如：cd /var/log && ls -lt | head"
                />,
                true
              )}
              {field(
                '终端关键字高亮',
                <div className="highlight-setting">
                  <label>
                    <input
                      type="checkbox"
                      checked={ssh.highlightEnabled !== false}
                      onChange={(e) =>
                        setSsh({ ...ssh, highlightEnabled: e.target.checked })
                      }
                    />
                    启用（仅高亮输出，使用全局关键字规则）
                  </label>
                  <button
                    type="button"
                    className="keymap-add"
                    onClick={() => setHighlightOpen(true)}
                  >
                    设置关键字…
                  </button>
                </div>,
                true
              )}
            </>
          )}

          {protocol === 'serial' && (
            <>
              {field(
                '连接类型',
                <select
                  value={serial.mode ?? 'local'}
                  onChange={(e) =>
                    setSerial({
                      ...serial,
                      mode: e.target.value as SerialProfile['mode']
                    })
                  }
                >
                  <option value="local">本机串口</option>
                  <option value="tcp">网络串口 (TCP)</option>
                </select>
              )}
              {serial.mode === 'tcp' ? (
                <>
                  <div className="form-row">
                    {field(
                      '主机/IP',
                      <input
                        value={serial.host ?? ''}
                        placeholder="如 192.168.1.100"
                        onChange={(e) =>
                          setSerial({ ...serial, host: e.target.value })
                        }
                      />
                    )}
                    {field(
                      '端口',
                      <input
                        type="number"
                        value={serial.port ?? ''}
                        placeholder="如 2000"
                        onChange={(e) =>
                          setSerial({
                            ...serial,
                            port: Number(e.target.value) || undefined
                          })
                        }
                      />
                    )}
                  </div>
                  <label className="form-field checkbox-field">
                    <input
                      type="checkbox"
                      checked={serial.rfc2217 === true}
                      onChange={(e) =>
                        setSerial({ ...serial, rfc2217: e.target.checked })
                      }
                    />
                    启用 RFC2217（连接时向设备端下发波特率/流控等参数）
                  </label>
                  {serial.rfc2217 ? (
                    <>
                      <div className="form-row">
                        {field(
                          '波特率',
                          <select
                            value={serial.baudRate}
                            onChange={(e) =>
                              setSerial({
                                ...serial,
                                baudRate: Number(e.target.value)
                              })
                            }
                          >
                            {BAUD_RATES.map((b) => (
                              <option key={b} value={b}>
                                {b}
                              </option>
                            ))}
                          </select>
                        )}
                        {field(
                          '数据位',
                          <select
                            value={serial.dataBits}
                            onChange={(e) =>
                              setSerial({
                                ...serial,
                                dataBits: Number(
                                  e.target.value
                                ) as SerialProfile['dataBits']
                              })
                            }
                          >
                            {[5, 6, 7, 8].map((d) => (
                              <option key={d} value={d}>
                                {d}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                      <div className="form-row">
                        {field(
                          '停止位',
                          <select
                            value={serial.stopBits}
                            onChange={(e) =>
                              setSerial({
                                ...serial,
                                stopBits: Number(
                                  e.target.value
                                ) as SerialProfile['stopBits']
                              })
                            }
                          >
                            <option value={1}>1</option>
                            <option value={2}>2</option>
                          </select>
                        )}
                        {field(
                          '校验位',
                          <select
                            value={serial.parity}
                            onChange={(e) =>
                              setSerial({
                                ...serial,
                                parity: e.target.value as SerialProfile['parity']
                              })
                            }
                          >
                            <option value="none">None</option>
                            <option value="even">Even</option>
                            <option value="odd">Odd</option>
                          </select>
                        )}
                      </div>
                      {field(
                        '流控',
                        <select
                          value={serial.flowControl}
                          onChange={(e) =>
                            setSerial({
                              ...serial,
                              flowControl: e.target.value as SerialProfile['flowControl']
                            })
                          }
                        >
                          <option value="none">无</option>
                          <option value="hardware">硬件 (RTS/CTS)</option>
                          <option value="software">软件 (XON/XOFF)</option>
                        </select>,
                        true
                      )}
                    </>
                  ) : (
                    <p className="form-tip">
                      未启用 RFC2217：波特率/流控等由设备端转发服务（ser2net/socat）决定，本端无需设置
                    </p>
                  )}
                </>
              ) : (
                <>
              {field(
                '串口设备',
                <div className="file-pick">
                  <select
                    value={serial.path}
                    onChange={(e) =>
                      setSerial({ ...serial, path: e.target.value })
                    }
                  >
                    <option value="">选择串口…</option>
                    {ports.map((p) => (
                      <option key={p.path} value={p.path}>
                        {p.path}
                        {p.manufacturer ? ` (${p.manufacturer})` : ''}
                      </option>
                    ))}
                  </select>
                  <button type="button" onClick={refreshPorts}>
                    刷新
                  </button>
                </div>,
                true
              )}
              <div className="form-row">
                {field(
                  '波特率',
                  <select
                    value={serial.baudRate}
                    onChange={(e) =>
                      setSerial({ ...serial, baudRate: Number(e.target.value) })
                    }
                  >
                    {BAUD_RATES.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                )}
                {field(
                  '数据位',
                  <select
                    value={serial.dataBits}
                    onChange={(e) =>
                      setSerial({
                        ...serial,
                        dataBits: Number(e.target.value) as SerialProfile['dataBits']
                      })
                    }
                  >
                    {[5, 6, 7, 8].map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="form-row">
                {field(
                  '停止位',
                  <select
                    value={serial.stopBits}
                    onChange={(e) =>
                      setSerial({
                        ...serial,
                        stopBits: Number(e.target.value) as SerialProfile['stopBits']
                      })
                    }
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                  </select>
                )}
                {field(
                  '校验位',
                  <select
                    value={serial.parity}
                    onChange={(e) =>
                      setSerial({
                        ...serial,
                        parity: e.target.value as SerialProfile['parity']
                      })
                    }
                  >
                    <option value="none">None</option>
                    <option value="even">Even</option>
                    <option value="odd">Odd</option>
                  </select>
                )}
              </div>
              {field(
                '流控',
                <select
                  value={serial.flowControl}
                  onChange={(e) =>
                    setSerial({
                      ...serial,
                      flowControl: e.target.value as SerialProfile['flowControl']
                    })
                  }
                >
                  <option value="none">无</option>
                  <option value="hardware">硬件 (RTS/CTS)</option>
                  <option value="software">软件 (XON/XOFF)</option>
                </select>,
                true
              )}
                </>
              )}
            </>
          )}

          {protocol === 'vnc' && (
            <>
              {field(
                '地址 (Address)',
                <input
                  value={vncAddress}
                  onChange={(e) => changeVncAddress(e.target.value)}
                  placeholder="如 192.168.1.100:5900 / example.com:1"
                />,
                true
              )}
              <div className="form-row">
                {field(
                  '主机（只读）',
                  <input
                    readOnly
                    value={vnc.host}
                    placeholder="由地址自动解析"
                  />
                )}
                {field(
                  '端口（只读）',
                  <input readOnly value={vnc.port} placeholder="由地址自动解析" />
                )}
              </div>
              <div className="form-hint">
                地址格式 ip:port。端口填 59xx 时直接作为 TCP 端口；填 0-99 时视为 VNC
                显示号（实际端口 = 5900 + xx，如 :1 → 5901）；其它端口直接使用。
              </div>
              {field(
                '密码 (可选)',
                <input
                  type="password"
                  value={vnc.password}
                  onChange={(e) => setVnc({ ...vnc, password: e.target.value })}
                />,
                true
              )}
              <div className="form-row">
                {field(
                  '画质',
                  <input
                    type="range"
                    min={0}
                    max={9}
                    value={vnc.quality}
                    onChange={(e) =>
                      setVnc({ ...vnc, quality: Number(e.target.value) })
                    }
                  />
                )}
                {field(
                  '缩放方式',
                  <select
                    value={vnc.scaleMode ?? (vnc.scaleView ? 'fill' : 'none')}
                    onChange={(e) =>
                      setVnc({
                        ...vnc,
                        scaleMode: e.target.value as VNCScaleMode
                      })
                    }
                  >
                    <option value="none">不缩放（原始尺寸）</option>
                    <option value="fit">等比适配（完整显示）</option>
                    <option value="fill">智能铺满（优先动态改分辨率）</option>
                    <option value="stretch">拉伸铺满（不改远端分辨率）</option>
                  </select>
                )}
                <label className="form-field checkbox-field">
                  <input
                    type="checkbox"
                    checked={vnc.viewOnly}
                    onChange={(e) => setVnc({ ...vnc, viewOnly: e.target.checked })}
                  />
                  只读模式
                </label>
              </div>
              <div className="form-field full keymap-field">
                <span className="form-label">自定义按键映射</span>
                {keyMappings.length === 0 && (
                  <div className="keymap-empty">暂无映射</div>
                )}
                {keyMappings.map((m, i) => {
                  const recFrom = recording?.index === i && recording.field === 'from'
                  const recTo = recording?.index === i && recording.field === 'to'
                  return (
                    <div
                      className={`keymap-row${recFrom || recTo ? ' recording' : ''}`}
                      key={i}
                    >
                      <input
                        value={m.from}
                        onChange={(e) => updateKeyMapping(i, { from: e.target.value })}
                        placeholder={
                          recFrom ? '请按下键盘或鼠标键…' : '源：f12 / ctrl+alt+k'
                        }
                      />
                      <button
                        type="button"
                        className={`keymap-record${recFrom ? ' active' : ''}`}
                        title="点击后直接按下要识别的键"
                        onClick={() =>
                          setRecording(recFrom ? null : { index: i, field: 'from' })
                        }
                      >
                        {recFrom ? '按键…' : '录制'}
                      </button>
                      <span className="keymap-arrow">→</span>
                      <input
                        value={m.to}
                        onChange={(e) => updateKeyMapping(i, { to: e.target.value })}
                        placeholder={
                          recTo ? '请按下键盘组合…' : '目标：ctrl+shift+p'
                        }
                      />
                      <button
                        type="button"
                        className={`keymap-record${recTo ? ' active' : ''}`}
                        title="点击后按下目标组合键"
                        onClick={() =>
                          setRecording(recTo ? null : { index: i, field: 'to' })
                        }
                      >
                        {recTo ? '按键…' : '录制'}
                      </button>
                      <button
                        type="button"
                        className="keymap-del"
                        title="删除该映射"
                        onClick={() => removeKeyMapping(i)}
                      >
                        ×
                      </button>
                    </div>
                  )
                })}
                <button type="button" className="keymap-add" onClick={addKeyMapping}>
                  ＋ 添加映射
                </button>
              </div>
              <div className="form-hint">
                点“录制”后直接按键即可识别：源支持键盘组合或鼠标键（左键请手动
                输入 mouse_left，录制使用中键/右键/侧键）；目标只支持键盘组合。
                录制中按 Esc 取消。也可以手动填写，组合键用 + 连接、加号键写
                plus，并支持 0x1234 / unicode:4e2d。
              </div>
            </>
          )}

          {protocol === 'rdp' && (
            <>
              <div className="form-row">
                {field(
                  '主机',
                  <input
                    value={rdp.host}
                    onChange={(e) => setRdp({ ...rdp, host: e.target.value })}
                    placeholder="192.168.1.100"
                  />
                )}
                {field(
                  '端口',
                  <input
                    type="number"
                    value={rdp.port}
                    onChange={(e) =>
                      setRdp({ ...rdp, port: Number(e.target.value) || 3389 })
                    }
                  />
                )}
              </div>
              <div className="form-row">
                {field(
                  '用户名',
                  <input
                    value={rdp.username}
                    onChange={(e) => setRdp({ ...rdp, username: e.target.value })}
                  />
                )}
                {field(
                  '域 (可选)',
                  <input
                    value={rdp.domain}
                    onChange={(e) => setRdp({ ...rdp, domain: e.target.value })}
                  />
                )}
              </div>
              {field(
                '密码',
                <input
                  type="password"
                  value={rdp.password}
                  onChange={(e) => setRdp({ ...rdp, password: e.target.value })}
                />,
                true
              )}
              <div className="form-row">
                <label className="form-field checkbox-field">
                  <input
                    type="checkbox"
                    checked={rdp.keepAwake ?? false}
                    onChange={(e) => setRdp({ ...rdp, keepAwake: e.target.checked })}
                  />
                  屏幕常亮（空闲 2 分钟自动阻止远端锁定/息屏）
                </label>
              </div>
            </>
          )}
        </div>

        <div className="dialog-footer">
          {error && <span className="form-error">{error}</span>}
          <label className="connect-now">
            <input
              type="checkbox"
              checked={connectNow}
              onChange={(e) => setConnectNow(e.target.checked)}
            />
            保存后立即连接
          </label>
          <button className="btn-cancel" onClick={onClose}>
            取消
          </button>
          <button className="btn-primary" onClick={submit}>
            {editProfile ? '保存' : '创建'}
          </button>
        </div>
      </div>
    </div>
    {highlightOpen && (
      <TerminalHighlightDialog onClose={() => setHighlightOpen(false)} />
    )}
    </>
  )
}
