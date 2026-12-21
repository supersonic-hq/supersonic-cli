import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'

const EXPECTED_TOKEN = process.env['SUPERSONIC_MOCK_TOKEN'] ?? 'ss_verify_token_1234567890'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'
const TASK_DEV_ID = '33333333-3333-4333-8333-333333333331'
const TASK_HUMAN_ID = '33333333-3333-4333-8333-333333333332'

function parseArg(flag) {
  const idx = process.argv.indexOf(flag)
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1]
  }
  return undefined
}

const portFile = parseArg('--port-file')

const boardFixture = {
  id: BOARD_ID,
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
  statuses: {
    Backlog: { kind: 'waiting', role: null },
    Ready: { kind: 'claimable', role: null },
    'In progress': { kind: 'working', role: null },
    'In review': { kind: 'claimable', role: null },
    Done: { kind: 'completed', role: null },
  },
}

const tasksFixture = [
  {
    id: TASK_DEV_ID,
    board_id: BOARD_ID,
    number: 101,
    key: 'ENG-101',
    title: 'Verify real-host plugin integration',
    status: 'Ready',
    position: 0,
    role: 'developer',
    assignee_kind: 'role',
    assignee_handle: null,
    assignee_account_id: null,
    due_date: null,
    leased: false,
    lease_run: null,
    expires_at: null,
    completed_at: null,
    recurring_task_id: null,
    checkpoint: null,
    description: 'Fixture claimable developer task for Docker verification.',
    blockers: [],
    prerequisites: [],
  },
  {
    id: TASK_HUMAN_ID,
    board_id: BOARD_ID,
    number: 102,
    key: 'ENG-102',
    title: 'Approve release checklist',
    status: 'In review',
    position: 1,
    role: null,
    assignee_kind: 'human',
    assignee_handle: 'victor',
    assignee_account_id: '44444444-4444-4444-8444-444444444444',
    due_date: null,
    leased: false,
    lease_run: null,
    expires_at: null,
    completed_at: null,
    recurring_task_id: null,
    checkpoint: 'Awaiting human approval in web app.',
    description: 'Fixture human-gated task for browser deep-link verification.',
    blockers: [],
    prerequisites: [],
  },
]

function formatCompactTask(task) {
  return {
    id: task.id,
    board_id: task.board_id,
    key: task.key,
    title: task.title,
    role: task.role,
    assignee_kind: task.assignee_kind,
    assignee_account_id: task.assignee_account_id,
    assignee_handle: task.assignee_handle,
    status: task.status,
  }
}

function wrapToolResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function handleToolCall(name, args) {
  switch (name) {
    case 'list_projects':
      return wrapToolResult({
        projects: [{ id: PROJECT_ID, name: 'Supersonic Verify' }],
      })
    case 'list_boards':
      return wrapToolResult({
        project_id: PROJECT_ID,
        boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }],
        archived_boards: [],
      })
    case 'open_board':
      return wrapToolResult({
        ...boardFixture,
        archived: false,
        role_guidance: {
          developer: 'Run verification cleanly and open a PR.',
        },
      })
    case 'list_tasks': {
      const includeCompleted = args?.include_completed === true
      const format = args?.format === 'full' ? 'full' : 'compact'
      const filtered = includeCompleted
        ? tasksFixture
        : tasksFixture.filter((task) => boardFixture.statuses[task.status]?.kind !== 'completed')
      const items = format === 'full' ? filtered : filtered.map(formatCompactTask)
      return wrapToolResult({
        board: boardFixture,
        project: {
          id: PROJECT_ID,
          name: 'Supersonic Verify',
          roles: boardFixture.roles,
          statuses: boardFixture.statuses,
          stage_order: boardFixture.stage_order,
        },
        items,
        next: null,
        total: filtered.length,
      })
    }
    case 'read_task': {
      const taskId = typeof args?.task_id === 'string' ? args.task_id : TASK_DEV_ID
      const task = tasksFixture.find((item) => item.id === taskId) ?? tasksFixture[0]
      return wrapToolResult({
        archived: false,
        board: {
          ...boardFixture,
          archived: false,
          card_revision: '1',
          stage_revisions: {},
        },
        task,
        prerequisites: [],
        prerequisite_tasks: [],
        has_unfinished_dependents: false,
        history: { items: [], next: null },
        cursor: 1,
      })
    }
    case 'claim_task':
    case 'claim_next': {
      const runId = typeof args?.run_id === 'string' ? args.run_id : 'run-verify-1'
      return wrapToolResult({
        outcome: 'claimed',
        lease_id: '55555555-5555-4555-8555-555555555555',
        task: {
          ...tasksFixture[0],
          status: 'In progress',
          leased: true,
          lease_run: runId,
          expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        },
        role_guidance: 'Run verification cleanly and open a PR.',
      })
    }
    default:
      return null
  }
}

function handleRpc(body) {
  const { id = null, method, params } = body
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'supersonic-mock-mcp', version: '0.1.0' },
        capabilities: {
          tools: {},
          resources: {},
          events: {},
          extensions: {
            'io.modelcontextprotocol/events': {
              deliveryModes: ['poll', 'stream', 'webhook'],
            },
          },
        },
      },
    }
  }

  if (method === 'notifications/initialized') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          { name: 'list_projects', description: 'List accessible Supersonic projects' },
          { name: 'list_boards', description: 'List boards in a project' },
          { name: 'open_board', description: 'Read board metadata and workflow' },
          { name: 'list_tasks', description: 'List non-archived tasks on a board' },
          { name: 'read_task', description: 'Read a task' },
          { name: 'claim_task', description: 'Claim a specific task' },
          { name: 'claim_next', description: 'Claim next task for a role' },
        ],
      },
    }
  }

  if (method === 'tools/call') {
    const toolName = typeof params?.name === 'string' ? params.name : ''
    const toolArgs =
      typeof params?.arguments === 'object' && params.arguments !== null ? params.arguments : {}
    const result = handleToolCall(toolName, toolArgs)
    if (result) {
      return { jsonrpc: '2.0', id, result }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    }
  }

  if (method === 'events/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        deliveryModes: ['poll', 'stream', 'webhook'],
        events: [
          { name: 'task.claimable', deliveryModes: ['poll', 'stream', 'webhook'] },
          { name: 'task.human_gated', deliveryModes: ['poll', 'stream', 'webhook'] },
          { name: 'board.updated', deliveryModes: ['poll', 'stream', 'webhook'] },
          { name: 'document.updated', deliveryModes: ['poll', 'stream', 'webhook'] },
          { name: 'calendar.event_changed', deliveryModes: ['poll', 'stream', 'webhook'] },
        ],
      },
    }
  }

  if (method === 'events/poll') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        cursor: 'cursor-verify-1',
        events: [],
        hasMore: false,
        nextPollMs: 5000,
      },
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  }
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    return
  }

  if (req.method === 'POST' && req.url === '/mcp') {
    const auth = req.headers['authorization']
    if (auth !== `Bearer ${EXPECTED_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }

    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const response = handleRpc(parsed)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(response))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message },
          }),
        )
      }
    })
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not_found' }))
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  if (portFile) {
    writeFileSync(portFile, `${String(port)}\n`, 'utf8')
  }
  process.stdout.write(`http://127.0.0.1:${String(port)}\n`)
})

process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
})
process.on('SIGINT', () => {
  server.close(() => process.exit(0))
})
