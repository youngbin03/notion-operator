import { classifyTranscript, type ClassifiedEvent } from '../ai/classifier.js';
import { checkCommandKeyword } from '../ai/command-prefilter.js';
import { detectCommand } from '../ai/command-detector.js';
import { parseCommand } from '../ai/command-parser.js';
import { buildKnowledgeContext } from '../ai/context-builder.js';
import type { ProjectKnowledge } from '../notion/knowledge-loader.js';
import type { PageStructure } from '../notion/schema-parser.js';
import type { SemanticMap } from '../ai/semantic-mapper.js';
import type { ParsedCommand } from '@notion-ai/shared';

// ── 상수 ─────────────────────────────────────────────────────────

const CONTEXT_WINDOW_MS     = 30_000;   // 분류용 슬라이딩 윈도우 30초
const CLASSIFIER_INTERVAL   = 5_000;   // 5초마다 분류
const UPDATER_INTERVAL      = 120_000; // 2분마다 회의록 업데이트

// ── 내부 타입 ─────────────────────────────────────────────────────

export interface BufferedSegment {
  text:      string;
  speaker:   number;
  timestamp: number;
}

// ── TranscriptBuffer ──────────────────────────────────────────────

export class TranscriptBuffer {
  private segments:            BufferedSegment[] = [];
  private allSegments:         BufferedSegment[] = []; // 세션 전체 누적 (업데이트용)
  private lastClassifiedText = '';
  private lastUpdateIndex    = 0;               // 마지막 업데이트 시 allSegments 길이
  private classifiedHashes   = new Set<string>();  // 중복 분류 방지용 해시
  private commandDedupSet    = new Set<string>(); // 명령 중복 감지 방지

  private pendingCommandChunks:      string[] = [];       // 10자 미만 단편 누적용
  private pendingFlushTimer:         ReturnType<typeof setTimeout> | null = null; // 단편 강제 플러시 타이머
  private commandClaimedTimestamps = new Set<number>(); // knowledge 세션: 명령 처리 완료된 세그먼트
  private destroyed                = false;             // destroy() 후 콜백 차단

  // Phase A/B 결과 (새 경량 경로)
  private pageStructure?: PageStructure;
  private semanticMap?:   SemanticMap;

  // 컨텍스트 준비 대기 Promise
  // 새 경로: SemanticMap 완료 시 resolve
  // 레거시: ProjectKnowledge 로드 시 resolve
  // resolve 값: null → 새 경로(semanticMap 사용), non-null → 레거시(knowledge 사용)
  private knowledgeReadyResolve: ((k: ProjectKnowledge | null) => void) | null = null;
  private knowledgeReadyPromise: Promise<ProjectKnowledge | null>;

