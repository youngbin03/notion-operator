import { classifyTranscript, type ClassifiedEvent } from '../ai/classifier.js';
import { checkCommandKeyword } from '../ai/command-prefilter.js';
import { detectCommand } from '../ai/command-detector.js';
import { parseCommand } from '../ai/command-parser.js';
import { buildKnowledgeContext } from '../ai/context-builder.js';
import type { ProjectKnowledge } from '../notion/knowledge-loader.js';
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

  private classifierTimer: ReturnType<typeof setInterval> | null = null;
  private updaterTimer:    ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly onClassifiedEvent:  (event: ClassifiedEvent) => void,
    private readonly onPeriodicUpdate?:  (segments: BufferedSegment[]) => void,
    private readonly onVoiceCommand?:    (cmd: ParsedCommand, rawText: string) => void,
    private knowledge?:                  ProjectKnowledge,
  ) {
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

  // ── knowledge 주입 (비동기 로드 후 호출) ───────────────────────

  setKnowledge(knowledge: ProjectKnowledge): void {
    this.knowledge = knowledge;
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
    if (this.onVoiceCommand && checkCommandKeyword(text, this.knowledge)) {
      this.runCommandDetection(text).catch(console.error);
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
    // 60초 내 동일 텍스트 중복 처리 방지
    const dedupKey = text.trim().slice(0, 80);
    if (this.commandDedupSet.has(dedupKey)) return;
    this.commandDedupSet.add(dedupKey);
    setTimeout(() => this.commandDedupSet.delete(dedupKey), 60_000);

    const recentContext = this.segments
      .slice(-3, -1)
      .map((s) => `[S${s.speaker}] ${s.text}`)
      .join(' ');

    console.log(`[buffer] command prefilter pass: "${text.slice(0, 50)}..."`);

    const detection = await detectCommand({
      text,
      recentContext,
      hasKnowledge: !!this.knowledge,
    });

    if (!detection.isCommand || detection.confidence < 0.85) {
      console.log(`[buffer] not a command (${detection.confidence.toFixed(2)}), fallback to classifier`);
      return; // classifier가 별도 타이머로 처리
    }

    console.log(`[buffer] voice command detected (${detection.confidence.toFixed(2)}): "${text.slice(0, 50)}"`);

    const knowledgeContext = this.knowledge
      ? buildKnowledgeContext(this.knowledge)
      : '';

    const parsed = await parseCommand({ text, knowledgeContext });
    console.log(`[buffer] command parsed: ${parsed.commandType} (confidence=${parsed.confidence.toFixed(2)})`);

    this.onVoiceCommand!(parsed, text);
  }

  // ── 분류 실행 ────────────────────────────────────────────────────

  private getContextText(): string {
    return this.segments.map((s) => `[S${s.speaker}] ${s.text}`).join(' ');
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
    if (this.classifierTimer) { clearInterval(this.classifierTimer); this.classifierTimer = null; }
    if (this.updaterTimer)    { clearInterval(this.updaterTimer);    this.updaterTimer    = null; }
    this.segments    = [];
    this.allSegments = [];
  }
}
