import type { Plugin } from 'vite'

export interface BuildMetadata {
  version: string
  buildNumber: string | null
  gitSha: string | null
  builtAt: string
  label: string
}

export function readBuildMetadata(root: string, options?: {
  env?: Record<string, string | undefined>
  now?: Date
  resolveGitSha?: (root: string) => string
}): BuildMetadata

export function versionJsonPlugin(metadata: BuildMetadata): Plugin
