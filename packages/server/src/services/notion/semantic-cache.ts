import IORedis from 'ioredis';
import type { SemanticMap } from '../ai/semantic-mapper.js';

// ── Redis 싱글턴 (config.ts와 동일 패턴) ─────────────────────────

let _redis: IORedis | null = null;

function redis(): IORedis {
  if (!_redis) {
    _redis = new IORedis(process.env['REDIS_URL'] ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
    });
    _redis.on('error', (e) => console.warn('[semantic-cache] Redis 오류:', e.message));
  }
  return _redis;
}

const CACHE_PREFIX = 'semantic-map:';
const CACHE_TTL    = 86_400;  // 24시간 (초)

// ── 공개 API ─────────────────────────────────────────────────────

export async function getCachedSemanticMap(
  parentPageId: string,
): Promise<SemanticMap | null> {
  try {
    const raw = await redis().get(CACHE_PREFIX + parentPageId);
    if (!raw) return null;

    const map = JSON.parse(raw) as SemanticMap;
    if (!map.databases || Object.keys(map.databases).length === 0) return null;

    return map;
  } catch {
    return null;
  }
}

export async function cacheSemanticMap(
  parentPageId: string,
  map: SemanticMap,
): Promise<void> {
  if (!map.databases || Object.keys(map.databases).length === 0) {
    console.log('[semantic-cache] 빈 맵 — 캐싱 스킵');
    return;
  }
  try {
    await redis().set(
      CACHE_PREFIX + parentPageId,
      JSON.stringify(map),
      'EX',
      CACHE_TTL,
    );
    const dbCount    = Object.keys(map.databases).length;
    const vocabCount = Object.keys(map.vocabulary ?? {}).length;
    console.log(`[semantic-cache] 저장: ${parentPageId} (DB ${dbCount}개, 어휘 ${vocabCount}개)`);
  } catch (err) {
    console.warn('[semantic-cache] 저장 실패 (non-critical):', String(err));
  }
}

export async function invalidateSemanticMap(
  parentPageId: string,
): Promise<void> {
  try {
    await redis().del(CACHE_PREFIX + parentPageId);
    console.log(`[semantic-cache] 무효화: ${parentPageId}`);
  } catch {
    // non-critical
  }
}
