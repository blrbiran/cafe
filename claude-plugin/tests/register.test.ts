import { expect, test } from 'claude-code/testing'

// The session-host child is faked: its stdout is fed line by line from `feed`, and the control-socket
// POSTs are captured from `http.fetch`. Nothing here starts a process or reaches the network.

type Post = { path: string; body: Record<string, unknown> }

function fakeHost(on: any, opts: { refuse?: string[] } = {}) {
  const lines: string[] = []
  let wake: (() => void) | undefined
  let closed = false
  const posts: Post[] = []
  const submits: string[] = []
  const aborts: string[] = []
  const spawned: string[][] = []
  const registered: string[] = []

  on('fs.read', () => ({ value: JSON.stringify({ argv: ['node', '/opt/cafe/bin/cafe.js'] }) }))
  on('command.register', (_: unknown, e: { name: string }) => {
    registered.push(e.name)
    if (opts.refuse?.includes(e.name)) throw new Error(`"/${e.name}" refused: it is the user's /${e.name}`)
    return { value: { command: e.name } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('process.spawn', async function* (_: unknown, e: { argv: string[] }) {
    spawned.push([...e.argv])
    while (!closed) {
      while (lines.length) yield { stream: 'stdout', text: lines.shift()! + '\n' }
      if (closed) break
      await new Promise<void>(r => (wake = r))
    }
    return { code: 0, signal: null }
  })
  const statuses: string[] = []
  on('ui.status', (_: unknown, e: any) => {
    statuses.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('http.fetch', (_: unknown, e: { url: string; init: { body: string; socketPath?: string } }) => {
    expect(e.init.socketPath).toBe('/tmp/s.sock')
    posts.push({ path: new URL(e.url).pathname, body: JSON.parse(e.init.body) })
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ ok: true }) } }
  })
  on('prompt.submit', (_: unknown, e: { text: string }) => {
    submits.push(e.text)
    return { text: e.text }
  })
  on('turn.abort', (_: unknown, e: { turnId: string }) => {
    aborts.push(e.turnId)
    return { value: undefined }
  })
  on('turn.start', (_: unknown, e: unknown) => e)
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }))
  on('tool.call', () => ({ result: 'ok' }))
  on('classic.StopFailure', () => ({}))

  const feed = async (msg: Record<string, unknown>) => {
    lines.push(JSON.stringify(msg))
    wake?.()
    await new Promise(r => setTimeout(r, 20))
  }
  const close = () => {
    closed = true
    wake?.()
  }
  return { feed, close, posts, submits, aborts, spawned, registered, statuses }
}

const settle = () => new Promise(r => setTimeout(r, 20))
const turnEnd = (turnId: string, answer: string, isAborted = false) =>
  ({ turnId, answer, isAborted, reason: isAborted ? 'aborted' : 'answer', durationMs: 5 }) as const

test('an Order becomes a turn of its own; the turn\'s final text goes back as the answer', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/work/falcon', surface: 'terminal', isInteractive: true } as any)
  await settle()
  expect(host.spawned[0]).toEqual(['node', '/opt/cafe/bin/cafe.js', 'session-host', '--agent', 'claude', '--dir', '/work/falcon'])

  await host.feed({ type: 'ready', address: 'falcon#1@mac', socket: '/tmp/s.sock' })
  await host.feed({ type: 'order', orderId: 'O1', marker: '[cafe order O1]', text: '[cafe order O1]\nWhat port?' })
  expect(host.submits).toEqual(['[cafe order O1]\nWhat port?'])

  // A turn the person starts is not the Order's.
  await $.turn.start({ text: 'my own question', turnId: 'human' } as any)
  await $.turn.complete(turnEnd('human', 'not for cafe') as any)
  expect(host.posts).toEqual([])

  await $.turn.start({ text: '[cafe order O1]\nWhat port?', turnId: 't1' } as any)
  await settle()
  await $.turn.complete(turnEnd('t1', '9123') as any)
  await settle()
  expect(host.posts).toEqual([
    { path: '/started', body: { orderId: 'O1' } },
    { path: '/done', body: { orderId: 'O1', text: '9123', aborted: false, started: false } },
  ])
  host.close()
})

// Round 161 (spec 2026-12-19 member failure truth §2.1–2.2): `started: false` is the one strong claim — no
// tool ran in the Order's turn, so sending again is safe; the session's own words ride along with an error.
const order = async (host: ReturnType<typeof fakeHost>, $: any, id: string, turnId: string) => {
  await host.feed({ type: 'order', orderId: id, marker: `[cafe order ${id}]`, text: `[cafe order ${id}]\nq` })
  await $.turn.start({ text: `[cafe order ${id}]\nq`, turnId } as any)
  await settle()
}
const MODEL_ERROR = "There's an issue with the selected model (group/smart[1m]). Run /model to pick a different model."

test('an error turn that ran no tool says nothing was done and passes on what the session showed', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  await order(host, $, 'E1', 'tE1')
  await $.turn.complete({ turnId: 'tE1', answer: MODEL_ERROR, isAborted: false, reason: 'error', durationMs: 5 } as any)
  await settle()
  expect(host.posts.at(-1)).toEqual({ path: '/done', body: { orderId: 'E1', text: MODEL_ERROR, aborted: false, error: 'error', started: false } })
  host.close()
})

test('an API error that ended the turn passes on its kind and text', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  await order(host, $, 'K1', 'tK1')
  await $.classic.StopFailure({ error: 'model_not_found', error_details: MODEL_ERROR } as any)
  await $.turn.complete({ turnId: 'tK1', answer: '', isAborted: false, reason: 'error', durationMs: 5 } as any)
  await settle()
  expect(host.posts.at(-1)).toEqual({ path: '/done', body: { orderId: 'K1', text: MODEL_ERROR, aborted: false, error: 'error', kind: 'model_not_found', started: false } })
  host.close()
})

