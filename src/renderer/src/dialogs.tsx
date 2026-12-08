/**
 * 全局自绘 弹窗/确认框（替代原生 window.alert / window.confirm）
 *
 * 为什么：Electron 的原生 alert/confirm 关闭后不会把 DOM/窗口焦点还回原处，
 * 导致其后 SSH 终端等页面“键入无反应”。这里用独立的 React 根挂一个覆盖层，
 * 关闭时自动把焦点还给打开前的元素（如 xterm 的隐藏 textarea）。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot, Root } from 'react-dom/client'

/** 路径输入框的动态候选项 */
export interface PromptSuggestion {
  value: string
  label?: string
  hint?: string
}

interface DialogReq {
  id: number
  kind: 'alert' | 'confirm' | 'prompt'
  message: string
  /** 弹窗标题（默认“提示”） */
  title?: string
  danger?: boolean
  okText?: string
  /** confirm/prompt 取消按钮文本（默认“取消”） */
  cancelText?: string
  /** prompt：输入框占位文本 */
  placeholder?: string
  /** prompt：是否为密码输入（不回显） */
  password?: boolean
  /** prompt：默认填入的文本 */
  value?: string
  /** prompt：聚焦时是否全选默认文本 */
  selectAll?: boolean
  /** prompt：输入框下方的可选复选框（如“保存密码”） */
  checkboxLabel?: string
  /** prompt：复选框默认是否勾选 */
  checkboxDefault?: boolean
  /** prompt：输入时动态获取候选（用于远端路径提示） */
  suggest?: (input: string) => Promise<PromptSuggestion[]>
  /** prompt：确定时返回的输入值；alert/confirm 恒 true */
  resolve: (ok: boolean | string | CheckedPromptResult) => void
  prevFocus: HTMLElement | null
}

/** 带复选框的输入结果 */
export interface CheckedPromptResult {
  value: string
  checked: boolean
}

interface ShowOpts {
  kind: 'alert' | 'confirm' | 'prompt'
  message: string
  title?: string
  danger?: boolean
  okText?: string
  cancelText?: string
  placeholder?: string
  password?: boolean
  value?: string
  selectAll?: boolean
  checkboxLabel?: string
  checkboxDefault?: boolean
  suggest?: (input: string) => Promise<PromptSuggestion[]>
}

let dialogSeq = 0

let queue: DialogReq[] = []
let current: DialogReq | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const l of listeners) l()
}
function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}
function getSnapshot(): DialogReq | null {
  return current
}

let root: Root | null = null
function ensureHost(): void {
  if (root) return
  const el = document.createElement('div')
  el.id = 'zyxterm-ui-dialog-host'
  document.body.appendChild(el)
  root = createRoot(el)
  root.render(<Host />)
}

/** 显示一个弹窗，返回用户是否“确定”（alert 恒 true；prompt 返回输入值或 false） */
export function showDialog(
  opts: ShowOpts
): Promise<boolean | string | CheckedPromptResult> {
  ensureHost()
  return new Promise<boolean | string | CheckedPromptResult>((resolve) => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    queue.push({ ...opts, id: ++dialogSeq, resolve, prevFocus })
    if (!current) current = queue.shift() ?? null
    emit()
  })
}

/** 提示（只有一个“知道了”） */
export function uiAlert(message: string): Promise<void> {
  return showDialog({ kind: 'alert', message }).then(() => undefined)
}

/** 确认框（确定/取消），返回是否确定 */
export function uiConfirm(
  message: string,
  opts?: { title?: string; danger?: boolean; okText?: string; cancelText?: string }
): Promise<boolean> {
  return showDialog({
    kind: 'confirm',
    message,
    title: opts?.title,
    danger: opts?.danger,
    okText: opts?.okText,
    cancelText: opts?.cancelText
  }) as Promise<boolean>
}

/** 输入框（确定/取消），返回输入值；取消/关闭返回 null */
export function uiPrompt(
  message: string,
  opts?: {
    okText?: string
    placeholder?: string
    password?: boolean
    value?: string
    selectAll?: boolean
    suggest?: (input: string) => Promise<PromptSuggestion[]>
  }
): Promise<string | null> {
  return showDialog({
    kind: 'prompt',
    message,
    okText: opts?.okText,
    placeholder: opts?.placeholder,
    password: opts?.password,
    value: opts?.value,
    selectAll: opts?.selectAll,
    suggest: opts?.suggest
  }).then((v) => (typeof v === 'string' ? v : null))
}

/** 密码输入框（含“保存密码”复选框）。取消/关闭返回 null。 */
export function uiPasswordPrompt(
  message: string,
  opts?: {
    okText?: string
    placeholder?: string
    saveLabel?: string
    saveDefault?: boolean
  }
): Promise<{ password: string; save: boolean } | null> {
  return showDialog({
    kind: 'prompt',
    message,
    okText: opts?.okText,
    placeholder: opts?.placeholder,
    password: true,
    selectAll: true,
    checkboxLabel: opts?.saveLabel ?? '保存密码',
    checkboxDefault: opts?.saveDefault ?? true
  }).then((v) => {
    if (v && typeof v === 'object') {
      return { password: v.value, save: v.checked }
    }
    return null
  })
}

