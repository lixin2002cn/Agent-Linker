import { useState, type Ref } from 'react'
import { request, useAction, ErrorLine } from './common'

export function RecoveryPreview({ path, consent }: { path: string; consent?: Ref<HTMLInputElement> }) {
  const [preview, show] = useState<{ digest: string; content: string }>()
  const action = useAction()
  return (
    <div>
      <button
        type="button"
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            show(undefined)
            show(await request<{ digest: string; content: string }>(path + '/recovery-preview'))
          })
        }
      >
        预览可恢复的上下文
      </button>
      <ErrorLine message={action.error} />
      {preview && (
        <div>
          <p style={{ whiteSpace: 'pre-wrap', overflow: 'auto', maxHeight: '22vh' }}>
            {preview.content}
          </p>
          <label className="inline">
            <input ref={consent} type="checkbox" name="recovery_digest" value={preview.digest} />
            将上述内容附在本轮交接中，供会话丢失时恢复
          </label>
          <small>派发和启动前核对权限与版本。撤权后阻止继续使用，已发给模型的副本无法远程收回。</small>
        </div>
      )}
    </div>
  )
}
