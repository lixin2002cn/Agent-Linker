import type {DiscussionRun} from '@linker/contracts'
import { GuideRun, GuidanceHistory } from './guidance'
import {ErrorLine,post,useAction,type Team} from './common'

export function DiscussionState({team,runs}:{team:Team;runs?:DiscussionRun[]}){
 const action=useAction()
 if(!runs?.length) return null
 const label={queued:'排队中',offline:'设备离线',paused:'接单已暂停',running:'回答中',stopping:'正在停止',stopped:'已停止',failed:'回答失败',completed:'已回答'}
 return <div>
 {runs.map(r=><div className="room-run inline wrap" key={r.id}>
 <small>{r.label} · {label[r.state]}</small>
 {r.mine && !['stopped','failed','stopping','completed'].includes(r.state) && <>
 <GuideRun team={team} run={r.id} label={r.label} value={r.guidance} scope="原讨论内可见"
   restart={team.path+'/discussion-answers/'+r.id+'/guide'} />
 <button disabled={action.busy || team.offline}
 onClick={()=>void action.run(async()=>{
   await post(team.path+'/discussion-answers/'+r.id+'/cancel',{},undefined,r.id)
   team.refresh()
 })}>停止</button></>}
 {r.correction && <small>重新回答的要求 · {r.correction}</small>}
 <GuidanceHistory value={r.guidance} />
 </div>)}
 <ErrorLine message={action.error}/>
 </div>
}
