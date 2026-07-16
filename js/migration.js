// migration.js — step 5: full migration orchestrator
// Depends on: state.js, api.js, registry.js, ui.js, utils.js, target.js

// Dynamically add new stage options to the Stage CF as they are encountered
async function getOrCreateStageOption(stageName, workflowCF) {
  if (!workflowCF || !workflowCF.stageCfGid) return null;
  if (workflowCF.stageEnumMap[stageName]) return workflowCF.stageEnumMap[stageName];
  try {
    const opt = await asanaPost(`/custom_fields/${workflowCF.stageCfGid}/enum_options`, {
      name: stageName, enabled: true, color: 'none',
    });
    workflowCF.stageEnumMap[stageName] = opt.data.gid;
    log('muted', `    + Stage option added: ${stageName}`);
    return opt.data.gid;
  } catch (e) {
    log('warn', `    Stage option "${stageName}" failed: ${e.message}`);
    return null;
  }
}
const TW_TASK_STATUS_MAP = {
  // Teamwork internal values → your workflow labels
  'new':               'New',
  'ready_to_work':     'Ready to Work',
  'readytowork':       'Ready to Work',
  'ready-to-work':     'Ready to Work',
  'open_questions':    'Open Questions',
  'openquestions':     'Open Questions',
  'open-questions':    'Open Questions',
  'in_progress':       'In Progress',
  'inprogress':        'In Progress',
  'in-progress':       'In Progress',
  'internal_review':   'Internal Review',
  'internalreview':    'Internal Review',
  'internal-review':   'Internal Review',
  'live_qa':           'Live QA',
  'liveqa':            'Live QA',
  'live-qa':           'Live QA',
  'traffic_to_buyers': 'Traffic to Buyers',
  'traffictobuyers':   'Traffic to Buyers',
  'traffic-to-buyers': 'Traffic to Buyers',
  'ready_to_launch':   'Ready to Launch',
  'readytolaunch':     'Ready to Launch',
  'ready-to-launch':   'Ready to Launch',
  'completed':         'Completed',
  'complete':          'Completed',
  'on_hold':           'On Hold',
  'onhold':            'On Hold',
  'on-hold':           'On Hold',
  'hold':              'On Hold',
  // Generic Teamwork defaults
  'active':            'In Progress',
  'reopened':          'Open Questions',
};

// Workflow status options to create in Asana
const WORKFLOW_STATUS_OPTIONS = [
  'New', 'Ready to Work', 'Open Questions', 'In Progress',
  'Internal Review', 'Live QA', 'Traffic to Buyers',
  'Ready to Launch', 'Completed', 'On Hold',
];

// Use a distinct name so we never collide with Asana's locked system "Status" field
const WORKFLOW_CF_NAME = 'Workflow Status';

// ── Helpers ───────────────────────────────────────────────

// Fetch all workspace custom fields once and cache them
let _workspaceCFCache = null;
async function getWorkspaceCFs() {
  if (_workspaceCFCache) return _workspaceCFCache;
  try {
    let all = [];
    let offset = null;
    do {
      const url = `/workspaces/${S.asanaWs}/custom_fields?opt_fields=name,resource_subtype,enum_options&limit=100`
        + (offset ? `&offset=${offset}` : '');
      const page = await asanaFetch(url);
      all = all.concat(page.data || []);
      offset = page.next_page && page.next_page.offset;
    } while (offset);
    _workspaceCFCache = all;
    return all;
  } catch (e) {
    log('warn', `  Could not fetch workspace CFs: ${e.message}`);
    return [];
  }
}

// Find an existing enum CF by name, or create it. Returns { cfGid, enumMap }.
async function findOrCreateEnumCF(name, options, colors) {
  const allCFs = await getWorkspaceCFs();
  const existing = allCFs.find(cf => cf.name === name && cf.resource_subtype === 'enum');

  if (existing) {
    const enumMap = {};
    (existing.enum_options || []).forEach(o => { enumMap[o.name] = o.gid; });
    log('muted', `  ✓ Found existing CF: "${name}" (${existing.gid})`);
    return { cfGid: existing.gid, enumMap };
  }

  // Not found — create it
  try {
    const cf = await asanaPost('/custom_fields', {
      workspace:        S.asanaWs,
      name,
      resource_subtype: 'enum',
      enum_options:     (options || []).map((optName, i) => ({
        name: optName, enabled: true, color: (colors && colors[i]) || 'none',
      })),
    });
    const enumMap = {};
    (cf.data.enum_options || []).forEach(o => { enumMap[o.name] = o.gid; });
    log('muted', `  ✓ Created CF: "${name}"`);
    // Invalidate cache so next call sees the new field
    _workspaceCFCache = null;
    return { cfGid: cf.data.gid, enumMap };
  } catch (e) {
    if (e.message && e.message.includes('duplicate_name')) {
      // Race condition — invalidate cache and search again
      _workspaceCFCache = null;
      const allCFs2 = await getWorkspaceCFs();
      const found2  = allCFs2.find(cf => cf.name === name && cf.resource_subtype === 'enum');
      if (found2) {
        const enumMap = {};
        (found2.enum_options || []).forEach(o => { enumMap[o.name] = o.gid; });
        log('muted', `  ✓ Found "${name}" on retry (${found2.gid})`);
        return { cfGid: found2.gid, enumMap };
      }
    }
    log('warn', `  Could not create CF "${name}": ${e.message}`);
    return null;
  }
}

