import type { EngineInterface, Register } from 'claude-code'

// cafe: this interactive Claude Code session answers questions (Orders) routed to it on the cafe network
// (docs/specs/v3-1-native-codex-claude.md, phase 2). `cafe session-host` (a child of the session) holds the
// network connection; it hands Orders over one at a time as JSON lines and takes the answers back over its
// control socket. Each Order becomes a turn of its own once the session is idle; the turn's final text is
// the reply. Tool approvals stay with the person at the terminal.

type HostMessage =
  | { type: 'none'; reason: string; problem?: true }
  | { type: 'ready'; address: string; socket: string }
  | { type: 'status'; address?: string; paused: boolean }
  | { type: 'order'; orderId: string; marker: string; text: string }
  | { type: 'cancel'; orderId: string }
  | { type: 'digest'; text: string }

// Round 161: `acted` — a main-loop tool call ran in the Order's turn, so it may have changed something;
// `failure` — the API error that ended it, as Claude Code classified it (`model_not_found`, `overloaded`, …).
type Current = { orderId: string; marker: string; turnId?: string; cancelled: boolean; acted?: boolean; failure?: { kind: string; details?: string } }

// Module state: a reload starts over and spawns a new session-host (the old child dies with the old module).
let socket: string | undefined
let address: string | undefined
let paused = false
let current: Current | undefined
let latestDigest: string | undefined
let none: string | undefined

const status = ($: EngineInterface) =>
  $.ui.status(address ? (paused ? `☕ ${address} (paused)` : `☕ ${address}`) : undefined)

async function post($: EngineInterface, path: string, body: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  if (!socket) return undefined
  try {
    const res = await $.http.fetch(`http://localhost${path}`, {
      method: 'POST',
      socketPath: socket,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return JSON.parse(res.text) as Record<string, unknown>
  } catch (err) {
    $.ui.log(`cafe: ${path} failed: ${(err as Error).message}`, { to: 'debug' })
    return undefined
  }
}

async function submit($: EngineInterface, order: Current, text: string) {
  const r = await $.prompt.submit({ text }).catch((err: Error) => ({ drop: err.message }))
  if ('drop' in r && r.drop !== undefined && current?.orderId === order.orderId) {
    current = undefined
    await post($, '/done', { orderId: order.orderId, error: r.drop, started: false })
  }
}

async function handle($: EngineInterface, msg: HostMessage) {
  if (msg.type === 'none') {
    // Why this session does not answer; a .cafe the person has to repair is also shown in the status line.
    none = msg.reason
    // The host can say this after it was connected: it loaded a new cafe, which cannot use the file.
    socket = undefined
    address = undefined
    if (msg.problem) $.ui.status(`☕ not registered: .cafe cannot be used (/${commandName ?? 'cafe-barista'})`)
    else status($)
    return
  }
  if (msg.type === 'ready') {
    none = undefined
    // Also a second time, from a host that loaded a new cafe: that one starts unpaused.
    socket = msg.socket
    address = msg.address
    paused = false
  } else if (msg.type === 'status') {
    if (msg.address) address = msg.address
    paused = msg.paused
  } else if (msg.type === 'order') {
    current = { orderId: msg.orderId, marker: msg.marker, cancelled: false }
    void submit($, current, msg.text)
  } else if (msg.type === 'cancel') {
    if (current?.orderId !== msg.orderId) return
    current.cancelled = true
    if (current.turnId) await $.turn.abort({ turnId: current.turnId }).catch(() => {})
  } else if (msg.type === 'digest') {
    latestDigest = msg.text
  }
  status($)
}

async function host($: EngineInterface, cwd: string) {
  let argv = ['cafe']
  try {
    const conf = JSON.parse(await $.fs.read(`${$.plugin.root}/cafe.json`)) as { argv?: string[] }
    if (Array.isArray(conf.argv) && conf.argv.length) argv = conf.argv
  } catch {
    // no cafe.json: use `cafe` from PATH
  }
  const child = $.process.spawn({ argv: [...argv, 'session-host', '--agent', 'claude', '--dir', cwd] })
  let buf = ''
  try {
    for await (const chunk of child) {
      if (chunk.stream !== 'stdout') continue
      buf += chunk.text
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line.startsWith('{')) continue
        try {
          await handle($, JSON.parse(line) as HostMessage)
        } catch (err) {
          $.ui.log(`cafe: ${(err as Error).message}`, { to: 'debug' })
        }
      }
    }
  } catch (err) {
    $.ui.log(`cafe: cannot start cafe session-host: ${(err as Error).message}`, { to: 'debug' })
  }
  socket = undefined
  address = undefined
  current = undefined
  latestDigest = undefined
  if (!none) status($)
}

