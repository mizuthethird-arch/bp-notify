/** The error text kept in notifications and events: a short code such as smtp_rcpt_550, or send_failed for anything else (a provider message may hold an address). */
export function safeSendError(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /^[a-z0-9_]{1,64}$/.test(text) ? text : 'send_failed';
}

/** Returns only the name and the string code of an error, so logs never carry its message, SQL or other properties. */
export function safeErrorMeta(error: unknown): { errorName: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorName: 'UnknownError' };
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? { errorName: error.name, errorCode: code } : { errorName: error.name };
}
