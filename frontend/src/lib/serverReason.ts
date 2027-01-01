/** The server's own reason of a refused request. */
export async function serverReason(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null) as { message?: unknown; error?: unknown } | null;
  for (const text of [body?.message, body?.error]) if (typeof text === 'string' && text.trim()) return text;
  return `${fallback} (HTTP ${res.status})`;
}