// Attach a CF to a project (ignore if already attached)
async function attachCFToProject(cfGid, projectGid) {
  try {
    await asanaPost(`/projects/${projectGid}/addCustomFieldSetting`, {
      custom_field: cfGid, is_important: true,
    });
  } catch (e) { /* already attached — fine */ }
}

// Per-WORKSPACE singleton — created once per migration run
let workflowCFSingleton = null;

async function ensureWorkflowStatusCF(projectGid) {
  const ENUM_COLORS      = ['cool-gray','blue','yellow','blue-green','purple','green','orange','aqua','green','red'];
  const PRIORITY_OPTIONS = ['High', 'Medium', 'Low'];
  const PRIORITY_COLORS  = ['red', 'orange', 'blue'];

  // ── Already resolved — just attach to this new project ──
  if (workflowCFSingleton) {
    for (const cfGid of [
      workflowCFSingleton.cfGid,
      workflowCFSingleton.priorityCfGid,
      workflowCFSingleton.stageCfGid,
    ].filter(Boolean)) {
      await attachCFToProject(cfGid, projectGid);
    }
    return workflowCFSingleton;
  }

  // ── First project of this run — find or create all three CFs ──
  log('info', '  Setting up custom fields (Workflow Status, Priority, Stage)…');

  // 1. Workflow Status
  const wfResult = await findOrCreateEnumCF(
    WORKFLOW_CF_NAME, WORKFLOW_STATUS_OPTIONS, ENUM_COLORS
  );
  if (!wfResult) {
    log('warn', '  Workflow Status CF unavailable — status will not be migrated');
  }

  // 2. Priority — only if not already in workspace
  const priResult = await findOrCreateEnumCF('Priority', PRIORITY_OPTIONS, PRIORITY_COLORS);
  if (!priResult) {
    log('warn', '  Priority CF unavailable — priority will not be migrated');
  }

  // 3. Stage — start with no options; they are added dynamically as new stages appear
  const stageResult = await findOrCreateEnumCF('Stage', [], []);
  if (!stageResult) {
    log('warn', '  Stage CF unavailable — stage will not be migrated');
  }

  // Cache singleton
  workflowCFSingleton = {
    cfGid:          wfResult   ? wfResult.cfGid        : null,
    enumMap:        wfResult   ? wfResult.enumMap       : {},
    priorityCfGid:  priResult  ? priResult.cfGid        : null,
    priorityEnumMap:priResult  ? priResult.enumMap      : {},
    stageCfGid:     stageResult ? stageResult.cfGid     : null,
    stageEnumMap:   stageResult ? stageResult.enumMap   : {},
  };

  // Attach all three to the first project
  for (const cfGid of [
    workflowCFSingleton.cfGid,
    workflowCFSingleton.priorityCfGid,
    workflowCFSingleton.stageCfGid,
  ].filter(Boolean)) {
    await attachCFToProject(cfGid, projectGid);
  }

  return workflowCFSingleton;
}

// Asana project_statuses accept ONLY: green, yellow, red, blue
const TW_STATUS_MAP = {
  // Health colors
  'green':       { color: 'green',  text: 'On Track'    },
  'on_track':    { color: 'green',  text: 'On Track'    },
  'ontrack':     { color: 'green',  text: 'On Track'    },
  'amber':       { color: 'yellow', text: 'At Risk'     },
  'at_risk':     { color: 'yellow', text: 'At Risk'     },
  'atrisk':      { color: 'yellow', text: 'At Risk'     },
  'orange':      { color: 'yellow', text: 'At Risk'     },
  'yellow':      { color: 'yellow', text: 'At Risk'     },
  'red':         { color: 'red',    text: 'Off Track'   },
  'off_track':   { color: 'red',    text: 'Off Track'   },
  'offtrack':    { color: 'red',    text: 'Off Track'   },
  'late':        { color: 'red',    text: 'Late'        },
  'blue':        { color: 'blue',   text: 'In Progress' },
  'inprogress':  { color: 'blue',   text: 'In Progress' },
  'in_progress': { color: 'blue',   text: 'In Progress' },
  // Project state values Teamwork returns (map to sensible Asana colors)
  'active':      { color: 'green',  text: 'Active'      },
  'current':     { color: 'green',  text: 'Active'      },
  'started':     { color: 'blue',   text: 'In Progress' },
  'paused':      { color: 'yellow', text: 'On Hold'     },
  'hold':        { color: 'yellow', text: 'On Hold'     },
  'on_hold':     { color: 'yellow', text: 'On Hold'     },
  'onhold':      { color: 'yellow', text: 'On Hold'     },
  'completed':   { color: 'green',  text: 'Completed'   },
  'finished':    { color: 'green',  text: 'Completed'   },
  'archived':    { color: 'blue',   text: 'Archived'    },
  'deleted':     { color: 'red',    text: 'Deleted'     },
};

// Project status only accepts green/yellow/red/blue
function safeStatusColor(c) {
  return ['green','yellow','red','blue'].includes(c) ? c : 'blue';
}

