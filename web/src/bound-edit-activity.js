import { connect } from 'react-redux';
import { createSelector } from 'reselect';
import EditActivity from './edit-activity';
import { push as pushHistory } from './model/router';
import { MATRON_COMPONENT, UNTITLED_SCRIPT, USER_DATA_PATH } from './constants';
import { nodeForResource } from './model/listing';
import { isDesignatablePlayScript, projectForResource } from './model/buffer-project';
import api, { DUST_CODE_RESOURCE } from './api';
import { resourceToEditPath } from './url-utils';

import {
  rootList,
  bufferRead,
  bufferCheckStale,
  directoryRead,
  refreshDustSubtree,
  bufferSave,
  bufferChange,
  bufferSelect,
  bufferDismissStale,
  tabPin,
  tabClose,
  tabReorder,
  bufferDiscard,
  playScriptSelect,
  saveProjectBuffers,
  scriptNew,
  scriptDuplicate,
  resourceDelete,
  resourceRename,
  resourceMove,
  toolInvoke,
  explorerActiveNode,
  explorerToggleNode,
  explorerRevealNodeByURL,
  directoryCreate,
  filesUpload,
} from './model/edit-actions';

import {
  sidebarToggle,
  sidebarSize,
  replToggle,
  replSize,
  toggleCategory,
  reorderSections,
  setSectionHeights,
  collapseSections,
} from './model/ui-actions';

import { replSend } from './model/repl-actions';
import { getProjectSummary, updateProject } from './model/project-actions';

import { editorConfig } from './model/config-actions';

const getBuffers = (editState) => editState.buffers;
const getActiveBuffer = (editState) => editState.activeBuffer;
const getActiveNodeResource = (editState) => editState.activeNode;
const getRootNodes = (editState) => editState.rootNodes;
const getExpandedNodes = (editState) => editState.expandedNodes;
const getPlayScripts = (editState) => editState.playScripts;
const getLoadingDirectories = (editState) => editState.loadingDirectories;

const getExplorerData = createSelector(
  [
    getBuffers,
    getActiveBuffer,
    getActiveNodeResource,
    getRootNodes,
    getExpandedNodes,
    getPlayScripts,
    getLoadingDirectories,
  ],
  (
    buffers,
    activeBuffer,
    activeNode,
    rootNodes,
    expandedNodes,
    playScripts,
    loadingDirectories,
  ) => {
    // enrich script listing w/ modification state, designated play, etc.

    const enrich = (items) =>
      items.map((l) => {
        const item = { ...l };
        item.activeBuffer = l.url === activeBuffer;
        item.activeNode = l.url === activeNode;
        item.toggled = expandedNodes.has(l.url);

        const buffer = buffers.get(l.url);
        if (buffer) {
          item.loaded = true;
          item.modified = buffer.get('modified') || false;
          item.virtual = buffer.get('virtual') || false;
        }

        if (isDesignatablePlayScript(l.url)) {
          item.designatable = true;
          const project = projectForResource(l.url);
          item.designated = Boolean(project && playScripts && playScripts.get(project) === l.url);
        }

        if (item.children) {
          // Spinner only for first open of an empty dir; refreshes keep existing rows.
          item.loading =
            item.toggled &&
            Array.isArray(item.children) &&
            item.children.length === 0 &&
            Boolean(loadingDirectories && loadingDirectories.has(l.url));
          item.children = enrich(item.children);
        }

        return item;
      });

    return enrich(rootNodes.toJS());
  },
);

const getActiveNode = createSelector(
  [getActiveNodeResource, getRootNodes],
  (activeNode, rootNodes) => nodeForResource(rootNodes, activeNode),
);

const mapStateToProps = (state) => {
  const { activeBuffer, buffers, tabs, playScripts } = state.edit;
  return {
    activeBuffer,
    activeNode: getActiveNode(state.edit),
    buffers,
    tabs,
    playScripts,
    ui: state.ui,
    explorerData: getExplorerData(state.edit),
    collapsedCategories: state.ui.collapsedCategories,
    sectionOrder: state.ui.sectionOrder,
    sectionHeights: state.ui.sectionHeights,
    editorOptions: state.config.editor,
  };
};