/**
 * Barista session control. `/cafe` belongs to the Customer side (installed as a
 * Claude Code command by `cafe commands install`, same subcommands as pi/omp);
 * the plugin's pause/resume lives on `/cafe-barista` in every session.
 */
const COMMANDS = ['cafe-barista'] as const
let commandName: string | undefined

async function registerCommand($: EngineInterface) {
  for (const name of COMMANDS) {
    try {
      await $.command.register({
        name,
        description: 'cafe session: show this session\'s address, or stop / resume answering questions',
        argumentHint: '[on|off|digest]',
      })
      commandName = name
      return
    } catch (err) {
      $.ui.log(`cafe: /${name} is not available: ${(err as Error).message}`, { to: 'debug' })
    }
  }
  $.ui.log('cafe: no session slash command registered; the cafe tools and status still work', { to: 'debug' })
}

async function cafeCommand($: EngineInterface, e: { args: string }) {
  try {
    const arg = e.args.trim()
    if (!socket) return { text: none ?? 'The cafe session-host is not running.' }
    if (arg === 'digest') return { text: latestDigest ?? 'No cafe digest received yet.' }
    if (arg === 'off' || arg === 'on') {
      const r = await post($, '/pause', { paused: arg === 'off' })
      if (r?.ok) paused = arg === 'off'
      status($)
      return { text: paused ? `${address} stopped taking questions (/${commandName ?? 'cafe'} on to resume).` : `${address} is taking questions again.` }
    }
    return { text: `This session answers as ${address}${paused ? ' (paused)' : ''}. /${commandName ?? 'cafe'} off stops taking questions, /${commandName ?? 'cafe'} on resumes.` }
  } catch (err) {
    // A command handler must not reject: the person gets the message instead.
    return { text: `cafe: ${(err as Error).message}` }
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // Only a session someone is using in a terminal; `-p` runs and SDK hosts stay out of the network.
    if (!e.isInteractive) return started
    // Registration is best effort: a refused command must not abort the session or the Barista.
    await registerCommand($).catch((err) => $.ui.log(`cafe: command registration failed: ${(err as Error).message}`, { to: 'debug' }))
    void host($, e.cwd)
    return started
  })

  on('command.run', { command: 'cafe-barista' }, cafeCommand)

  // The turn that starts with our Order's marker is the Order's turn.
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined && current && !current.turnId && e.text.includes(current.marker)) {
      current.turnId = e.turnId
      const order = current
      void (async () => {
        await post($, '/started', { orderId: order.orderId })
        if (order.cancelled) await $.turn.abort({ turnId: e.turnId }).catch(() => {})
      })()
    }
    return next(e)
  })

  // Observe only: a tool the main loop runs during the Order's turn means it may have changed something.
  // A subagent's tools are covered by the main loop's Agent call; a call the person denies still counts.
  on('tool.call', ($, e, next) => {
    if (e.agentId === undefined && current?.turnId) current.acted = true
    return next(e)
  })

  // An API error that ends the turn: its kind and text are not in turn.complete's answer.
  on('classic.StopFailure', ($, e, next) => {
    if (e.agent_id === undefined && current?.turnId) current.failure = { kind: e.error, details: e.error_details || e.last_assistant_message || undefined }
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined && current?.turnId === e.turnId) {
      const order = current
      current = undefined
      const error = e.reason === 'error' || e.reason === 'refusal' ? e.reason : undefined
      // Round 161: with an error, the text is what the session showed: the API error's own text, or a refusal's.
      const text = order.failure?.details ?? (e.reason === 'refusal' && !e.answer.trim() ? e.refusal.explanation ?? '' : e.answer)
      void post($, '/done', { orderId: order.orderId, text, aborted: e.isAborted, error, ...(error && order.failure ? { kind: order.failure.kind } : {}), started: order.acted === true })
    }
    return next(e)
  })
}