// ── Entry point ───────────────────────────────────────────
async function startMigration() {
  S.aborted = false;
  S.logLines = [];
  S.stats = { projects: 0, tasks: 0, comments: 0, errors: 0, statusUpdates: 0 };
  resetRegistries();
  workflowCFSingleton   = null;
  _workspaceCFCache     = null;
  window._pendingDeps      = [];   // dependency queue
  window._taskGidRegistry  = {};   // TW task id → Asana task GID
  readOptions();

  document.getElementById('complete-card').style.display = 'none';
  document.getElementById('btn-abort').style.display = 'inline-flex';
  document.getElementById('btn-back-to-config').disabled = true;
  document.getElementById('log-wrap').innerHTML = '';
  document.getElementById('proj-progress-list').innerHTML = '';
  updateStats();
  unlockStep(4);
  document.getElementById('mig-sub').textContent = 'Preparing migration…';

  log('info', `Starting migration of ${S.selectedProjects.size} project(s)…`);
  setStage('Preparing…', 0);

  await loadWorkspaceTags();
  await loadWorkspaceCFs();

  // Portfolio
  let portfolioGid = null;
  // (delta pre-scan runs after portfolio is resolved — see below)
  if (S.currentTab === 'create') {
    log('info', `Creating portfolio "${S.newPortfolioName}"…`);
    try {
      const p = await asanaPost('/portfolios', {
        workspace: S.asanaWs, name: S.newPortfolioName,
        color: S.newPortfolioColor, public: false,
      });
      portfolioGid = p.data.gid;
      log('success', `Portfolio created: ${S.newPortfolioName}`);
    } catch (e) {
      log('error', `Portfolio failed: ${e.message}`);
      S.stats.errors++;
    }
  } else if (S.currentTab === 'existing') {
    portfolioGid = S.portfolioGid;
    log('info', `Using existing portfolio: ${portfolioGid}`);
  } else {
    log('info', 'Flat mode — no portfolio.');
  }

  // ── Delta pre-scan ────────────────────────────────────────
  // In delta mode, index everything already in the target so we can skip it.
  if (S.deltaMode) {
    log('section', '▸ Delta mode: sync. New items are created; existing items are updated with changes from Teamwork.');
    resetSyncStats();
    await buildDeltaIndex(portfolioGid);
  }

  const projectObjects = S.projects.filter(p => S.selectedProjects.has(String(p.id)));

  document.getElementById('proj-progress-list').innerHTML = projectObjects.map(p => `
    <div class="proj-prog-row" id="pprow-${p.id}">
      <div class="proj-prog-name">${esc(p.name)}</div>
      <div class="proj-prog-bar-bg"><div class="proj-prog-bar-fill" id="ppbar-${p.id}" style="width:0%"></div></div>
      <div class="proj-prog-status" id="ppstatus-${p.id}" style="color:var(--muted);">waiting</div>
    </div>`).join('');

  for (let pi = 0; pi < projectObjects.length; pi++) {
    if (S.aborted) break;
    const twProj = projectObjects[pi];
    setProjStatus(twProj.id, 'migrating…', 'var(--accent)');
    setStage(`Project ${pi+1}/${projectObjects.length}: ${twProj.name}`,
      Math.round((pi / projectObjects.length) * 100));
    log('section', `▸ Project: ${twProj.name} (id=${twProj.id})`);
    await migrateProject(twProj, portfolioGid);
    setProjStatus(twProj.id, 'done ✓', 'var(--success)');
    setProjBar(twProj.id, 100);
    S.stats.projects++;
    updateStats();
  }

  setStage('Complete', 100);
  document.getElementById('btn-abort').style.display = 'none';
  document.getElementById('btn-back-to-config').disabled = false;
  document.getElementById('complete-card').style.display = 'block';
  document.getElementById('mig-sub').textContent = S.aborted ? 'Migration aborted.' : 'All done!';
  document.getElementById('complete-sub').textContent =
    `Migrated ${S.stats.projects} project(s), ${S.stats.tasks} task(s), ` +
    `${S.stats.comments} comment(s), ${S.stats.statusUpdates} status update(s). ` +
    `${S.stats.errors} error(s).`;
  log('success', `Done. ${S.stats.tasks} tasks, ${S.stats.comments} comments, ${S.stats.statusUpdates} status updates, ${S.stats.errors} errors.`);
  if (S.deltaMode) {
    log('section', '▸ Delta summary (sync):');
    log('info', `  Projects: ${deltaStats.createdProjects} created, ${deltaStats.skippedProjects} already existed.`);
    log('info', `  Tasks: ${deltaStats.createdTasks} created, ${deltaStats.skippedTasks} existed (checked for updates).`);
    log('info', `  Updates applied: ${syncStats.fieldsUpdated} field(s), ${syncStats.completionChanged} completion change(s), `
      + `${syncStats.commentsAdded} comment(s), ${syncStats.attachmentsAdded} attachment(s), ${syncStats.tagsAdded} tag(s).`);
    if (deltaStats.weakMatches > 0)
      log('warn', `  ${deltaStats.weakMatches} weak match(es) by name only (no TW ID) — review these to confirm they are not false matches.`);
  }
}

function abortMigration() {
  S.aborted = true;
  log('warn', 'Aborting after current task…');
  document.getElementById('btn-abort').style.display = 'none';
}

