// dryrun.js — dry run mode: reads from Teamwork, writes nothing to Asana
// Covers: tags (tasks/subtasks/milestones), completion status, status updates
// Depends on: state.js, api.js, ui.js, utils.js, target.js, registry.js

const DR_STATUS_MAP = {
  'green':     'On Track',    'on_track':  'On Track',
  'amber':     'At Risk',     'at_risk':   'At Risk',   'orange': 'At Risk',
  'red':       'Off Track',   'off_track': 'Off Track', 'late':   'Late',
  'blue':      'In Progress',
};

// ── Entry point ───────────────────────────────────────────
async function startDryRun() {
  S.dryRun = true;
  S.aborted = false;
  S.logLines = [];
  S.dryRunReport = [];
  S.stats = { projects: 0, tasks: 0, comments: 0, errors: 0, statusUpdates: 0 };

  readOptions();

  document.getElementById('complete-card').style.display = 'none';
  document.getElementById('btn-abort').style.display = 'inline-flex';
  document.getElementById('btn-back-to-config').disabled = true;
  document.getElementById('dry-run-report-wrap').style.display = 'none';
  document.getElementById('log-wrap').innerHTML = '';
  document.getElementById('proj-progress-list').innerHTML = '';
  updateStats();
  unlockStep(4);

  document.getElementById('mig-sub').innerHTML =
    '<span style="color:var(--warning);font-weight:500;">🔍 Dry run — reading Teamwork only, nothing will be written to Asana</span>';

  log('warn', '═══ DRY RUN MODE — no changes will be made to Asana ═══');
  log('info', `Scanning ${S.selectedProjects.size} project(s)…`);
  setStage('Scanning…', 0);

  if (S.currentTab === 'create') {
    drRecord('portfolio', S.newPortfolioName, null, { color: S.newPortfolioColor });
    log('info', `Would create portfolio: "${S.newPortfolioName}" (${S.newPortfolioColor})`);
  } else if (S.currentTab === 'existing') {
    log('info', `Would add to existing portfolio: ${S.portfolioGid}`);
  } else {
    log('info', 'Flat mode — no portfolio would be created.');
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
    setProjStatus(twProj.id, 'scanning…', 'var(--warning)');
    setStage(`Scanning ${pi + 1}/${projectObjects.length}: ${twProj.name}`,
      Math.round((pi / projectObjects.length) * 100));
    log('section', `▸ Project: ${twProj.name} (id=${twProj.id})`);

    await dryRunProject(twProj);

    setProjStatus(twProj.id, 'scanned ✓', 'var(--success)');
    setProjBar(twProj.id, 100);
    S.stats.projects++;
    updateStats();
  }

  setStage('Scan complete', 100);
  document.getElementById('btn-abort').style.display = 'none';
  document.getElementById('btn-back-to-config').disabled = false;

  renderDryRunReport();

  const card = document.getElementById('complete-card');
  card.style.display = 'block';
  card.style.background = 'rgba(245,158,11,0.06)';
  card.style.borderColor = 'rgba(245,158,11,0.2)';
  document.getElementById('complete-icon').textContent = '🔍';
  document.getElementById('complete-title').textContent = 'Dry run complete';
  document.getElementById('complete-title').style.color = 'var(--warning)';
  document.getElementById('complete-sub').textContent =
    `Would migrate ${S.stats.projects} project(s), ~${S.stats.tasks} task(s), ` +
    `~${S.stats.comments} comment(s), ~${S.stats.statusUpdates} status update(s). ` +
    `${S.stats.errors} issue(s) detected.`;

  log('warn', '═══ Dry run complete. Review the report, then run the real migration. ═══');
  S.dryRun = false;
}

// ── Record a would-be write ───────────────────────────────
function drRecord(type, name, parent, details = {}) {
  S.dryRunReport.push({ type, name, parent, details });
}

