// target.js — step 4: portfolio mode tabs and option toggles
// Depends on: state.js, api.js, ui.js

function switchTab(name) {
  S.currentTab = name;
  ['existing', 'create', 'flat'].forEach(t => {
    document.getElementById(`tc-${t}`)?.classList.toggle('active', t === name);
    document.getElementById(`tab-${t}`)?.classList.toggle('active', t === name);
  });
}

async function validatePortfolio() {
  const gid = document.getElementById('portfolio-gid').value.trim();
  if (!gid) { showStatus('portfolio-status', 'warning', 'Enter a portfolio GID first.'); return; }

  showStatus('portfolio-status', 'loading', 'Validating…');
  try {
    const d = await asanaFetch(`/portfolios/${gid}`);
    showStatus('portfolio-status', 'success', `✓ Found: "${d.data.name}"`);
  } catch (e) {
    showStatus('portfolio-status', 'error', `✗ Not found or no access: ${e.message}`);
  }
}

// Read current option values from the DOM into state before migration starts
function readOptions() {
  S.opts = {
    milestones:    document.getElementById('opt-milestones').checked,
    comments:      document.getElementById('opt-comments').checked,
    attachments:   document.getElementById('opt-attachments').checked,
    customfields:  document.getElementById('opt-customfields').checked,
    tags:          document.getElementById('opt-tags').checked,
    completion:    document.getElementById('opt-completion').checked,
    statusUpdates: document.getElementById('opt-statusupdates').checked,
  };

  S.deltaMode = document.getElementById('opt-delta') ? document.getElementById('opt-delta').checked : false;

  S.newPortfolioName  = document.getElementById('new-portfolio-name')?.value.trim()  || 'Migrated Projects';
  S.newPortfolioDesc  = document.getElementById('new-portfolio-desc')?.value.trim()  || '';
  S.newPortfolioColor = document.getElementById('new-portfolio-color')?.value         || 'light-blue';
  S.portfolioGid      = document.getElementById('portfolio-gid')?.value.trim()        || '';
}
