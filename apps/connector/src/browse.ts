import { setTimeout as delay } from 'node:timers/promises'
import type WebSocket from 'ws'
import type { BrowseRequest, BrowseResponse } from '@linker/contracts'
import { Inputs, DirectoryError } from './paths.ts'

// Transient replies share the authenticated device socket, never the durable task inbox.
export async function browse(
  ws: WebSocket,
  msg: BrowseRequest,
  dirs: Record<string, string>,
  send: (value: BrowseResponse) => void,
) {
  const reply = { type: 'browse_result' as const, request_id: msg.request_id }
  try {
    const files = new Inputs({ work_dir_alias: msg.work_dir_alias, shared_dirs_json: [msg.mount] }, dirs)
    const { bytes, ...metadata } = await files.browse(msg)
    if (bytes)
      for (let offset = 0; offset < bytes.length; offset += 512 * 1024) {
        while (ws.bufferedAmount > 1024 * 1024 && ws.readyState === ws.OPEN) await delay(10)
        if (ws.readyState !== ws.OPEN) return
        send({
          ...reply,
          done: false,
          chunk: bytes.subarray(offset, offset + 512 * 1024).toString('base64'),
        })
      }
    send({ ...reply, ...metadata, done: true })
  } catch (e) {
    send({
      ...reply,
      done: true,
      error:
        msg.probe && e instanceof DirectoryError && e.missing
          ? 'not_found'
          : (e as { statusCode?: number }).statusCode === 413
            ? 'too_large'
            : 'forbidden',
    })
  }
}
