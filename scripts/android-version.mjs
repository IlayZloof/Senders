#!/usr/bin/env node
/**
 * Android versionCode for .github/workflows/android-release.yml:
 *   max(FLOOR, 1000 + 10 * run_number + run_attempt)
 * run_attempt (1-9) keeps a re-run from reusing a code: Play refuses a versionCode it has already
 * seen. FLOOR is the starting point for the first upload; raise it if codes ever have to jump.
 *
 *   node scripts/android-version.mjs <run_number> <run_attempt>   -> prints the versionCode
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FLOOR = 1010;

export function versionCode(runNumber, runAttempt) {
  const run = Number(runNumber);
  const attempt = Number(runAttempt);
  if (!Number.isInteger(run) || run < 1 || !Number.isInteger(attempt) || attempt < 1 || attempt > 9) {
    throw new Error(`bad run_number/run_attempt: ${runNumber}/${runAttempt}`);
  }
  const code = Math.max(FLOOR, 1000 + 10 * run + attempt);
  // Play's maximum versionCode.
  if (code > 2100000000) throw new Error(`versionCode ${code} too large`);
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(versionCode(process.argv[2], process.argv[3] ?? '1'));
}
