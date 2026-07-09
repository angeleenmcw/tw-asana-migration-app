// delta.js — add-only delta sync (Teamwork → Asana)
// Re-runnable: only creates what is missing; never modifies or duplicates existing items.
// Matches into the SAME portfolio, project, section. Depends on: state.js, api.js, ui.js, migration.js
//
// Strategy:
//   Primary match key  = "TW ID" text custom field stamped on every project/task at creation.
//   Fallback match key = name (case-insensitive), scoped to parent. Flagged as a weak match.
//
// When S.deltaMode is true, migration.js consults these helpers before creating anything.

const TW_ID_CF_NAME = 'TW ID';

// Cache: the workspace-level "TW ID" custom field gid (used to tag + to read back)
let _twIdCfGid = null;

// Lookup maps built during the pre-scan
const deltaIndex = {
  projectsByTwId:   {},   // twId  → asana project gid
  projectsByName:   {},   // lname → asana project gid
  sectionsByName:   {},   // `${projectGid}::${lname}` → section gid
  tasksByTwId:      {},   // twId  → asana task gid
  tasksByNameSect:  {},   // `${sectionGid}::${lname}` → asana task gid
  subtasksByTwId:   {},   // twId  → asana subtask gid
  subtasksByName:   {},   // `${parentGid}::${lname}` → subtask gid
};

const deltaStats = { createdProjects:0, skippedProjects:0, createdTasks:0, skippedTasks:0, weakMatches:0 };

function resetDeltaIndex() {
  Object.keys(deltaIndex).forEach(k => { deltaIndex[k] = {}; });
  Object.keys(deltaStats).forEach(k => { deltaStats[k] = 0; });
}

const lc = s => (s || '').toString().trim().toLowerCase();

// Ensure the workspace has a "TW ID" text custom field; cache its gid.
async function ensureTwIdCF() {
  if (_twIdCfGid) return _twIdCfGid;
  // getOrCreateCF is defined in registry.js and creates a text CF by name
  _twIdCfGid = await getOrCreateCF(TW_ID_CF_NAME, 'text');
  if (_twIdCfGid) log('muted', `Delta: "${TW_ID_CF_NAME}" custom field ready (${_twIdCfGid}).`);
  else log('warn', 'Delta: could not create "TW ID" field — falling back to name matching only.');
  return _twIdCfGid;
}

// Stamp a Teamwork id onto an Asana task or project (best-effort; never throws).
async function stampTwId(resourceGid, twId, isProject = false) {
  if (!twId) return;
  const cfGid = await ensureTwIdCF();
  if (!cfGid) return;
  try {
    if (isProject) {
      // Attach the CF to the project first, then set the value
      try { await asanaPost(`/projects/${resourceGid}/addCustomFieldSetting`, { custom_field: cfGid, is_important: false }); }
      catch (e) { /* already attached */ }
      await asanaPut(`/projects/${resourceGid}`, { custom_fields: { [cfGid]: String(twId) } });
    } else {
      await asanaPut(`/tasks/${resourceGid}`, { custom_fields: { [cfGid]: String(twId) } });
    }
  } catch (e) {
    log('warn', `Delta: failed to stamp TW ID ${twId}: ${e.message}`);
  }
}

// ── Pre-scan: read what already exists in the target portfolio/projects ──
async function buildDeltaIndex(portfolioGid) {
  resetDeltaIndex();
  const cfGid = await ensureTwIdCF();
  log('info', 'Delta: scanning existing Asana items…');

  // 1. Existing projects — from portfolio if provided, else workspace projects
  let projects = [];
  try {
    if (portfolioGid) {
      const d = await asanaFetch(`/portfolios/${portfolioGid}/items?opt_fields=name,resource_type,custom_fields.name,custom_fields.display_value&limit=100`);
      projects = (d.data || []).filter(i => i.resource_type === 'project');
    } else {
      const d = await asanaFetch(`/projects?workspace=${S.asanaWs}&opt_fields=name,custom_fields.name,custom_fields.display_value&limit=100`);
      projects = d.data || [];
    }
  } catch (e) { log('warn', `Delta: project scan failed: ${e.message}`); }

  for (const p of projects) {
    deltaIndex.projectsByName[lc(p.name)] = p.gid;
    const twid = readTwIdFromCFs(p.custom_fields);
    if (twid) deltaIndex.projectsByTwId[twid] = p.gid;

    // 2. Sections in each existing project
    try {
      const sd = await asanaFetch(`/projects/${p.gid}/sections?opt_fields=name&limit=100`);
      for (const s of (sd.data || [])) {
        deltaIndex.sectionsByName[`${p.gid}::${lc(s.name)}`] = s.gid;
      }
    } catch (e) { /* ignore */ }

    // 3. Tasks in each existing project (top-level; subtasks scanned lazily on match)
    try {
      let offset = null;
      do {
        const url = `/projects/${p.gid}/tasks?opt_fields=name,memberships.section.gid,custom_fields.name,custom_fields.display_value&limit=100`
          + (offset ? `&offset=${offset}` : '');
        const td = await asanaFetch(url);
        for (const t of (td.data || [])) {
          const twid = readTwIdFromCFs(t.custom_fields);
          if (twid) deltaIndex.tasksByTwId[twid] = t.gid;
          const sectGid = (t.memberships && t.memberships[0] && t.memberships[0].section && t.memberships[0].section.gid) || '';
          deltaIndex.tasksByNameSect[`${sectGid}::${lc(t.name)}`] = t.gid;
        }
        offset = td.next_page && td.next_page.offset;
      } while (offset);
    } catch (e) { /* ignore */ }
  }

  log('success', `Delta: indexed ${Object.keys(deltaIndex.projectsByName).length} project(s), `
    + `${Object.keys(deltaIndex.tasksByNameSect).length} task(s). `
    + `${Object.keys(deltaIndex.tasksByTwId).length} carried a TW ID.`);
}