// ── Project ───────────────────────────────────────────────
async function migrateProject(twProj, portfolioGid) {
  // User map
  const userMap = {};
  try {
    const d = await twFetch(`/projects/${twProj.id}/people.json`);
    (d.people || []).forEach(p => {
      const email = (p['email-address'] || '').toLowerCase();
      const agid  = S.asanaByEmail[email];
      if (agid) userMap[String(p.id)] = agid;
    });
  } catch (e) { log('warn', `  Members fetch failed: ${e.message}`); }

  // Create project
  let projectGid;
  // ── Delta: reuse an existing project instead of creating a duplicate ──
  if (S.deltaMode) {
    const hit = findExistingProject(twProj);
    if (hit) {
      projectGid = hit.gid;
      deltaStats.skippedProjects++;
      if (hit.weak) { deltaStats.weakMatches++; log('warn', `  ~ Project exists (name match, weak): ${twProj.name} → ${projectGid}`); }
      else          { log('muted', `  = Project exists (TW ID): ${twProj.name} → ${projectGid}`); }
    }
  }
  if (!projectGid) {
    try {
      const proj = await asanaPost('/projects', {
        workspace: S.asanaWs,
        name:      twProj.name,
        notes:     stripHtml(twProj.description || ''),
      });
      projectGid = proj.data.gid;
      log('success', `  Created: ${twProj.name} → ${projectGid}`);
      if (S.deltaMode) {
        deltaStats.createdProjects++;
        registerNewProject(twProj.id, twProj.name, projectGid);
        await stampTwId(projectGid, twProj.id, true);
      }
    } catch (e) {
      log('error', `  Project create failed "${twProj.name}": ${e.message}`);
      S.stats.errors++;
      return;
    }
  }

  if (portfolioGid) {
    try { await asanaPost(`/portfolios/${portfolioGid}/addItem`, { item: projectGid }); }
    catch (e) { log('warn', `  Portfolio add failed: ${e.message}`); }
  }

  const attachedCFs = new Set();

  // Create the workflow Status custom field on this project upfront
  let workflowCF = null;
  if (S.opts.statusUpdates) {
    workflowCF = await ensureWorkflowStatusCF(projectGid);
  }

  // Task lists → sections
  let taskLists = [];
  try {
    const d = await twFetch(`/projects/${twProj.id}/tasklists.json`);
    taskLists = d.tasklists || [];
  } catch (e) { log('warn', `  Tasklists fetch failed: ${e.message}`); }

  for (let si = 0; si < taskLists.length; si++) {
    if (S.aborted) return;
    const tl = taskLists[si];
    let sectionGid;
    // ── Delta: reuse existing section by name within this project ──
    if (S.deltaMode) {
      const existing = findExistingSection(projectGid, tl.name);
      if (existing) { sectionGid = existing; log('muted', `    = Section exists: ${tl.name}`); }
    }
    if (!sectionGid) {
      try {
        const sec = await asanaPost(`/projects/${projectGid}/sections`, { name: tl.name });
        sectionGid = sec.data.gid;
        log('info', `    § ${tl.name}`);
        if (S.deltaMode) registerNewSection(projectGid, tl.name, sectionGid);
      } catch (e) {
        log('error', `    Section failed "${tl.name}": ${e.message}`);
        S.stats.errors++;
        continue;
      }
    }

    // ── Fetch tasks — active + completed ─────────────────
    // /completedtasks.json ignores tasklistId and returns workspace-wide tasks.
    // The correct approach is the tasklist endpoint with includeCompletedTasks=yes
    // which returns all tasks for that specific list in one call.
    let tasks = [];
    try {
      if (S.opts.completion) {
        const d = await twFetch(
          `/tasklists/${tl.id}/tasks.json?nestSubTasks=yes&includeCompletedTasks=yes&nestSubTasks=yes`
        );
        tasks = d['todo-items'] || [];
        const completedCount = tasks.filter(t => t.completed === true || t.completed === 'yes').length;
        log('muted', `      ${tasks.length - completedCount} active + ${completedCount} completed`);
      } else {
        const d = await twFetch(`/tasklists/${tl.id}/tasks.json?nestSubTasks=yes`);
        tasks = d['todo-items'] || [];
      }
    } catch (e) {
      log('warn', `    Tasks fetch failed: ${e.message}`);
    }

    for (const twTask of tasks) {
      if (S.aborted) return;
      const taskGid = await migrateTask(
        twTask, projectGid, sectionGid, userMap, attachedCFs, null, workflowCF
      );
      // Register TW task id → Asana GID for dependency wiring
      if (taskGid) window._taskGidRegistry[String(twTask.id)] = taskGid;
    }

    // ── Wire dependencies for this section ────────────────
    await resolvePendingDependencies();

    setProjBar(twProj.id, Math.round(((si+1) / Math.max(taskLists.length,1)) * 85));
  }

  if (S.opts.milestones) await migrateMilestones(twProj.id, projectGid, userMap);
  if (S.opts.statusUpdates) await migrateProjectStatus(twProj, projectGid);
}