// ── Project dry scan ──────────────────────────────────────
async function dryRunProject(twProj) {
  const portfolioName = S.currentTab === 'create' ? S.newPortfolioName : (S.portfolioGid || 'existing');
  drRecord('project', twProj.name, portfolioName, { twId: twProj.id });
  log('info', `  Would create project: "${twProj.name}"`);

  // User map
  const userMap = {};
  const unmatchedUsers = [];
  try {
    const d = await twFetch(`/projects/${twProj.id}/people.json`);
    (d.people || []).forEach(p => {
      const email = (p['email-address'] || '').toLowerCase();
      const agid  = S.asanaByEmail[email];
      if (agid) userMap[String(p.id)] = agid;
      else unmatchedUsers.push(`${p['first-name']} ${p['last-name']} (${email})`);
    });
  } catch (e) {}

  if (unmatchedUsers.length) {
    log('warn', `  Unmatched users (will be unassigned): ${unmatchedUsers.join(', ')}`);
  }

  // Task lists
  let taskLists = [];
  try {
    const d = await twFetch(`/projects/${twProj.id}/tasklists.json`);
    taskLists = d.tasklists || [];
  } catch (e) {
    log('warn', `  Could not fetch task lists: ${e.message}`);
  }

  for (let si = 0; si < taskLists.length; si++) {
    if (S.aborted) return;
    const tl = taskLists[si];
    drRecord('section', tl.name, twProj.name, {});
    log('info', `    Section: "${tl.name}"`);

    let tasks = [];
    try {
      const d = await twFetch(`/tasklists/${tl.id}/tasks.json?nestSubTasks=yes`);
      tasks = d['todo-items'] || [];
    } catch (e) {}

    for (const twTask of tasks) {
      if (S.aborted) return;
      await dryRunTask(twTask, twProj.name, tl.name, userMap, 0);
    }

    setProjBar(twProj.id, Math.round(((si + 1) / Math.max(taskLists.length, 1)) * 80));
  }

  // Milestones
  if (S.opts.milestones) {
    await dryRunMilestones(twProj);
  }

  // Status updates
  if (S.opts.statusUpdates) {
    await dryRunStatusUpdates(twProj);
  }
}

// ── Task dry scan ─────────────────────────────────────────
async function dryRunTask(twTask, projectName, sectionName, userMap, depth) {
  const name        = twTask.content || 'Untitled Task';
  const dueOn       = parseDate(twTask['due-date'] || twTask.dueDate);
  const completed   = S.opts.completion ? (twTask.completed || false) : false;
  const completedOn = S.opts.completion ? parseDate(twTask['completed-on'] || twTask.completedOn) : null;
  const assigneeGid = userMap[String(twTask['responsible-party-id'] || '')];
  const indent      = '  '.repeat(depth + 3);

  drRecord(depth === 0 ? 'task' : 'subtask', name, sectionName, {
    dueOn, completed, completedOn,
    assignee: assigneeGid ? 'matched' : 'unassigned',
  });

  S.stats.tasks++;
  updateStats();

  const completedBadge = completed ? ' ✅' : '';
  const duePart        = dueOn ? ` (due ${dueOn})` : '';
  const assignPart     = !assigneeGid ? ' ⚠ unassigned' : '';
  log('info', `${indent}${depth > 0 ? '↳ ' : ''}Task: "${name}"${completedBadge}${duePart}${assignPart}`);

  if (completed && completedOn) {
    log('muted', `${indent}  Completed on: ${completedOn}`);
  }

  // Tags on tasks AND subtasks
  if (S.opts.tags) {
    const tags = getTaskTags(twTask);
    if (tags.length) {
      log('muted', `${indent}  Tags: ${tags.map(t => t.name).filter(Boolean).join(', ')}`);
    }
  }

  // Custom fields
  if (S.opts.customfields) {
    try {
      const d = await twFetch(`/tasks/${twTask.id}/customfields.json`);
      const fields = (d.customFields || d.customfields || []).filter(f => f.value || f.customFieldValue);
      if (fields.length) {
        log('muted', `${indent}  Custom fields: ${fields.map(f =>
          `${f.name || f.customFieldName}="${f.value || f.customFieldValue}"`).join(', ')}`);
      }
    } catch (e) {}
  }

  // Comments count
  if (S.opts.comments) {
    try {
      const d = await twFetch(`/tasks/${twTask.id}/comments.json`);
      const count = (d.comments || []).length;
      if (count) {
        S.stats.comments += count;
        updateStats();
        log('muted', `${indent}  ${count} comment(s)`);
      }
    } catch (e) {}
  }

  // Attachments count
  if (S.opts.attachments) {
    try {
      const d = await twFetch(`/tasks/${twTask.id}/files.json`);
      const files = d.files || [];
      if (files.length) {
        log('muted', `${indent}  ${files.length} attachment(s): ${files.map(f => f.name).join(', ')}`);
      }
    } catch (e) {}
  }

  // Subtasks (recursive)
  const subs = (twTask.subTasks || {})['todo-items'] || [];
  for (const sub of subs) {
    if (S.aborted) return;
    await dryRunTask(sub, projectName, sectionName, userMap, depth + 1);
  }
}

