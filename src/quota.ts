import { ConfigStore } from './config-store.js';
import { AGY_INSTALL_HINT, CODEX_INSTALL_HINT, resolveBinary, spawnBinary } from './runners.js';
import { DualQuotaSnapshot, ProviderQuota, QuotaWindow } from './types.js';

const QUOTA_CACHE_TTL_MS = 60_000;

function toQuotaWindow(raw: unknown, defaultWindowMins: number): QuotaWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  const usedRaw =
    typeof obj.usedPercent === 'number'
      ? obj.usedPercent
      : typeof obj.used_percent === 'number'
        ? obj.used_percent
        : typeof obj.remainingPercent === 'number'
          ? 100 - obj.remainingPercent
          : typeof obj.remaining_percent === 'number'
            ? 100 - obj.remaining_percent
            : null;

  if (usedRaw === null || !Number.isFinite(usedRaw)) return null;

  const usedPercent = Math.max(0, Math.round(usedRaw));
  const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
  const windowMins =
    typeof obj.windowDurationMins === 'number'
      ? obj.windowDurationMins
      : typeof obj.window_minutes === 'number'
        ? obj.window_minutes
        : defaultWindowMins;

  const resetsAtRaw = obj.resetsAt ?? obj.resets_at ?? obj.resetAt ?? null;
  let resetsAt: number | null = null;
  if (typeof resetsAtRaw === 'number' && Number.isFinite(resetsAtRaw)) {
    resetsAt = resetsAtRaw > 1e12 ? Math.round(resetsAtRaw / 1000) : Math.round(resetsAtRaw);
  } else if (typeof resetsAtRaw === 'string') {
    const parsedMs = Date.parse(resetsAtRaw);
    if (!Number.isNaN(parsedMs)) {
      resetsAt = Math.round(parsedMs / 1000);
    }
  }

  return {
    usedPercent,
    remainingPercent,
    windowMins,
    resetsAt,
  };
}

export function parseCodexRateLimitsPayload(result: unknown, now = Date.now()): ProviderQuota {
  if (!result || typeof result !== 'object') {
    return {
      provider: 'gpt',
      status: 'error',
      planType: null,
      fiveHour: null,
      weekly: null,
      message: 'Codex app-server 返回为空',
      updatedAt: now,
    };
  }

  const obj = result as Record<string, unknown>;
  const byLimit = obj.rateLimitsByLimitId as Record<string, unknown> | undefined;
  const bucket = (obj.rateLimits ??
    byLimit?.codex ??
    (byLimit ? Object.values(byLimit)[0] : null)) as Record<string, unknown> | null;

  if (!bucket || typeof bucket !== 'object') {
    return {
      provider: 'gpt',
      status: 'error',
      planType: null,
      fiveHour: null,
      weekly: null,
      message: '未返回 rateLimits 数据（请确认已用 Plus 账号登录 codex）',
      updatedAt: now,
    };
  }

  const fiveHour = toQuotaWindow(bucket.primary, 300);
  const weekly = toQuotaWindow(bucket.secondary, 10080);
  const planType = typeof bucket.planType === 'string' ? bucket.planType : null;

  return {
    provider: 'gpt',
    status: fiveHour || weekly ? 'ok' : 'error',
    planType,
    fiveHour,
    weekly,
    message: fiveHour || weekly ? undefined : '账号未返回 5 小时或周额度窗口',
    updatedAt: now,
  };
}

export async function readCodexQuota(timeoutMs = 12_000): Promise<ProviderQuota> {
  const now = Date.now();
  const codexPath = resolveBinary('codex');
  if (!codexPath) {
    return {
      provider: 'gpt',
      status: 'not_installed',
      planType: null,
      fiveHour: null,
      weekly: null,
      message: `未检测到 codex CLI。${CODEX_INSTALL_HINT}`,
      updatedAt: now,
    };
  }

  const { child, resultPromise } = spawnBinary(codexPath, ['app-server', '--stdio'], {
    timeoutMs,
  });

  return new Promise<ProviderQuota>((resolve) => {
    let buffer = '';
    let stderrBuf = '';
    let settled = false;
    let initSentAck = false;

    const finish = (quota: ProviderQuota) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(quota);
    };

    const timer = setTimeout(() => {
      finish({
        provider: 'gpt',
        status: 'error',
        planType: null,
        fiveHour: null,
        weekly: null,
        message: '读取 Codex 额度超时',
        updatedAt: Date.now(),
      });
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;

        try {
          const msg = JSON.parse(trimmed) as {
            id?: number;
            result?: unknown;
            error?: { message?: string; code?: number };
          };

          if (msg.id === 1) {
            if (msg.error) {
              finish({
                provider: 'gpt',
                status: 'error',
                planType: null,
                fiveHour: null,
                weekly: null,
                message: msg.error.message || 'Codex app-server 初始化失败',
                updatedAt: Date.now(),
              });
              return;
            }
            if (!initSentAck) {
              initSentAck = true;
              child.stdin?.write(
                JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n',
                'utf8',
              );
              child.stdin?.write(
                JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }) + '\n',
                'utf8',
              );
            }
          } else if (msg.id === 2) {
            if (msg.error) {
              const errMsg = msg.error.message || '读取额度失败';
              const unauth = /auth|login|sign in|unauthorized/i.test(errMsg);
              finish({
                provider: 'gpt',
                status: unauth ? 'unauthenticated' : 'error',
                planType: null,
                fiveHour: null,
                weekly: null,
                message: errMsg,
                updatedAt: Date.now(),
              });
              return;
            }
            finish(parseCodexRateLimitsPayload(msg.result, Date.now()));
            return;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    resultPromise.then(
      ({ exitCode }) => {
        if (!settled) {
          const unauth = /login|unauth|sign in/i.test(stderrBuf);
          finish({
            provider: 'gpt',
            status: unauth ? 'unauthenticated' : 'error',
            planType: null,
            fiveHour: null,
            weekly: null,
            message: stderrBuf.trim() || `Codex app-server 提前退出 (code ${exitCode})`,
            updatedAt: Date.now(),
          });
        }
      },
      (err) => {
        if (!settled) {
          finish({
            provider: 'gpt',
            status: 'error',
            planType: null,
            fiveHour: null,
            weekly: null,
            message: err instanceof Error ? err.message : String(err),
            updatedAt: Date.now(),
          });
        }
      },
    );

    // Send initialize handshake
    try {
      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: {
              name: 'bimo',
              version: '1.1.0',
            },
          },
        }) + '\n',
        'utf8',
      );
    } catch (err) {
      finish({
        provider: 'gpt',
        status: 'error',
        planType: null,
        fiveHour: null,
        weekly: null,
        message: err instanceof Error ? err.message : String(err),
        updatedAt: Date.now(),
      });
    }
  });
}