function finish(ok: boolean | string | CheckedPromptResult): void {
  const done = current
  current = queue.shift() ?? null
  done?.resolve(ok)
  // 把焦点还给打开弹窗前的元素（如 xterm 隐藏 textarea），避免“键入无反应”
  const pf = done?.prevFocus
  if (pf) {
    requestAnimationFrame(() => {
      try {
        if (pf.isConnected) pf.focus()
      } catch {
        /* ignore */
      }
    })
  }
  emit()
}

function Host() {
  const d = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const inputRef = useRef<HTMLInputElement>(null)
  const checkboxRef = useRef<HTMLInputElement>(null)
  const suggestRef = useRef<HTMLDivElement>(null)
  const timerRef = useRef<number | null>(null)
  const seqRef = useRef(0)
  const [suggestions, setSuggestions] = useState<PromptSuggestion[]>([])
  const [suggestIdx, setSuggestIdx] = useState(-1)

  const scheduleSuggest = (text: string): void => {
    if (!d || d.kind !== 'prompt' || !d.suggest) {
      setSuggestions([])
      return
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    const seq = ++seqRef.current
    timerRef.current = window.setTimeout(() => {
      void d
        .suggest!(text)
        .then((list) => {
          if (seq !== seqRef.current) return
          setSuggestions(list)
          setSuggestIdx(-1)
        })
        .catch(() => {
          if (seq === seqRef.current) setSuggestions([])
        })
    }, 150)
  }

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    seqRef.current++
    setSuggestions([])
    setSuggestIdx(-1)
    if (!d) return
    if (d.kind === 'prompt') {
      requestAnimationFrame(() => {
        const el = inputRef.current
        if (!el) return
        el.focus()
        if (d.selectAll) el.select()
        if (d.suggest) scheduleSuggest(el.value)
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d])

  useEffect(() => {
    if (suggestIdx < 0) return
    const el = suggestRef.current?.querySelector('.prompt-suggest-item.active')
    el?.scrollIntoView({ block: 'nearest' })
  }, [suggestIdx])

  if (!d) return null
  const isConfirm = d.kind === 'confirm'
  const pickSuggestion = (s: PromptSuggestion): void => {
    const el = inputRef.current
    if (!el) return
    el.value = s.value.endsWith('/') ? s.value : s.value + '/'
    el.focus()
    setSuggestIdx(-1)
    scheduleSuggest(el.value)
  }
  const finishInput = (): void => {
    if (d.kind !== 'prompt') {
      finish(true)
      return
    }
    const value = inputRef.current?.value ?? ''
    if (d.checkboxLabel) {
      finish({ value, checked: checkboxRef.current?.checked ?? false })
    } else {
      finish(value)
    }
  }
  return (
    <div
      className="dialog-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) finish(false)
      }}
    >
      <div className="dialog confirm-dialog">
        <div className="dialog-header">
          <h2>{d.title ?? '提示'}</h2>
          <button className="dialog-close" onClick={() => finish(false)}>
            ×
          </button>
        </div>
        <div className="dialog-body">
          <p className="confirm-text">{d.message}</p>
          {d.kind === 'prompt' && (
            <>
              <input
                key={d.id}
                ref={inputRef}
                className="prompt-input"
                type={d.password ? 'password' : 'text'}
                defaultValue={d.value ?? ''}
                placeholder={d.placeholder}
                autoFocus
                onChange={(e) => scheduleSuggest(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' && suggestions.length > 0) {
                    e.preventDefault()
                    setSuggestIdx((i) => (i + 1) % suggestions.length)
                    return
                  }
                  if (e.key === 'ArrowUp' && suggestions.length > 0) {
                    e.preventDefault()
                    setSuggestIdx((i) =>
                      i <= 0 ? suggestions.length - 1 : i - 1
                    )
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (suggestIdx >= 0 && suggestions[suggestIdx]) {
                      pickSuggestion(suggestions[suggestIdx])
                      return
                    }
                    finishInput()
                    return
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    finish(false)
                  }
                }}
              />
              {d.checkboxLabel && (
                <label className="prompt-checkbox" key={`cb-${d.id}`}>
                  <input
                    ref={checkboxRef}
                    type="checkbox"
                    defaultChecked={d.checkboxDefault ?? false}
                  />
                  {d.checkboxLabel}
                </label>
              )}
              {d.suggest && suggestions.length > 0 && (
                <div className="prompt-suggest" ref={suggestRef}>
                  {suggestions.map((s, i) => (
                    <div
                      key={s.value}
                      className={`prompt-suggest-item${
                        i === suggestIdx ? ' active' : ''
                      }`}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        pickSuggestion(s)
                      }}
                    >
                      <span className="prompt-suggest-label">
                        {s.label ?? s.value}
                      </span>
                      {s.hint && (
                        <span className="prompt-suggest-hint">{s.hint}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          <div className="confirm-actions">
            {d.kind !== 'alert' && (
              <button className="btn-cancel" onClick={() => finish(false)}>
                {d.cancelText ?? '取消'}
              </button>
            )}
            <button
              className={`btn-primary${d.danger ? ' confirm-danger' : ''}`}
              onClick={finishInput}
            >
              {d.okText ?? (isConfirm ? '确定' : '知道了')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