function readTwIdFromCFs(cfs) {
  if (!Array.isArray(cfs)) return null;
  const f = cfs.find(c => c && c.name === TW_ID_CF_NAME);
  const v = f && (f.display_value || f.text_value);
  return v ? String(v).trim() : null;
}

// ── Lookups used by migration.js ──
// Returns existing project gid if present (by TW id, then name), else null.
function findExistingProject(twProj) {
  const byId = deltaIndex.projectsByTwId[String(twProj.id)];
  if (byId) return { gid: byId, weak: false };
  const byName = deltaIndex.projectsByName[lc(twProj.name)];
  if (byName) return { gid: byName, weak: true };
  return null;
}

function findExistingSection(projectGid, sectionName) {
  const gid = deltaIndex.sectionsByName[`${projectGid}::${lc(sectionName)}`];
  return gid || null;
}

// Returns existing task gid if present (by TW id, then name+section), else null.
function findExistingTask(twTask, sectionGid) {
  const byId = deltaIndex.tasksByTwId[String(twTask.id)];
  if (byId) return { gid: byId, weak: false };
  const nm = twTask.content || twTask.name || '';
  const byName = deltaIndex.tasksByNameSect[`${sectionGid}::${lc(nm)}`];
  if (byName) return { gid: byName, weak: true };
  return null;
}

// Subtasks are scanned lazily: the first time we look under a given parent,
// fetch that parent's existing subtasks and cache them.
const _subtaskScanned = {};
async function ensureSubtaskScan(parentGid) {
  if (_subtaskScanned[parentGid]) return;
  _subtaskScanned[parentGid] = true;
  try {
    const d = await asanaFetch(`/tasks/${parentGid}/subtasks?opt_fields=name,custom_fields.name,custom_fields.display_value&limit=100`);
    for (const s of (d.data || [])) {
      const twid = readTwIdFromCFs(s.custom_fields);
      if (twid) deltaIndex.subtasksByTwId[twid] = s.gid;
      deltaIndex.subtasksByName[`${parentGid}::${lc(s.name)}`] = s.gid;
    }
  } catch (e) { /* ignore */ }
}

// NOTE: async — migration.js awaits this via findExistingSubtask wrapper below.
function findExistingSubtaskSync(twTask, parentGid) {
  const byId = deltaIndex.subtasksByTwId[String(twTask.id)];
  if (byId) return { gid: byId, weak: false };
  const nm = twTask.content || twTask.name || '';
  const byName = deltaIndex.subtasksByName[`${parentGid}::${lc(nm)}`];
  if (byName) return { gid: byName, weak: true };
  return null;
}

// Register a freshly created item so later items in the same run match against it too.
function registerNewProject(twId, name, gid) {
  if (twId) deltaIndex.projectsByTwId[String(twId)] = gid;
  deltaIndex.projectsByName[lc(name)] = gid;
}
function registerNewSection(projectGid, name, gid) {
  deltaIndex.sectionsByName[`${projectGid}::${lc(name)}`] = gid;
}
function registerNewTask(twId, name, sectionGid, gid) {
  if (twId) deltaIndex.tasksByTwId[String(twId)] = gid;
  deltaIndex.tasksByNameSect[`${sectionGid}::${lc(name)}`] = gid;
}
function registerNewSubtask(twId, name, parentGid, gid) {
  if (twId) deltaIndex.subtasksByTwId[String(twId)] = gid;
  deltaIndex.subtasksByName[`${parentGid}::${lc(name)}`] = gid;
}