test('a main-loop tool call in the Order\'s turn counts as acted; a subagent\'s alone does not', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })

  // A tool call outside any Order's turn (the person's own work) marks nothing.
  await $.tool.call({ tool: 'Bash', input: { command: 'ls' } } as any)
  await order(host, $, 'A1', 'tA1')
  await $.tool.call({ tool: 'Bash', input: { command: 'ls' } } as any)
  await $.turn.complete({ turnId: 'tA1', answer: 'partial', isAborted: false, reason: 'error', durationMs: 5 } as any)
  await settle()
  expect(host.posts.at(-1)?.body).toMatchObject({ orderId: 'A1', error: 'error', started: true })

  await order(host, $, 'S1', 'tS1')
  await $.tool.call({ tool: 'Read', input: { file_path: '/x' }, agentId: 'sub-1' } as any)
  await $.turn.complete({ turnId: 'tS1', answer: '', isAborted: true, reason: 'aborted', durationMs: 5 } as any)
  await settle()
  expect(host.posts.at(-1)?.body).toMatchObject({ orderId: 'S1', aborted: true, started: false })
  host.close()
})

test('a refusal with no visible text passes on the API\'s explanation', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  await order(host, $, 'R1', 'tR1')
  await $.turn.complete({ turnId: 'tR1', answer: '', isAborted: false, reason: 'refusal', refusal: { category: 'cyber', explanation: 'declined by policy' }, durationMs: 5 } as any)
  await settle()
  expect(host.posts.at(-1)?.body).toEqual({ orderId: 'R1', text: 'declined by policy', aborted: false, error: 'refusal', started: false })
  host.close()
})

test('a cancel aborts the running turn, or the Order\'s turn as soon as it starts', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })

  await host.feed({ type: 'order', orderId: 'A', marker: '[cafe order A]', text: '[cafe order A]\nlong job' })
  await $.turn.start({ text: '[cafe order A]\nlong job', turnId: 'tA' } as any)
  await settle()
  await host.feed({ type: 'cancel', orderId: 'A' })
  expect(host.aborts).toEqual(['tA'])
  await $.turn.complete(turnEnd('tA', 'partial', true) as any)
  await settle()

  // Cancelled before its turn started: aborted on start.
  await host.feed({ type: 'order', orderId: 'B', marker: '[cafe order B]', text: '[cafe order B]\nnext' })
  await host.feed({ type: 'cancel', orderId: 'B' })
  await $.turn.start({ text: '[cafe order B]\nnext', turnId: 'tB' } as any)
  await settle()
  expect(host.aborts).toEqual(['tA', 'tB'])
  host.close()
})

test('an observer digest is available on demand without starting a turn', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  await host.feed({ type: 'digest', text: 'Three completed tasks' })
  expect(host.submits).toEqual([])
  const out = await $.command.run({ command: 'cafe-barista', args: 'digest' } as any)
  expect(JSON.stringify(out)).toContain('Three completed tasks')
  host.close()
})

test('a non-interactive run (claude -p, SDK) never joins the network', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false } as any)
  await settle()
  expect(host.spawned).toEqual([])
})

test('the plugin registers /cafe-barista and never claims the Customer /cafe', async ($, on) => {
  const host = fakeHost(on, { refuse: ['cafe'] })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  // `/cafe` is the Customer entry installed by `cafe commands install`; the plugin's
  // pause/resume is `/cafe-barista` in every session, even when no one owns `/cafe`.
  expect(host.registered).toEqual(['cafe-barista'])
  expect(host.spawned).toHaveLength(1)

  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  const out = await $.command.run({ command: 'cafe-barista', args: '' } as any)
  expect(JSON.stringify(out)).toContain('w#1@mac')
  host.close()
})

test('/cafe-barista off and on pause and resume taking questions', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  const off = await $.command.run({ command: 'cafe-barista', args: 'off' } as any)
  expect(JSON.stringify(off)).toContain('stopped taking questions')
  const on2 = await $.command.run({ command: 'cafe-barista', args: 'on' } as any)
  expect(JSON.stringify(on2)).toContain('taking questions again')
  expect(host.posts.map(p => [p.path, p.body.paused])).toEqual([
    ['/pause', true],
    ['/pause', false],
  ])
  host.close()
})

test('a session that cannot answer says why, and a broken .cafe reaches the status line', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'none', reason: 'invalid .cafe at /w/.cafe: agentt: unknown field', problem: true })
  expect(host.statuses.at(-1)).toContain('.cafe cannot be used')
  const out = await $.command.run({ command: 'cafe-barista', args: '' } as any)
  expect(JSON.stringify(out)).toContain('agentt: unknown field')
  // Once the file is repaired and the session answers, the old reason is gone.
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  const again = await $.command.run({ command: 'cafe-barista', args: '' } as any)
  expect(JSON.stringify(again)).not.toContain('agentt')
  host.close()
})

test('a host that loaded a new cafe reports again: the session is unpaused, or no longer connected', async ($, on) => {
  const host = fakeHost(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true } as any)
  await settle()
  await host.feed({ type: 'ready', address: 'w#1@mac', socket: '/tmp/s.sock' })
  await $.command.run({ command: 'cafe-barista', args: 'off' } as any)
  await host.feed({ type: 'ready', address: 'w#2@mac', socket: '/tmp/t.sock' })
  expect(host.statuses.at(-1)).toContain('w#2@mac')
  await host.feed({ type: 'none', reason: 'the new cafe refuses this file' })
  const out = await $.command.run({ command: 'cafe-barista', args: '' } as any)
  expect(JSON.stringify(out)).toContain('refuses this file')
  host.close()
})