const mapDispatchToProps = (dispatch) => ({
  // scripts
  scriptList: () => {
    dispatch(rootList('scripts'));
  },
  dataList: () => {
    dispatch(rootList('data'));
  },
  audioList: () => {
    dispatch(rootList('audio'));
  },
  bufferRead: (resource) => {
    dispatch(bufferRead(resource));
  },
  bufferCheckStale: (resource) => dispatch(bufferCheckStale(resource)),
  bufferDismissStale: (resource) => {
    dispatch(bufferDismissStale(resource));
  },
  directoryRead: (resource) => {
    dispatch(directoryRead(resource));
  },
  explorerRefreshDustSubtree: (resource) => dispatch(refreshDustSubtree(resource)),
  bufferChange: (resource, value) => {
    dispatch(bufferChange(resource, value));
  },
  bufferSelect: (resource) => {
    dispatch(bufferSelect(resource));

    const path = resourceToEditPath(resource);
    if (path) {
      dispatch(pushHistory(path));
    }
  },
  tabPin: (resource) => {
    dispatch(tabPin(resource));
  },
  tabClose: (resource) => {
    dispatch((dispatchInner, getState) => {
      dispatchInner(tabClose(resource));
      const next = getState().edit.activeBuffer;
      const path = next ? resourceToEditPath(next) : '#edit';
      if (path) {
        dispatchInner(pushHistory(path));
      }
    });
  },
  tabReorder: (fromResource, toResource, placement) => {
    dispatch(tabReorder(fromResource, toResource, placement));
  },
  bufferDiscard: (resource) => {
    dispatch((dispatchInner, getState) => {
      dispatchInner(bufferDiscard(resource));
      const next = getState().edit.activeBuffer;
      const path = next ? resourceToEditPath(next) : '#edit';
      if (path) {
        dispatchInner(pushHistory(path));
      }
    });
  },
  playScriptSelect: (project, resource) => {
    dispatch(playScriptSelect(project, resource));
  },
  saveProjectBuffers: (project) => dispatch(saveProjectBuffers(project)),
  bufferSave: (resource, code, completionCB = () => {}, options = {}) => {
    dispatch(bufferSave(resource, code, completionCB, options));
  },
  scriptRun: (resource) => {
    const file = api.fileFromResource(resource);
    if (file) {
      const cmd = `norns.script.load("${file}")`;
      dispatch(replSend(MATRON_COMPONENT, cmd));
    } else {
      console.log('resource:', resource, 'cannot be run as a script');
    }
  },
  scriptClear: () => {
    const cmd = 'norns.script.clear()';
    dispatch(replSend(MATRON_COMPONENT, cmd));
  },
  selectionEval: (code) => {
    dispatch(replSend(MATRON_COMPONENT, code));
  },

  // ui
  sidebarToggle: () => {
    dispatch(sidebarToggle());
  },
  sidebarSize: (width) => {
    dispatch(sidebarSize(width));
  },
  replToggle: () => {
    dispatch(replToggle());
  },
  replSize: (height) => {
    dispatch(replSize(height));
  },

  // tools
  toolInvoke: (name) => {
    dispatch(toolInvoke(name));
  },

  // explorer
  explorerActiveNode: (node) => {
    dispatch(explorerActiveNode(node));
  },
  explorerToggleNode: (node, toggled) => {
    dispatch(explorerToggleNode(node, toggled));
  },
  explorerScriptNew: (sibling, value, name, category) => {
    dispatch(scriptNew(sibling, value, name, category));
  },
  explorerScriptDuplicate: (source) => {
    dispatch(scriptDuplicate(source));
  },
  explorerResourceDelete: (resource, cb) => {
    dispatch(resourceDelete(resource, cb));
  },
  explorerResourceRename: (activeNode, newName, virtual) => {
    dispatch(resourceRename(activeNode, newName, virtual));
  },
  explorerResourceMove: (sources, destination, options) =>
    dispatch(resourceMove(sources, destination, options)),
  explorerDirectoryCreate: (resource, name, category) => {
    dispatch(directoryCreate(resource, name, category));
  },
  explorerFilesUpload: (destinationUrl, files, options) =>
    dispatch(filesUpload(destinationUrl, files, options)),
  explorerToggleCategory: (name, options) => {
    dispatch(toggleCategory(name, options));
  },
  explorerReorderSections: (order) => {
    dispatch(reorderSections(order));
  },
  explorerSetSectionHeights: (heights) => {
    dispatch(setSectionHeights(heights));
  },
  explorerCollapseSections: (urls) => {
    dispatch(collapseSections(urls));
  },
  explorerUpdateProject: (projectURL, name, onSuccess, onFailure) => {
    dispatch(updateProject(projectURL, name, onSuccess, onFailure));
  },
  explorerGetProjectSummary: (onSuccess) => {
    dispatch(getProjectSummary(onSuccess));
  },

  // editor
  editorScriptNew: () => {
    dispatch(scriptNew(DUST_CODE_RESOURCE, undefined, UNTITLED_SCRIPT, USER_DATA_PATH));
    dispatch(explorerRevealNodeByURL(DUST_CODE_RESOURCE));
  },

  // config
  editorConfig: (resource) => {
    dispatch(editorConfig(resource));
  },
});

const BoundEditActivity = connect(mapStateToProps, mapDispatchToProps)(EditActivity);

export default BoundEditActivity;
