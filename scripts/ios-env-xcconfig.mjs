#!/usr/bin/env node
/**
 * Writes ios/App/Config/Env.xcconfig for an environment (CI: .github/workflows/ios-release.yml;
 * locally: npm run native:dev / native:prod):
 *
 *   node scripts/ios-env-xcconfig.mjs dev|prod [outFile]
 *
 * Env.xcconfig = the contents of Config/<env>.xcconfig (bundle id, display name, team, signing) +
 * GOOGLE_REVERSED_CLIENT_ID (Info.plist URL scheme for Google Sign-In), computed from
 * VITE_GOOGLE_IOS_CLIENT_ID (environment variable, else config/<env>.env). Empty client ID -> a harmless placeholder scheme
 * (the app hides Google sign-in until it is set).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLACEHOLDER_SCHEME = 'co.aviz.senders.google-not-configured'

export function readEnvFile(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim())
    if (m) out[m[1]] = m[2].trim()
  }
  return out
}

/** 123-abc.apps.googleusercontent.com -> com.googleusercontent.apps.123-abc ('' when not a client id). */
export function reversedClientId(clientId) {
  const id = (clientId ?? '').trim()
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) return ''
  return id.split('.').reverse().join('.')
}

export function envXcconfig(name, baseXcconfig, env) {
  // __MISSING_...__ placeholders are not client ids, so they fall back to the placeholder scheme.
  const scheme = reversedClientId(env.VITE_GOOGLE_IOS_CLIENT_ID) || PLACEHOLDER_SCHEME
  return [
    `// GENERATED for ${name} by scripts/ios-env-xcconfig.mjs (CI). In git this file defaults to dev.`,
    baseXcconfig.trimEnd(),
    `GOOGLE_REVERSED_CLIENT_ID = ${scheme}`,
    '',
  ].join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const name = process.argv[2]
  if (name !== 'dev' && name !== 'prod') {
    console.error('usage: node scripts/ios-env-xcconfig.mjs dev|prod [outFile]')
    process.exit(2)
  }
  const root = resolve(import.meta.dirname, '..')
  const base = readFileSync(join(root, `ios/App/Config/${name}.xcconfig`), 'utf8')
  const env = readEnvFile(readFileSync(join(root, `config/${name}.env`), 'utf8'))
  // CI passes the client id as an env var (repo secret) until it is committed to config/<env>.env.
  if (process.env.VITE_GOOGLE_IOS_CLIENT_ID) env.VITE_GOOGLE_IOS_CLIENT_ID = process.env.VITE_GOOGLE_IOS_CLIENT_ID
  const out = resolve(process.argv[3] ?? join(root, 'ios/App/Config/Env.xcconfig'))
  const text = envXcconfig(name, base, env)
  writeFileSync(out, text)
  console.log(text)
}
