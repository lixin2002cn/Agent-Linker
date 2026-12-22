import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Agent } from '@linker/contracts'
import {
  bindRecipient,
  matchesPick,
  pickAgent,
  recipients,
  sameRecipient,
  translatePicks,
} from '../apps/web/src/selected-agents.ts'

const agent: Agent = {
  id: 'one',
  owner_id: 'owner',
  name: 'Calc',
  kind: 'codex',
  mode: 'connector',
  accepting_tasks: true,
  last_heartbeat_at: null,
  status: 'offline',
  capabilities_json: { answers: true, reliable_receipts: true },
  paired: true,
  auth_version: 3,
  pairing_fingerprint: '1'.repeat(64),
}

test('draft recipient requires the selected device and grants, regardless of presence', () => {
  const pick = { id: agent.id, start: 0, end: 5, binding: bindRecipient(agent, 'joined') }
  const saved = JSON.parse(JSON.stringify(pick))
  assert(sameRecipient(saved, { ...agent, status: 'online' }, 'joined'))
  assert(!sameRecipient(saved, { ...agent, auth_version: 4 }, 'joined'))
  assert(!sameRecipient(saved, { ...agent, pairing_fingerprint: '2'.repeat(64) }, 'joined'))
  assert(!sameRecipient(saved, agent, 'rejoined'))
  assert(!sameRecipient(saved, undefined, 'joined'))
  assert(!sameRecipient({ ...pick, binding: undefined }, agent))
  assert(!sameRecipient({ ...pick, binding: {} }, agent))
})

test('each repeated position survives deleting the other, with a single wire recipient', () => {
  const first = pickAgent('@C', '@Calc ', [], 'one', 0, 5, agent)
  const body = '@Calc @Calc '
  const both = pickAgent('@Calc @C', body, first, 'one', 6, 11, agent)
  assert.equal(both.length, 2)
  assert.deepEqual(recipients(body, both, [agent]), [{ id: 'one', start: 0, end: 5 }])
  for (const caret of [0, 6]) {
    const remaining = translatePicks(body, '@Calc ', both, caret)
    assert.deepEqual(remaining, first)
    assert(sameRecipient(remaining[0], agent))
  }
})

test('a longer literal candidate breaks a shorter binding while ordinary punctuation keeps it', () => {
  const tag = { id: 'one', start: 0, end: 5 }
  const names = ['Calc', 'Calc.v2']
  assert(matchesPick('@Calc，核对', tag, 'Calc', names))
  assert(matchesPick('@Calc. 好的', tag, 'Calc', names))
  assert(!matchesPick('@Calc.v2 核对', tag, 'Calc', names))
  assert.deepEqual(translatePicks('@Calc ', '@Calc.v2 ', [tag], 8, names), [])
})
