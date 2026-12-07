import { describe, expect, it } from 'vitest';
import { escapeHtml, renderTemplate } from '../src/domain/templates.js';

describe('templates', () => {
  it('escapes HTML special characters in variables', () => {
    expect(escapeHtml(`<script>alert("x'&")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&#39;&amp;&quot;)&lt;/script&gt;',
    );
  });

  it('renders HTML with escaped variables and strips newlines from subject', () => {
    const rendered = renderTemplate(
      {
        subject: 'Pedido #{{orderNumber}}\r\nBcc: evil@test',
        body: '<p>Hola {{name}}, pedido {{missing}}</p>',
      },
      { orderNumber: '42', name: '<b>Ana</b>' },
    );

    expect(rendered.subject).toBe('Pedido #42 Bcc: evil@test');
    expect(rendered.html).toBe('<p>Hola &lt;b&gt;Ana&lt;/b&gt;, pedido </p>');
    expect(rendered.text).toBe('Hola Ana, pedido ');
  });
});