// ── Task ──────────────────────────────────────────────────
async function migrateTask(twTask, projectGid, sectionGid, userMap, attachedCFs, parentGid = null, workflowCF = null) {
  // ── Delta: if this task already exists, skip creation entirely ──
  // Return the existing gid so subtasks/dependencies still resolve against it.
  // Add-only: we do NOT update any fields on an existing task.
  if (S.deltaMode) {
    let hit;
    if (parentGid) {
      await ensureSubtaskScan(parentGid);
      hit = findExistingSubtaskSync(twTask, parentGid);
    } else {
      hit = findExistingTask(twTask, sectionGid);
    }
    if (hit) {
      deltaStats.skippedTasks++;
      if (hit.weak) {
        deltaStats.weakMatches++;
        log('warn', `      ~ Exists (name match, weak) — syncing updates: ${twTask.content || twTask.name || 'task'}`);
      } else {
        log('muted', `      = Exists (TW ID) — syncing updates: ${twTask.content || twTask.name || 'task'}`);
      }
      // Update-sync: reconcile fields/comments/attachments/tags that changed in Teamwork.
      try { await syncExistingTask(twTask, hit.gid, workflowCF); }
      catch (e) { log('warn', `        Sync failed: ${e.message}`); }
      return hit.gid;
    }
  }

  const name  = twTask.content || 'Untitled Task';
  const notes = stripHtml(twTask.description || '');
  const dueOn = parseDate(twTask['due-date'] || twTask.dueDate);

  // Completion — Teamwork uses boolean true or string "yes"
  const completed = S.opts.completion
    ? (twTask.completed === true || twTask.completed === 'yes' || twTask['completed'] === 1)
    : false;

  // Completed-on date — try all field name variants
  const completedOn = S.opts.completion
    ? parseDate(
        twTask['completed-on'] || twTask['completedOn'] ||
        twTask['completedOn']  || twTask['date-completed'] ||
        twTask['dateCompleted'] || twTask['last-changed-on'] || ''
      )
    : null;

  // Priority — Teamwork values: high, medium, low, none/""
  const twPriority = (twTask['priority'] || '').toLowerCase().trim();
  const asanaPriority = { high: 'high', medium: 'medium', low: 'low' }[twPriority] || null;

  // Stage — from Teamwork board column (boardColumn.name)
  const twStage = (twTask['boardColumn'] && twTask['boardColumn']['name'])
    || twTask['board-column-name'] || twTask['columnName'] || '';

  const assigneeGid = userMap[String(
    twTask['responsible-party-id'] || twTask['responsiblePartyId'] || ''
  )];

  let fullNotes = notes;
  if (completed && completedOn) {
    fullNotes = fullNotes
      ? `${fullNotes}\n\n[Completed on: ${completedOn}]`
      : `[Completed on: ${completedOn}]`;
  }

  let taskGid;
  try {
    let task;
    if (parentGid) {
      const p = { name, notes: fullNotes };
      if (dueOn)          p.due_on   = dueOn;
      if (assigneeGid)    p.assignee = assigneeGid;
      if (asanaPriority)  p.priority = asanaPriority; // Asana native priority field
      task = await asanaPost(`/tasks/${parentGid}/subtasks`, p);
    } else {
      const p = { workspace: S.asanaWs, projects: [projectGid], name, notes: fullNotes };
      if (dueOn)          p.due_on   = dueOn;
      if (assigneeGid)    p.assignee = assigneeGid;
      if (asanaPriority)  p.priority = asanaPriority;
      task = await asanaPost('/tasks', p);
      // Move to section BEFORE marking complete — section move resets completion
      await asanaPost(`/sections/${sectionGid}/addTask`, { task: task.data.gid });
    }
    taskGid = task.data.gid;

    // ── Mark complete via PUT after section placement ─────
    // Note: Asana does NOT allow setting completed_at via the API.
    // Setting completed:true is sufficient — Asana sets the timestamp automatically.
    if (completed) {
      try {
        await asanaPut(`/tasks/${taskGid}`, { completed: true });
      } catch (e) {
        log('warn', `        Mark complete failed "${name}": ${e.message}`);
      }
    }

    // ── Set Workflow Status custom field ──────────────────
    const rawStatus = (
      twTask['status'] || twTask['taskStatus'] || twTask['task-status'] || ''
    ).toString().toLowerCase().trim().replace(/[\s\-]+/g, '_');

    const workflowLabel = TW_TASK_STATUS_MAP[rawStatus] ||
      WORKFLOW_STATUS_OPTIONS.find(o => o.toLowerCase() === rawStatus.replace(/_/g,' '));

    if (workflowLabel && workflowCF && workflowCF.enumMap[workflowLabel]) {
      try {
        await asanaPut(`/tasks/${taskGid}`, {
          custom_fields: { [workflowCF.cfGid]: workflowCF.enumMap[workflowLabel] }
        });
        log('muted', `        Status: ${workflowLabel}`);
      } catch (e) {
        log('warn', `        Status CF set failed: ${e.message}`);
      }
    }

    // ── Set Priority custom field ─────────────────────────
    if (asanaPriority && workflowCF && workflowCF.priorityCfGid && workflowCF.priorityEnumMap) {
      const priorityLabel = { high: 'High', medium: 'Medium', low: 'Low' }[asanaPriority];
      const priorityOptionGid = workflowCF.priorityEnumMap[priorityLabel];
      if (priorityOptionGid) {
        try {
          await asanaPut(`/tasks/${taskGid}`, {
            custom_fields: { [workflowCF.priorityCfGid]: priorityOptionGid }
          });
          log('muted', `        Priority: ${priorityLabel}`);
        } catch (e) {
          log('warn', `        Priority CF set failed: ${e.message}`);
        }
      }
    }

    // ── Set Stage custom field ────────────────────────────
    if (twStage && workflowCF && workflowCF.stageCfGid) {
      const stageOptionGid = await getOrCreateStageOption(twStage, workflowCF);
      if (stageOptionGid) {
        try {
          await asanaPut(`/tasks/${taskGid}`, {
            custom_fields: { [workflowCF.stageCfGid]: stageOptionGid }
          });
          log('muted', `        Stage: ${twStage}`);
        } catch (e) {
          log('warn', `        Stage CF set failed: ${e.message}`);
        }
      }
    }

    S.stats.tasks++;
    updateStats();
    // ── Delta: stamp durable TW ID + register so re-runs recognize this task ──
    if (S.deltaMode) {
      deltaStats.createdTasks++;
      if (parentGid) registerNewSubtask(twTask.id, name, parentGid, taskGid);
      else registerNewTask(twTask.id, name, sectionGid, taskGid);
      await stampTwId(taskGid, twTask.id, false);
    }
    log('info', `      ✓ ${name}${completed ? ' ✅' : ''}${workflowLabel ? ' ['+workflowLabel+']' : ''}${asanaPriority ? ' ['+asanaPriority+']' : ''}${twStage ? ' ['+twStage+']' : ''}`);
  } catch (e) {
    log('error', `      ✗ "${name}": ${e.message}`);
    S.stats.errors++;
    return null;
  }

  if (S.opts.tags)         await applyTags(twTask, taskGid);
  if (S.opts.customfields) await applyCustomFields(twTask, taskGid, projectGid, attachedCFs);
  if (S.opts.comments)     await applyComments(twTask, taskGid);
  if (S.opts.attachments)  await applyAttachments(twTask, taskGid);

  // ── Subtasks ──────────────────────────────────────────────
  // Teamwork can return subtasks three different ways depending on plan/version:
  // 1. Nested in task object as task.subTasks['todo-items'] (nestSubTasks=yes)
  // 2. Via /tasks/{id}/subtasks.json  
  // 3. Via /tasks/{id}/tasks.json (older API versions)
  // Try all three — use whichever returns results first.

  let subs = [];

  // Method 1: nested in task object
  const nested = (twTask.subTasks || twTask['sub-tasks'] || {})['todo-items'] || [];
  if (nested.length) {
    subs = nested;
    log('muted', `        ${subs.length} subtask(s) found (nested)`);
  }

  // Method 2 & 3: explicit API fetch (always run — catches completed subtasks too)
  if (twTask.id && (!subs.length || S.opts.completion)) {
    let fetched = [];
    try {
      const r = await twFetch(`/tasks/${twTask.id}/subtasks.json?includeCompletedTasks=yes`);
      fetched = r['todo-items'] || r.tasks || r['subtasks'] || [];
    } catch (e) {
      try {
        const r2 = await twFetch(`/tasks/${twTask.id}/tasks.json?includeCompletedTasks=yes`);
        fetched = r2['todo-items'] || [];
      } catch (e2) { /* endpoint not available on this plan */ }
    }

    if (fetched.length) {
      if (!subs.length) {
        subs = fetched;
        log('muted', `        ${subs.length} subtask(s) fetched via API`);
      } else {
        // Merge: add any completed subtasks not in the nested list
        const existingIds = new Set(subs.map(s => String(s.id)));
        const extras = fetched.filter(s => !existingIds.has(String(s.id)));
        if (extras.length) {
          subs = [...subs, ...extras];
          log('muted', `        ${extras.length} additional completed subtask(s) merged`);
        }
      }
    }
  }

  // Migrate each subtask under this parent task
  for (const sub of subs) {
    if (S.aborted) return taskGid;
    const subGid = await migrateTask(
      sub, projectGid, sectionGid, userMap, attachedCFs, taskGid, workflowCF
    );
    if (subGid) window._taskGidRegistry[String(sub.id)] = subGid;
  }

  // ── Dependencies ─────────────────────────────────────────
  const predecessors = twTask['predecessors'] || twTask['dependencies'] || [];
  if (predecessors.length && taskGid) {
    if (!window._pendingDeps) window._pendingDeps = [];
    for (const pred of predecessors) {
      const predId = pred['id'] || pred['taskId'] || pred;
      if (predId) {
        window._pendingDeps.push({
          taskGid,
          dependsOnTwId: String(predId),
        });
      }
    }
  }

  return taskGid;
}