  private classifierTimer: ReturnType<typeof setInterval> | null = null;
  private updaterTimer:    ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly onClassifiedEvent:  (event: ClassifiedEvent) => void,
    private readonly onPeriodicUpdate?:  (segments: BufferedSegment[]) => void,
    private readonly onVoiceCommand?:    (cmd: ParsedCommand, rawText: string) => void,
    private knowledge?:                  ProjectKnowledge,
  ) {
    this.knowledgeReadyPromise = new Promise<ProjectKnowledge | null>((resolve) => {
      this.knowledgeReadyResolve = resolve;
    });

    // 5초마다 분류
    this.classifierTimer = setInterval(
      () => { this.runClassifier().catch(console.error); },
      CLASSIFIER_INTERVAL,
    );

    // 2분마다 회의록 업데이트 (콜백이 있을 때만)
    if (this.onPeriodicUpdate) {
      this.updaterTimer = setInterval(
        () => { this.runPeriodicUpdate(); },
        UPDATER_INTERVAL,
      );
    }
  }

  // ── 컨텍스트 주입 ────────────────────────────────────────────────

  /** 레거시: ProjectKnowledge 로드 완료 시 호출 */
  setKnowledge(knowledge: ProjectKnowledge): void {
    this.knowledge = knowledge;
    if (this.knowledgeReadyResolve) {
      this.knowledgeReadyResolve(knowledge);
      this.knowledgeReadyResolve = null;
    }
  }

  /** Phase A 완료 시 호출 — 이후 파서에 SQL 스키마 전달 가능 */
  setPageStructure(ps: PageStructure): void {
    this.pageStructure = ps;
  }

  /** Phase B 완료 시 호출 — 파서가 vocabulary 활용 가능, 명령 파싱 시작 */
  setSemanticMap(map: SemanticMap): void {
    this.semanticMap = map;
    // Phase B 완료 → 컨텍스트 준비됨 (null = 새 경로 사용)
    if (this.knowledgeReadyResolve) {
      this.knowledgeReadyResolve(null);
      this.knowledgeReadyResolve = null;
    }
  }

  // ── 세그먼트 추가 (final transcript only) ──────────────────────

  addSegment(text: string, speaker: number, timestamp: number): void {
    const seg: BufferedSegment = { text, speaker, timestamp };

    // 분류용: 슬라이딩 윈도우
    this.segments.push(seg);
    const cutoff = timestamp - CONTEXT_WINDOW_MS;
    this.segments = this.segments.filter((s) => s.timestamp >= cutoff);

    // 업데이트용: 세션 전체 누적
    this.allSegments.push(seg);

    // ── 명령 감지: 실시간 per-segment ────────────────────────────
    if (this.onVoiceCommand && checkCommandKeyword(text, this.knowledge, this.semanticMap)) {
      // 같은 화자의 직전 세그먼트(2초 이내)를 앞에 붙여 컨텍스트 보강
      // "신영빈한테할당된" (seg1) + "백로그보여줘" (seg2, keyword hit) → 합쳐서 전달
      const recentPrefix = this.segments
        .filter((s) =>
          s.speaker === speaker &&
          s.timestamp < timestamp &&
          timestamp - s.timestamp < 2_000 &&
          s.text !== text &&
          !this.commandClaimedTimestamps.has(s.timestamp),
        )
        .slice(-1)
        .map((s) => s.text)
        .join(' ');
      const commandText = recentPrefix ? `${recentPrefix} ${text}` : text;

      if (this.knowledge || this.semanticMap) {
        this.commandClaimedTimestamps.add(timestamp);
        setTimeout(
          () => this.commandClaimedTimestamps.delete(timestamp),
          CONTEXT_WINDOW_MS,
        );
      }
      this.runCommandDetection(commandText).catch(console.error);
    }
  }

  // ── 최근 세그먼트 반환 (마지막 업데이트 이후) ────────────────────

  getSegmentsSinceLastUpdate(): BufferedSegment[] {
    return this.allSegments.slice(this.lastUpdateIndex);
  }

  markUpdated(): void {
    this.lastUpdateIndex = this.allSegments.length;
  }

  // ── 명령 감지 → 파싱 파이프라인 ─────────────────────────────────

  private async runCommandDetection(text: string): Promise<void> {
    // ── 짧은 단편 처리: 10자 미만이면 pending 누적, 합산 ≥10자 또는 2초 후 플러시 ──
    const trimmed = text.trim();

    // 15자 미만 단편: 누적 후 합산 처리 (불완전 문장 방지)
    if (trimmed.length < 15) {
      this.pendingCommandChunks.push(trimmed);
      const accumulated = this.pendingCommandChunks.join(' ');
      console.log(`[buffer] short chunk accumulated (${accumulated.length}자): "${trimmed}"`);

      if (accumulated.length >= 15) {
        // 누적이 충분 → 즉시 처리
        if (this.pendingFlushTimer) { clearTimeout(this.pendingFlushTimer); this.pendingFlushTimer = null; }
        this.pendingCommandChunks = [];
        return this.processCommandText(accumulated);
      }

      // 2초 후에도 다음 세그먼트 없으면 강제 플러시
      if (this.pendingFlushTimer) clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = setTimeout(() => {
        this.pendingFlushTimer = null;
        if (this.pendingCommandChunks.length > 0 && !this.destroyed) {
          const flushed = this.pendingCommandChunks.join(' ');
          this.pendingCommandChunks = [];
          console.log(`[buffer] pending flush (timeout): "${flushed}"`);
          this.processCommandText(flushed).catch(console.error);
        }
      }, 2_000);
      return;
    }

    // ≥10자 세그먼트: pending이 있으면 앞에 붙여서 처리
    if (this.pendingFlushTimer) { clearTimeout(this.pendingFlushTimer); this.pendingFlushTimer = null; }
    const fullText = this.pendingCommandChunks.length > 0
      ? `${this.pendingCommandChunks.join(' ')} ${trimmed}`
      : trimmed;
    this.pendingCommandChunks = [];

    return this.processCommandText(fullText);
  }

  // ── 명령 텍스트 처리 (dedup → detect → parse → dispatch) ────────

  private async processCommandText(fullText: string): Promise<void> {
    // 60초 내 동일 텍스트 중복 처리 방지
    const dedupKey = fullText.trim().slice(0, 80);
    if (this.commandDedupSet.has(dedupKey)) return;
    this.commandDedupSet.add(dedupKey);
    setTimeout(() => this.commandDedupSet.delete(dedupKey), 60_000);

    const recentContext = this.segments
      .slice(-3, -1)
      .map((s) => `[S${s.speaker}] ${s.text}`)
      .join(' ');

    console.log(`[buffer] command prefilter pass: "${fullText.slice(0, 50)}"`);

    const detection = await detectCommand({
      text:         fullText,
      recentContext,
      hasKnowledge: !!(this.knowledge || this.semanticMap),
    });

    if (!detection.isCommand || detection.confidence < 0.8) {
      console.log(`[buffer] not a command (conf=${detection.confidence.toFixed(2)})`);
      return;
    }

    console.log(`[buffer] voice command detected (conf=${detection.confidence.toFixed(2)}): "${fullText.slice(0, 50)}"`);

    // SemanticMap(Phase B) 또는 knowledge(레거시) 대기 — 최대 15초
    const hasContext = this.semanticMap || this.knowledge;
    if (!hasContext && this.onVoiceCommand) {
      console.log('[buffer] waiting for context (Phase B or knowledge, max 15s)...');
      const timeout = new Promise<null>((res) => setTimeout(() => res(null), 15_000));
      await Promise.race([this.knowledgeReadyPromise, timeout]);
    }

    // 세션이 종료된 경우 실행 취소
    if (this.destroyed) {
      console.log('[buffer] session destroyed, aborting command detection');
      return;
    }

    // 현재 명령 텍스트만 전달 — 이전 세그먼트는 파서 분류를 오염시킴
    const contextText = fullText;
    console.log('[parser] 입력 텍스트:', contextText);

    // 컨텍스트 빌드: SemanticMap 우선(경량), 없으면 레거시(전체 항목)
    const parsed = this.semanticMap && this.pageStructure
      ? await parseCommand({
          text:        contextText,
          sqlSchemas:  this.pageStructure.databases.map((d) => d.sqlDefinition).join('\n\n'),
          vocabulary:  this.semanticMap.vocabulary,
          memberNames: Object.keys(this.semanticMap.members),
        })
      : await parseCommand({
          text:             contextText,
          knowledgeContext: this.knowledge ? buildKnowledgeContext(this.knowledge) : '',
        });
    console.log(`[buffer] command parsed: ${parsed.commandType} (conf=${parsed.confidence.toFixed(2)}) db=${parsed.targetDb ?? '-'} filters=${JSON.stringify(parsed.filterConditions?.map(f => ({ prop: f.prop, op: f.op, value: f.value, semantic: f.semantic })) ?? [])} updates=${JSON.stringify(parsed.updates ?? [])} format=${parsed.displayFormat ?? 'default'}`);

    // confidence 0.5 미만이면 신뢰도 부족 → 실행 안 함
    if (parsed.confidence < 0.5) {
      console.log(`[buffer] command ignored: low confidence (${parsed.confidence.toFixed(2)})`);
      return;
    }

    // 세션 종료 후 도착한 결과 → 폐기
    if (this.destroyed) {
      console.log('[buffer] session destroyed after parse, discarding command');
      return;
    }

    this.onVoiceCommand!(parsed, fullText);
  }

  // ── 분류 실행 ────────────────────────────────────────────────────

  private getContextText(): string {
    return this.segments
      .filter((s) => !this.commandClaimedTimestamps.has(s.timestamp))
      .map((s) => `[S${s.speaker}] ${s.text}`)
      .join(' ');
  }

  private async runClassifier(): Promise<void> {
    const text = this.getContextText();
    if (!text || text === this.lastClassifiedText) return;
    this.lastClassifiedText = text;

    const event = await classifyTranscript(text, Date.now());
    if (event) {
      // 중복 분류 방지: extractedData 핵심 필드 기반 해시
      const dedupKey = this.buildDedupKey(event);
      if (this.classifiedHashes.has(dedupKey)) {
        console.log(`[buffer] dedup skip: ${event.type} (${dedupKey})`);
        return;
      }
      this.classifiedHashes.add(dedupKey);

      this.onClassifiedEvent(event);
      console.log(`[buffer] classified: ${event.type} (${event.confidence.toFixed(2)})`);
    }
  }

  /** extractedData 핵심 필드를 조합해 dedup 키 생성 */
  private buildDedupKey(event: ClassifiedEvent): string {
    const d = event.extractedData;
    // 공백 정규화: 여러 공백 → 단일 공백, trim — "티로 서비스 조사" ≡ "티로서비스조사"
    const norm = (s: string, maxLen: number) =>
      s.replace(/\s+/g, '').toLowerCase().slice(0, maxLen);
    const parts: string[] = [event.type];
    // ACTION_ITEM: task+assignee, STATUS_UPDATE: item+status
    if (d['task'])      parts.push(norm(String(d['task']),      30));
    if (d['item'])      parts.push(norm(String(d['item']),      30));
    if (d['assignee'])  parts.push(norm(String(d['assignee']),  15));
    if (d['status'])    parts.push(norm(String(d['status']),    15));
    if (d['newStatus']) parts.push(norm(String(d['newStatus']), 15));
    // ATTENDEE: rawText 포함 — 다른 참석자 언급은 별도 이벤트로 처리
    if (event.type === 'ATTENDEE') {
      parts.push(norm(event.rawText, 50));
    }
    return parts.join('|');
  }

  // ── 주기적 업데이트 실행 ─────────────────────────────────────────

  private runPeriodicUpdate(): void {
    const newSegments = this.getSegmentsSinceLastUpdate();
    if (newSegments.length === 0) return;

    this.markUpdated();
    this.onPeriodicUpdate!(newSegments);
  }

  // ── 세션 종료 시 즉시 분류 ────────────────────────────────────────

  async flush(): Promise<void> {
    await this.runClassifier();
    // 남은 세그먼트도 업데이트
    const remaining = this.getSegmentsSinceLastUpdate();
    if (remaining.length > 0 && this.onPeriodicUpdate) {
      this.markUpdated();
      this.onPeriodicUpdate(remaining);
    }
  }

  // ── 정리 ─────────────────────────────────────────────────────────

  destroy(): void {
    this.destroyed = true;
    if (this.classifierTimer)   { clearInterval(this.classifierTimer);   this.classifierTimer   = null; }
    if (this.updaterTimer)      { clearInterval(this.updaterTimer);      this.updaterTimer      = null; }
    if (this.pendingFlushTimer) { clearTimeout(this.pendingFlushTimer);  this.pendingFlushTimer = null; }
    this.pendingCommandChunks = [];
    this.segments    = [];
    this.allSegments = [];
  }
}