// ── Milestones dry scan ───────────────────────────────────
async function dryRunMilestones(twProj) {
  try {
    const d = await twFetch(`/projects/${twProj.id}/milestones.json`);
    const milestones = d.milestones || [];
    if (!milestones.length) return;

    drRecord('section', 'Milestones', twProj.name, { auto: true });
    log('info', `    Section: "Milestones" (auto-created)`);

    for (const ms of milestones) {
      const completed   = S.opts.completion ? (ms.completed || false) : false;
      const completedOn = S.opts.completion ? parseDate(ms['completed-on'] || ms.completedOn) : null;
      const dueOn       = parseDate(ms.deadline || ms['due-date']);

      drRecord('milestone', ms.title || 'Milestone', twProj.name, {
        dueOn, completed, completedOn,
      });

      S.stats.tasks++;
      updateStats();

      const badge      = completed ? ' ✅' : '';
      const duePart    = dueOn ? ` (due ${dueOn})` : '';
      log('info', `      Milestone: "${ms.title}"${badge}${duePart}`);

      // Tags on milestones
      if (S.opts.tags) {
        const msTags = ms.tags
          ? (Array.isArray(ms.tags) ? ms.tags : ms.tags.tag || [])
          : [];
        const tagNames = msTags.map(t => t.name).filter(Boolean);
        if (tagNames.length) log('muted', `        Tags: ${tagNames.join(', ')}`);
      }
    }
  } catch (e) {}
}

// ── Status updates dry scan ───────────────────────────────
async function dryRunStatusUpdates(twProj) {
  try {
    // Current health
    const health    = twProj.status || twProj['sub-status'] || twProj.health || '';
    const healthKey = health.toLowerCase().replace(/\s+/g, '_');
    const mapped    = DR_STATUS_MAP[healthKey] || DR_STATUS_MAP[health.toLowerCase()];

    if (mapped) {
      drRecord('status', mapped, twProj.name, { color: healthKey, current: true });
      S.stats.statusUpdates++;
      updateStats();
      log('success', `  Current project status: ${mapped}`);
    }

    // Status history
    const d = await twFetch(`/projects/${twProj.id}/activity.json?eventType=STATUS_CHANGED&pageSize=50`);
    const activities = d.activities || d.activity || [];

    let historyCount = 0;
    for (const act of activities) {
      const rawStatus = (act['new-value'] || act.newValue || act.details || '').toLowerCase();
      const actMapped = DR_STATUS_MAP[rawStatus.replace(/\s+/g, '_')] || DR_STATUS_MAP[rawStatus];
      if (!actMapped) continue;

      const author  = act['author-fullname'] || act.author || 'Unknown';
      const dateStr = parseDate(act['datetime'] || act.date) || '';
      drRecord('status', actMapped, twProj.name, { author, date: dateStr });
      S.stats.statusUpdates++;
      historyCount++;
      updateStats();
    }

    if (historyCount > 0) {
      log('muted', `  ${historyCount} historical status update(s) found`);
    }

  } catch (e) {
    log('muted', `  Status updates not available for "${twProj.name}"`);
  }
}

