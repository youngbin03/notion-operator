import { useEffect, useState } from 'react';
import type {
  WorkspaceScanResult,
  SavedWorkspaceConfig,
  NotionDatabase,
  TeamMemberMapping,
} from '@notion-ai/shared';

const SERVER_URL = 'http://localhost:3000';

// ── 헬퍼 ────────────────────────────────────────────────────────

async function apiFetch(path: string, opts?: RequestInit) {
  const { notionJwt } = await chrome.storage.local.get('notionJwt') as { notionJwt?: string };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(opts?.headers as Record<string, string> ?? {}),
  };
  if (notionJwt) headers['Authorization'] = `Bearer ${notionJwt}`;
  return fetch(`${SERVER_URL}${path}`, { ...opts, headers });
}

// ── DB 속성 미리보기 ─────────────────────────────────────────────

function DbPreview({ db }: { db: NotionDatabase }) {
  return (
    <div className="mt-1.5 px-2.5 py-2 rounded-md bg-[#f7f6f3] dark:bg-[#252525]">
      <p className="text-[11px] font-medium text-[#9b9a97] mb-1.5">속성</p>
      <div className="flex flex-wrap gap-1">
        {db.properties.slice(0, 8).map((p) => (
          <span key={p.id}
                className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-medium
                           bg-[#efedea] dark:bg-[#2f2f2f]
                           text-[#37352f] dark:text-[#ffffffcf]">
            {p.name}
          </span>
        ))}
        {db.properties.length > 8 && (
          <span className="text-[10px] text-[#9b9a97]">+{db.properties.length - 8}</span>
        )}
      </div>
    </div>
  );
}

// ── 셀렉트 ──────────────────────────────────────────────────────

function Select({
  value, onChange, options, placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  placeholder: string;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full text-[13px] rounded-md border border-[#e9e9e7] dark:border-[#2f2f2f]
                 bg-white dark:bg-[#191919] text-[#37352f] dark:text-[#ffffffcf]
                 px-2.5 py-1.5 appearance-none cursor-pointer
                 focus:outline-none focus:ring-1 focus:ring-[#2270e0]"
    >
      <option value="">{placeholder}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  );
}

// ── 섹션 래퍼 ────────────────────────────────────────────────────

function Section({ title, required, children }: { title: string; required?: boolean; children: React.ReactNode }) {
  return (
    <div className="py-3 border-b border-[#e9e9e7] dark:border-[#2f2f2f] last:border-0">
      <p className="text-[13px] font-medium text-[#37352f] dark:text-[#ffffffcf] mb-2">
        {title}
        {required && <span className="ml-1 text-[#eb5757]">*</span>}
      </p>
      {children}
    </div>
  );
}

// ── 팀원 매핑 행 ─────────────────────────────────────────────────

function TeamMemberRow({
  mapping, users, onChange, onRemove,
}: {
  mapping: TeamMemberMapping;
  users: WorkspaceScanResult['users'];
  onChange: (m: TeamMemberMapping) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <input
        type="text"
        value={mapping.transcriptName}
        onChange={(e) => onChange({ ...mapping, transcriptName: e.target.value })}
        placeholder="전사 이름"
        className="flex-1 text-[13px] rounded-md border border-[#e9e9e7] dark:border-[#2f2f2f]
                   bg-white dark:bg-[#191919] px-2 py-1.5
                   text-[#37352f] dark:text-[#ffffffcf]
                   focus:outline-none focus:ring-1 focus:ring-[#2270e0]"
      />
      <span className="text-[#9b9a97] text-[11px] shrink-0">→</span>
      <select
        value={mapping.notionUserId ?? ''}
        onChange={(e) => {
          const user = users.find((u) => u.id === e.target.value);
          onChange({ ...mapping, notionUserId: e.target.value, notionUserName: user?.name });
        }}
        className="flex-1 text-[13px] rounded-md border border-[#e9e9e7] dark:border-[#2f2f2f]
                   bg-white dark:bg-[#191919] px-2 py-1.5
                   text-[#37352f] dark:text-[#ffffffcf]
                   focus:outline-none focus:ring-1 focus:ring-[#2270e0]"
      >
        <option value="">Notion 유저</option>
        {users.map((u) => (
          <option key={u.id} value={u.id}>{u.name}</option>
        ))}
      </select>
      <button
        onClick={onRemove}
        className="shrink-0 h-7 w-7 flex items-center justify-center rounded-md
                   text-[#9b9a97] hover:bg-[#fbe4e4] dark:hover:bg-[#3d2121]
                   hover:text-[#eb5757] transition-colors"
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2"/>
        </svg>
      </button>
    </div>
  );
}

// ── 메인 설정 페이지 ─────────────────────────────────────────────

export default function Settings({ onBack }: { onBack: () => void }) {
  const [scanning, setScanning]       = useState(false);
  const [scanResult, setScanResult]   = useState<WorkspaceScanResult | null>(null);
  const [scanError, setScanError]     = useState<string | null>(null);

  const [config, setConfig] = useState<SavedWorkspaceConfig>({
    meetingNotesParentId: '',
  });

  const [saving, setSaving] = useState(false);
  const [saved,  setSaved]  = useState(false);

  useEffect(() => {
    apiFetch('/api/workspace/config')
      .then((r) => r.json())
      .then((data: { ok: boolean; config: SavedWorkspaceConfig | null }) => {
        if (data.ok && data.config) setConfig(data.config);
      })
      .catch(() => {});

    chrome.storage.local.get('workspaceConfig', (res) => {
      if (res['workspaceConfig']) setConfig(res['workspaceConfig'] as SavedWorkspaceConfig);
    });
  }, []);

  const handleScan = async () => {
    setScanning(true);
    setScanError(null);
    try {
      const res  = await apiFetch('/api/workspace/scan');
      const data = await res.json() as WorkspaceScanResult & { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error);
      setScanResult({ pages: data.pages, databases: data.databases, users: data.users });
    } catch (err) {
      setScanError(String(err));
    } finally {
      setScanning(false);
    }
  };

  const handleSave = async () => {
    if (!config.meetingNotesParentId) return;
    setSaving(true);
    setSaved(false);
    try {
      const res = await apiFetch('/api/workspace/config', { method: 'POST', body: JSON.stringify(config) });
      const data = await res.json() as { ok: boolean; config?: SavedWorkspaceConfig };
      const enriched = data.config ?? config;
      await chrome.storage.local.set({ workspaceConfig: enriched });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      console.error('[settings] save error:', err);
    } finally {
      setSaving(false);
    }
  };

  const pageOptions   = (scanResult?.pages ?? []).map((p) => ({
    value: p.id, label: `${p.emoji ?? ''} ${p.title}`.trim(),
  }));
  const dbOptions     = (scanResult?.databases ?? []).map((db) => ({
    value: db.id, label: db.title,
  }));

  const kanbanDb      = scanResult?.databases.find((db) => db.id === config.kanbanDbId);
  const actionItemsDb = scanResult?.databases.find((db) => db.id === config.actionItemsDbId);

  const addMember = () =>
    setConfig((c) => ({ ...c, teamMembers: [...(c.teamMembers ?? []), { transcriptName: '' }] }));
  const updateMember = (i: number, m: TeamMemberMapping) =>
    setConfig((c) => { const t = [...(c.teamMembers ?? [])]; t[i] = m; return { ...c, teamMembers: t }; });
  const removeMember = (i: number) =>
    setConfig((c) => ({ ...c, teamMembers: (c.teamMembers ?? []).filter((_, idx) => idx !== i) }));

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-[#191919] text-[#37352f] dark:text-[#ffffffcf]">

      {/* 헤더 */}
      <header className="shrink-0 flex items-center gap-2 px-4 h-11
                         border-b border-[#e9e9e7] dark:border-[#2f2f2f]">
        <button
          onClick={onBack}
          className="h-7 w-7 flex items-center justify-center rounded-md
                     text-[#9b9a97] hover:bg-[#f7f6f3] dark:hover:bg-[#252525] transition-colors"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path d="M8.5 3L4.5 7l4 4" stroke="currentColor" strokeWidth="1.3"/>
          </svg>
        </button>
        <span className="text-[13px] font-medium">설정</span>
      </header>

      {/* 스크롤 영역 */}
      <div className="flex-1 overflow-y-auto px-4">

        {/* 워크스페이스 스캔 */}
        <Section title="워크스페이스 스캔">
          <p className="text-[12px] text-[#9b9a97] mb-2.5 leading-relaxed">
            Notion 워크스페이스의 페이지와 DB 목록을 불러옵니다.
          </p>
          <button
            onClick={handleScan}
            disabled={scanning}
            className={[
              'w-full h-8 rounded-md text-[13px] font-medium transition-colors',
              scanning
                ? 'bg-[#f7f6f3] dark:bg-[#252525] text-[#9b9a97] cursor-not-allowed'
                : 'bg-[#2270e0] hover:bg-[#1b5ec4] text-white',
            ].join(' ')}
          >
            {scanning ? '스캔 중…' : '워크스페이스 스캔'}
          </button>
          {scanError && (
            <p className="mt-1.5 text-[12px] text-[#eb5757]">{scanError}</p>
          )}
          {scanResult && !scanning && (
            <p className="mt-1.5 text-[12px] text-[#448361]">
              페이지 {scanResult.pages.length}개 · DB {scanResult.databases.length}개 · 유저 {scanResult.users.length}명
            </p>
          )}
        </Section>

        {/* 회의록 저장 위치 */}
        <Section title="회의록 저장 위치" required>
          {pageOptions.length > 0 ? (
            <Select
              value={config.meetingNotesParentId}
              onChange={(v) => setConfig((c) => ({ ...c, meetingNotesParentId: v }))}
              options={pageOptions}
              placeholder="페이지 선택…"
            />
          ) : (
            <p className="text-[12px] text-[#9b9a97]">스캔을 먼저 실행하세요</p>
          )}
        </Section>

        {/* 스프린트 보드 */}
        <Section title="스프린트 보드">
          {dbOptions.length > 0 ? (
            <>
              <Select
                value={config.kanbanDbId ?? ''}
                onChange={(v) => setConfig((c) => ({ ...c, kanbanDbId: v || undefined }))}
                options={dbOptions}
                placeholder="선택 안함"
              />
              {kanbanDb && <DbPreview db={kanbanDb} />}
            </>
          ) : (
            <p className="text-[12px] text-[#9b9a97]">스캔을 먼저 실행하세요</p>
          )}
        </Section>

        {/* 액션 아이템 DB */}
        <Section title="액션 아이템 DB">
          {dbOptions.length > 0 ? (
            <>
              <Select
                value={config.actionItemsDbId ?? ''}
                onChange={(v) => setConfig((c) => ({ ...c, actionItemsDbId: v || undefined }))}
                options={dbOptions}
                placeholder="선택 안함"
              />
              {actionItemsDb && <DbPreview db={actionItemsDb} />}
            </>
          ) : (
            <p className="text-[12px] text-[#9b9a97]">스캔을 먼저 실행하세요</p>
          )}
        </Section>

        {/* 팀원 매핑 */}
        <Section title="팀원 매핑">
          <p className="text-[12px] text-[#9b9a97] mb-2 leading-relaxed">
            전사에서 인식된 이름과 Notion 유저를 연결합니다.
          </p>
          <div className="flex flex-col gap-1.5">
            {(config.teamMembers ?? []).map((m, i) => (
              <TeamMemberRow
                key={i}
                mapping={m}
                users={scanResult?.users ?? []}
                onChange={(updated) => updateMember(i, updated)}
                onRemove={() => removeMember(i)}
              />
            ))}
            <button
              onClick={addMember}
              className="w-full h-8 rounded-md border border-dashed border-[#d3d1cb] dark:border-[#434343]
                         text-[12px] text-[#9b9a97] hover:text-[#37352f] dark:hover:text-[#ffffffcf]
                         hover:border-[#9b9a97] transition-colors"
            >
              + 팀원 추가
            </button>
          </div>
        </Section>

      </div>

      {/* 저장 버튼 */}
      <footer className="shrink-0 px-4 py-3 border-t border-[#e9e9e7] dark:border-[#2f2f2f]">
        <button
          onClick={handleSave}
          disabled={saving || !config.meetingNotesParentId}
          className={[
            'w-full h-9 rounded-md text-[13px] font-medium transition-colors',
            saved
              ? 'bg-[#448361] text-white'
              : config.meetingNotesParentId
                ? 'bg-[#2270e0] hover:bg-[#1b5ec4] text-white'
                : 'bg-[#f7f6f3] dark:bg-[#252525] text-[#9b9a97] cursor-not-allowed',
          ].join(' ')}
        >
          {saved ? '저장됨' : saving ? '저장 중…' : '설정 저장'}
        </button>
      </footer>
    </div>
  );
}
