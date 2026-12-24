/** Escapes HTML special characters in template variables to prevent markup injection. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface RawTemplate {
  subject: string;
  body: string;
}

export interface RenderedTemplate {
  subject: string;
  html: string;
  text: string;
}

export function interpolate(text: string, variables: Record<string, string>, escape: boolean): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const raw = variables[name] ?? '';
    return escape ? escapeHtml(raw) : raw;
  });
}

/** Renders subject, HTML (with escaped variables), and plain text from a template. */
export function renderTemplate(template: RawTemplate, variables: Record<string, string>): RenderedTemplate {
  const subject = interpolate(template.subject, variables, false)
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const html = interpolate(template.body, variables, true);
  const text = interpolate(template.body, variables, false).replace(/<[^>]+>/g, '');
  return { subject, html, text };
}
