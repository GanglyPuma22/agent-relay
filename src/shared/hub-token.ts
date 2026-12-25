/** Hides Hub's own node logins (`hub_…`): the shared rules (agent/redact.ts) know them only behind "Bearer" or "token=". */
export function hideHubTokens(text: string): string {
  return text.replace(/hub_[A-Za-z0-9_-]{40,}/g, "[REDACTED:hub_token]");
}
