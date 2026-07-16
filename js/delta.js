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

// ══════════════════════════════════════════════════════════
// UPDATE SYNC — reconcile an EXISTING Asana task against Teamwork.
// Add-only per sub-item: only pushes what differs / is missing.
// Called by migrateTask when a match is found (instead of skipping).
// ══════════════════════════════════════════════════════════

const syncStats = { fieldsUpdated:0, commentsAdded:0, attachmentsAdded:0, tagsAdded:0, completionChanged:0 };
function resetSyncStats() { Object.keys(syncStats).forEach(k => syncStats[k] = 0); }

// Format a Teamwork datetime to YYYY-MM-DD for embedding in comments.
function twDateStamp(c) {
  const raw = c['datetime'] || c['posted-on'] || c['created-on'] || c['createdAt'] || c['date'] || '';
  const d = parseDate(raw);
  return d || '';
}

// Build the canonical comment text we write to Asana (author + date + body).
// Matching future runs against this exact format is what makes dedup reliable.
function formatCommentText(author, dateStamp, body) {
  const who = author || 'Unknown';
  return dateStamp ? `[${who} · ${dateStamp}] ${body}` : `[${who}] ${body}`;
}

// Normalize a string for fuzzy comparison (whitespace/case-insensitive).
function normText(s) { return (s || '').toString().replace(/\s+/g, ' ').trim().toLowerCase(); }

// Fetch existing Asana stories (comments) for a task; return array of normalized bodies.
async function getExistingStoryTexts(taskGid) {
  try {
    const d = await asanaFetch(`/tasks/${taskGid}/stories?opt_fields=text,type,resource_subtype&limit=100`);
    return (d.data || [])
      .filter(s => s.type === 'comment' || s.resource_subtype === 'comment_added')
      .map(s => normText(s.text));
  } catch (e) { return []; }
}

// Fetch existing Asana attachment names for a task.
async function getExistingAttachmentNames(taskGid) {
  try {
    const d = await asanaFetch(`/attachments?parent=${taskGid}&opt_fields=name&limit=100`);
    return new Set((d.data || []).map(a => normText(a.name)));
  } catch (e) { return new Set(); }
}

// Fetch a task's current completion + custom field values for comparison.
async function getExistingTaskState(taskGid) {
  try {
    const d = await asanaFetch(`/tasks/${taskGid}?opt_fields=completed,custom_fields.name,custom_fields.display_value,custom_fields.enum_value.name,tags.name`);
    return d.data || {};
  } catch (e) { return {}; }
}

// ── Reconcile comments: add only those whose (author+date+text) fingerprint is absent ──
async function syncComments(twItem, taskGid) {
  let comments = [];
  try {
    const d = await twFetch(`/tasks/${twItem.id}/comments.json`);
    comments = d.comments || [];
  } catch (e) { return; }
  if (!comments.length) return;

  const existing = await getExistingStoryTexts(taskGid);
  const existingSet = new Set(existing);

  for (const c of comments) {
    const author = `${c['author-firstname']||''} ${c['author-lastname']||''}`.trim();
    const stamp  = twDateStamp(c);
    const body   = stripHtml(c.body || '');
    if (!body) continue;
    const text = formatCommentText(author, stamp, body);
    const fp   = normText(text);
    // Also treat the legacy format (author + text, no date) as a match so we
    // don't re-post comments migrated by the old code.
    const legacyFp = normText(`[${author||'Unknown'}] ${body}`);
    if (existingSet.has(fp) || existingSet.has(legacyFp)) continue;
    try {
      await asanaPost(`/tasks/${taskGid}/stories`, { text });
      existingSet.add(fp);
      syncStats.commentsAdded++;
      S.stats.comments++; updateStats();
    } catch (e) { log('warn', `        Sync comment failed: ${e.message}`); }
  }
}

// ── Reconcile attachments: add only files whose name is not already attached ──
async function syncAttachments(twItem, taskGid) {
  let files = [];
  try {
    const d = await twFetch(`/tasks/${twItem.id}/files.json`);
    files = d.files || [];
  } catch (e) { return; }
  if (!files.length) return;

  const existingNames = await getExistingAttachmentNames(taskGid);

  for (const att of files) {
    const downloadUrl = att.downloadURL || att.fileURL || att.download_url;
    const linkUrl     = att.url || att.externalUrl || att.external_url;
    const name        = att.name || att.fileName || 'attachment';
    if (existingNames.has(normText(name))) continue;   // already present
    const isLink = !downloadUrl && linkUrl;
    try {
      if (isLink) {
        await asanaPost(`/tasks/${taskGid}/stories`, { text: `[Link] ${name}: ${linkUrl}` });
      } else if (downloadUrl) {
        const blob = await fetch(downloadUrl, {
          headers: { 'Authorization': 'Basic ' + btoa(S.twKey + ':x') }
        }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); });
        await asanaUploadAttachment(taskGid, name, blob);
      }
      existingNames.add(normText(name));
      syncStats.attachmentsAdded++;
    } catch (e) { log('warn', `        Sync attachment "${name}" failed: ${e.message}`); }
  }
}

