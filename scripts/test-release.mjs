import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchLatestRelease, downloadReleaseSourceCopy } from '../bin/bimo.mjs';

const dir = process.argv[2] || 'dist';
const version = JSON.parse(fs.readFileSync('package.json','utf8')).version;
const release = await fetchLatestRelease('v'+version);
const files = fs.readFileSync(path.join(dir,'SHA256SUMS.txt'),'utf8').trim().split(/\r?\n/);
assert.equal(files.length,5);
for (const line of files) {
  const [hash,name] = line.split(' *');
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex'),hash);
}

// Exercise the same ZIP verification and extraction path as a real update,
// using only the artifacts built in this job.
const original = globalThis.fetch;
let damage = false;
globalThis.fetch = async url => {
  const data = fs.readFileSync(path.join(dir,path.basename(url)));
  if (damage && url.endsWith('.zip')) data[0] ^= 1;
  return new Response(data);
};
try {
  const pkg = await downloadReleaseSourceCopy(release);
  try {
    for (const rel of ['dist/server.cjs','dist/app.html','plugin.json','.codex-plugin/plugin.json']) {
      assert.deepEqual(fs.readFileSync(path.join(pkg.pluginCopy,rel)),fs.readFileSync(path.join('plugins/bimo',rel)));
    }
  } finally { fs.rmSync(pkg.tmpDir,{recursive:true,force:true}); }
  damage = true;
  await assert.rejects(downloadReleaseSourceCopy(release),/SHA-?256|checksum/i);
  console.log('[PASS] Five release hashes, ZIP update, plugin manifests, corrupt ZIP rejection');
} finally { globalThis.fetch = original; }
