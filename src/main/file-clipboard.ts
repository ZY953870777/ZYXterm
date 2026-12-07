import { clipboard } from 'electron'
import { execFile } from 'child_process'
import fs from 'fs'
import { fileURLToPath, pathToFileURL } from 'url'

function uniqueExisting(paths: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    if (!p || seen.has(p)) continue
    if (!fs.existsSync(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

function toUriList(paths: string[]): string {
  return paths.map((p) => pathToFileURL(p).href).join('\r\n') + '\r\n'
}

function parseUriList(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line === 'copy' || line === 'cut') continue
    if (!line.startsWith('file://')) continue
    try {
      out.push(fileURLToPath(line))
    } catch {
      /* ignore */
    }
  }
  return out
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: 15000 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

async function writeLinuxFiles(paths: string[]): Promise<boolean> {
  const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase()
  const uris = paths.map((p) => pathToFileURL(p).href)
  try {
    if (/gnome|unity|cinnamon|mate|budgie|pantheon/.test(desktop)) {
      clipboard.writeBuffer(
        'x-special/gnome-copied-files',
        Buffer.from('copy\n' + uris.join('\n'))
      )
    } else {
      clipboard.writeBuffer('text/uri-list', Buffer.from(toUriList(paths)))
    }
    return true
  } catch {
    try {
      clipboard.writeBuffer('text/uri-list', Buffer.from(toUriList(paths)))
      return true
    } catch {
      return false
    }
  }
}

function readLinuxFiles(): string[] {
  const formats = ['x-special/gnome-copied-files', 'text/uri-list']
  for (const fmt of formats) {
    try {
      const buf = clipboard.readBuffer(fmt)
      if (buf && buf.length > 0) {
        const files = parseUriList(buf.toString('utf8'))
        if (files.length > 0) return files
      }
    } catch {
      /* ignore */
    }
  }
  try {
    return parseUriList(clipboard.readText())
  } catch {
    return []
  }
}

const MAC_WRITE_SCRIPT = `
ObjC.import('AppKit');
const json = $.NSProcessInfo.processInfo.environment.objectForKey('ZYX_CLIP_FILES').js;
const paths = JSON.parse(json);
const pb = $.NSPasteboard.generalPasteboard;
pb.clearContents;
const arr = $.NSMutableArray.alloc.init;
for (let i = 0; i < paths.length; i++) {
  arr.addObject($.NSURL.fileURLWithPath($(paths[i])));
}
pb.writeObjects(arr);
`

const MAC_READ_SCRIPT = `
ObjC.import('AppKit');
const pb = $.NSPasteboard.generalPasteboard;
const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
const out = [];
if (urls) {
  const n = urls.count;
  for (let i = 0; i < n; i++) {
    out.push(ObjC.unwrap(urls.objectAtIndex(i).path));
  }
}
JSON.stringify(out);
`

async function writeMacFiles(paths: string[]): Promise<boolean> {
  try {
    await run(
      'osascript',
      ['-l', 'JavaScript', '-e', MAC_WRITE_SCRIPT],
      { ...process.env, ZYX_CLIP_FILES: JSON.stringify(paths) }
    )
    return true
  } catch {
    return false
  }
}

async function readMacFiles(): Promise<string[]> {
  try {
    const out = await run(
      'osascript',
      ['-l', 'JavaScript', '-e', MAC_READ_SCRIPT],
      process.env
    )
    const parsed = JSON.parse(out.trim() || '[]')
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

const WIN_WRITE_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$paths = ConvertFrom-Json $env:ZYX_CLIP_FILES
$list = New-Object System.Collections.Specialized.StringCollection
foreach ($p in $paths) { [void]$list.Add([string]$p) }
[System.Windows.Forms.Clipboard]::SetFileDropList($list)
`

const WIN_READ_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$list = [System.Windows.Forms.Clipboard]::GetFileDropList()
foreach ($p in $list) { Write-Output $p }
`

async function writeWindowsFiles(paths: string[]): Promise<boolean> {
  const env = { ...process.env, ZYX_CLIP_FILES: JSON.stringify(paths) }
  for (const exe of ['powershell.exe', 'pwsh.exe']) {
    try {
      await run(exe, ['-NoProfile', '-STA', '-Command', WIN_WRITE_SCRIPT], env)
      return true
    } catch {
      /* try next */
    }
  }
  return false
}

async function readWindowsFiles(): Promise<string[]> {
  for (const exe of ['powershell.exe', 'pwsh.exe']) {
    try {
      const out = await run(
        exe,
        ['-NoProfile', '-STA', '-Command', WIN_READ_SCRIPT],
        process.env
      )
      return out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    } catch {
      /* try next */
    }
  }
  return []
}

/** 将本地文件列表写入系统剪切板（供资源管理器/Finder 粘贴） */
export async function writeFileClipboard(paths: string[]): Promise<boolean> {
  const files = uniqueExisting(paths)
  if (files.length === 0) return false
  if (process.platform === 'win32') return writeWindowsFiles(files)
  if (process.platform === 'darwin') return writeMacFiles(files)
  return writeLinuxFiles(files)
}

/** 从系统剪切板读取文件路径（本地文件/目录） */
export async function readFileClipboard(): Promise<string[]> {
  let paths: string[] = []
  if (process.platform === 'win32') paths = await readWindowsFiles()
  else if (process.platform === 'darwin') paths = await readMacFiles()
  else paths = readLinuxFiles()
  if (paths.length === 0) {
    try {
      paths = parseUriList(clipboard.readText())
    } catch {
      /* ignore */
    }
  }
  return uniqueExisting(paths)
}
