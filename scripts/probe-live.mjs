import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import fs from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmpBundle = path.join(os.tmpdir(), `bimo-probe-${process.pid}.cjs`);

esbuild.buildSync({
  stdin: {
    contents: `
      export { checkEnvironment } from ${JSON.stringify(path.join(ROOT, 'src', 'runners.ts'))};
      export { readCodexQuota, readAgyQuota } from ${JSON.stringify(path.join(ROOT, 'src', 'quota.ts'))};
    `,
    resolveDir: ROOT,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: tmpBundle,
});

const lib = await import((await import('node:url')).pathToFileURL(tmpBundle).href);
const { checkEnvironment, readCodexQuota, readAgyQuota } = lib.default ?? lib;

try {
  const env = checkEnvironment();
  const codexQuota = await readCodexQuota(12000);
  const agyQuota = await readAgyQuota(8000);
  console.log(JSON.stringify({ env, codexQuota, agyQuota }, null, 2));
} finally {
  try {
    fs.unlinkSync(tmpBundle);
  } catch {
    // ignore
  }
}
