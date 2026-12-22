// Verify how the existing clients receive optional configuration, without loading a user profile.
const args = process.argv.slice(2)
if (args.includes('--version')) console.log('selection-fixture')
else if (args.includes('--help'))
  console.log(
    'SESSION_ID --config --model --ignore-user-config --sandbox --json --policy --extensions --allowed-mcp-server-names --session-id --resume --output-format stream-json --restricted --safe-mode --tools --strict-mcp-config --prompt',
  )
else {
  for await (const _ of process.stdin) {
    /* drain the prompt */
  }
  const arg = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined)
  const emit = (value) => console.log(JSON.stringify(value))
  const text = JSON.stringify({
    summary: JSON.stringify({
      model: arg('-m') ?? arg('--model'),
      effort: args.find((v, i) => args[i - 1] === '-c' && v.startsWith('model_reasoning_effort=')),
    }),
  })
  const sid = arg('--session-id') ?? crypto.randomUUID()
  if (args[0] === 'exec') {
    emit({ type: 'thread.started', thread_id: sid })
    emit({ type: 'item.completed', item: { type: 'agent_message', text } })
    emit({ type: 'turn.completed' })
  } else if (args.includes('--policy')) {
    emit({ type: 'init', session_id: sid })
    emit({ type: 'message', role: 'assistant', content: text })
    emit({ type: 'result', status: 'success' })
  } else emit({ type: 'result', session_id: sid, result: text, is_error: false })
}