// ── Render report ─────────────────────────────────────────
function renderDryRunReport() {
  const wrap = document.getElementById('dry-run-report-wrap');
  if (!wrap) return;

  // Group records by project
  const byProject = {};
  S.dryRunReport.forEach(item => {
    if (item.type === 'portfolio') return;
    const proj = item.type === 'project' ? item.name : item.parent;
    if (!byProject[proj]) byProject[proj] = { sections: [], tasks: 0, subtasks: 0, milestones: 0, statusUpdates: 0, completedTasks: 0 };
    if (item.type === 'section') byProject[proj].sections.push(item.name);
    if (item.type === 'task')    { byProject[proj].tasks++;    if (item.details.completed) byProject[proj].completedTasks++; }
    if (item.type === 'subtask') byProject[proj].subtasks++;
    if (item.type === 'milestone') byProject[proj].milestones++;
    if (item.type === 'status')    byProject[proj].statusUpdates++;
  });

  const portfolioItem = S.dryRunReport.find(r => r.type === 'portfolio');
  const portfolioHtml = portfolioItem ? `
    <div style="margin-bottom:1.25rem;">
      <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:0.05em;font-weight:600;margin-bottom:8px;">Portfolio</div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="font-size:18px;">📁</span>
        <span style="font-weight:500;">${esc(portfolioItem.name)}</span>
        <span class="pill pill-accent" style="font-size:11px;">${S.currentTab === 'create' ? 'will be created' : 'existing'}</span>
      </div>
    </div>` : '';

  const projectsHtml = Object.entries(byProject)
    .filter(([name]) => S.dryRunReport.find(r => r.type === 'project' && r.name === name))
    .map(([name, data]) => {
      const uniqueSections = [...new Set(data.sections)];
      const shownSections  = uniqueSections.slice(0, 4);
      const moreSections   = uniqueSections.length > 4 ? ` +${uniqueSections.length - 4} more` : '';
      return `
        <div style="background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:12px 16px;margin-bottom:8px;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
            <span style="font-size:15px;">📋</span>
            <span style="font-weight:500;font-size:14px;">${esc(name)}</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
            <span class="pill pill-accent">${uniqueSections.length} section${uniqueSections.length !== 1 ? 's' : ''}</span>
            <span class="pill pill-success">${data.tasks} task${data.tasks !== 1 ? 's' : ''}${data.completedTasks > 0 ? ` (${data.completedTasks} ✅)` : ''}</span>
            ${data.subtasks > 0    ? `<span class="pill pill-accent">${data.subtasks} subtask${data.subtasks !== 1 ? 's' : ''}</span>` : ''}
            ${data.milestones > 0  ? `<span class="pill pill-warn">${data.milestones} milestone${data.milestones !== 1 ? 's' : ''}</span>` : ''}
            ${data.statusUpdates > 0 ? `<span class="pill pill-success">${data.statusUpdates} status update${data.statusUpdates !== 1 ? 's' : ''}</span>` : ''}
          </div>
          ${shownSections.length ? `
            <div style="font-size:12px;color:var(--muted);">
              Sections: ${shownSections.map(s =>
                `<code style="background:var(--surface);padding:1px 5px;border-radius:4px;font-family:var(--font-mono);font-size:11px;">${esc(s)}</code>`
              ).join(' ')}${moreSections}
            </div>` : ''}
        </div>`;
    }).join('');

  // Issues summary
  const warnings = S.logLines.filter(l => l.includes('⚠') || l.toLowerCase().includes('warn') || l.toLowerCase().includes('unmatched'));
  const issuesHtml = warnings.length ? `
    <div style="margin-top:1rem;">
      <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:0.05em;font-weight:600;margin-bottom:8px;">
        ⚠ ${warnings.length} warning${warnings.length !== 1 ? 's' : ''} detected
      </div>
      <div style="background:rgba(245,158,11,0.06);border:1px solid rgba(245,158,11,0.15);border-radius:var(--radius);padding:10px 14px;font-size:12px;color:var(--warning);font-family:var(--font-mono);line-height:1.9;max-height:160px;overflow-y:auto;">
        ${warnings.slice(0, 20).map(w => esc(w.replace(/^\[.*?\]\s*/, ''))).join('<br>')}
      </div>
    </div>` : '';

  wrap.innerHTML = `
    <div class="card-title" style="margin-bottom:1rem;">
      <span class="badge" style="background:var(--warning);"></span>
      Dry run report — what would be created
      <button class="btn btn-ghost btn-sm" style="margin-left:auto;" onclick="downloadDryRunReport()">⬇ Export JSON</button>
    </div>
    ${portfolioHtml}
    <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:0.05em;font-weight:600;margin-bottom:8px;">
      Projects (${Object.keys(byProject).length})
    </div>
    ${projectsHtml || '<div style="color:var(--muted);font-size:14px;">No projects found.</div>'}
    ${issuesHtml}
  `;

  wrap.style.display = 'block';
}

// ── Export report as JSON ─────────────────────────────────
function downloadDryRunReport() {
  const out = {
    generatedAt:   new Date().toISOString(),
    mode:          'dry_run',
    portfolioMode: S.currentTab,
    portfolioName: S.currentTab === 'create' ? S.newPortfolioName : S.portfolioGid,
    options:       { ...S.opts },
    stats:         { ...S.stats },
    items:         S.dryRunReport,
    warnings:      S.logLines.filter(l => l.includes('⚠') || l.toLowerCase().includes('warn')),
  };
  const a = document.createElement('a');
  a.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(out, null, 2));
  a.download = `dryrun-report-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
}
