import { classifyTranscript, type ClassifiedEvent } from '../ai/classifier.js';

// ── 상수 ─────────────────────────────────────────────────────────

const CONTEXT_WINDOW_MS   = 30_000;  // 30초 컨텍스트 윈도우
const CLASSIFIER_INTERVAL = 5_000;  // 5초마다 분류

// ── 내부 타입 ─────────────────────────────────────────────────────

interface BufferedSegment {
  text:      string;
  speaker:   number;
  timestamp: number;
}

// ── TranscriptBuffer ──────────────────────────────────────────────
//
// 실시간으로 final transcript 세그먼트를 쌓고 5초마다 분류한다.
// 분류된 이벤트는 onClassifiedEvent 콜백으로 전달된다.
// 사용자 확인 후 Notion 실행은 REST API(/api/events/execute)가 담당한다.

export class TranscriptBuffer {
  private segments:          BufferedSegment[] = [];
  private lastClassifiedText = '';
  private classifierTimer:   ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly onClassifiedEvent: (event: ClassifiedEvent) => void,
  ) {
    this.classifierTimer = setInterval(
      () => { this.runClassifier().catch(console.error); },
      CLASSIFIER_INTERVAL,
    );
  }

  // ── 세그먼트 추가 (final transcript only) ──────────────────────

  addSegment(text: string, speaker: number, timestamp: number): void {
    this.segments.push({ text, speaker, timestamp });

    // 윈도우 밖 세그먼트 제거
    const cutoff = timestamp - CONTEXT_WINDOW_MS;
    this.segments = this.segments.filter((s) => s.timestamp >= cutoff);
  }

  // ── 현재 컨텍스트 텍스트 ─────────────────────────────────────────

  private getContextText(): string {
    return this.segments.map((s) => `[S${s.speaker}] ${s.text}`).join(' ');
  }

  // ── 분류 실행 ────────────────────────────────────────────────────

  private async runClassifier(): Promise<void> {
    const text = this.getContextText();
    if (!text || text === this.lastClassifiedText) return;
    this.lastClassifiedText = text;

    const event = await classifyTranscript(text, Date.now());
    if (event) {
      this.onClassifiedEvent(event);
      console.log(`[buffer] classified: ${event.type} (${event.confidence.toFixed(2)})`);
    }
  }

  // ── 세션 종료 시 즉시 분류 ────────────────────────────────────────

  async flush(): Promise<void> {
    await this.runClassifier();
  }

  // ── 정리 ─────────────────────────────────────────────────────────

  destroy(): void {
    if (this.classifierTimer) {
      clearInterval(this.classifierTimer);
      this.classifierTimer = null;
    }
    this.segments = [];
  }
}
