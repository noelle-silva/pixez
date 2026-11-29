// eucli-run 动作的临时分支隔离调度器：
// 编译、装配与测试全部在 eucli-cf 临时分支内执行，对主源码树与 C 盘零写入。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_BRANCH_PREFIX = '000-ephemeral/pkg-'
const WAIT_MAX_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function cfSpec(args) {
  if (process.platform === 'win32') {
    // Windows 的 eucli-cf 是 .cmd shim，直接 spawn 会报 ENOENT，统一交给命令解释器。
    const line = ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', line] }
  }
  return { command: 'eucli-cf', args }
}

// 统一执行 eucli-cf：默认捕获 stdout / stderr 供解析，也可改为继承实时透传。
function runCf(args, cwd, stdio = ['ignore', 'pipe', 'pipe']) {
  return new Promise((resolve, reject) => {
    const spec = cfSpec(args)
    const child = spawn(spec.command, spec.args, { cwd, stdio, shell: false })
    let stdout = ''
    let stderr = ''
    if (child.stdout) child.stdout.on('data', chunk => { stdout += chunk })
    if (child.stderr) child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code: code ?? 0, stdout, stderr }))
  })
}

function parseJson(text) {
  try {
    return JSON.parse(String(text || '').trim())
  } catch {
    return null
  }
}

async function cfJson(args, cwd) {
  const { code, stdout, stderr } = await runCf(args, cwd)
  const text = String(stdout || '').trim()
  if (code !== 0) {
    const reason = String(parseJson(text)?.reason || '').trim() || String(stderr || '').trim() || text
    throw new Error(`eucli-cf ${args.join(' ')} 失败（退出码 ${code}）: ${reason || '(无输出)'}`)
  }
  const parsed = parseJson(text)
  if (!parsed) throw new Error(`eucli-cf ${args.join(' ')} 输出不是合法 JSON: ${text.slice(0, 500) || '(空)'}`)
  return parsed
}

