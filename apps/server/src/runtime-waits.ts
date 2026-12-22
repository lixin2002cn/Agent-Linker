// task_waits supplies t=task, a=agent, x=queued attempt. Never expose another
// owner's catalogue, selected model, or the other projects occupying their slots.
const choice = '(CASE WHEN x.offered_at IS NULL THEN a.inference ELSE x.inference END)'
const waiting = "t.stage='queued' AND a.id IS NOT NULL AND a.mode='connector'"
export const runtimeWaits = `
  CASE WHEN ${waiting} AND (a.status<>'online' OR a.device_id IS NULL) THEN 'offline' END,
  CASE WHEN ${waiting} AND a.status='online' AND
    (SELECT count(*) FROM attempts busy WHERE busy.agent_id=a.id AND busy.status='running')
    +(SELECT count(*) FROM answer_runs busy WHERE busy.agent_id=a.id AND busy.status='running')>=a.effective_slots
    THEN 'capacity' END,
  CASE WHEN ${waiting} AND ${choice} IS NOT NULL AND NOT (
    EXISTS(SELECT FROM jsonb_array_elements(a.catalog->'models') opt WHERE opt->>'id'=${choice}->>'model'
      AND (${choice}->>'effort' IS NULL OR opt->'efforts' ? (${choice}->>'effort'))) OR
    (coalesce(a.catalog->>'custom','false')='true' AND ${choice}->>'effort' IS NULL)
  ) THEN 'model' END`
