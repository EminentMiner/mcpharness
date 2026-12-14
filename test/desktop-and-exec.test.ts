/**
 * Regressions found by driving real apps and replaying real sessions, not by reading the code.
 * Each case fails on the behaviour that shipped before it.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { DesktopSidecar } from '../src/desktop/sidecar.ts'
import { HarnessError } from '../src/errors.ts'
import { shapeOf } from '../src/http/workspaces.ts'
import { JobManager } from '../src/jobs/jobs.ts'
import { KeepAwake } from '../src/keep-awake.ts'
import { classifyRisk } from '../src/policy/reckless.ts'
import { discoverSkills, searchSkills } from '../src/skills/skills.ts'
import { createCodeQueryTool } from '../src/tools/code_query.ts'
import { createExecTool } from '../src/tools/exec.ts'
import { createLookTool } from '../src/tools/look.ts'
import type { McphConfig, ToolContext, ToolResult } from '../src/types.ts'

const WIN = process.platform === 'win32'
let dir: string
let jobs: JobManager
const ctxAt = (cwd: string): ToolContext => ({
  callId: 'c',
  sessionId: 's',
  familyId: 'f',
  cwd,
  setCwd: () => {},
  signal: new AbortController().signal,
})
const resultsOf = (r: ToolResult) => (r.structuredContent as { results: unknown[] }).results
const textOf = (r: { content: readonly unknown[] }) => (r.content[0] as { text: string }).text

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcph-24-'))
  jobs = new JobManager({ dataDir: join(dir, 'data') })
})
after(async () => {
  await jobs.dispose()
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  } catch {} // Windows can hold a just-exited .exe for a moment
})

describe('24a: desktop', { skip: !WIN && 'Windows desk.exe' }, () => {
  let sidecar: DesktopSidecar
  before(() => {
    sidecar = new DesktopSidecar({ dataDir: join(dir, 'data') })
  })
  after(async () => sidecar.dispose())

  it('never drops a hotkey it does not understand', async () => {
    const vks = async (...keys: string[]) =>
      (await sidecar.input({ action: 'hotkey', keys, dryRun: true })).vks
    assert.equal((await vks('ctrl', ','))?.length, 2)
    assert.deepEqual(await vks('ctrl', 'insert'), [0x11, 0x2d])
    for (const keys of [['ctrl+s'], ['ctrl', 'nosuchkey']]) {
      await assert.rejects(vks(...keys), (e: unknown) => {
        return (
          e instanceof HarnessError && e.code === 'INVALID_ARGS' && /Unknown key/.test(e.message)
        )
      })
    }
  })

  it('maps coordinates to the captured window whether or not its controls were read', async (t) => {
    const win = (await sidecar.windows()).find(
      (w) => !w.protected && !w.minimized && w.bounds.width > 100 && w.bounds.height > 100,
    )
    if (!win) return t.skip('no capturable window')
    for (const includeUia of [true, false]) {
      const shot = await sidecar.capture({ action: 'window', hwnd: win.hwnd, includeUia })
      const at = await sidecar.input({
        action: 'click',
        shotId: shot.shotId,
        x: 500,
        y: 500,
        dryRun: true,
      })
      assert.ok(Math.abs((at.screenX ?? 0) - (shot.originX + shot.rawWidth / 2)) <= 1)
      assert.ok(Math.abs((at.screenY ?? 0) - (shot.originY + shot.rawHeight / 2)) <= 1)
    }
  })

  it('refuses coordinates from a shot it does not know instead of guessing', async () => {
    await assert.rejects(
      sidecar.input({ action: 'click', shotId: 's_gone', x: 1, y: 1, dryRun: true }),
      (e: unknown) => e instanceof HarnessError && e.code === 'REF_STALE',
    )
  })
})

it('24b: look says when controls were left out and shows values and state', async () => {
  const el = {
    ref: 'd1',
    role: 'Edit',
    name: 'City',
    x: 0,
    y: 0,
    width: 9,
    height: 9,
    patterns: [],
  }
  const fake = {
    capture: async () => ({
      ...{ shotId: 's_1', hwnd: '0x1', windowTitle: 'T', width: 1, height: 1, scale: 1 },
      ...{ rawWidth: 1, rawHeight: 1, originX: 0, originY: 0, monitor: 0, redactedCount: 0 },
      ...{ mimeType: 'image/jpeg', imageBase64: '', uiaTimedOut: true, elementsTotal: 91 },
      elements: [{ ...el, value: 'Doha', state: ['disabled'] }],
    }),
  } as unknown as DesktopSidecar
  const r = await createLookTool(fake).execute({ action: 'window', hwnd: '0x1' }, ctxAt(dir))
  const text = (r.content.find((b) => b.type === 'text') as { text: string }).text
  assert.match(text, /"City" = "Doha".*disabled/)
  assert.match(text, /\+90 more not listed/)
  assert.match(text, /controls may be missing/)
})

describe('24c: commands', () => {
  const run = (args: Record<string, unknown>) =>
    createExecTool(jobs, {
      roots: [dir],
      dataDir: join(dir, 'data'),
    } as unknown as McphConfig).execute(args, ctxAt(dir))

  it('a failing check is a result the client can read, not a tool error', async () => {
    const r = await run({ action: 'checks', commands: ['node -e "process.exit(3)"', 'node -v'] })
    assert.ok(!r.isError)
    assert.match(textOf(r), /^1 of 2 checks FAILED/)
    assert.equal(r.structuredContent?.allPassed, false)
  })

  it('names a process it had to stop, and stays quiet otherwise', { skip: !WIN }, async () => {
    const left = await run({
      action: 'run',
      command:
        "Start-Process node -ArgumentList '-e','setInterval(()=>{},1000)' -WindowStyle Hidden",
    })
    assert.match(textOf(left), /Warning: node was still running/)
    assert.doesNotMatch(textOf(await run({ action: 'run', command: 'node -v' })), /Warning/)
  })

  it('runs quoted, non-ASCII code passed through stdin, as the tool description advises', async () => {
    const r = await run({
      action: 'run',
      command: 'node -',
      stdin: `console.log("dq", 'sq', \`t\${1 + 1}\`, "é✓日本")`,
    })
    assert.match(textOf(r), /dq sq t2 é✓日本/)
  })

  it('code_query reads a job without touching the mutating tool', async () => {
    const q = createCodeQueryTool({ roots: [dir], dataDir: join(dir, 'data'), jobs })
    const started = await run({ action: 'run', command: 'node -e "console.log(41+1)"' })
    const jobId = (started.structuredContent as { job: { jobId: string } }).job.jobId
    const ops = [{ op: 'job' }, { op: 'job', job_id: jobId, offset: 0 }, { op: 'job', job_id: 'x' }]
    const r = await q.execute({ ops }, ctxAt(dir))
    const [list, one, missing] = resultsOf(r) as [
      { jobs: { jobId: string }[] },
      { text: string; job: { exitCode: number } },
      { code: string },
    ]
    assert.ok(list.jobs.some((j) => j.jobId === jobId))
    assert.match(one.text, /42/)
    assert.equal(one.job.exitCode, 0)
    assert.equal(missing.code, 'JOB_NOT_FOUND')
    const stranger = await q.execute(
      { ops: [{ op: 'job', job_id: jobId }] },
      { ...ctxAt(dir), sessionId: 'z', familyId: 'z' },
    )
    assert.equal((resultsOf(stranger) as { code: string }[])[0]?.code, 'JOB_NOT_FOUND')
  })
})

it('24d: git ops in a plain folder do not report the repo around it', async () => {
  const outer = join(dir, 'outer')
  const inner = join(outer, 'project')
  mkdirSync(inner, { recursive: true })
  writeFileSync(join(outer, 'unrelated.txt'), 'x')
  writeFileSync(join(inner, 'mine.txt'), 'x')
  execFileSync('git', ['init', '-q'], { cwd: outer })
  const q = createCodeQueryTool({ roots: [dir] })
  const status = async (cwd: string, extra = {}) =>
    (
      resultsOf(await q.execute({ ops: [{ op: 'git_status', ...extra }] }, ctxAt(cwd))) as {
        output: string
        note?: string
      }[]
    )[0]
  const fromInner = await status(inner)
  assert.doesNotMatch(fromInner?.output ?? '', /unrelated/)
  assert.match(fromInner?.note ?? '', /subfolder of the repo/)
  assert.match((await status(inner, { path: outer }))?.output ?? '', /unrelated/)
  const fromRoot = await status(outer)
  assert.match(fromRoot?.output ?? '', /unrelated/)
  assert.equal(fromRoot?.note, undefined)
})

it('24e: a patch is judged by the files it touches, not the words inside it', () => {
  const data = join(dir, 'data')
  const patch = (path: string, body: string) =>
    classifyRisk(
      'code_patch',
      { patch: `*** Begin Patch\n*** Add File: ${path}\n+${body}\n*** End Patch` },
      [],
      { dataDir: data, cwd: dir },
    ).action
  assert.equal(patch(join(dir, 'README.md'), `Data lives in ${data}`), 'allow')
  assert.equal(patch(join(data, 'x.txt'), 'hello'), 'deny')
  assert.equal(patch('data/x.txt', 'hello'), 'deny')
  if (WIN) assert.equal(patch('%LOCALAPPDATA%\\mcph\\x.txt', 'hello'), 'deny')
})

it("24f: a project's own matching skills are always offered", () => {
  const ws = join(dir, 'proj')
  const add = (name: string, description: string) => {
    mkdirSync(join(ws, '.agents', 'skills', name), { recursive: true })
    writeFileSync(
      join(ws, '.agents', 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\nbody`,
    )
  }
  add('zzqrender', 'Render a zzqclip')
  const general = { name: 'zzqclip-animate-product', description: 'zzqclip', sourcePath: 'g' }
  const found = searchSkills([general, ...discoverSkills(undefined, ws)], 'animate product zzqclip')
  const own = found.find((s) => s.name === 'zzqrender')
  assert.equal(own?.scope, 'workspace')
  assert.deepEqual(own?.matched, ['zzqclip'])
})

it('24g: the wake lock lasts while work runs, then lets the PC sleep', async () => {
  let working = true
  const k = new KeepAwake({
    jobwrapPath: () => jobs.getJobwrapPath(),
    isWorking: () => working,
    idleMs: 50,
    checkMs: 20,
  })
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  k.touch()
  await pause(300)
  assert.equal(k.held, true, 'held past the idle time because a command is still running')
  working = false
  await pause(150)
  assert.equal(k.held, false)
  k.touch()
  assert.equal(k.held, true, 'taken again on the next call')
  k.release()
})

it('24h: following a job works while several projects are active', () => {
  const job = { op: 'job', job_id: 'job_1' }
  assert.equal(shapeOf('code_query', { ops: [job] }).dependent, false)
  assert.equal(shapeOf('code_query', { ops: [{ op: 'git_status' }] }).dependent, true)
  assert.equal(shapeOf('code_query', { ops: [job, { op: 'read', path: 'a.ts' }] }).dependent, true)
})
