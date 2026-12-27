// Exercise the files consumers actually get, outside the checkout.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

using sandbox = mkdtempDisposableSync(join(tmpdir(), 'work context-'))
const cwd = sandbox.path
const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (/^(DIVA_|DSH_|NODE_PATH$|NODE_OPTIONS$)/i.test(key)) delete env[key]
}
const npm = (dir, ...args) => execFileSync(process.execPath, [
  process.env.npm_execpath, ...args, '--ignore-scripts', '--no-fund', '--no-audit',
], { cwd: dir, encoding: 'utf8', env })
const run = (...args) => execFileSync(process.execPath, args, { cwd, env, stdio: 'inherit' })
const [archive] = Object.values(JSON.parse(npm(process.cwd(), 'pack', '--offline', '--json', '--pack-destination', cwd)))
const files = archive.files.map(item => item.path)
assert.deepEqual(files.sort(), [
  'LICENSE', 'NOTICE.md', 'README.md', 'example.mjs', 'package.json',
  'src/pressure.mjs', 'src/autonomous.mjs', 'src/agent-compact.mjs', 'src/native.mjs', 'src/native-frames.mjs', 'src/disk.mjs', 'src/index.mjs', 'src/scope.mjs', 'src/subject-window.mjs', 'src/window-common.mjs',
  'src/window.mjs', 'src/work-context.mjs', 'src/work-evidence.mjs', 'src/work-view.mjs',
].sort())
console.log(archive.filename, files.length, 'files', archive.integrity)
const withHost = process.argv.includes('--dsh')
if (withHost) {
  for (const file of ['package.json', 'package-lock.json', 'run.mjs'])
    copyFileSync(join('integration', file), join(cwd, file))
  npm(cwd, 'ci', '--prefer-offline')
} else {
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}')
}
npm(cwd, 'install', '--offline', '--no-save', './' + archive.filename)
const installed = join(cwd, 'node_modules', archive.name)
copyFileSync(join(installed, 'example.mjs'), join(cwd, 'consumer.mjs'))
run('consumer.mjs')
run('--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  import { openNativeHistory } from 'dsh-work-context/native'
  assert.equal(typeof openNativeHistory, 'function')
  import { openHistory } from 'dsh-work-context/disk'
  assert.equal(typeof openHistory, 'function')
  import {controller} from 'dsh-work-context/autonomous'
  import agentCompact from 'dsh-work-context/agent-compact'
  assert.equal(typeof controller,'function')
  assert.equal(typeof agentCompact.apply,'function')
  import plugin from 'dsh-work-context/dsh'
  import { installSubjectWindow } from 'dsh-work-context/subject-window'
  assert.equal(typeof installSubjectWindow, 'function')
  assert.throws(() => plugin.apply({}), /SUBJECT_REQUIRED/)
`)
if (withHost) run('run.mjs')