// ── Tags ──────────────────────────────────────────────────
async function applyTags(twItem, asanaTaskGid) {
  for (const tag of getTaskTags(twItem)) {
    const tagName = (tag.name || '').trim();
    if (!tagName) continue;
    try {
      const tgid = await getOrCreateTag(tagName);
      if (tgid) await asanaPost(`/tasks/${asanaTaskGid}/addTag`, { tag: tgid });
    } catch (e) {
      log('warn', `        Tag "${tagName}" failed: ${e.message}`);
    }
  }
}

// ── Custom fields ─────────────────────────────────────────
async function applyCustomFields(twItem, taskGid, projectGid, attachedCFs) {
  try {
    const d = await twFetch(`/tasks/${twItem.id}/customfields.json`);
    for (const f of (d.customFields || d.customfields || [])) {
      const fname = (f.name || f.customFieldName || '').trim();
      const fval  = String(f.value || f.customFieldValue || '').trim();
      if (!fname || !fval) continue;
      try {
        const cfGid = await getOrCreateCF(fname, 'text');
        if (!cfGid) continue;
        if (!attachedCFs.has(cfGid)) {
          try { await asanaPost(`/projects/${projectGid}/addCustomFieldSetting`, { custom_field: cfGid, is_important: false }); }
          catch (e) {}
          attachedCFs.add(cfGid);
        }
        await asanaPut(`/tasks/${taskGid}`, { custom_fields: { [cfGid]: fval } });
      } catch (e) {
        log('warn', `        CF "${fname}" failed: ${e.message}`);
      }
    }
  } catch (e) {}
}

