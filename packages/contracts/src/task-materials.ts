import { z } from 'zod'
import { fingerprint, type Anchor } from './files.ts'

export const taskMaterialConsent = z.strictObject({
  agent_id: z.uuid(),
  recipient_binding: fingerprint,
  version: z.int().positive(),
  keys: z.array(fingerprint).min(1).max(8),
})
export type TaskMaterialConsent = z.infer<typeof taskMaterialConsent>
export type TaskMaterialOrigin = 'chat' | 'comment'
export type TaskMaterialChoice = {
  key: string
  source: string
  name: string
  sha256: string
  selection?: Anchor
  detached?: boolean
  image: boolean
  disabled?: string
}
export type TaskMaterialCatalog = {
  version: number
  items: TaskMaterialChoice[]
  recipients: { agent_id: string; recipient_binding: string; images: boolean }[]
}
export type TaskMaterialState = {
  origin?: TaskMaterialOrigin
  message_id?: string
  version?: number
  seq?: number
  original?: number
  grant?: { active: boolean; count: number; sent: boolean; agent_id: string; keys: string[] }
}
