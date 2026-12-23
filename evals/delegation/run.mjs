#!/usr/bin/env node
// 委派行为基准：对每个用例在仓库副本里跑 pi，统计主 agent 的工具调用、委派和耗时。
// 用法见 README.md。
import { spawn, execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')

function parseArgs(argv) {
  const opts = { reps: 3, concurrency: 4, timeout: 240, cases: null, model: null, withClaudeMd: false, out: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--reps') opts.reps = Number(next())
    else if (a === '--concurrency') opts.concurrency = Number(next())
    else if (a === '--timeout') opts.timeout = Number(next())
    else if (a === '--cases') opts.cases = next().split(',')
    else if (a === '--model') opts.model = next()
    else if (a === '--with-claude-md') opts.withClaudeMd = true
    else if (a === '--out') opts.out = next()
    else throw new Error(`unknown argument: ${a}`)
  }
  return opts
}

function loadCases(filter) {
  const dir = path.join(HERE, 'cases')
  const cases = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
  return filter ? cases.filter((c) => filter.includes(c.id)) : cases
}

// 仓库副本：已跟踪和未忽略的文件，去掉 evals/（避免模型读到用例和答案）和 .git。
function makeBaseCopy(root, withClaudeMd) {
  const base = path.join(root, 'base')
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: REPO, encoding: 'utf8' })
    .split('\0').filter(Boolean)
    .filter((f) => !f.startsWith('evals/'))
    .filter((f) => withClaudeMd || !/(^|\/)(CLAUDE|AGENTS)\.md$/.test(f))
    .filter((f) => fs.existsSync(path.join(REPO, f)))
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(base, f)), { recursive: true })
    fs.copyFileSync(path.join(REPO, f), path.join(base, f))
  }
  return base
}

function prepareRun(root, base, kase, rep) {
  const dir = path.join(root, `${kase.id}-${rep}`)
  fs.cpSync(base, dir, { recursive: true })
  if (kase.fixture) fs.cpSync(path.join(HERE, kase.fixture.src), path.join(dir, kase.fixture.mount), { recursive: true })
  return dir
}

function runPi(dir, prompt, opts) {
  const args = ['--mode', 'json', '-p', '--no-session', ...(opts.model ? ['--model', opts.model] : []), prompt]
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn('pi', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const events = []
    let buf = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        try {
          const ev = JSON.parse(line)
          if (ev.type === 'message_update' || ev.type === 'tool_execution_update') continue
          events.push({ t: Date.now() - started, ev })
        } catch { /* 非 JSON 行忽略 */ }
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 3000)
    }, opts.timeout * 1000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, timedOut, wallMs: Date.now() - started, events, stderr })
    })
  })
}

// 在副本目录里还活着的进程（subagent 子进程等），统计后结束掉。
function reapLeftovers(dir) {
  const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
  const pids = out.split('\n').map((l) => l.trim()).filter((l) => l.includes(dir)).map((l) => Number(l.split(/\s+/)[0]))
  for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map(Number)) {
    try { if (fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(dir) && !pids.includes(pid)) pids.push(pid) } catch {}
  }
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} }
  return pids.length
}

function textOf(content) {
  if (typeof content === 'string') return content
  return (content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
}

// 一次 subagent 调用启动了几个任务（status/cancel 等查询调用不算）。
function launches(call) {
  const a = call.arguments ?? {}
  if (Array.isArray(a.tasks)) return a.tasks.length
  if (a.agent && a.task) return 1
  if (a.resume && a.task) return 1
  return 0
}

function analyze(run) {
  const toolCounts = {}
  let selfCalls = 0
  let selfBeforeDelegate = null
  let launched = 0
  let parallel = false
  let firstLaunchMs = null
  let firstIdleMs = null
  let parentCost = 0
  let finalText = ''
  const subagentNotices = []
  for (const { t, ev } of run.events) {
    if (ev.type !== 'message_end') continue
    const m = ev.message
    if (m.role === 'custom' && m.customType === 'subagent-notification') {
      const text = textOf(m.content)
      const cost = [...text.matchAll(/Usage this turn:[^\n]*?\$(\d+(?:\.\d+)?)/g)].reduce((s, x) => s + Number(x[1]), 0)
      subagentNotices.push({ t, cost, failed: /crashed|failed|error/i.test(text.split('\n').slice(0, 4).join(' ')) })
      continue
    }
    if (m.role !== 'assistant') continue
    parentCost += m.usage?.cost?.total ?? 0
    const calls = (m.content ?? []).filter((b) => b.type === 'toolCall')
    let launchedHere = 0
    for (const c of calls) {
      toolCounts[c.name] = (toolCounts[c.name] ?? 0) + 1
      if (c.name === 'subagent') launchedHere += launches(c)
    }
    if (launchedHere > 0 && firstLaunchMs === null) {
      firstLaunchMs = t
      selfBeforeDelegate = selfCalls
    }
    if (launchedHere >= 2) parallel = true
    launched += launchedHere
    selfCalls += calls.filter((c) => !['subagent', 'subagent_message'].includes(c.name)).length
    if (calls.length === 0 && firstIdleMs === null) firstIdleMs = t
    const text = textOf(m.content)
    if (text.trim()) finalText = text
  }
  return {
    toolCounts,
    selfCalls,
    selfBeforeDelegate,
    launched,
    parallel,
    firstLaunchMs,
    firstIdleMs,
    parentCost,
    subagentCost: subagentNotices.reduce((s, n) => s + n.cost, 0),
    subagentNotices: subagentNotices.length,
    subagentFailures: subagentNotices.filter((n) => n.failed).length,
    finalText,
  }
}

// 存档用：只留 message_end，去掉系统提示词和思考内容，工具输出截到 1 KB。
function slimEvents(events) {
  const cut = (s) => (s.length > 1024 ? `${s.slice(0, 1024)}…[${s.length} chars]` : s)
  return events.filter(({ ev }) => ev.type === 'message_end' && ev.message.role !== 'system').map(({ t, ev }) => {
    const m = ev.message
    const content = typeof m.content === 'string' ? cut(m.content)
      : (m.content ?? []).filter((b) => b.type !== 'thinking').map((b) => (b.type === 'text' && m.role !== 'assistant' ? { ...b, text: cut(b.text) } : b))
    return { t, role: m.role, ...(m.customType ? { customType: m.customType } : {}), ...(m.toolName ? { toolName: m.toolName } : {}), content, ...(m.usage ? { usage: m.usage } : {}) }
  })
}

function checkAnswer(kase, text, dir) {
  const c = kase.checks ?? {}
  const failed = []
  for (const re of c.all ?? []) if (!new RegExp(re).test(text)) failed.push(`all:${re}`)
  if (c.any && !c.any.some((re) => new RegExp(re).test(text))) failed.push(`any:${c.any.join('|')}`)
  if (c.commandCoverage) {
    for (const d of c.commandCoverage.dirs) {
      const names = fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith('.js')).map((f) => f.replace(/\.js$/, ''))
      const hit = names.filter((n) => new RegExp(`(^|[^\\w-])${n.replace(/[-]/g, '\\-')}([^\\w-]|$)`).test(text))
      if (hit.length / names.length < c.commandCoverage.min) failed.push(`commands:${d} ${hit.length}/${names.length}`)
    }
  }
  return { pass: failed.length === 0, failed }
}