// ── Comments ──────────────────────────────────────────────
async function applyComments(twItem, taskGid) {
  try {
    const d = await twFetch(`/tasks/${twItem.id}/comments.json`);
    for (const c of (d.comments || [])) {
      const author = `${c['author-firstname']||''} ${c['author-lastname']||''}`.trim();
      const rawDate = c['datetime'] || c['posted-on'] || c['created-on'] || c['createdAt'] || c['date'] || '';
      const stamp   = parseDate(rawDate) || '';
      const body    = stripHtml(c.body || '');
      const text    = stamp ? `[${author||'Unknown'} · ${stamp}] ${body}` : `[${author||'Unknown'}] ${body}`;
      await asanaPost(`/tasks/${taskGid}/stories`, { text });
      S.stats.comments++;
      updateStats();
    }
  } catch (e) { log('warn', `        Comments failed: ${e.message}`); }
}

// ── Attachments & links ───────────────────────────────────
async function applyAttachments(twItem, taskGid) {
  try {
    const d = await twFetch(`/tasks/${twItem.id}/files.json`);
    const files = d.files || [];

    for (const att of files) {
      const downloadUrl = att.downloadURL || att.fileURL || att.download_url;
      const linkUrl     = att.url || att.externalUrl || att.external_url;
      const name        = att.name || att.fileName || 'attachment';
      const isLink      = !downloadUrl && linkUrl;

      if (isLink) {
        // ── Linked URL — post as a task comment so it's visible ──
        try {
          const text = `[Link] ${name}: ${linkUrl}`;
          await asanaPost(`/tasks/${taskGid}/stories`, { text });
          log('info', `        🔗 Link: ${name} → ${linkUrl}`);
          S.stats.comments++;
          updateStats();
        } catch (e) {
          log('warn', `        Link "${name}" failed: ${e.message}`);
        }

      } else if (downloadUrl) {
        // ── Downloadable file — upload to Asana ──────────────────
        try {
          const blob = await fetch(downloadUrl, {
            headers: { 'Authorization': 'Basic ' + btoa(S.twKey + ':x') }
          }).then(r => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.blob();
          });
          await asanaUploadAttachment(taskGid, name, blob);
          log('info', `        ↑ ${name}`);
        } catch (e) {
          // If file download fails, fall back to posting the URL as a link comment
          if (linkUrl) {
            try {
              await asanaPost(`/tasks/${taskGid}/stories`, {
                text: `[Attachment — download failed, original link] ${name}: ${linkUrl}`
              });
              log('warn', `        ↑ ${name} — upload failed, link posted instead`);
            } catch (e2) {}
          } else {
            log('warn', `        Attachment "${name}" failed: ${e.message}`);
          }
        }
      }
    }
  } catch (e) {
    log('warn', `        Attachments/links fetch failed: ${e.message}`);
  }
}

// ── Milestones ────────────────────────────────────────────
async function migrateMilestones(twProjectId, asanaProjectGid, userMap) {
  let milestones = [];
  try {
    const d = await twFetch(`/projects/${twProjectId}/milestones.json`);
    milestones = d.milestones || [];
  } catch (e) { return; }
  if (!milestones.length) return;

  let msSectionGid;
  try {
    const sec = await asanaPost(`/projects/${asanaProjectGid}/sections`, { name: 'Milestones' });
    msSectionGid = sec.data.gid;
  } catch (e) { log('warn', `  Milestones section failed: ${e.message}`); return; }

  for (const ms of milestones) {
    if (S.aborted) return;
    try {
      const completed   = S.opts.completion ? (ms.completed === true || ms.completed === 'yes') : false;
      const dueOn       = parseDate(ms.deadline || ms['due-date']);
      const assigneeGid = userMap[String(ms['responsible-party-id'] || '')];
      const payload = {
        workspace: S.asanaWs, projects: [asanaProjectGid],
        name: ms.title || 'Milestone',
        notes: stripHtml(ms.description || ''),
        resource_subtype: 'milestone', completed,
      };
      if (dueOn)       payload.due_on   = dueOn;
      if (assigneeGid) payload.assignee = assigneeGid;
      const t = await asanaPost('/tasks', payload);
      await asanaPost(`/sections/${msSectionGid}/addTask`, { task: t.data.gid });
      if (S.opts.tags) {
        const msTags = Array.isArray(ms.tags) ? ms.tags : (ms.tags || {}).tag || [];
        for (const tag of msTags) {
          const tagName = (tag.name || '').trim();
          if (!tagName) continue;
          try { const tgid = await getOrCreateTag(tagName); if (tgid) await asanaPost(`/tasks/${t.data.gid}/addTag`, { tag: tgid }); } catch (e) {}
        }
      }
      S.stats.tasks++;
      updateStats();
      log('info', `    ✓ Milestone: ${ms.title}${completed ? ' ✅' : ''}`);
    } catch (e) {
      log('error', `    ✗ Milestone "${ms.title}": ${e.message}`);
      S.stats.errors++;
    }
  }
}

