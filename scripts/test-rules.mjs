#!/usr/bin/env node
/**
 * Run the Firestore rules tests (tests/rules/*.emulator.test.js) against a local Firestore emulator.
 *
 *   npm run test:rules
 *
 * Uses the emulator jar directly (no firebase-tools needed): FIRESTORE_EMULATOR_JAR, or the newest
 * ~/.cache/firebase/emulators/cloud-firestore-emulator-*.jar (downloaded once by
 * `npx firebase-tools setup:emulators:firestore`). Java 21+: JAVA_HOME or `java` on PATH.
 * If FIRESTORE_EMULATOR_HOST is already set (an emulator you started yourself, e.g.
 * `npx firebase-tools emulators:start --only firestore --project demo-senders`), that one is used.
 * Never touches a real Firebase project.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.RULES_EMULATOR_PORT || 8089);

function findJar() {
  if (process.env.FIRESTORE_EMULATOR_JAR) return process.env.FIRESTORE_EMULATOR_JAR;
  const dir = join(homedir(), '.cache/firebase/emulators');
  if (!existsSync(dir)) return '';
  const jars = readdirSync(dir).filter((f) => /^cloud-firestore-emulator.*\.jar$/.test(f)).sort();
  return jars.length ? join(dir, jars[jars.length - 1]) : '';
}

function runTests(host) {
  const res = spawnSync('npx', ['vitest', 'run', 'tests/rules'], {
    stdio: 'inherit',
    env: { ...process.env, FIRESTORE_EMULATOR_HOST: host },
  });
  return res.status ?? 1;
}

async function waitUp(url, ms = 30000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

if (process.env.FIRESTORE_EMULATOR_HOST) process.exit(runTests(process.env.FIRESTORE_EMULATOR_HOST));

const jar = findJar();
if (!jar) {
  console.error('Firestore emulator jar not found: set FIRESTORE_EMULATOR_JAR or run `npx firebase-tools setup:emulators:firestore`.');
  process.exit(2);
}
const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/java') : 'java';
const emu = spawn(java, ['-jar', jar, '--host=127.0.0.1', `--port=${PORT}`, '--project_id=demo-senders'], { stdio: 'ignore' });
let code = 1;
try {
  if (!(await waitUp(`http://127.0.0.1:${PORT}/`))) throw new Error('emulator did not start');
  code = runTests(`127.0.0.1:${PORT}`);
} catch (err) {
  console.error(String(err?.message || err));
} finally {
  emu.kill();
}
process.exit(code);
