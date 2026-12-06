import { List, Map } from 'immutable';
import { makeTab } from './edit-tabs';
import {
  editorSessionSnapshotFromState,
  loadEditorSession,
  saveEditorSession,
} from './editor-session-storage';

describe('editor-session-storage', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('round-trips a session for the current host', () => {
    saveEditorSession({
      tabs: [
        { resource: '/api/v1/dust/code/awake/a.lua', pinned: true },
        { resource: '/api/v1/dust/code/awake/b.lua', pinned: false },
      ],
      activeBuffer: '/api/v1/dust/code/awake/b.lua',
      sidebarHidden: true,
      replHidden: false,
      playScripts: {
        awake: '/api/v1/dust/code/awake/a.lua',
        other: '/api/v1/dust/code/other/main.lua',
      },
    });

    expect(loadEditorSession()).toEqual({
      tabs: [
        { resource: '/api/v1/dust/code/awake/a.lua', pinned: true },
        { resource: '/api/v1/dust/code/awake/b.lua', pinned: false },
      ],
      activeBuffer: '/api/v1/dust/code/awake/b.lua',
      sidebarHidden: true,
      replHidden: false,
      // Only projects with an open tab are kept.
      playScripts: {
        awake: '/api/v1/dust/code/awake/a.lua',
      },
    });
  });

  it('returns null when nothing is stored', () => {
    expect(loadEditorSession()).toBeNull();
  });

  it('drops an activeBuffer that is not in the tab list', () => {
    saveEditorSession({
      tabs: [{ resource: '/api/v1/dust/code/a.lua', pinned: true }],
      activeBuffer: '/api/v1/dust/code/missing.lua',
      sidebarHidden: false,
      replHidden: true,
    });

    expect(loadEditorSession()).toEqual({
      tabs: [{ resource: '/api/v1/dust/code/a.lua', pinned: true }],
      activeBuffer: '/api/v1/dust/code/a.lua',
      sidebarHidden: false,
      replHidden: true,
      playScripts: {},
    });
  });

  it('builds a snapshot from redux state including designated play scripts', () => {
    const snapshot = editorSessionSnapshotFromState({
      edit: {
        tabs: new List([
          makeTab('/api/v1/dust/code/awake/a.lua', true),
          makeTab('/api/v1/dust/code/other/b.lua', false),
        ]),
        activeBuffer: '/api/v1/dust/code/awake/a.lua',
        playScripts: new Map({
          awake: '/api/v1/dust/code/awake/lib/x.lua',
          orphan: '/api/v1/dust/code/orphan/main.lua',
        }),
      },
      ui: {
        sidebarHidden: false,
        replHidden: true,
      },
    });

    expect(snapshot).toEqual({
      tabs: [
        { resource: '/api/v1/dust/code/awake/a.lua', pinned: true },
        { resource: '/api/v1/dust/code/other/b.lua', pinned: false },
      ],
      activeBuffer: '/api/v1/dust/code/awake/a.lua',
      sidebarHidden: false,
      replHidden: true,
      playScripts: {
        awake: '/api/v1/dust/code/awake/lib/x.lua',
      },
    });
  });
});
