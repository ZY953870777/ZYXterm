/**
 * SSH 终端输出关键字高亮
 *
 * 使用 xterm.js 的 marker + decoration 在显示层着色：
 * - 不修改终端 buffer / ANSI 数据，不影响复制与选中；
 * - 只扫描正常 buffer，并跳过当前光标行（避免高亮正在输入的命令）；
 * - 初始扫描全部 scrollback，之后增量扫描新输出行；
 * - alt buffer（vim/less 等全屏程序）自动关闭，返回后重建。
 */
import type { IBuffer, IBufferLine, IDecoration, IMarker, Terminal } from 'xterm'

export interface TerminalHighlightRule {
  id: string
  keyword: string
  /** #RRGGBB 字体颜色 */
  color: string
  enabled: boolean
}

export const TERMINAL_HIGHLIGHT_STORAGE_KEY = 'zyxterm:terminal-highlights'
export const TERMINAL_HIGHLIGHT_CHANGED_EVENT = 'zyxterm:terminal-highlights-changed'

export const DEFAULT_TERMINAL_HIGHLIGHT_RULES: TerminalHighlightRule[] = [
  { id: 'error', keyword: 'error', color: '#f7768e', enabled: true },
  { id: 'fatal', keyword: 'fatal', color: '#f7768e', enabled: true },
  { id: 'failed', keyword: 'failed', color: '#f7768e', enabled: true },
  { id: 'exception', keyword: 'exception', color: '#f7768e', enabled: true },
  { id: 'warning', keyword: 'warning', color: '#e0af68', enabled: true },
  { id: 'success', keyword: 'success', color: '#9ece6a', enabled: true }
]

function cloneDefaults(): TerminalHighlightRule[] {
  return DEFAULT_TERMINAL_HIGHLIGHT_RULES.map((r) => ({ ...r }))
}

/** 兼容曾保存过的深色背景值：迁移回对应字体色 */
const LEGACY_COLOR_MAP: Record<string, string> = {
  '#5c1f2a': '#f7768e',
  '#5c4a1f': '#e0af68',
  '#1f4a2a': '#9ece6a'
}

function normalizeTextColor(color: string): string {
  const c = /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : '#f7768e'
  return LEGACY_COLOR_MAP[c] ?? c
}

export function loadTerminalHighlightRules(): TerminalHighlightRule[] {
  try {
    const raw = localStorage.getItem(TERMINAL_HIGHLIGHT_STORAGE_KEY)
    if (raw == null) return cloneDefaults()
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return cloneDefaults()
    return parsed
      .filter(
        (r): r is TerminalHighlightRule =>
          !!r &&
          typeof r === 'object' &&
          typeof (r as TerminalHighlightRule).id === 'string' &&
          typeof (r as TerminalHighlightRule).keyword === 'string'
      )
      .map((r) => ({
        id: r.id,
        keyword: r.keyword,
        color: normalizeTextColor(r.color),
        enabled: r.enabled !== false
      }))
  } catch {
    return cloneDefaults()
  }
}

export function saveTerminalHighlightRules(rules: TerminalHighlightRule[]): void {
  try {
    localStorage.setItem(TERMINAL_HIGHLIGHT_STORAGE_KEY, JSON.stringify(rules))
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(TERMINAL_HIGHLIGHT_CHANGED_EVENT))
}

interface CompiledRule {
  keyword: string
  lower: string
  color: string
}

interface LineState {
  marker: IMarker
  decorations: IDecoration[]
}

interface Match {
  start: number
  end: number
  color: string
}

/** 单行最多高亮匹配数，避免极端输出生成过多 decoration */
const MAX_MATCHES_PER_LINE = 100

function compileRules(rules: TerminalHighlightRule[]): CompiledRule[] {
  return rules
    .filter((r) => r.enabled && r.keyword.trim())
    .map((r) => {
      const keyword = r.keyword.trim()
      return {
        keyword,
        lower: keyword.toLowerCase(),
        color: normalizeTextColor(r.color)
      }
    })
    .sort((a, b) => b.keyword.length - a.keyword.length)
}

export class TerminalHighlighter {
  private readonly term: Terminal
  private compiled: CompiledRule[] = []
  private lineStates = new Set<LineState>()
  /** 已扫描到的最后一行（marker 会随 scrollback 淘汰自动移动） */
  private scanEnd: IMarker | null = null
  /** 输入中的命令行（marker 集合，扫描时跳过；只高亮输出） */
  private skipLineMarkers = new Set<IMarker>()
  /** 当前扫描批次使用的跳行号集合（由 marker.line 生成，O(1) 查行） */
  private skipLineNumbers = new Set<number>()
  private disposables: Array<{ dispose(): void }> = []
  private scanRaf = 0
  private rebuildTimer = 0
  private disposed = false
  private loggedFirstMatch = false

