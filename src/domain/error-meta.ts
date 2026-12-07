/** Returns only the name and the string code of an error, so logs never carry its message, SQL or other properties. */
export function safeErrorMeta(error: unknown): { errorName: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorName: 'UnknownError' };
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? { errorName: error.name, errorCode: code } : { errorName: error.name };
}
