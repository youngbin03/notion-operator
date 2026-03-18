// ── Notion 워크스페이스 스캔 결과 ────────────────────────────────

export interface NotionPage {
  id: string;
  title: string;
  url: string;
  emoji?: string;
}

export interface NotionDatabaseProperty {
  id: string;
  name: string;
  type: string;
  options?: Array<{ name: string; color: string }>;
}

export interface NotionDatabase {
  id: string;
  title: string;
  url: string;
  properties: NotionDatabaseProperty[];
}

export interface NotionWorkspaceUser {
  id: string;
  name: string;
  avatarUrl?: string;
  type: 'person' | 'bot';
}

export interface WorkspaceScanResult {
  pages: NotionPage[];
  databases: NotionDatabase[];
  users: NotionWorkspaceUser[];
}

// ── 워크스페이스 매핑 설정 ──────────────────────────────────────

export interface TeamMemberMapping {
  /** 전사에서 인식되는 이름 (예: "신영빈") */
  transcriptName: string;
  /** Notion 유저 ID */
  notionUserId?: string;
  /** Notion 유저 표시 이름 */
  notionUserName?: string;
}

export interface SavedWorkspaceConfig {
  /** 회의록 저장 상위 페이지 ID */
  meetingNotesParentId: string;
  /** 스프린트 보드 DB ID (선택) */
  kanbanDbId?: string;
  /** 액션 아이템 DB ID (선택) */
  actionItemsDbId?: string;
  /** 팀원 매핑 */
  teamMembers?: TeamMemberMapping[];
}

export interface WorkspaceConfigResponse {
  ok: boolean;
  config?: SavedWorkspaceConfig;
  error?: string;
}