// ── Reconcile tags: add any missing (Asana dedups applied tags automatically) ──
async function syncTags(twItem, taskGid, existingTagNames) {
  const have = new Set((existingTagNames || []).map(normText));
  for (const tag of getTaskTags(twItem)) {
    const tagName = (tag.name || '').trim();
    if (!tagName || have.has(normText(tagName))) continue;
    try {
      const tgid = await getOrCreateTag(tagName);
      if (tgid) { await asanaPost(`/tasks/${taskGid}/addTag`, { tag: tgid }); syncStats.tagsAdded++; }
    } catch (e) { log('warn', `        Sync tag "${tagName}" failed: ${e.message}`); }
  }
}

// ── Reconcile completion: overwrite if Teamwork now differs from Asana ──
async function syncCompletion(twTask, taskGid, currentCompleted) {
  if (!S.opts.completion) return;
  const twCompleted = (twTask.completed === true || twTask.completed === 'yes' || twTask['completed'] === 1);
  if (twCompleted !== !!currentCompleted) {
    try {
      await asanaPut(`/tasks/${taskGid}`, { completed: twCompleted });
      syncStats.completionChanged++;
    } catch (e) { log('warn', `        Sync completion failed: ${e.message}`); }
  }
}

// ── Reconcile a single enum/text custom field: overwrite if different ──
async function syncCFValue(taskGid, cfGid, newValueGidOrText, currentDisplay, isEnum, newDisplay) {
  if (!cfGid) return;
  // Compare display values; skip the write if they already match.
  if (currentDisplay != null && normText(currentDisplay) === normText(newDisplay)) return;
  try {
    await asanaPut(`/tasks/${taskGid}`, { custom_fields: { [cfGid]: newValueGidOrText } });
    syncStats.fieldsUpdated++;
  } catch (e) { log('warn', `        Sync CF failed: ${e.message}`); }
}

// Master per-task reconciliation for an EXISTING task.
async function syncExistingTask(twTask, taskGid, workflowCF) {
  const state = await getExistingTaskState(taskGid);
  const cfDisplay = {};
  (state.custom_fields || []).forEach(cf => { cfDisplay[cf.name] = cf.display_value; });
  const tagNames = (state.tags || []).map(t => t.name);

  // Completion
  await syncCompletion(twTask, taskGid, state.completed);

  // Workflow Status / Priority / Stage (enum CFs) + native priority
  if (workflowCF) {
    const rawStatus = (twTask['status'] || twTask['taskStatus'] || twTask['task-status'] || '')
      .toString().toLowerCase().trim().replace(/[\s\-]+/g, '_');
    const workflowLabel = TW_TASK_STATUS_MAP[rawStatus] ||
      WORKFLOW_STATUS_OPTIONS.find(o => o.toLowerCase() === rawStatus.replace(/_/g,' '));
    if (workflowLabel && workflowCF.cfGid && workflowCF.enumMap[workflowLabel]) {
      await syncCFValue(taskGid, workflowCF.cfGid, workflowCF.enumMap[workflowLabel],
        cfDisplay[WORKFLOW_CF_NAME], true, workflowLabel);
    }
    const twPriority = (twTask['priority'] || '').toLowerCase().trim();
    const priorityLabel = { high:'High', medium:'Medium', low:'Low' }[twPriority];
    if (priorityLabel && workflowCF.priorityCfGid && workflowCF.priorityEnumMap[priorityLabel]) {
      await syncCFValue(taskGid, workflowCF.priorityCfGid, workflowCF.priorityEnumMap[priorityLabel],
        cfDisplay['Priority'], true, priorityLabel);
    }
    const twStage = (twTask['boardColumn'] && twTask['boardColumn']['name'])
      || twTask['board-column-name'] || twTask['columnName'] || '';
    if (twStage && workflowCF.stageCfGid) {
      const stageGid = await getOrCreateStageOption(twStage, workflowCF);
      if (stageGid) await syncCFValue(taskGid, workflowCF.stageCfGid, stageGid, cfDisplay['Stage'], true, twStage);
    }
  }

  // Comments, attachments, tags
  if (S.opts.comments)     await syncComments(twTask, taskGid);
  if (S.opts.attachments)  await syncAttachments(twTask, taskGid);
  if (S.opts.tags)         await syncTags(twTask, taskGid, tagNames);
}
