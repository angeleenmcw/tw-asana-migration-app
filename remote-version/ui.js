// utils.js — pure helpers, no dependencies

function parseDate(v) {
  if (!v) return null;
  v = String(v).trim();
  if (/^\d{8}$/.test(v)) return `${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}`;
  const m = v.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

// Convert HTML to plain text, preserving links as "text (url)"
function stripHtml(s) {
  if (!s) return '';
  return s
    // Convert <a href="url">text</a> → text (url)
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, (_, url, text) => {
      const t = text.replace(/<[^>]+>/g, '').trim();
      // If link text and URL are the same, just show the URL once
      if (t && t !== url && !url.includes(t)) return `${t} (${url})`;
      return url;
    })
    // Convert <br> and </p> to newlines
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    // Strip all remaining tags
    .replace(/<[^>]+>/g, '')
    // Decode common HTML entities
    .replace(/&amp;/g,  '&')
    .replace(/&lt;/g,   '<')
    .replace(/&gt;/g,   '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g,  "'")
    .replace(/&nbsp;/g, ' ')
    // Collapse excess whitespace/newlines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getTaskTags(twTask) {
  const raw = twTask.tags || {};
  if (Array.isArray(raw)) return raw;
  return raw.tag || [];
}

function initials(firstName, lastName) {
  return ((firstName || '')[0] || '') + ((lastName || '')[0] || '');
}
