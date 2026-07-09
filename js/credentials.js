// credentials.js — step 1: test connections and load initial data
// Depends on: state.js, api.js, ui.js

async function testCredentials() {
  const twKey    = document.getElementById('tw-key').value.trim();
  const twDomain = document.getElementById('tw-domain').value.trim();
  const asanaPat = document.getElementById('asana-pat').value.trim();
  const asanaWs  = document.getElementById('asana-ws').value.trim();

  if (!twKey || !twDomain || !asanaPat || !asanaWs) {
    showStatus('tw-status', 'error', 'Please fill in all four fields.');
    return;
  }

  // Persist to state
  S.twKey    = twKey;
  S.twDomain = twDomain;
  S.asanaPat = asanaPat;
  S.asanaWs  = asanaWs;

  // Build base URL — accept full URL, custom domain, or bare subdomain
  S.twBase = twDomain.startsWith('http')
    ? twDomain.replace(/\/$/, '')
    : twDomain.includes('.')
      ? `https://${twDomain}`
      : `https://${twDomain}.teamwork.com`;

  const btn  = document.getElementById('btn-connect');
  const icon = document.getElementById('connect-icon');
  btn.disabled = true;
  icon.textContent = '⟳';
  icon.classList.add('spin');

  // ── Test Teamwork ─────────────────────────────────────
  showStatus('tw-status', 'loading', 'Connecting to Teamwork…');
  try {
    const r = await twFetch('/me.json');
    S.twMe = r.person;
    S.twConnected = true;
    showStatus('tw-status', 'success',
      `✓ Connected as ${S.twMe['first-name']} ${S.twMe['last-name']} (${S.twMe['email-address']})`);

    const rp = await twFetch('/projects.json?pageSize=500');
    S.projects = rp.projects || [];
  } catch (e) {
    showStatus('tw-status', 'error', `✗ Teamwork failed: ${e.message}`);
    S.twConnected = false;
  }

  // ── Test Asana ────────────────────────────────────────
  showStatus('asana-status', 'loading', 'Connecting to Asana…');
  try {
    const r = await asanaFetch('/users/me');
    S.asanaMe = r.data;
    S.asanaConnected = true;
    showStatus('asana-status', 'success',
      `✓ Connected as ${r.data.name} (${r.data.email})`);

    // Verify workspace and load users
    const ru = await asanaFetch(
      `/workspaces/${asanaWs}/users?opt_fields=email,name&limit=100`
    );
    S.asanaUsers = ru.data || [];
    S.asanaByEmail = {};
    S.asanaUsers.forEach(u => {
      if (u.email) S.asanaByEmail[u.email.toLowerCase()] = u.gid;
    });
  } catch (e) {
    showStatus('asana-status', 'error', `✗ Asana failed: ${e.message}`);
    S.asanaConnected = false;
  }

  btn.disabled = false;
  icon.textContent = '⚡';
  icon.classList.remove('spin');

  if (S.twConnected && S.asanaConnected) {
    document.getElementById('cred-summary').textContent =
      `${S.projects.length} project(s) · ${S.asanaUsers.length} Asana user(s)`;
    unlockStep(1);
    goTo(1);
  }
}