async function waitJob(jobId, cwd) {
  for (let round = 0; round < WAIT_MAX_ROUNDS; round += 1) {
    const { code, stdout, stderr } = await runCf(['wait', jobId, '--timeout', '300'], cwd)
    const job = parseJson(stdout)
    if (!job) {
      const detail = String(stderr || '').trim() || String(stdout || '').trim()
      throw new Error(`eucli-cf wait ${jobId} 输出不是合法 JSON（退出码 ${code}）: ${detail.slice(0, 500) || '(空)'}`)
    }
    if (job.state === 'running') continue
    if (job.state !== 'succeeded') {
      const state = String(job.state || 'unknown')
      const reason = String(job.reason || '').trim()
      throw new Error(`作业 ${jobId} 未成功（state=${state}）: ${reason || '(无原因)'}`)
    }
    return job
  }
  throw new Error(`作业 ${jobId} 超过 ${WAIT_MAX_ROUNDS} 轮等待仍未结束`)
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

function ephemeralBranchName(kind) {
  return `000-ephemeral/${kind}-${Date.now().toString(36)}-${process.pid}`
}

// 请求开临时分支，返回作业号；调用方据此标记分支是否已登记（失败时必须回收）。
function requestBranch(branch) {
  return cfJson(['branch', 'new', branch], repoRoot)
}

// 等开分支作业结束并校验依赖与工作树，返回工作树路径。
async function resolveBranchWorktree(branch, jobId) {
  const result = await waitJob(jobId, repoRoot)
  if (String(result?.result?.depsStatus || '') === 'failed') {
    throw new Error(`临时分支 ${branch} 依赖准备失败`)
  }
  const worktree = String(result?.result?.worktree || '').trim()
  if (!worktree) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  return worktree
}

function execInBranch(branch, cwd, command, stdio) {
  return runCf(['exec', '--branch', branch, '--', ...command], cwd, stdio)
}

async function cmdPackage() {
  const branch = ephemeralBranchName('pkg')
  let registered = false
  let parsed
  try {
    const job = await requestBranch(branch)
    registered = true
    const worktree = await resolveBranchWorktree(branch, job.id)
    // 构建日志实时进 stderr；stdout 缓冲适配器回执，供解析原始 ZIP 信息。
    const { code, stdout } = await execInBranch(
      branch,
      worktree,
      ['node', '.dev-tools/cf-adapter/index.mjs', 'package'],
      ['ignore', 'pipe', 'inherit'],
    )
    if (code !== 0) throw new Error(`临时分支内打包失败（退出码 ${code}）`)
    parsed = parseJson(stdout)
    if (!parsed) throw new Error(`临时分支内打包输出不是合法 JSON: ${String(stdout || '').trim().slice(0, 500) || '(空)'}`)
    if (!String(parsed.zipPath || '').trim()) throw new Error('临时分支内打包结果缺少 zipPath')
  } catch (err) {
    // 打包失败绝不留下临时分支；回收异常只提示，不掩盖原始错误。
    if (registered) {
      try {
        await retireBranch(branch, repoRoot)
      } catch (retireErr) {
        process.stderr.write(`[cf-ephemeral] 失败回收临时分支 ${branch} 未成功: ${retireErr?.message || retireErr}\n`)
      }
    }
    throw err
  }

  process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []

  if (targetBranch) {
    if (!targetBranch.startsWith(PACKAGE_BRANCH_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    const branches = Array.isArray(status?.branches) ? status.branches : []
    for (const item of branches) {
      const name = String(item?.name || '').trim()
      if (!name.startsWith(PACKAGE_BRANCH_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }

  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

// 一次性临时分支执行器：分支请求发出后，无论命令成败都在 finally 中退役。
// 退役失败不能掩盖命令本身的错误，只在 stderr 提示；无命令错误时退役失败照常上抛。
async function runOnTempBranch(kind, run) {
  const branch = ephemeralBranchName(kind)
  let registered = false
  let bodyError = null
  try {
    const job = await requestBranch(branch)
    registered = true
    const worktree = await resolveBranchWorktree(branch, job.id)
    return await run(branch, worktree)
  } catch (err) {
    bodyError = err
    throw err
  } finally {
    if (registered) {
      try {
        await retireBranch(branch, repoRoot)
      } catch (retireErr) {
        if (!bodyError) throw retireErr
        process.stderr.write(`[cf-ephemeral] 退役临时分支 ${branch} 未成功: ${retireErr?.message || retireErr}\n`)
      }
    }
  }
}

async function cmdTest() {
  process.exitCode = await runOnTempBranch('test', async (branch, worktree) => {
    const testFiles = fs
      .readdirSync(path.join(worktree, 'scripts', 'tests'))
      .filter(name => name.endsWith('.test.mjs'))
      .sort()
      .map(name => path.posix.join('scripts', 'tests', name))
    if (testFiles.length === 0) throw new Error('scripts/tests 下没有可执行的 .test.mjs')
    const { code } = await execInBranch(
      branch,
      worktree,
      ['node', '--test', ...testFiles],
      ['ignore', 'inherit', 'inherit'],
    )
    return code
  })
}

async function cmdTestApp() {
  process.exitCode = await runOnTempBranch('test', async (branch, worktree) => {
    const { code } = await execInBranch(
      branch,
      worktree,
      ['node', '.dev-tools/cf-adapter/index.mjs', 'test-app'],
      ['ignore', 'inherit', 'inherit'],
    )
    return code
  })
}

async function main() {
  const sub = String(process.argv[2] || '').trim()
  switch (sub) {
    case 'package':
      await cmdPackage()
      break
    case 'package-cleanup':
      await cmdPackageCleanup()
      break
    case 'test':
      await cmdTest()
      break
    case 'test-app':
      await cmdTestApp()
      break
    default:
      process.stderr.write(`未知 run-ephemeral 子命令: ${sub || '(空)'}\n`)
      process.exitCode = 1
  }
}

main().catch(err => {
  process.stderr.write(`[cf-ephemeral] ${err?.message || err}\n`)
  process.exitCode = 1
})