function behaviorOk(expect, m) {
  if (expect === 'self') return m.launched === 0
  if (expect === 'delegate') return m.launched >= 1
  if (expect === 'parallel') return m.parallel
  return false
}

async function pool(items, n, fn) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  }))
  return results
}

const s = (ms) => (ms === null ? '-' : (ms / 1000).toFixed(0) + 's')

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const cases = loadCases(opts.cases)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outDir = opts.out ?? path.join(HERE, 'results', stamp)
  fs.mkdirSync(path.join(outDir, 'runs'), { recursive: true })
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-'))
  const base = makeBaseCopy(work, opts.withClaudeMd)
  const piVersion = execFileSync('pi', ['--version'], { encoding: 'utf8' }).trim()
  const jobs = cases.flatMap((kase) => Array.from({ length: opts.reps }, (_, i) => ({ kase, rep: i + 1 })))
  console.error(`pi ${piVersion}, ${jobs.length} runs, concurrency ${opts.concurrency}, work dir ${work}`)

  const runs = await pool(jobs, opts.concurrency, async ({ kase, rep }) => {
    const dir = prepareRun(work, base, kase, rep)
    const run = await runPi(dir, kase.prompt, opts)
    const leftovers = reapLeftovers(dir)
    const m = analyze(run)
    const answer = checkAnswer(kase, m.finalText, dir)
    const result = {
      case: kase.id, rep, expect: kase.expect,
      behaviorOk: behaviorOk(kase.expect, m), answerPass: answer.pass, answerFailed: answer.failed,
      exitCode: run.code, timedOut: run.timedOut, wallMs: run.wallMs, leftovers,
      ...m,
      stderrTail: run.stderr.slice(-2000),
    }
    fs.writeFileSync(path.join(outDir, 'runs', `${kase.id}-${rep}.json`), JSON.stringify(result, null, 2))
    fs.writeFileSync(path.join(outDir, 'runs', `${kase.id}-${rep}.events.jsonl`), slimEvents(run.events).map((e) => JSON.stringify(e)).join('\n') + '\n')
    console.error(`done ${kase.id}#${rep}: launched=${m.launched} idle=${s(m.firstIdleMs)} wall=${s(run.wallMs)} answer=${answer.pass}${run.timedOut ? ' TIMEOUT' : ''}`)
    return result
  })

  const rows = runs.map((r) => `| ${r.case} | ${r.rep} | ${r.expect} | ${r.launched}${r.parallel ? '（并行）' : ''} | ${r.selfBeforeDelegate ?? '-'} | ${r.selfCalls} | ${s(r.firstIdleMs)} | ${s(r.wallMs)}${r.timedOut ? ' 超时' : ''} | ${r.behaviorOk ? '✓' : '✗'} | ${r.answerPass ? '✓' : '✗'} | $${(r.parentCost + r.subagentCost).toFixed(3)} |`)
  const table = [
    '| 用例 | # | 期望 | 派出任务数 | 派出前自查 | 主 agent 自查总数 | 首次空闲 | 总耗时 | 行为符合 | 答案通过 | 费用 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n')
  const meta = { stamp, piVersion, model: opts.model ?? 'pi 默认模型', reps: opts.reps, timeout: opts.timeout, withClaudeMd: opts.withClaudeMd }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ meta, runs: runs.map(({ finalText, stderrTail, ...r }) => r) }, null, 2))
  fs.writeFileSync(path.join(outDir, 'summary.md'), `# 基准结果 ${stamp}\n\n${Object.entries(meta).map(([k, v]) => `- ${k}: ${v}`).join('\n')}\n\n${table}\n`)
  console.log(table)
  console.error(`results: ${outDir}`)
  fs.rmSync(work, { recursive: true, force: true })
}

main().catch((err) => { console.error(err); process.exit(1) })
