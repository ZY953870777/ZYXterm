import { useState } from 'react'
import {
  DEFAULT_TERMINAL_HIGHLIGHT_RULES,
  loadTerminalHighlightRules,
  saveTerminalHighlightRules,
  TerminalHighlightRule
} from '../terminalHighlight'

interface Props {
  onClose: () => void
}

function newId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `hl-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

/** 全局终端关键字高亮规则配置（仅高亮 SSH 输出，规则所有会话共用） */
export default function TerminalHighlightDialog({ onClose }: Props) {
  const [rules, setRules] = useState<TerminalHighlightRule[]>(() =>
    loadTerminalHighlightRules()
  )

  const update = (id: string, patch: Partial<TerminalHighlightRule>): void =>
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)))

  const add = (): void =>
    setRules((prev) => [
      ...prev,
      { id: newId(), keyword: '', color: '#f7768e', enabled: true }
    ])

  const remove = (id: string): void =>
    setRules((prev) => prev.filter((r) => r.id !== id))

  const reset = (): void =>
    setRules(DEFAULT_TERMINAL_HIGHLIGHT_RULES.map((r) => ({ ...r })))

  const save = (): void => {
    const cleaned = rules
      .map((r) => ({ ...r, keyword: r.keyword.trim() }))
      .filter((r) => r.keyword)
    saveTerminalHighlightRules(cleaned)
    onClose()
  }

  return (
    <div
      className="dialog-mask"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="dialog highlight-dialog">
        <div className="dialog-header">
          <h2>终端关键字高亮</h2>
          <button className="dialog-close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="dialog-body">
          <div className="form-hint">
            仅高亮 SSH 终端输出；关键字全局共用、大小写不敏感；包含历史
            scrollback。当前输入行不会被高亮。
          </div>

          {rules.length === 0 && <div className="keymap-empty">暂无关键字</div>}
          {rules.map((r) => (
            <div className="highlight-rule-row" key={r.id}>
              <input
                type="checkbox"
                checked={r.enabled}
                title={r.enabled ? '已启用' : '已禁用'}
                onChange={(e) => update(r.id, { enabled: e.target.checked })}
              />
              <input
                type="text"
                value={r.keyword}
                placeholder="关键字（普通文本）"
                onChange={(e) => update(r.id, { keyword: e.target.value })}
              />
              <input
                type="color"
                value={r.color}
                title="字体颜色"
                onChange={(e) => update(r.id, { color: e.target.value })}
              />
              <button
                type="button"
                className="keymap-del"
                title="删除该关键字"
                onClick={() => remove(r.id)}
              >
                ×
              </button>
            </div>
          ))}

          <button type="button" className="keymap-add" onClick={add}>
            ＋ 添加关键字
          </button>
        </div>

        <div className="dialog-footer">
          <button className="btn-cancel" onClick={reset}>
            恢复默认
          </button>
          <div style={{ flex: 1 }} />
          <button className="btn-cancel" onClick={onClose}>
            取消
          </button>
          <button className="btn-primary" onClick={save}>
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
