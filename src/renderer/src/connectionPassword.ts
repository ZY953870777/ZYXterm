/**
 * 连接时密码补全：配置中未填写密码时，弹出输入框（含“保存密码”选项）。
 */
import { ConnectionProfile } from '@shared/types'
import { uiPasswordPrompt } from './dialogs'

/** 保存密码后广播，App 据此同步 profiles / tabs 中的 profile */
export const PROFILE_UPDATED_EVENT = 'zyxterm:profile-updated'

/** VNC 认证失败（由渲染层 noVNC 检测后广播，App 据此弹窗重填密码） */
export const VNC_AUTH_FAILED_EVENT = 'zyxterm:vnc-auth-failed'
export interface VncAuthFailedDetail {
  sessionId: string
  message?: string
}

/** 该协议认证失败时是否可以通过“重新输入密码”解决 */
export function canPromptPassword(profile: ConnectionProfile): boolean {
  if (profile.protocol === 'ssh') return profile.ssh?.authType === 'password'
  return profile.protocol === 'rdp' || profile.protocol === 'vnc'
}

/** 该协议在连接前是否明显缺少密码（VNC 需等服务器要求认证后再询问） */
export function profileNeedsPassword(profile: ConnectionProfile): boolean {
  if (profile.protocol === 'ssh') {
    return !!profile.ssh && profile.ssh.authType === 'password' && !profile.ssh.password
  }
  if (profile.protocol === 'rdp') {
    return !!profile.rdp && !profile.rdp.password
  }
  return false
}

function withPassword(profile: ConnectionProfile, password: string): ConnectionProfile {
  if (profile.ssh) return { ...profile, ssh: { ...profile.ssh, password } }
  if (profile.rdp) return { ...profile, rdp: { ...profile.rdp, password } }
  if (profile.vnc) return { ...profile, vnc: { ...profile.vnc, password } }
  return profile
}

/** 目标描述（用于弹窗提示） */
function describeTarget(profile: ConnectionProfile): string {
  if (profile.ssh) return `${profile.ssh.username}@${profile.ssh.host}:${profile.ssh.port}`
  if (profile.rdp) {
    const user = profile.rdp.domain
      ? `${profile.rdp.domain}\\${profile.rdp.username}`
      : profile.rdp.username
    return `${user}@${profile.rdp.host}:${profile.rdp.port}`
  }
  if (profile.vnc) {
    return profile.vnc.address?.trim() || `${profile.vnc.host}:${profile.vnc.port}`
  }
  return profile.name
}

/**
 * 确保连接前拿到密码。
 * - 返回 null 表示用户取消，应中止连接；
 * - 返回 profile 为带密码的副本（save=true 时已写入配置并广播更新）。
 */
export async function askConnectionPassword(
  profile: ConnectionProfile,
  opts?: { force?: boolean; reason?: string }
): Promise<{ profile: ConnectionProfile; save: boolean } | null> {
  if (!opts?.force && !profileNeedsPassword(profile)) {
    return { profile, save: false }
  }
  const res = await uiPasswordPrompt(
    `${opts?.reason ?? '连接需要密码'}（${describeTarget(profile)}）`,
    {
      okText: '连接',
      placeholder: '请输入密码',
      saveLabel: '保存密码到该连接配置',
      saveDefault: true
    }
  )
  if (!res) return null

  const updated = withPassword(profile, res.password)
  if (!res.save) return { profile: updated, save: false }

  let saved = updated
  try {
    saved = await window.api.updateProfile(updated)
  } catch {
    /* 保存失败时仍使用本次输入的密码连接 */
  }
  window.dispatchEvent(new CustomEvent(PROFILE_UPDATED_EVENT, { detail: saved }))
  return { profile: saved, save: true }
}
