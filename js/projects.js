// projects.js — step 2: project list, selection, filtering
// Depends on: state.js, ui.js, utils.js

function renderProjects() {
  const q    = (document.getElementById('proj-search')?.value || '').toLowerCase();
  const list = document.getElementById('project-list');
  const filtered = S.projects.filter(p => p.name.toLowerCase().includes(q));

  if (!filtered.length) {
    list.innerHTML = '<div class="list-empty">No projects match your filter.</div>';
    return;
  }

  list.innerHTML = filtered.map(p => {
    const sel = S.selectedProjects.has(String(p.id));
    return `
      <label class="project-row ${sel ? 'selected' : ''}" id="pr-${p.id}">
        <input type="checkbox" ${sel ? 'checked' : ''}
          onchange="toggleProject('${p.id}', this.checked)" />
        <div class="proj-info">
          <div class="proj-name">${esc(p.name)}</div>
          ${p.company?.name ? `<div class="proj-meta">${esc(p.company.name)}</div>` : ''}
        </div>
        <div class="proj-id">${p.id}</div>
      </label>`;
  }).join('');

  updateProjCount();
}

function toggleProject(id, checked) {
  if (checked) S.selectedProjects.add(String(id));
  else         S.selectedProjects.delete(String(id));

  document.getElementById('pr-' + id)?.classList.toggle('selected', checked);
  updateProjCount();
  updateProjPreview();
}

function updateProjCount() {
  const n = S.selectedProjects.size;
  document.getElementById('proj-sel-count').textContent = `${n} selected`;
  document.getElementById('btn-proj-next').disabled = n === 0;
  if (n > 0) unlockStep(2);
}

function updateProjPreview() {
  const names = S.projects
    .filter(p => S.selectedProjects.has(String(p.id)))
    .map(p => p.name)
    .slice(0, 3);

  const el = document.getElementById('proj-preview-label');
  if (!el) return;
  el.textContent = names.length
    ? names.join(', ') + (S.selectedProjects.size > 3 ? ` +${S.selectedProjects.size - 3} more` : '')
    : 'selected projects';
}

function selectAllProjects(val) {
  const q = (document.getElementById('proj-search')?.value || '').toLowerCase();
  S.projects
    .filter(p => p.name.toLowerCase().includes(q))
    .forEach(p => {
      if (val) S.selectedProjects.add(String(p.id));
      else     S.selectedProjects.delete(String(p.id));
    });
  renderProjects();
}
