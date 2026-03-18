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

/** DB의 실제 속성명 매핑 (Notion API가 반환한 정확한 이름 + ID) */
export interface DbSchema {
  /** title 타입 속성 이름 (항상 존재) */
  titleProp: string;
  /** title 속성 ID */
  titlePropId?: string;
  /** 상태/진행 상태 속성 */
  statusProp?: {
    id?: string;
    name: string;
    valueType: 'status' | 'select';
    options?: string[];
  };
  /** 담당자 속성 (rich_text 또는 people) */
  assigneeProp?: { id?: string; name: string; valueType: 'rich_text' | 'people' };
  /** 날짜 속성 */
  dateProp?: string;
  /** 날짜 속성 ID */
  datePropId?: string;
  /** 우선순위 select 속성 이름 */
  priorityProp?: string;
  /** 우선순위 속성 ID */
  priorityPropId?: string;
  /** 우선순위 속성의 실제 옵션 목록 */
  priorityOptions?: string[];
}

export interface SavedWorkspaceConfig {
  /** 회의록 저장 상위 페이지 ID */
  meetingNotesParentId: string;
  /** 스프린트 보드 DB ID */
  kanbanDbId?: string;
  /** 스프린트 보드 data_source ID (row 생성 시 사용) */
  kanbanDataSourceId?: string;
  /** 스프린트 보드 DB 실제 속성 스키마 */
  kanbanDbSchema?: DbSchema;
  /** 액션 아이템 DB ID */
  actionItemsDbId?: string;
  /** 액션 아이템 data_source ID (row 생성 시 사용) */
  actionItemsDataSourceId?: string;
  /** 액션 아이템 DB 실제 속성 스키마 */
  actionItemsDbSchema?: DbSchema;
  /** 팀원 매핑 */
  teamMembers?: TeamMemberMapping[];
}

export interface WorkspaceConfigResponse {
  ok: boolean;
  config?: SavedWorkspaceConfig;
  error?: string;
}
