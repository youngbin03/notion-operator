import type { TranscriptSegment } from '@notion-ai/shared';

// ── 시간 포맷 ────────────────────────────────────────────────────
const fmtMs = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

// ── 화자 색상 (Notion 스타일 파스텔) ─────────────────────────────
const SPEAKER_COLORS = [
  'text-[#2270e0]', 'text-[#d44c47]', 'text-[#6940a5]',
  'text-[#cb7b2c]', 'text-[#448361]',
];
const speakerColor = (s: number) => SPEAKER_COLORS[s % SPEAKER_COLORS.length]!;

// ── 세그먼트 행 ──────────────────────────────────────────────────

export function SegmentRow({ seg }: { seg: TranscriptSegment }) {
  return (
    <div className="flex gap-3 py-[7px] group">
      <div className="shrink-0 w-[52px] text-right">
        <span className="text-[11px] text-[#9b9a97] font-mono tabular-nums opacity-0 group-hover:opacity-100 transition-opacity">
          {fmtMs(seg.timestamp)}
        </span>
      </div>
      <div className="flex-1 min-w-0">
        <span className={`text-[11px] font-medium mr-1.5 ${speakerColor(seg.speaker)}`}>
          화자 {seg.speaker + 1}
        </span>
        <span className={[
          'text-[14px] leading-[1.6]',
          seg.isFinal
            ? 'text-[#37352f] dark:text-[#ffffffcf]'
            : 'text-[#9b9a97] italic',
        ].join(' ')}>
          {seg.text}
        </span>
      </div>
    </div>
  );
}