export function parseAgyQuotaOutput(stdout: string, now = Date.now()): ProviderQuota {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      provider: 'gemini',
      status: 'error',
      planType: null,
      fiveHour: null,
      weekly: null,
      message: 'agy usage 返回为空',
      updatedAt: now,
    };
  }

  try {
    const data = JSON.parse(trimmed) as Record<string, unknown>;
    const commandData = (data.command as Record<string, unknown> | undefined)?.data as
      | Record<string, unknown>
      | undefined;
    const groups = Array.isArray(commandData?.groups) ? commandData.groups : null;

    if (groups && groups.length > 0) {
      const geminiGroup =
        (groups.find(
          (g) =>
            g &&
            typeof g === 'object' &&
            /gemini/i.test(String((g as Record<string, unknown>).name ?? '')),
        ) as Record<string, unknown> | undefined) ??
        (groups[0] as Record<string, unknown>);

      const groupBuckets = Array.isArray(geminiGroup?.buckets) ? geminiGroup.buckets : [];
      const parseBucket = (
        bucket: Record<string, unknown> | undefined,
        defaultMins: number,
      ): QuotaWindow | null => {
        if (!bucket) return null;
        const frac = bucket.remaining_fraction;
        if (typeof frac !== 'number' || !Number.isFinite(frac)) {
          return toQuotaWindow(bucket, defaultMins);
        }
        const remainingPercent = Math.max(0, Math.min(100, Math.round(frac * 100)));
        const usedPercent = 100 - remainingPercent;
        let resetsAt: number | null = null;
        if (typeof bucket.reset_time === 'string' && bucket.reset_time.trim().length > 0) {
          const parsedMs = Date.parse(bucket.reset_time);
          if (!Number.isNaN(parsedMs)) {
            resetsAt = Math.round(parsedMs / 1000);
          }
        }
        return {
          usedPercent,
          remainingPercent,
          windowMins: defaultMins,
          resetsAt,
        };
      };

      const fiveBucket = groupBuckets.find((b) => {
        if (!b || typeof b !== 'object') return false;
        const rec = b as Record<string, unknown>;
        return rec.window === '5h' || rec.id === 'gemini-5h';
      }) as Record<string, unknown> | undefined;

      const weeklyBucket = groupBuckets.find((b) => {
        if (!b || typeof b !== 'object') return false;
        const rec = b as Record<string, unknown>;
        return rec.window === 'weekly' || rec.id === 'gemini-weekly';
      }) as Record<string, unknown> | undefined;

      const fiveHour = parseBucket(fiveBucket, 300);
      const weekly = parseBucket(weeklyBucket, 10080);

      if (fiveHour || weekly) {
        const tierLabel =
          typeof data.plan === 'string'
            ? data.plan
            : typeof data.planType === 'string'
              ? data.planType
              : typeof data.tier === 'string'
                ? data.tier
                : 'Gemini Pro';
        return {
          provider: 'gemini',
          status: 'ok',
          planType: tierLabel,
          fiveHour,
          weekly,
          updatedAt: now,
        };
      }
    }

    const planType =
      typeof data.plan === 'string'
        ? data.plan
        : typeof data.planType === 'string'
          ? data.planType
          : typeof data.tier === 'string'
            ? data.tier
            : null;

    let fiveHour = toQuotaWindow(data.fiveHour ?? data.five_hour ?? data.primary, 300);
    let weekly = toQuotaWindow(data.weekly ?? data.sevenDay ?? data.secondary, 10080);

    if ((!fiveHour || !weekly) && Array.isArray(data.quotas)) {
      for (const item of data.quotas) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const name = String(entry.name ?? entry.window ?? entry.bucket ?? '').toLowerCase();
        if (!fiveHour && (name.includes('5h') || name.includes('5-hour') || name.includes('primary'))) {
          fiveHour = toQuotaWindow(entry, 300);
        }
        if (!weekly && (name.includes('week') || name.includes('7d') || name.includes('secondary'))) {
          weekly = toQuotaWindow(entry, 10080);
        }
      }
    }

    if ((!fiveHour || !weekly) && Array.isArray(data.buckets)) {
      for (const item of data.buckets) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const mins = Number(entry.windowDurationMins ?? entry.window_minutes ?? 0);
        if (!fiveHour && (mins === 300 || String(entry.label ?? '').includes('5'))) {
          fiveHour = toQuotaWindow(entry, 300);
        } else if (!weekly && (mins === 10080 || String(entry.label ?? '').toLowerCase().includes('week'))) {
          weekly = toQuotaWindow(entry, 10080);
        }
      }
    }

    if (fiveHour || weekly) {
      return {
        provider: 'gemini',
        status: 'ok',
        planType,
        fiveHour,
        weekly,
        updatedAt: now,
      };
    }
  } catch {
    // Fall back to text regex parsing
  }

  const fiveMatch = trimmed.match(/(?:5\s*h|5-hour|5小时)[^\d%]*(\d{1,3})\s*%/i);
  const weekMatch = trimmed.match(/(?:week|weekly|7d|周)[^\d%]*(\d{1,3})\s*%/i);
  const isRemainingPhrase = /remain|left|剩余/i.test(trimmed);

  const buildFromPct = (pctStr: string | undefined, mins: number): QuotaWindow | null => {
    if (!pctStr) return null;
    const pct = Math.min(100, Math.max(0, Number(pctStr)));
    const remainingPercent = isRemainingPhrase ? pct : 100 - pct;
    const usedPercent = 100 - remainingPercent;
    return {
      usedPercent,
      remainingPercent,
      windowMins: mins,
      resetsAt: null,
    };
  };

  const fiveHour = buildFromPct(fiveMatch?.[1], 300);
  const weekly = buildFromPct(weekMatch?.[1], 10080);

  return {
    provider: 'gemini',
    status: fiveHour || weekly ? 'ok' : 'error',
    planType: null,
    fiveHour,
    weekly,
    message: fiveHour || weekly ? undefined : '未能解析 agy usage 输出',
    updatedAt: now,
  };
}

