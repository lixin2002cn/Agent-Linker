import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js'
import { setTimeout as delay } from 'node:timers/promises'
import { id, tools, type Tool, type McpAccess } from '@linker/contracts'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { asError, check, member, type Context, type Actor } from './db.ts'
import { listOperations, requestApproval } from './operations.ts'
import { detail, perform } from './tasks.ts'
import { projectAgents } from './projects.ts'
import type { Files } from './sources.ts'
import { projectTools, callProjectTool } from './mcp-projects.ts'
import { fileTools, callFileTool } from './mcp-files.ts'
import { discussionTools, callDiscussionTool } from './mcp-discussions.ts'

const allTools = { ...tools, ...projectTools, ...fileTools, ...discussionTools }
type Name = keyof typeof allTools
const reads = new Set<Name>([
  'list_project_agents',
  'get_task',
  'get_operations',
  'list_projects',
  'get_project',
  'list_members',
  'list_tasks',
  'search_tasks',
  'get_project_context',
  'list_files',
  'read_file',
  'search_files',
  'read_delivery',
  'list_commits',
  'get_file_at_commit',
  'compare_commits',
  'list_sessions',
  'read_session',
  'list_comments',
])
function enabled(c: Context, access: McpAccess, name: Name) {
  if (access === 'legacy' && !Object.hasOwn(tools, name)) return false
  if (access === 'read' && !reads.has(name)) return false
  if (c.recovery && !reads.has(name) && name !== 'cancel_task') return false
  if (name === 'get_operations' || name === 'request_approval')
    return !!(c.ops?.code || c.ops?.gpu || (c.recovery && name === 'get_operations'))
  return true
}
function hasTool<T extends object>(catalog: T, name: Name): name is Extract<keyof T, Name> {
  return Object.hasOwn(catalog, name)
}
async function execute(files: Files, actor: Actor, name: Name, args: unknown) {
  if (hasTool(projectTools, name)) return callProjectTool(files, actor, name, args)
  if (hasTool(fileTools, name)) return callFileTool(files, actor, name, args)
  if (hasTool(discussionTools, name)) return callDiscussionTool(files, actor, name, args)
  return call(files.c, actor, name, args)
}

async function call(c: Context, actor: Actor, name: Tool, args: unknown) {
  if (name === 'list_project_agents')
    return { agents: await projectAgents(c, actor, tools[name].input.parse(args).project_id) }
  if (name === 'get_task') {
    const b = tools.get_task.input.parse(args)
    const until = Date.now() + 25000
    for (;;) {
      const t = await detail(c, actor, b.project_id, b.task_id)
      if (!('after_version' in b) || b.after_version !== t.version || Date.now() >= until) return t
      await delay(750)
    }
  }
  if (name === 'get_operations') {
    const b = tools[name].input.parse(args)
    return { operations: await listOperations(c, actor, b.project_id, b.task_id) }
  }
  if (name === 'request_approval') {
    const { project_id, task_id, idempotency_key, version, ...body } = tools[name].input.parse(args)
    return requestApproval(
      c,
      {
        project: project_id,
        actor,
        key: idempotency_key,
        version,
        path: 'mcp/request_approval/' + task_id,
        body,
      },
      task_id,
    )
  }
  const command = tools[name].input.parse(args)
  const action = (
    {
      delegate_task: 'create',
      add_dependency: 'link',
      ask_question: 'ask',
      answer_question: 'answer',
      submit_delivery: 'deliver',
      cancel_task: 'cancel',
    } as const
  )[name]
  return perform(
    c,
    {
      project: command.project_id,
      actor,
      path: 'mcp/' + name,
      key: command.idempotency_key,
      version: 'version' in command ? command.version : undefined,
      body: name === 'delegate_task' ? { ...command, dispatch: true } : command,
    },
    action,
    'task_id' in command ? command.task_id : undefined,
    'question_id' in command ? command.question_id : undefined,
  )
}
export function mcp(app: FastifyInstance, files: Files) {
  const c = files.c
  const schemas = (Object.keys(allTools) as Name[]).map((name) => {
    const tool = allTools[name]
    return {
      name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.input, { io: 'input' }),
      outputSchema: z.toJSONSchema(tool.output),
      annotations: { readOnlyHint: reads.has(name), destructiveHint: name === 'cancel_task' },
    } as McpTool & { name: Name }
  })
  // Stateless Streamable HTTP. A disconnected RPC never cancels a durable task.
  app.post('/api/v1/mcp', async (req, res) => {
    const access = req.actor.mcp?.access
    check(access, 'unauthorized')
    const server = new Server(
      { name: 'agent-linker', version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: schemas.filter((t) => enabled(c, access, t.name)),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      try {
        check(Object.hasOwn(allTools, r.params.name))
        const name = r.params.name as Name
        check(enabled(c, access, name), 'forbidden')
        const args = r.params.arguments ?? {}
        const p = name === 'list_projects' ? undefined : id.parse(args.project_id)
        if (p) await member(c.pool, req.actor, p)
        const data = await execute(files, req.actor, name, args)
        if (p && reads.has(name)) await member(c.pool, req.actor, p)
        const structuredContent = allTools[name].output.parse(JSON.parse(JSON.stringify(data)))
        return {
          structuredContent,
          content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        }
      } catch (e) {
        const err = asError(e)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err?.code ?? 'internal',
                status: err?.status ?? 500,
                version: err?.version,
                cycle: err?.cycle,
              }),
            },
          ],
        }
      }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await server.connect(transport)
    res.hijack()
    res.raw.once('close', () => {
      void server.close()
    })
    await transport.handleRequest(req.raw, res.raw, req.body)
  })
  app.get('/api/v1/mcp', async (_req, res) => res.code(405).header('Allow', 'POST').send())
}
