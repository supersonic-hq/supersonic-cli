import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'

const EXPECTED_TOKEN = process.env['SUPERSONIC_MOCK_TOKEN'] ?? 'ss_verify_token_1234567890'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'
const TASK_DEV_ID = '33333333-3333-4333-8333-333333333331'
const TASK_HUMAN_ID = '33333333-3333-4333-8333-333333333332'
const DOC_ARCH_ID = '66666666-6666-4666-8666-666666666661'
const DOC_ADR_ID = '66666666-6666-4666-8666-666666666662'
const EVENT_REVIEW_ID = '77777777-7777-4777-8777-777777777771'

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
    due_date: '2026-12-23',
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

const pagesFixture = [
  {
    id: DOC_ARCH_ID,
    title: 'Architecture Overview',
    parent_id: null,
    position: 0,
    archive_root_id: null,
    location: 'root:0',
  },
  {
    id: DOC_ADR_ID,
    title: 'ADR-001: TUI Engine Selection',
    parent_id: DOC_ARCH_ID,
    position: 0,
    archive_root_id: null,
    location: `${DOC_ARCH_ID}:0`,
  },
]

const documentsFixture = {
  [DOC_ARCH_ID]: {
    id: DOC_ARCH_ID,
    title: 'Architecture Overview',
    parent_id: null,
    archive_root_id: null,
    position: 0,
    revision: 3,
    markdown:
      '# Architecture Overview\n\nSupersonic coordinates humans and MCP agents across **Board**, **Docs**, and **Calendar**.\n\n- Real-time SEP-3415 event streaming\n- Revision-safe Markdown documents\n',
  },
  [DOC_ADR_ID]: {
    id: DOC_ADR_ID,
    title: 'ADR-001: TUI Engine Selection',
    parent_id: DOC_ARCH_ID,
    archive_root_id: null,
    position: 0,
    revision: 2,
    markdown:
      '# ADR-001: TUI Engine Selection\n\nAdopt `@earendil-works/pi-tui` for flicker-free differential rendering and native Markdown views.\n',
  },
}

const eventsFixture = [
  {
    id: EVENT_REVIEW_ID,
    title: 'Release Readiness Review',
    starts_at: '2026-12-22T15:00:00Z',
    ends_at: '2026-12-22T16:00:00Z',
    document_id: DOC_ARCH_ID,
    task_ids: [TASK_DEV_ID, TASK_HUMAN_ID],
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
    case 'get_project_context':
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
      const stageFilter = typeof args?.stage === 'string' ? args.stage : undefined
      const format = args?.format === 'full' ? 'full' : 'compact'
      const stageCounts = Object.fromEntries(boardFixture.stage_order.map((s) => [s, 0]))
      for (const task of tasksFixture) {
        stageCounts[task.status] = (stageCounts[task.status] ?? 0) + 1
      }
      const filtered = tasksFixture.filter((task) => {
        if (!includeCompleted && boardFixture.statuses[task.status]?.kind === 'completed') {
          return false
        }
        if (stageFilter && task.status !== stageFilter) {
          return false
        }
        return true
      })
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
        stage_counts: stageCounts,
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
    case 'claim':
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
    case 'list_pages':
      return wrapToolResult({
        items: pagesFixture,
        next: null,
      })
    case 'read_document': {
      const docId = typeof args?.document_id === 'string' ? args.document_id : DOC_ARCH_ID
      const doc = documentsFixture[docId] ?? documentsFixture[DOC_ARCH_ID]
      return wrapToolResult(doc)
    }
    case 'search_workspace':
    case 'search_links': {
      const q = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : ''
      const kind = typeof args?.kind === 'string' ? args.kind : 'all'
      const items = []
      if (kind === 'all' || kind === 'document') {
        for (const page of pagesFixture) {
          const doc = documentsFixture[page.id]
          if (
            !q ||
            page.title.toLowerCase().includes(q) ||
            (doc && doc.markdown.toLowerCase().includes(q))
          ) {
            items.push({
              kind: 'document',
              id: page.id,
              title: page.title,
              path: `/documents/${page.id}`,
            })
          }
        }
      }
      if (kind === 'all' || kind === 'task') {
        for (const task of tasksFixture) {
          if (!q || task.title.toLowerCase().includes(q) || task.key.toLowerCase().includes(q)) {
            items.push({
              kind: 'task',
              id: task.id,
              title: task.title,
              path: `/tasks/${task.id}`,
              key: task.key,
              status: task.status,
            })
          }
        }
      }
      if (kind === 'all') {
        for (const ev of eventsFixture) {
          if (!q || ev.title.toLowerCase().includes(q)) {
            items.push({
              kind: 'event',
              id: ev.id,
              title: ev.title,
              path: `/calendar/${ev.id}`,
            })
          }
        }
      }
      return wrapToolResult({ items, next: null })
    }
    case 'manage_events':
    case 'list_events':
      return wrapToolResult({
        items: eventsFixture,
        next: null,
      })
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
        protocolVersion: '2025-11-25',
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
          { name: 'list_pages', description: 'List active pages' },
          { name: 'read_document', description: 'Read a Markdown document' },
          { name: 'search_links', description: 'Search project links' },
          { name: 'list_events', description: 'List scheduled calendar events' },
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

  if (req.url && req.url.startsWith('/api/v1/')) {
    const auth = req.headers['authorization']
    if (auth !== `Bearer ${EXPECTED_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }

    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname

    if (req.method === 'GET' && path === '/api/v1/projects') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handleToolCall('list_projects', {}).structuredContent))
      return
    }

    if (req.method === 'GET' && path === `/api/v1/projects/${PROJECT_ID}/boards`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handleToolCall('list_boards', {}).structuredContent))
      return
    }

    if (req.method === 'GET' && path === `/api/v1/projects/${PROJECT_ID}/boards/${BOARD_ID}`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handleToolCall('open_board', {}).structuredContent))
      return
    }

    if (req.method === 'GET' && path === `/api/v1/projects/${PROJECT_ID}/tasks`) {
      const includeCompleted = url.searchParams.get('include_completed') !== 'false'
      const stage = url.searchParams.get('stage') ?? undefined
      const format = url.searchParams.get('format') ?? 'full'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          handleToolCall('list_tasks', {
            include_completed: includeCompleted,
            format,
            ...(stage ? { stage } : {}),
          }).structuredContent,
        ),
      )
      return
    }

    const taskMatch = path.match(/^\/api\/v1\/projects\/[^/]+\/tasks\/([^/]+)$/)
    if (req.method === 'GET' && taskMatch) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(handleToolCall('read_task', { task_id: taskMatch[1] }).structuredContent),
      )
      return
    }

    if (req.method === 'GET' && path === `/api/v1/projects/${PROJECT_ID}/pages`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handleToolCall('list_pages', {}).structuredContent))
      return
    }

    const docMatch = path.match(/^\/api\/v1\/projects\/[^/]+\/documents\/([^/]+)$/)
    if (req.method === 'GET' && docMatch) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          handleToolCall('read_document', { document_id: docMatch[1] }).structuredContent,
        ),
      )
      return
    }

    if (req.method === 'GET' && path === `/api/v1/projects/${PROJECT_ID}/calendar/events`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handleToolCall('list_events', {}).structuredContent))
      return
    }

    if (req.method === 'GET' && path === `/api/v1/projects/${PROJECT_ID}/links`) {
      const query = url.searchParams.get('q') ?? ''
      const kind = url.searchParams.get('kind') ?? 'all'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handleToolCall('search_links', { query, kind }).structuredContent))
      return
    }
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
