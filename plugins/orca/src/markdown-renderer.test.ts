import { describe, expect, it } from 'vitest'
import { escapeMarkdownHtml, renderSafeMarkdown } from './markdown-renderer'

describe('renderSafeMarkdown (XSS-safe Docs viewer renderer)', () => {
  it('escapes HTML entities strictly', () => {
    expect(escapeMarkdownHtml('<img src=x onerror="alert(1)"> & \'test\'')).toBe(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;test&#39;',
    )
  })

  it('renders headings, paragraphs, inline formatting, lists, checkboxes, blockquotes, rules, and code blocks', () => {
    const md = [
      '# Architecture Overview',
      '',
      'Use **strict** *sanitization*, ~~legacy~~, and `orca.panels.handle`.',
      '',
      '## Checklist',
      '- [x] Sanitize Markdown',
      '- [ ] Add inline editing',
      '',
      '- Bullet one',
      '- Bullet two',
      '',
      '1. First step',
      '2. Second step',
      '',
      '> Keep the sidebar strictly read-only.',
      '',
      '---',
      '',
      '```ts',
      'const safe = "<script>alert(1)</script>"',
      '```',
    ].join('\n')

    const html = renderSafeMarkdown(md)
    expect(html).toContain('<h1 class="md-h md-h1">Architecture Overview</h1>')
    expect(html).toContain('<strong>strict</strong>')
    expect(html).toContain('<em>sanitization</em>')
    expect(html).toContain('<del>legacy</del>')
    expect(html).toContain('<code class="md-code">orca.panels.handle</code>')
    expect(html).toContain('<h2 class="md-h md-h2">Checklist</h2>')
    expect(html).toContain('type="checkbox" class="md-checkbox" disabled checked')
    expect(html).toContain('type="checkbox" class="md-checkbox" disabled aria-label="Incomplete')
    expect(html).toContain('<li>Bullet one</li>')
    expect(html).toContain('<ol class="md-list md-ol"><li>First step</li><li>Second step</li></ol>')
    expect(html).toContain(
      '<blockquote class="md-quote">Keep the sidebar strictly read-only.</blockquote>',
    )
    expect(html).toContain('<hr class="md-hr" />')
    expect(html).toContain('<div class="md-code-lang mono">ts</div>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
  })

  it('blocks raw HTML, script tags, event handlers, and unsafe link schemes (XSS hardening)', () => {
    const malicious = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)" />',
      '<svg onload="alert(2)"></svg>',
      '[Click me](javascript:alert(1))',
      '[Data link](data:text/html,<script>alert(1)</script>)',
      '[VB link](vbscript:msgbox(1))',
      '[File link](file:///etc/passwd)',
      '[Cred link](https://user:pass@example.com/secret)',
      '[Safe link](https://gosupersonic.sh/docs/orca)',
    ].join('\n\n')

    const html = renderSafeMarkdown(malicious)
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<svg')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('data:text/html')
    expect(html).not.toContain('vbscript:')
    expect(html).not.toContain('file:///')
    expect(html).not.toContain('user:pass@')

    // Escaped text preserved safely
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    expect(html).toContain('Click me')

    // Safe https link routed via data-action="open-link"
    expect(html).toContain(
      '<a href="https://gosupersonic.sh/docs/orca" class="md-link" data-action="open-link" data-url="https://gosupersonic.sh/docs/orca" rel="noopener noreferrer">Safe link</a>',
    )
  })
})
