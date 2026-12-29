/**
 * Filter Worker-supplied `extraBody` so gateway-owned routing, quota, and payload fields can never be
 * overridden (preventing msg_seq/msg_id hijack, chat_id cross-tenant sends, or media type confusion).
 */
export function pickAllowedExtra(
  extra: Record<string, unknown> | undefined,
  reservedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (!extra) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!reservedKeys.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}