  constructor(term: Terminal, rules: TerminalHighlightRule[] = loadTerminalHighlightRules()) {
    this.term = term
    this.compiled = compileRules(rules)
    try {
      window.api.debugLog(
        `[highlight] init rules=${this.compiled.length} keywords=${this.compiled
          .map((r) => r.keyword)
          .join(',')}`
      )
    } catch {
      /* ignore */
    }
    this.disposables.push(term.onWriteParsed(() => this.scheduleScan()))
    this.disposables.push(term.onRender(() => this.scheduleScan()))
    this.disposables.push(term.onScroll(() => this.scheduleScan()))
    this.disposables.push(term.onResize(() => this.scheduleRebuild(120)))
    this.disposables.push(term.buffer.onBufferChange(() => this.scheduleRebuild(0)))
    this.rebuild()
  }

  setRules(rules: TerminalHighlightRule[]): void {
    this.compiled = compileRules(rules)
    this.scheduleRebuild(0)
  }

  /** 标记当前输入行（每次按键都调用），扫描时跳过这些行，避免高亮用户输入 */
  markInputLine(): void {
    if (this.disposed) return
    const buf = this.term.buffer.active
    if (buf.type === 'alternate') return
    const line = buf.baseY + buf.cursorY
    for (const m of this.skipLineMarkers) {
      if (m.line === line) return
    }
    const marker = this.term.registerMarker(0)
    this.skipLineMarkers.add(marker)
    marker.onDispose(() => this.skipLineMarkers.delete(marker))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.scanRaf) {
      window.cancelAnimationFrame(this.scanRaf)
      this.scanRaf = 0
    }
    if (this.rebuildTimer) {
      window.clearTimeout(this.rebuildTimer)
      this.rebuildTimer = 0
    }
    for (const d of this.disposables) {
      try {
        d.dispose()
      } catch {
        /* ignore */
      }
    }
    this.disposables = []
    for (const m of [...this.skipLineMarkers]) {
      try {
        m.dispose()
      } catch {
        /* ignore */
      }
    }
    this.skipLineMarkers.clear()
    this.clearAll()
  }

  private scheduleScan(): void {
    if (this.disposed || this.scanRaf) return
    this.scanRaf = window.requestAnimationFrame(() => {
      this.scanRaf = 0
      this.scanNew()
      this.scanViewport()
    })
  }

  private scheduleRebuild(delay: number): void {
    if (this.disposed) return
    if (this.rebuildTimer) window.clearTimeout(this.rebuildTimer)
    this.rebuildTimer = window.setTimeout(() => {
      this.rebuildTimer = 0
      this.rebuild()
    }, delay)
  }

  /** 全量重建（初始化 / 规则变化 / resize / buffer 切换） */
  private rebuild(): void {
    if (this.disposed) return
    this.clearAll()
    if (this.compiled.length === 0) return
    const buf = this.term.buffer.active
    if (buf.type === 'alternate') return
    const cursorLine = buf.baseY + buf.cursorY
    const to = cursorLine - 1
    if (to < 0) return
    this.scanRange(buf, 0, to)
    this.setScanEnd(buf, to)
  }

  /** 增量扫描新输出行（跳过当前光标行，避免高亮正在输入的命令） */
  private scanNew(): void {
    if (this.disposed || this.compiled.length === 0) return
    const buf = this.term.buffer.active
    if (buf.type === 'alternate') return
    const cursorLine = buf.baseY + buf.cursorY
    const to = cursorLine - 1
    if (to < 0) return
    let from = 0
    if (this.scanEnd) {
      // 清屏/重置导致 marker 失效：旧 decoration 也已失效，重建一次
      if (this.scanEnd.isDisposed || this.scanEnd.line < 0) {
        this.clearAll()
      } else if (this.scanEnd.line > to) {
        this.rebuild()
        return
      } else {
        from = this.scanEnd.line + 1
      }
    }
    if (from > to) return
    this.scanRange(buf, from, to)
    this.setScanEnd(buf, to)
  }

  /** 可视区域兜底扫描：滚动/重绘时补齐可能漏掉的行（已高亮的行跳过） */
  private scanViewport(): void {
    if (this.disposed || this.compiled.length === 0) return
    const buf = this.term.buffer.active
    if (buf.type === 'alternate') return
    const cursorLine = buf.baseY + buf.cursorY
    const top = Math.max(0, buf.viewportY)
    const bottom = Math.min(buf.viewportY + this.term.rows - 1, buf.length - 1)
    this.refreshSkipLines()
    for (let y = top; y <= bottom && y < cursorLine; y++) {
      if (this.hasStateAtLine(y)) continue
      this.scanLine(buf, y)
    }
  }

  private hasStateAtLine(y: number): boolean {
    for (const state of this.lineStates) {
      if (state.marker.line === y) return true
    }
    return false
  }

  private setScanEnd(buf: IBuffer, line: number): void {
    try {
      this.scanEnd?.dispose()
    } catch {
      /* ignore */
    }
    const cursorLine = buf.baseY + buf.cursorY
    this.scanEnd = this.term.registerMarker(line - cursorLine)
  }

  private scanRange(buf: IBuffer, from: number, to: number): void {
    this.refreshSkipLines()
    for (let y = from; y <= to; y++) this.scanLine(buf, y)
  }

  private refreshSkipLines(): void {
    this.skipLineNumbers.clear()
    for (const m of this.skipLineMarkers) {
      if (!m.isDisposed && m.line >= 0) this.skipLineNumbers.add(m.line)
    }
  }

  private scanLine(buf: IBuffer, y: number): void {
    // 跳过用户输入过的命令行（marker 永久保留，避免可视区域兜底扫描再次高亮）
    if (this.skipLineNumbers.has(y)) return
    const line = buf.getLine(y)
    if (!line) return
    const text = line.translateToString(true)
    if (!text) return
    const lower = text.toLowerCase()
    const covered = new Uint8Array(text.length)
    const matches: Match[] = []

    for (const rule of this.compiled) {
      let idx = lower.indexOf(rule.lower)
      while (idx !== -1 && matches.length < MAX_MATCHES_PER_LINE) {
        const end = idx + rule.lower.length
        let overlap = false
        for (let i = idx; i < end; i++) {
          if (covered[i]) {
            overlap = true
            break
          }
        }
        if (!overlap) {
          matches.push({ start: idx, end, color: rule.color })
          covered.fill(1, idx, end)
        }
        idx = lower.indexOf(rule.lower, end)
      }
      if (matches.length >= MAX_MATCHES_PER_LINE) break
    }
    if (matches.length === 0) return
    if (!this.loggedFirstMatch) {
      this.loggedFirstMatch = true
      try {
        window.api.debugLog(`[highlight] first match line=${y} text=${text.slice(0, 160)}`)
      } catch {
        /* ignore */
      }
    }

    const ranges = this.toColumnRanges(line, text, matches)
    if (ranges.length === 0) return

    const cursorLine = buf.baseY + buf.cursorY
    const marker = this.term.registerMarker(y - cursorLine)
    if (!marker) return
    const state: LineState = { marker, decorations: [] }
    for (const r of ranges) {
      const dec = this.term.registerDecoration({
        marker,
        x: r.x,
        width: r.width,
        foregroundColor: r.color
      })
      if (dec) state.decorations.push(dec)
    }
    if (state.decorations.length === 0) {
      try {
        marker.dispose()
      } catch {
        /* ignore */
      }
      return
    }
    this.lineStates.add(state)
    marker.onDispose(() => {
      this.lineStates.delete(state)
      for (const d of state.decorations) {
        try {
          d.dispose()
        } catch {
          /* ignore */
        }
      }
    })
  }

  /** 把字符串索引范围映射为 xterm 单元格列范围（处理中文/emoji 宽字符） */
  private toColumnRanges(
    line: IBufferLine,
    text: string,
    matches: Match[]
  ): Array<{ x: number; width: number; color: string }> {
    // 纯 ASCII 文本：字符串索引即列号
    if (!/[^\x20-\x7e]/.test(text)) {
      return matches.map((m) => ({ x: m.start, width: m.end - m.start, color: m.color }))
    }

    const cols: number[] = []
    const widths: number[] = []
    for (let x = 0; x < line.length && cols.length < text.length; x++) {
      const cell = line.getCell(x)
      if (!cell) break
      const chars = cell.getChars()
      if (!chars) continue
      const w = cell.getWidth() || 1
      for (let i = 0; i < chars.length && cols.length < text.length; i++) {
        cols.push(x)
        widths.push(w)
      }
    }

    const out: Array<{ x: number; width: number; color: string }> = []
    for (const m of matches) {
      const startCol = cols[m.start]
      const endIdx = m.end - 1
      const endCol = cols[endIdx]
      if (startCol === undefined || endCol === undefined) continue
      out.push({
        x: startCol,
        width: Math.max(1, endCol + (widths[endIdx] ?? 1) - startCol),
        color: m.color
      })
    }
    return out
  }

  private clearAll(): void {
    for (const state of [...this.lineStates]) {
      for (const d of state.decorations) {
        try {
          d.dispose()
        } catch {
          /* ignore */
        }
      }
      try {
        state.marker.dispose()
      } catch {
        /* ignore */
      }
    }
    this.lineStates.clear()
    try {
      this.scanEnd?.dispose()
    } catch {
      /* ignore */
    }
    this.scanEnd = null
  }
}