export async function readAgyQuota(timeoutMs = 10_000): Promise<ProviderQuota> {
  const now = Date.now();
  const agyPath = resolveBinary('agy');
  if (!agyPath) {
    return {
      provider: 'gemini',
      status: 'not_installed',
      planType: null,
      fiveHour: null,
      weekly: null,
      message: `未检测到 agy CLI，安装并登录后自动显示 Gemini 5h/周额度。${AGY_INSTALL_HINT}`,
      updatedAt: now,
    };
  }

  try {
    const { resultPromise } = spawnBinary(agyPath, ['usage', '--json'], {
      stdinText: '',
      timeoutMs,
    });
    const { stdout, stderr, exitCode } = await resultPromise;
    if (exitCode !== 0 && !stdout.trim()) {
      const detail = stderr.trim() || `exit code ${exitCode}`;
      const unauth = /login|auth|sign in/i.test(detail);
      return {
        provider: 'gemini',
        status: unauth ? 'unauthenticated' : 'error',
        planType: null,
        fiveHour: null,
        weekly: null,
        message: detail.slice(0, 240),
        updatedAt: Date.now(),
      };
    }
    return parseAgyQuotaOutput(stdout, Date.now());
  } catch (err) {
    return {
      provider: 'gemini',
      status: 'error',
      planType: null,
      fiveHour: null,
      weekly: null,
      message: err instanceof Error ? err.message : String(err),
      updatedAt: Date.now(),
    };
  }
}

let memoryQuotaCache: DualQuotaSnapshot | null = null;

export async function getDualQuotas(
  store: ConfigStore,
  forceRefresh = false,
): Promise<DualQuotaSnapshot> {
  const now = Date.now();
  if (!forceRefresh) {
    if (memoryQuotaCache && now - memoryQuotaCache.fetchedAt < QUOTA_CACHE_TTL_MS) {
      return memoryQuotaCache;
    }
    const diskCache = store.loadQuotaCache();
    if (diskCache && now - diskCache.fetchedAt < QUOTA_CACHE_TTL_MS) {
      memoryQuotaCache = diskCache;
      return diskCache;
    }
  }

  const [gpt, gemini] = await Promise.all([readCodexQuota(), readAgyQuota()]);
  const snapshot: DualQuotaSnapshot = {
    gpt,
    gemini,
    fetchedAt: Date.now(),
  };

  memoryQuotaCache = snapshot;
  store.saveQuotaCache(snapshot);
  return snapshot;
}
