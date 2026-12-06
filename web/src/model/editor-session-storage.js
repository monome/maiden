import { projectForResource } from './buffer-project';

const localStorageKeyPrefix = 'maiden-editor-session:';

const storageKey = () => `${localStorageKeyPrefix}${window.location.host}`;

const normalizeTabs = (tabs) => {
  if (!Array.isArray(tabs)) {
    return [];
  }
  return tabs
    .filter((tab) => tab && typeof tab.resource === 'string' && tab.resource.length > 0)
    .map((tab) => ({
      resource: tab.resource,
      pinned: Boolean(tab.pinned),
    }));
};

const projectsForTabs = (tabs) => {
  const projects = new Set();
  normalizeTabs(tabs).forEach((tab) => {
    const project = projectForResource(tab.resource);
    if (project) {
      projects.add(project);
    }
  });
  return projects;
};

// Keep only designated play entries for projects that currently have an open tab.
export const normalizePlayScripts = (playScripts, tabs) => {
  const projects = projectsForTabs(tabs);
  const next = {};
  if (!playScripts || typeof playScripts !== 'object') {
    return next;
  }
  Object.keys(playScripts).forEach((project) => {
    const resource = playScripts[project];
    if (!projects.has(project) || typeof resource !== 'string' || resource.length === 0) {
      return;
    }
    next[project] = resource;
  });
  return next;
};

export const loadEditorSession = () => {
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const tabs = normalizeTabs(parsed.tabs);
    let activeBuffer =
      typeof parsed.activeBuffer === 'string' && parsed.activeBuffer.length > 0
        ? parsed.activeBuffer
        : undefined;
    if (activeBuffer && !tabs.some((tab) => tab.resource === activeBuffer)) {
      activeBuffer = tabs.length > 0 ? tabs[0].resource : undefined;
    }
    return {
      tabs,
      activeBuffer,
      sidebarHidden: Boolean(parsed.sidebarHidden),
      replHidden: Boolean(parsed.replHidden),
      playScripts: normalizePlayScripts(parsed.playScripts, tabs),
    };
  } catch (e) {
    return null;
  }
};

export const saveEditorSession = (session) => {
  if (!session || typeof session !== 'object') {
    return;
  }
  try {
    const tabs = normalizeTabs(session.tabs);
    window.localStorage.setItem(
      storageKey(),
      JSON.stringify({
        tabs,
        activeBuffer: session.activeBuffer || null,
        sidebarHidden: Boolean(session.sidebarHidden),
        replHidden: Boolean(session.replHidden),
        playScripts: normalizePlayScripts(session.playScripts, tabs),
      }),
    );
  } catch (e) {
    // Quota or private-mode failures should not break editing.
  }
};

export const editorSessionSnapshotFromState = (state) => {
  const tabs = state.edit.tabs
    ? state.edit.tabs
        .map((tab) => ({
          resource: tab.get('resource'),
          pinned: Boolean(tab.get('pinned')),
        }))
        .toJS()
    : [];
  const playScripts = {};
  if (state.edit.playScripts) {
    state.edit.playScripts.forEach((resource, project) => {
      playScripts[project] = resource;
    });
  }
  return {
    tabs,
    activeBuffer: state.edit.activeBuffer || null,
    sidebarHidden: Boolean(state.ui.sidebarHidden),
    replHidden: Boolean(state.ui.replHidden),
    playScripts: normalizePlayScripts(playScripts, tabs),
  };
};
