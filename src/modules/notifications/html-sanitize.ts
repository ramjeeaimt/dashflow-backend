/**
 * Small HTML cleaner for email bodies and templates typed in the website.
 * No package: it removes the parts that run code (script and similar tags,
 * on* handlers, javascript:/vbscript:/data:text URLs, srcdoc) and keeps the
 * rest, so tables, inline styles and images in email layouts still work.
 * It is a filter, not a full parser: the website should still preview
 * template HTML in a sandboxed frame.
 */
const DANGEROUS_TAGS = 'script|iframe|frame|frameset|object|embed|applet|base|meta|link|form|noscript|template|portal';

export function sanitizeHtml(input: unknown): string {
    let html = String(input ?? '');
    // Strip NUL and other control characters that browsers ignore inside tags.
    html = html.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
    // Whole dangerous elements with their content, then any leftover open/close tags.
    const pair = new RegExp(`<\\s*(${DANGEROUS_TAGS})\\b[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`, 'gi');
    const single = new RegExp(`<\\s*\\/?\\s*(${DANGEROUS_TAGS})\\b[^>]*>`, 'gi');
    let before: string;
    do {
        before = html;
        html = html.replace(pair, '').replace(single, '');
    } while (html !== before);
    // Event handlers: onclick=, onload=, onerror= ... (quoted or not).
    html = html.replace(/([\s/"'])on[a-z0-9_-]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '$1');
    // srcdoc runs a whole page inside an element.
    html = html.replace(/\ssrcdoc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ' ');
    // URL attributes that would run script.
    html = html.replace(
        /(\s(?:href|src|action|formaction|xlink:href|background|poster|data|lowsrc|dynsrc)\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi,
        (_match, attr: string, value: string) => (isUnsafeUrl(value) ? `${attr}"#"` : `${attr}${value}`),
    );
    // CSS expression() and javascript: inside style attributes.
    html = html.replace(/expression\s*\(/gi, '(').replace(/url\s*\(\s*(['"]?)\s*javascript:/gi, 'url($1#');
    return html;
}

/** True for javascript:, vbscript: and data: URLs other than images. */
export function isUnsafeUrl(raw: unknown): boolean {
    let value = String(raw ?? '').trim().replace(/^["']|["']$/g, '');
    value = value
        .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);?/g, (_m, dec) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/&colon;/gi, ':')
        .replace(/&tab;|&newline;/gi, '')
        .replace(/[\s\u0000-\u001F]+/g, '')
        .toLowerCase();
    if (value.startsWith('javascript:') || value.startsWith('vbscript:')) return true;
    if (value.startsWith('data:') && !/^data:image\/(png|jpe?g|gif|webp|bmp);/.test(value)) return true;
    return false;
}

/** A link field (signature website, meeting link): only http(s), mailto, tel or relative. */
export function safeLink(raw: unknown): string {
    const value = String(raw ?? '').trim();
    if (!value) return value;
    if (isUnsafeUrl(value)) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^(https?|mailto|tel):/i.test(value)) return '';
    return value;
}
