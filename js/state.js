// state.js — single source of truth for all app data
// Loaded first so every other module can read/write S

const S = {
  // Credentials
  twKey: '',
  twDomain: '',
  twBase: '',
  asanaPat: '',
  asanaWs: '',

  // Connection status
  twConnected: false,
  asanaConnected: false,
  twMe: null,
  asanaMe: null,

  // Data
  projects: [],
  selectedProjects: new Set(),
  users: [],
  selectedUsers: new Set(),
  asanaUsers: [],
  asanaByEmail: {},

  // Step 4 options
  currentTab: 'create',
  portfolioGid: '',
  newPortfolioName: '',
  newPortfolioDesc: '',
  newPortfolioColor: 'light-blue',
  opts: {
    milestones:    true,
    comments:      true,
    attachments:   true,
    customfields:  true,
    tags:          true,
    completion:    true,   // migrate completed status on tasks/subtasks/milestones
    statusUpdates: true,   // migrate project-level status updates
  },

  // Migration runtime
  aborted: false,
  logLines: [],
  stats: { projects: 0, tasks: 0, comments: 0, errors: 0, statusUpdates: 0 },

  // Dry run
  dryRun: false,
  dryRunReport: [],   // array of { type, name, parent, details }

  // Delta sync — add-only re-run: skip anything already in Asana, never duplicate/modify
  deltaMode: false,
};
