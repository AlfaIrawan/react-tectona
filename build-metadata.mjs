import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const wib = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function checkoutSha(root) {
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return ''
  }
}

function shortSha(value) {
  const s = value?.trim()
  return s && /^[a-f0-9]{7,64}$/i.test(s) ? s.toLowerCase().slice(0, 7) : null
}

function buildNumber(value) {
  const s = value?.trim()
  return s && /^[a-z0-9][a-z0-9._-]{0,47}$/i.test(s) ? s : null
}

export function readBuildMetadata(root, options = {}) {
  const { env = process.env, now = new Date(), resolveGitSha = checkoutSha } = options
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  // Some repos still include the old display-only suffix in package.json.
  const version = pkg.version.trim().replace(/\s+\(build\s+\d+\)$/i, '')
  const number = [env.APP_BUILD_NUMBER, env.BUILD_NUMBER, env.GITHUB_RUN_NUMBER, env.CODEBUILD_BUILD_NUMBER]
    .map(buildNumber).find(Boolean) ?? null
  const gitSha = [env.APP_GIT_SHA, env.BUILD_VCS_NUMBER, env.GITHUB_SHA, env.CODEBUILD_RESOLVED_SOURCE_VERSION]
    .map(shortSha).find(Boolean) ?? shortSha(resolveGitSha(root))
  const builtAt = now.toISOString()
  const parts = Object.fromEntries(wib.formatToParts(now).map(({ type, value }) => [type, value]))
  const label = number
    ? [`v${version}`, `build ${number}`, gitSha, `${parts.day}/${parts.month} ${parts.hour}:${parts.minute} WIB`]
        .filter(Boolean).join(' - ')
    : 'dev'
  return { version, buildNumber: number, gitSha, builtAt, label }
}

export function versionJsonPlugin(metadata) {
  return {
    name: 'frontend-build-version-json',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(metadata, null, 2) + '\n',
      })
    },
  }
}
