import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readBuildMetadata, versionJsonPlugin } from './build-metadata.mjs'

function fixture(t, version = '2026.0.0 (build 30)') {
  const root = mkdtempSync(join(tmpdir(), 'frontend-build-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }))
  return (env, resolveGitSha = () => 'abcdef1') => readBuildMetadata(root, {
    env, now: new Date('2026-12-04T09:15:00Z'), resolveGitSha,
  })
}

test('TeamCity number, source revision and WIB display work without .git', (t) => {
  const value = fixture(t)({ BUILD_NUMBER: '412', BUILD_VCS_NUMBER: 'D29026492F7E5B29' },
    () => assert.fail('CI revision must take precedence over Git'))
  assert.deepEqual(value, {
    version: '2026.0.0', buildNumber: '412', gitSha: 'd290264',
    builtAt: '2026-12-04T09:15:00.000Z',
    label: 'v2026.0.0 - build 412 - d290264 - 04/12 16:15 WIB',
  })
})

test('AWS CI build number and checked-out SHA fallback', (t) => {
  const read = fixture(t, '0.0.0')
  assert.equal(read({ GITHUB_RUN_NUMBER: '29', GITHUB_SHA: '29b44ba3471dc09b' }).gitSha, '29b44ba')
  const metadata = read({ CODEBUILD_BUILD_NUMBER: '91' })
  assert.equal(metadata.label, 'v0.0.0 - build 91 - abcdef1 - 04/12 16:15 WIB')
})

test('local uses dev and version.json emits identical metadata', (t) => {
  const read = fixture(t)
  const value = read({ BUILD_NUMBER: '', APP_GIT_SHA: 'not-a-commit' }, () => '')
  assert.equal(value.label, 'dev')
  assert.equal(value.buildNumber, null)
  assert.equal(value.gitSha, null)
  let output
  const plugin = versionJsonPlugin(value)
  assert.equal(plugin.apply, 'build')
  plugin.generateBundle.call({ emitFile(asset) { output = asset } })
  assert.equal(output.fileName, 'version.json')
  assert.deepEqual(JSON.parse(output.source), value)
})

test('explicit CI inputs take precedence without publishing other environment variables', (t) => {
  const value = fixture(t)({ APP_BUILD_NUMBER: 'release.42', BUILD_NUMBER: '19',
    APP_GIT_SHA: '12345678', GITHUB_SHA: 'ffffffff', UNRELATED: 'do not expose' })
  assert.equal(value.buildNumber, 'release.42')
  assert.equal(value.gitSha, '1234567')
  assert.equal(JSON.stringify(value).includes('do not expose'), false)
})
