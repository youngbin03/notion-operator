/**
 * 프리페치 Promise 레지스트리 — 순환 의존성 방지를 위해 별도 모듈.
 * deepgram-proxy에서 등록, knowledge-session에서 대기.
 */

import type { PageStructure } from './schema-parser.js';

const inflight = new Map<string, Promise<void>>();
const structureCache = new Map<string, PageStructure>();

/** 프리페치 Promise 등록 */
export function registerPrefetch(parentPageId: string, promise: Promise<void>): void {
  inflight.set(parentPageId, promise);
}

/** 프리페치 Promise 제거 */
export function unregisterPrefetch(parentPageId: string): void {
  inflight.delete(parentPageId);
}

/** 진행 중인 프리페치 Promise 반환 (없으면 null) */
export function waitForPrefetch(parentPageId: string): Promise<void> | null {
  return inflight.get(parentPageId) ?? null;
}

/** 프리페치에서 파싱한 PageStructure 캐싱 (세션에서 재사용) */
export function cachePrefetchStructure(parentPageId: string, structure: PageStructure): void {
  structureCache.set(parentPageId, structure);
}

/** 캐시된 PageStructure 반환 후 삭제 (1회성 사용) */
export function takePrefetchStructure(parentPageId: string): PageStructure | null {
  const s = structureCache.get(parentPageId) ?? null;
  if (s) structureCache.delete(parentPageId);
  return s;
}
