export type ServiceFlags = { pause_code: boolean; pause_notifications: boolean; recovery: boolean }
export type ServiceSettings = ServiceFlags & {
  version: number
  limits: { code: boolean; feishu: boolean; recovery: boolean }
}
export type ServicePreview = {
  impact_hash: string
  projects: number
  approvals: number
  active: number
  notices: number
  tasks: number
}
export type NoticeKind = 'approval' | 'delivery' | 'blocked' | 'stop'
