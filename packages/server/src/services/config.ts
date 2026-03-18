import IORedis from 'ioredis';
import type { SavedWorkspaceConfig } from '@notion-ai/shared';

// ── Redis 싱글턴 ──────────────────────────────────────────────────
let _redis: IORedis | null = null;

function redis(): IORedis {
  if (!_redis) {
    _redis = new IORedis(process.env['REDIS_URL'] ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
    });
    _redis.on('error', (e) => console.warn('[config] Redis 오류:', e.message));
  }
  return _redis;
}

const KEY = (userId: string) => `workspace:config:${userId}`;

export async function loadConfig(userId = 'env-user'): Promise<SavedWorkspaceConfig | null> {
  try {
    const raw = await redis().get(KEY(userId));
    return raw ? (JSON.parse(raw) as SavedWorkspaceConfig) : null;
  } catch {
    return null;
  }
}

export async function saveConfig(
  config: SavedWorkspaceConfig,
  userId = 'env-user',
): Promise<void> {
  try {
    await redis().set(KEY(userId), JSON.stringify(config));
  } catch (e) {
    console.warn('[config] 저장 실패:', e);
  }
}

/** config 일부 필드만 업데이트 (DB ID 자동 생성 시 사용) */
export async function patchConfig(
  patch: Partial<SavedWorkspaceConfig>,
  userId = 'env-user',
): Promise<void> {
  const current = (await loadConfig(userId)) ?? ({ meetingNotesParentId: '' } as SavedWorkspaceConfig);
  await saveConfig({ ...current, ...patch }, userId);
}
