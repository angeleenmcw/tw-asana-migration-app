// users.js — step 3: load users from selected projects, match to Asana
// Depends on: state.js, api.js, ui.js, utils.js

async function loadUsers() {
  // Already loaded — just re-render
  if (S.users.length > 0) { renderUsers(); return; }

  showStatus('user-load-status', 'loading', 'Loading users from selected projects…');

  const emailMap = new Map();

  for (const pid of S.selectedProjects) {
    try {
      const d = await twFetch(`/projects/${pid}/people.json`);
      (d.people || []).forEach(p => {
        const email = (p['email-address'] || '').toLowerCase();
        if (email && !emailMap.has(email)) emailMap.set(email, p);
      });
    } catch (e) {
      // Non-fatal — skip projects we can't read people from
    }
  }

  S.users = Array.from(emailMap.values());
  S.selectedUsers = new Set(S.users.map(u => String(u.id)));

  document.getElementById('user-load-status').innerHTML = '';

  const matched   = S.users.filter(u => S.asanaByEmail[(u['email-address'] || '').toLowerCase()]).length;
  const unmatched = S.users.length - matched;

  document.getElementById('user-match-info').innerHTML = `
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <span class="pill pill-success">✓ ${matched} matched in Asana</span>
      ${unmatched > 0
        ? `<span class="pill pill-warn">⚠ ${unmatched} unmatched — will be left unassigned</span>`
        : ''}
    </div>`;

  renderUsers();

  if (S.users.length > 0) {
    unlockStep(3);
    document.getElementById('btn-users-next').disabled = false;
  }
}

function renderUsers() {
  const grid = document.getElementById('user-grid');

  if (!S.users.length) {
    grid.innerHTML = '<div style="color:var(--muted);font-size:14px;">No users found in selected projects.</div>';
    return;
  }

  grid.innerHTML = S.users.map(u => {
    const sel     = S.selectedUsers.has(String(u.id));
    const email   = (u['email-address'] || '').toLowerCase();
    const matched = !!S.asanaByEmail[email];
    const ini     = initials(u['first-name'], u['last-name']);

    return `
      <div class="user-card ${sel ? 'selected' : ''}" onclick="toggleUser('${u.id}')">
        <div class="avatar">${esc(ini.toUpperCase())}</div>
        <div class="user-info">
          <div class="user-name">${esc(u['first-name'])} ${esc(u['last-name'])}</div>
          <div class="user-email">${esc(u['email-address'] || '')}</div>
          <div style="margin-top:3px;">
            <span class="pill ${matched ? 'pill-success' : 'pill-warn'}"
              style="font-size:10px;padding:1px 6px;">
              ${matched ? '✓ matched' : '⚠ no match'}
            </span>
          </div>
        </div>
        ${sel ? '<span style="color:var(--accent);">✓</span>' : ''}
      </div>`;
  }).join('');
}

function toggleUser(id) {
  if (S.selectedUsers.has(String(id))) S.selectedUsers.delete(String(id));
  else                                  S.selectedUsers.add(String(id));
  renderUsers();
}
