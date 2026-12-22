import type WebSocket from 'ws'
import {
  downloadLimit,
  mediaLimit,
  type BrowseRequest,
  type BrowseResponse,
  type DiskResult,
} from '@linker/contracts'
import { check, hash, ApiError } from './db.ts'

export type RemoteBrowse = (device: string, request: BrowseRequest) => Promise<DiskResult>
type Pending = { socket: WebSocket; receive: (msg: BrowseResponse) => void; cancel: () => void }
export class FileRequests {
  private pending = new Map<string, Pending>()
  waitingFor(socket: WebSocket) {
    return [...this.pending.values()].some((request) => request.socket === socket)
  }
  cancel(ws: WebSocket) {
    for (const r of this.pending.values()) if (r.socket === ws) r.cancel()
  }
  accept(ws: WebSocket, msg: BrowseResponse) {
    const r = this.pending.get(msg.request_id)
    if (r?.socket === ws) r.receive(msg)
  }
  request(socket: WebSocket, msg: BrowseRequest, send: () => void): Promise<DiskResult> {
    check(this.pending.size < 16, 'unavailable')
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer)
        this.pending.delete(msg.request_id)
      }
      const cancel = () => {
        clear()
        reject(new ApiError('unavailable'))
      }
      const timer = setTimeout(cancel, 30000)
      const data: Buffer[] = []
      let length = 0
      this.pending.set(msg.request_id, {
        socket,
        cancel,
        receive: (r) => {
          if (r.error) {
            clear()
            reject(new ApiError(r.error))
            return
          }
          if (r.chunk) {
            const chunk = Buffer.from(r.chunk, 'base64')
            length += chunk.length
            if (length > (msg.operation === 'download' ? downloadLimit : mediaLimit)) return cancel()
            data.push(chunk)
          }
          if (!r.done) return
          clear()
          if (msg.operation === 'list') return r.entries ? resolve({ entries: r.entries }) : cancel()
          if (r.size === undefined || !r.content_sha256) return cancel()
          const bytes =
            msg.operation === 'download' || r.size <= mediaLimit ? Buffer.concat(data) : undefined
          if (bytes && (length !== r.size || hash(bytes) !== r.content_sha256)) return cancel()
          resolve({ size: r.size, content_sha256: r.content_sha256, bytes })
        },
      })
      try {
        send()
      } catch {
        cancel()
      }
    })
  }
}
