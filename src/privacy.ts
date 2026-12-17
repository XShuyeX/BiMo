import { spawnSync } from 'node:child_process';
import path from 'node:path';

const prefix = 'BIMO-DPAPI-1:';
// Windows PowerShell can take several seconds to cold-start on fresh hosts.
export const DPAPI_TIMEOUT_MS = 30_000;

// Pass data over stdio. A DPAPI failure must never create a plaintext replacement.
function crypt(operation: 'Protect' | 'Unprotect', data: Buffer) {
  if (process.platform !== 'win32') throw new Error('History encryption requires Windows.');
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell','v1.0','powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$out=[Security.Cryptography.ProtectedData]::'+operation+'($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join(';');
  const result = spawnSync(ps,['-NoProfile','-NonInteractive','-Command',script],{
    input:data.toString('base64'),encoding:'utf8',windowsHide:true,timeout:DPAPI_TIMEOUT_MS,maxBuffer:32*1024*1024,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')
    throw new Error('Windows history protection timed out. Original history retained.');
  if (result.status !== 0 || result.error || !result.stdout.trim())
    throw new Error('Windows history protection failed. Original history retained.');
  return Buffer.from(result.stdout.trim(),'base64');
}
export function seal(text: string) {
  return prefix + crypt('Protect', Buffer.from(text)).toString('base64');
}
export function unseal(text: string) {
  return text.startsWith(prefix)
    ? crypt('Unprotect',Buffer.from(text.slice(prefix.length),'base64')).toString('utf8')
    : text;
}
