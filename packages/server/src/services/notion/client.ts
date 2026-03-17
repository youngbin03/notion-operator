const NOTION_BASE_URL = 'https://api.notion.com/v1';
const NOTION_VERSION = '2026-03-11';

function getApiKey(): string {
  const key = process.env['NOTION_API_KEY'];
  if (!key) throw new Error('NOTION_API_KEY is required');
  return key;
}

function baseHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${getApiKey()}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };
}

export async function notionFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const url = `${NOTION_BASE_URL}${path}`;
  const headers = { ...baseHeaders(), ...(options.headers as Record<string, string> | undefined) };

  let attempt = 0;
  while (true) {
    attempt++;
    const res = await fetch(url, { ...options, headers });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('Retry-After') ?? '1');
      const waitMs = retryAfter * 1000;
      console.warn(`[notion] rate limited, retrying in ${retryAfter}s (attempt ${attempt})`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`[notion] ${res.status} ${res.statusText}: ${body}`);
    }

    return res.json() as Promise<T>;
  }
}
