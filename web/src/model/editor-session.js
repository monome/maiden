import { EDITOR_CONFIG_SUCCESS } from './config-actions';
import { bufferSelect, directoryReadRecursive, editorSessionRestore } from './edit-actions';
import {
  editorSessionSnapshotFromState,
  loadEditorSession,
  saveEditorSession,
} from './editor-session-storage';
import { push as pushHistory } from './router';
import { isEditPath, pathToResource, resourceToEditPath } from '../url-utils';

const SAVE_IDLE_MS = 30000;

// Restore stored tabs/selection/panel visibility once after editor config loads.
export const restoreEditorSession = () => async (dispatch, getState) => {
  const { persistEditorState } = getState().config.editor;
  if (!persistEditorState) {
    return;
  }

  const session = loadEditorSession();
  if (!session) {
    return;
  }

  dispatch(editorSessionRestore(session));

  if (session.activeBuffer) {
    await dispatch(directoryReadRecursive(session.activeBuffer));
  }

  const { hash } = getState().router.location;
  const pathname = hash && hash[0] === '#' ? hash.substring(1) : '';
  if (isEditPath(pathname)) {
    const resource = pathToResource(pathname);
    if (resource) {
      dispatch(bufferSelect(resource));
    }
    return;
  }

  if (session.activeBuffer) {
    const path = resourceToEditPath(session.activeBuffer);
    if (path) {
      dispatch(pushHistory(path));
    }
  }
};

const serializeSnapshot = (state) => JSON.stringify(editorSessionSnapshotFromState(state));

// After the first EDITOR_CONFIG_SUCCESS, restore once (if enabled) and begin
// idle/pagehide persistence of visual session state.
export const createEditorSessionMiddleware = () => {
  let configHandled = false;
  let persistenceEnabled = false;
  let lastSerialized = null;
  let dirty = false;
  let saveTimer = null;
  let storeRef = null;

  const clearSaveTimer = () => {
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
  };

  const flushSave = () => {
    clearSaveTimer();
    if (!dirty || !storeRef) {
      return;
    }
    const state = storeRef.getState();
    if (!state.config.editor.persistEditorState) {
      dirty = false;
      return;
    }
    const snapshot = editorSessionSnapshotFromState(state);
    saveEditorSession(snapshot);
    lastSerialized = JSON.stringify(snapshot);
    dirty = false;
  };

  const scheduleSave = () => {
    dirty = true;
    clearSaveTimer();
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      flushSave();
    }, SAVE_IDLE_MS);
  };

  const maybeMarkDirty = () => {
    if (!persistenceEnabled || !storeRef) {
      return;
    }
    const state = storeRef.getState();
    if (!state.config.editor.persistEditorState) {
      return;
    }
    const serialized = serializeSnapshot(state);
    if (serialized === lastSerialized) {
      return;
    }
    scheduleSave();
  };

  const onPageHide = () => {
    flushSave();
  };

  return (store) => {
    storeRef = store;
    window.addEventListener('pagehide', onPageHide);

    return (next) => (action) => {
      const result = next(action);

      if (action.type === EDITOR_CONFIG_SUCCESS && !configHandled) {
        configHandled = true;
        store.dispatch(restoreEditorSession()).finally(() => {
          persistenceEnabled = true;
          lastSerialized = serializeSnapshot(store.getState());
          dirty = false;
          clearSaveTimer();
        });
        return result;
      }

      maybeMarkDirty();
      return result;
    };
  };
};
