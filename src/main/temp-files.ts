import fs from 'fs'
import { promises as fsp } from 'fs'
import os from 'os'
import path from 'path'

const OPEN_PREFIX = 'zyxterm-open-'
const CLIP_PREFIX = 'zyxterm-clip-'
const OPEN_TTL_MS = 30 * 60 * 1000
const CLIP_STALE_MS = 24 * 60 * 60 * 1000

const openDirs = new Set<string>()

async function removeDir(dir: string): Promise<void> {
  openDirs.delete(dir)
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
}

/** 创建“打开文件”用的临时目录（30 分钟后或退出时清理） */
export async function createOpenTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), OPEN_PREFIX))
  openDirs.add(dir)
  const timer = setTimeout(() => {
    void removeDir(dir)
  }, OPEN_TTL_MS)
  if (typeof timer.unref === 'function') timer.unref()
  return dir
}

/** 创建“复制文件”落盘用于系统剪切板的临时目录（替换之前复制产生的目录） */
export async function createClipTempDir(): Promise<string> {
  await cleanupClipDirs()
  return fsp.mkdtemp(path.join(os.tmpdir(), CLIP_PREFIX))
}

/** 清理所有复制临时目录（开始新的复制时调用） */
export async function cleanupClipDirs(): Promise<void> {
  try {
    const entries = await fsp.readdir(os.tmpdir(), { withFileTypes: true })
    for (const e of entries) {
      if (e.isDirectory() && e.name.startsWith(CLIP_PREFIX)) {
        await fsp
          .rm(path.join(os.tmpdir(), e.name), { recursive: true, force: true })
          .catch(() => {})
      }
    }
  } catch {
    /* ignore */
  }
}

/** 启动时清理上次运行遗留的临时目录 */
export async function cleanupStaleTemp(): Promise<void> {
  try {
    const entries = await fsp.readdir(os.tmpdir(), { withFileTypes: true })
    const now = Date.now()
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const full = path.join(os.tmpdir(), e.name)
      if (e.name.startsWith(OPEN_PREFIX)) {
        await fsp.rm(full, { recursive: true, force: true }).catch(() => {})
      } else if (e.name.startsWith(CLIP_PREFIX)) {
        try {
          const st = await fsp.stat(full)
          if (now - st.mtimeMs > CLIP_STALE_MS) {
            await fsp.rm(full, { recursive: true, force: true }).catch(() => {})
          }
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/** 退出时同步清理“打开文件”临时目录 */
export function cleanupOpenTempDirsSync(): void {
  for (const dir of openDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  openDirs.clear()
}
