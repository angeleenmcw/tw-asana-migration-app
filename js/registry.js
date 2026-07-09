// registry.js — workspace-scoped caches for tags and custom fields
// Prevents duplicate creates across projects in the same migration run
// Depends on: state.js, api.js, ui.js

// Valid Asana tag colors (different from project status colors)
const ASANA_TAG_COLORS = [
  'dark-blue','dark-brown','dark-green','dark-orange','dark-pink',
  'dark-purple','dark-red','dark-teal','dark-warm-gray',
  'light-blue','light-green','light-orange','light-pink','light-purple',
  'light-red','light-teal','light-warm-gray','light-yellow','none'
];

// ── Tag registry ──────────────────────────────────────────
const tagRegistry = {};

async function loadWorkspaceTags() {
  try {
    const d = await asanaFetch(`/workspaces/${S.asanaWs}/tags?opt_fields=name,color&limit=100`);
    (d.data || []).forEach(t => { tagRegistry[t.name.toLowerCase()] = t.gid; });
    log('muted', `Tag registry: loaded ${Object.keys(tagRegistry).length} existing tag(s).`);
  } catch (e) {
    log('warn', `Could not load existing tags: ${e.message}`);
  }
}

async function getOrCreateTag(name) {
  const key = name.toLowerCase().trim();
  if (!key) return null;

  if (!tagRegistry[key]) {
    try {
      // Do NOT send color at all — avoids the color validation error entirely
      // Tags will use Asana's default color
      const t = await asanaPost('/tags', {
        workspace: S.asanaWs,
        name:      name.trim(),
      });
      tagRegistry[key] = t.data.gid;
      log('muted', `  + Tag created: ${name}`);
    } catch (e) {
      log('warn', `  Tag create failed (${name}): ${e.message}`);
      return null;
    }
  }

  return tagRegistry[key];
}

// ── Custom field registry ─────────────────────────────────
const cfRegistry = {};

async function loadWorkspaceCFs() {
  try {
    const d = await asanaFetch(`/workspaces/${S.asanaWs}/custom_fields?opt_fields=name,resource_subtype&limit=100`);
    (d.data || []).forEach(cf => { cfRegistry[cf.name.toLowerCase()] = cf.gid; });
    log('muted', `CF registry: loaded ${Object.keys(cfRegistry).length} existing custom field(s).`);
  } catch (e) {
    log('warn', `Could not load existing custom fields: ${e.message}`);
  }
}

async function getOrCreateCF(name, type = 'text') {
  const key = name.toLowerCase().trim();
  if (!key) return null;

  if (!cfRegistry[key]) {
    try {
      const cf = await asanaPost('/custom_fields', {
        workspace:        S.asanaWs,
        name:             name.trim(),
        resource_subtype: type,
      });
      cfRegistry[key] = cf.data.gid;
      log('muted', `  + Custom field created: ${name} (${type})`);
    } catch (e) {
      log('warn', `  CF create failed (${name}): ${e.message}`);
      return null;
    }
  }

  return cfRegistry[key];
}

// ── Reset between runs ────────────────────────────────────
function resetRegistries() {
  Object.keys(tagRegistry).forEach(k => delete tagRegistry[k]);
  Object.keys(cfRegistry).forEach(k => delete cfRegistry[k]);
}
