import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SshDirEntry } from '@shared/types'

interface Props {
  cwd: string | null
  entries: SshDirEntry[]
  onCd: (name: string) => void
  onGoUp: () => void
  onRefresh: () => void
  onManualCd: (path: string) => void
  onOpen: (entry: SshDirEntry) => void
  onDownload: (entry: SshDirEntry) => void
  onDelete: (entry: SshDirEntry) => void
  onRename: (entry: SshDirEntry) => void
  onMove: (entry: SshDirEntry) => void
  onCopy: (entry: SshDirEntry) => Promise<string | null>
  onPaste: () => void
  onUploadDrop: (file: File) => void
  /** 外部控制面板宽度（可拖动分隔线调节） */
  style?: React.CSSProperties
}

interface MenuState {
  x: number
  y: number
  entry: SshDirEntry
}

/**
 * SSH 文件树（左侧）：
 * - 显示当前目录内容，进入/返回/刷新/手动输入路径（仅浏览，不改变 SSH 目录）
 * - 右击文件/文件夹在鼠标位置弹出菜单（打开/下载/删除/重命名）
 * - 单击选中，Ctrl+C 复制到系统剪贴板、Ctrl+V 粘贴系统剪贴板文件（覆盖前二次确认）
 * - 文件双击下载到本地；拖拽本地文件到此处上传
 */
export default function FileTree({
  cwd,
  entries,
  onCd,
  onGoUp,
  onRefresh,
  onManualCd,
  onOpen,
  onDownload,
  onDelete,
  onRename,
  onMove,
  onCopy,
  onPaste,
  onUploadDrop,
  style
}: Props) {
  const [manual, setManual] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [clipName, setClipName] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const dirs = entries.filter((e) => e.type === 'dir')
  const files = entries.filter((e) => e.type !== 'dir')
  const selectedEntry = entries.find((e) => e.name === selected) ?? null

  useEffect(() => {
    setSelected(null)
    setMenu(null)
  }, [cwd])

  const handleDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    const file = e.dataTransfer.files?.[0]
    if (file) onUploadDrop(file)
  }

  const openMenu = (e: React.MouseEvent, entry: SshDirEntry): void => {
    e.preventDefault()
    e.stopPropagation()
    setSelected(entry.name)
    listRef.current?.focus()
    const MENU_W = 150
    const MENU_H = 200
    setMenu({
      x: Math.max(4, Math.min(e.clientX, window.innerWidth - MENU_W - 4)),
      y: Math.max(4, Math.min(e.clientY, window.innerHeight - MENU_H - 4)),
      entry
    })
  }

  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (!e.ctrlKey && !e.metaKey) return
    const key = e.key.toLowerCase()
    if (key === 'c') {
      if (!selectedEntry) return
      e.preventDefault()
      const entry = selectedEntry
      void onCopy(entry).then((name) => {
        if (name) setClipName(name)
      })
    } else if (key === 'v') {
      e.preventDefault()
      onPaste()
    }
  }

  return (
    <div
      className={`file-tree ${dragOver ? 'drop-over' : ''}`}
      style={style}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <div className="panel-title">
        文件
        {clipName ? ` · 已复制 ${clipName}` : ''}
        {dragOver ? ' · 拖放以上传' : ''}
      </div>
      <div className="file-tree-cwd">
        <input
          value={manual || cwd || ''}
          placeholder="目录路径，回车切换"
          onChange={(e) => setManual(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && manual.trim()) {
              onManualCd(manual.trim())
              setManual('')
            }
          }}
        />
        <button className="icon-btn" title="刷新" onClick={onRefresh}>
          ⟳
        </button>
        <button className="icon-btn" title="上级目录" onClick={onGoUp}>
          ↑
        </button>
      </div>
      <div
        className="file-tree-list"
        ref={listRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={() => listRef.current?.focus()}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget) e.preventDefault()
        }}
      >
        <div className="file-item dir" onClick={onGoUp} title="上级目录">
          <span className="file-ico">📂</span> ..
        </div>
        {dirs.map((d) => (
          <div
            key={d.name}
            className={`file-item dir${selected === d.name ? ' selected' : ''}`}
            onClick={() => setSelected(d.name)}
            onDoubleClick={() => onCd(d.name)}
            onContextMenu={(e) => openMenu(e, d)}
            title={`${d.name}/ · ${d.mtime} · 双击打开`}
          >
            <span className="file-ico">📂</span> {d.name}
          </div>
        ))}
        {files.map((f) => (
          <div
            key={f.name}
            className={`file-item file${selected === f.name ? ' selected' : ''}`}
            onClick={() => setSelected(f.name)}
            onDoubleClick={() => onDownload(f)}
            onContextMenu={(e) => openMenu(e, f)}
            title={`${f.name} · ${f.size} B · 双击下载`}
          >
            <span className="file-ico">📄</span> {f.name}
          </div>
        ))}
        {entries.length === 0 && <div className="file-empty">（空目录 / 读取中…）</div>}
      </div>
      {menu &&
        createPortal(
          <div
            className="file-ctx-menu"
            ref={menuRef}
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              onClick={() => {
                onOpen(menu.entry)
                setMenu(null)
              }}
            >
              <span className="ctx-ico">↗</span> 打开
            </button>
            <button
              onClick={() => {
                onDownload(menu.entry)
                setMenu(null)
              }}
            >
              <span className="ctx-ico">⬇</span> 下载
            </button>
            <div className="file-ctx-sep" />
            <button
              onClick={() => {
                onRename(menu.entry)
                setMenu(null)
              }}
            >
              <span className="ctx-ico">✎</span> 重命名
            </button>
            <button
              onClick={() => {
                onMove(menu.entry)
                setMenu(null)
              }}
            >
              <span className="ctx-ico">➜</span> 移动到…
            </button>
            <button
              className="danger"
              onClick={() => {
                onDelete(menu.entry)
                setMenu(null)
              }}
            >
              <span className="ctx-ico">🗑</span> 删除
            </button>
          </div>,
          document.body
        )}
    </div>
  )
}
