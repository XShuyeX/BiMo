import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Always pass an argument vector. Never interpret filenames or patches in a shell.
function git(cwd: string, args: string[], input?: Buffer): Buffer {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)$/i.test(key))
      delete (env as NodeJS.ProcessEnv)[key];
  }
  const result = spawnSync('git', ['-c','core.hooksPath=NUL','-c','core.fsmonitor=false',
    '-c','protocol.file.allow=always', ...args], {
    cwd, windowsHide:true, env, input, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error('Git preview failed at ' + args[0] + '. Check Git, repository state and patch size.');
  return result.stdout;
}
const status = (dir: string) => git(dir, ['status','--porcelain=v1','-z','--untracked-files=all']);
const head = (dir: string) => git(dir, ['rev-parse','HEAD']).toString().trim();
const diff = (dir: string, base: string) => git(dir, ['diff','--no-ext-diff','--no-textconv',
  '--no-color','--binary','--full-index','--no-renames',base,'--']);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export class Preview {
  readonly base: string;
  private temp?: string;
  private tree = '';
  private changed: string[] = [];
  private originals = new Map<string, Buffer>();
  private patch?: Buffer;
  private applied?: string;
  private allowed = false;
  constructor(readonly source: string) {
    if (!path.isAbsolute(source) || !fs.statSync(source).isDirectory() ||
        git(source,['rev-parse','--show-prefix']).toString().trim() || status(source).length)
      throw new Error('Preview needs a clean Git root. Commit or stash local changes first.');
    this.base = head(source);
    if (git(source,['ls-files','--stage']).toString().match(/^(120000|160000) /m))
      throw new Error('Preview does not support symbolic links or submodules.');
  }
  checkout() {
    if (this.temp) return this.temp;
    this.temp = fs.mkdtempSync(path.join(os.tmpdir(),'bimo-review-'));
    try {
      // Export only the clean index, without credentials, remotes or repository history.
      git(this.source,['checkout-index','--all','--prefix='+this.temp.replace(/\\/g,'/')+'/']);
      git(this.temp,['init','--quiet']);
      const endings = git(this.source,['config','--default','false','--get','core.autocrlf']).toString().trim();
      git(this.temp,['config','core.autocrlf',endings]);
      git(this.temp,['add','-f','--','.']);
      this.tree = git(this.temp,['write-tree']).toString().trim();
      if (this.tree !== git(this.source,['rev-parse','HEAD^{tree}']).toString().trim() || head(this.source) !== this.base)
        throw new Error('Git snapshot differs from the source tree.');
      return this.temp;
    } catch (err) { this.cleanup(); throw err; }
  }
  capture(allowed: boolean) {
    if (!this.temp) return;
    try {
      git(this.temp,['add','-A','--','.']);
      const patch = diff(this.temp,this.tree);
      this.changed = git(this.temp,['diff','--name-only','--no-renames','-z',this.tree,'--'])
        .toString().split('\0').filter(Boolean);
      if (!Buffer.from(patch.toString()).equals(patch)) throw new Error('Preview requires UTF-8 files.');
      if (patch.length > 512 * 1024 || /^(?:GIT binary patch|(?:new|deleted) file mode (?:120000|160000)|(?:new|old) mode (?:120000|160000))/m.test(patch.toString()))
        throw new Error('Preview accepts text patches up to 512 KiB without symlinks or submodules.');
      this.patch = patch;
      this.allowed = allowed;
    } finally { this.cleanup(); }
  }
  cleanup() {
    if (this.temp) fs.rmSync(this.temp,{recursive:true,force:true,maxRetries:2});
    this.temp = undefined;
  }
  view() {
    if (!this.patch) return;
    return { base:this.base, diff:this.patch.toString(), digest:hash(this.patch),
      canApply:this.allowed && !this.applied && !!this.patch.length, canUndo:!!this.applied };
  }
  private fingerprint() {
    // Include untracked files so subsequent edits cannot be undone by mistake.
    const state = status(this.source);
    const h = createHash('sha256').update(state).update(diff(this.source,this.base));
    for (const file of this.changed) {
      const bytes = this.read(file);
      h.update(bytes ? hash(bytes) : 'absent');
    }
    return h.digest('hex');
  }
  private read(relative: string) {
    const file = path.resolve(this.source,relative);
    if (!file.startsWith(path.resolve(this.source)+path.sep))
      throw new Error('Unexpected path in patch.');
    const st = fs.lstatSync(file,{throwIfNoEntry:false});
    if (!st) return;
    if (!st.isFile() || st.size > 16*1024*1024 || fs.realpathSync(file) !== path.join(fs.realpathSync(this.source),relative))
      throw new Error('Unsupported file in preview.');
    return fs.readFileSync(file);
  }
  change(action: 'apply'|'undo', digest: unknown) {
    const undo = action === 'undo';
    if (!this.allowed || !this.patch?.length || hash(this.patch) !== digest ||
        Boolean(this.applied) !== undo || head(this.source) !== this.base ||
        (undo ? this.fingerprint() !== this.applied : status(this.source).length > 0))
      throw new Error('Patch or workspace changed. No files modified.');
    const args = ['apply','--whitespace=nowarn', ...(undo ? ['--reverse'] : [])];
    git(this.source,[...args,'--check','-'],this.patch);
    if (!undo) {
      for (const file of this.changed) {
        const bytes = this.read(file);
        if (bytes) this.originals.set(file,bytes);
      }
    }
    git(this.source,[...args,'-'],this.patch);
    if (undo) {
      for (const [file,bytes] of this.originals) {
        const restored = this.read(file);
        if (restored && !bytes.equals(restored) &&
            bytes.toString().replace(/\r\n/g,'\n') === restored.toString().replace(/\r\n/g,'\n'))
          fs.writeFileSync(path.join(this.source,file),bytes);
      }
      this.originals.clear();
    }
    this.applied = undo ? undefined : this.fingerprint();
    if (undo) this.allowed = false;
  }
}
