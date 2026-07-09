// utils.js — pure helpers, no dependencies

function parseDate(v) {
  if (!v) return null;
  v = String(v).trim();
  if (/^\d{8}$/.test(v)) return `${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}`;
  const m = v.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function stripHtml(s) {
  return (s || '').replace(/<[^>]+>/g, '').trim();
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
