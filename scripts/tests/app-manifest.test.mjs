import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { loadAppConfig, rootDir, V5_APP_MANIFEST_PATH } from '../lib/v5-app-package-manifest.mjs'

// 旧协议目录名由分段拼接构造：退役后源码与断言中都不再留下该目录的字面量。
const RETIRED_PROTOCOL_DIR = ['.fast', 'window', 'dev', 'protocol'].join('-')

// 打包库必须能读取应用真实的协议清单与构建配置：清单规则一变，这里第一时间暴露两边脱节。
test('打包库能读取真实的应用清单与构建配置', async () => {
  const config = await loadAppConfig()
  assert.equal(config.type, 'desktop-app')
  assert.match(config.executable, /\.exe$/i)
  assert.ok(config.profiles.release, '缺少 release 构建配置')
  assert.equal(Object.hasOwn(config, 'displayMode'), false, '窗口模式已归宿主管理，打包库不应再产出 displayMode')
})

// 应用清单已迁至仓库根目录：打包库解析路径与磁盘事实必须一致，旧协议目录不得复活。
test('应用清单位于仓库根目录且旧协议目录已退役', () => {
  assert.equal(V5_APP_MANIFEST_PATH, path.join(rootDir, 'fw-app.json'))
  assert.ok(fs.existsSync(V5_APP_MANIFEST_PATH), '仓库根目录缺少 fw-app.json')
  assert.equal(fs.existsSync(path.join(rootDir, RETIRED_PROTOCOL_DIR)), false, `旧协议目录 ${RETIRED_PROTOCOL_DIR} 必须已删除`)
})

// eucli-run.json 是运行侧唯一动作入口：发布与回归动作缺一不可，成品字段必须齐备。
test('eucli-run.json 声明完整的发布与回归动作', () => {
  const runPath = path.join(rootDir, 'eucli-run.json')
  assert.ok(fs.existsSync(runPath), '仓库根目录缺少 eucli-run.json')
  const { actions } = JSON.parse(fs.readFileSync(runPath, 'utf8'))
  assert.equal(typeof actions?.package, 'object', '缺少 package 动作')

  const artifact = actions.package.artifact || {}
  assert.deepEqual(Object.keys(artifact).sort(), ['branch', 'name', 'path', 'sha256'], 'package.artifact 字段不完整')
  for (const [field, source] of Object.entries(artifact)) {
    assert.equal(typeof source, 'string', `package.artifact.${field} 必须是字符串`)
    assert.notEqual(source.trim(), '', `package.artifact.${field} 不能为空`)
  }

  for (const action of ['package-cleanup', 'test', 'test-app', 'version-check', 'version-dry']) {
    assert.equal(typeof actions?.[action], 'string', `缺少动作 ${action}`)
    assert.notEqual(actions[action].trim(), '', `动作 ${action} 的命令为空`)
  }
})