// ── Dependency resolution ─────────────────────────────────
// Called after each section's tasks are fully migrated.
// Wires up any predecessor relationships collected during task migration.
async function resolvePendingDependencies() {
  const pending = window._pendingDeps || [];
  if (!pending.length) return;

  let resolved = 0;
  let skipped  = 0;

  for (const dep of pending) {
    if (S.aborted) break;
    const dependsOnGid = window._taskGidRegistry[dep.dependsOnTwId];
    if (!dependsOnGid) { skipped++; continue; } // predecessor not yet migrated

    try {
      await asanaPost(`/tasks/${dep.taskGid}/addDependencies`, {
        dependencies: [dependsOnGid],
      });
      resolved++;
    } catch (e) {
      // Asana requires Business/Enterprise for dependencies — log warning not error
      if (e.message && e.message.includes('403')) {
        log('warn', `  Dependencies require Asana Business plan or above`);
        window._pendingDeps = []; // clear to avoid repeated 403s
        return;
      }
      // Cross-project dependency — not supported in Asana, skip silently
    }
  }

  window._pendingDeps = []; // clear after processing
  if (resolved > 0) log('muted', `  ✓ Wired ${resolved} dependency relationship(s)`);
  if (skipped  > 0) log('muted', `  ⚠ ${skipped} dependency predecessor(s) not found (cross-project or not migrated)`);
}
async function migrateProjectStatus(twProj, asanaProjectGid) {
  try {
    // Re-fetch full project record — summary list often omits status fields
    let fullProj = twProj;
    try {
      const pd = await twFetch(`/projects/${twProj.id}.json`);
      fullProj  = pd.project || twProj;
      // Log raw status-related fields so we can see what Teamwork returns
      const statusFields = {};
      ['status','sub-status','subStatus','health','replyStatus','boardData'].forEach(k => {
        if (fullProj[k] !== undefined) statusFields[k] = fullProj[k];
      });
      log('muted', `  TW status fields: ${JSON.stringify(statusFields)}`);
    } catch (e) {
      log('muted', `  Could not fetch full project: ${e.message}`);
    }

    // Try every possible field name and value variant
    const candidates = [
      fullProj['replyStatus'], fullProj['subStatus'], fullProj['sub-status'],
      fullProj['health'],      fullProj['status'],
      // boardData sometimes contains color
      fullProj['boardData'] && fullProj['boardData']['color'],
      fullProj['color'],
      fullProj['defaultPrivacy'],
    ].filter(v => v != null && v !== '' && typeof v === 'string');

    let mapped = null;
    for (const val of candidates) {
      const key = val.toString().toLowerCase().trim().replace(/[\s\-]+/g, '_');
      mapped = TW_STATUS_MAP[key] || TW_STATUS_MAP[val.toString().toLowerCase().trim()];
      if (mapped) break;
    }

    if (mapped) {
      try {
        await asanaPost(`/projects/${asanaProjectGid}/project_statuses`, {
          title: mapped.text,
          text:  `[Migrated from Teamwork] ${mapped.text}`,
          color: safeStatusColor(mapped.color),
        });
        S.stats.statusUpdates++;
        updateStats();
        log('success', `  ✓ Status: ${mapped.text}`);
      } catch (e) {
        log('warn', `  Status POST failed: ${e.message}`);
      }
    } else {
      log('warn', `  No status matched. Raw values: ${JSON.stringify(candidates)} — share this with the developer to add mapping.`);
    }

    // Written status update messages — try all known endpoints
    for (const endpoint of [
      `/projects/${twProj.id}/updatenotifications.json`,
      `/projects/${twProj.id}/updates.json`,
      `/projects/${twProj.id}/project-updates.json`,
    ]) {
      try {
        const ud = await twFetch(endpoint);
        const updates = ud['project-update-notifications'] || ud['projectUpdates']
          || ud['project-updates'] || ud['updates'] || ud['statuses'] || [];
        if (!updates.length) continue;
        log('muted', `  Found ${updates.length} status update(s)`);

        for (const u of updates.slice(0, 20)) {
          if (S.aborted) return;
          const rawColor  = (u['health'] || u['status'] || u['color'] || '').toLowerCase().replace(/[\s\-]+/g, '_');
          const uMapped   = TW_STATUS_MAP[rawColor] || { color: 'blue', text: 'Update' };
          const author    = u['author-fullname'] || u['authorFullName']
            || `${u['author-first-name']||''} ${u['author-last-name']||''}`.trim() || 'Unknown';
          const body      = stripHtml(u.message || u.text || u.body || u.description || u.content || '');
          const dateStr   = parseDate(u['date'] || u['datetime'] || u['created-at'] || u['createdAt'] || '') || '';
          if (!body) continue;
          try {
            await asanaPost(`/projects/${asanaProjectGid}/project_statuses`, {
              title: uMapped.text,
              text:  `[${author}${dateStr ? ' · '+dateStr : ''}]\n${body}`,
              color: safeStatusColor(uMapped.color),
            });
            S.stats.statusUpdates++;
            updateStats();
            log('muted', `    ✓ Update by ${author}`);
          } catch (e) {
            log('warn', `    Update POST failed: ${e.message}`);
          }
        }
        break; // stop after first successful endpoint
      } catch (e) { /* try next */ }
    }
  } catch (e) {
    log('warn', `  Status migration failed: ${e.message}`);
  }
}
