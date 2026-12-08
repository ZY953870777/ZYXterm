import { useEffect, useState } from 'react'
import { UpdaterState } from '@shared/types'

/**
 * 标题栏更新按钮（位于联动自动化按钮左侧）
 * - available：显示“更新”，点击下载；悬停显示版本说明
 * - downloading：显示下载进度
 * - downloaded：显示“重启安装”，点击重启并安装
 * 其余状态不显示（检测/无更新/错误均静默）。
 */
export default function UpdateButton() {
  const [upd, setUpd] = useState<UpdaterState>({ state: 'idle' })
  const [hover, setHover] = useState(false)

  useEffect(() => window.api.onUpdaterStatus((s) => setUpd(s)), [])

  const visible =
    upd.state === 'available' ||
    upd.state === 'downloading' ||
    upd.state === 'downloaded'
  if (!visible) return null

  const version =
    upd.state === 'available' || upd.state === 'downloaded' ? upd.version : ''
  const notes = upd.state === 'available' ? upd.notes : undefined

  const onClick = (): void => {
    if (upd.state === 'available') window.api.downloadUpdate()
    else if (upd.state === 'downloaded') window.api.installUpdate()
  }

  const label =
    upd.state === 'available'
      ? '⬆ 更新'
      : upd.state === 'downloading'
        ? `⬇ ${Math.round(upd.percent)}%`
        : '⟳ 重启安装'

  return (
    <div
      className="update-btn-wrap"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        className={`win-btn update-btn ${upd.state}`}
        onClick={onClick}
        title={upd.state === 'available' ? `发现新版本 v${version}` : undefined}
      >
        {label}
      </button>

      {hover && (
        <div className="update-tooltip">
          {upd.state === 'available' && (
            <>
              <div className="update-tooltip-title">发现新版本 v{version}</div>
              <div className="update-tooltip-notes">
                {notes?.trim() ? notes : '暂无更新说明'}
              </div>
              <div className="update-tooltip-hint">点击按钮下载更新</div>
            </>
          )}
          {upd.state === 'downloading' && (
            <>
              <div className="update-tooltip-title">
                正在下载更新… {Math.round(upd.percent)}%
              </div>
              <div className="update-tooltip-hint">
                下载完成后可点击按钮重启并安装
              </div>
            </>
          )}
          {upd.state === 'downloaded' && (
            <>
              <div className="update-tooltip-title">
                新版本 v{version} 已就绪
              </div>
              <div className="update-tooltip-hint">点击按钮重启并安装</div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
