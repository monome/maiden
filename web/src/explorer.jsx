import React, { Component } from 'react';
import cx from 'classname';
import { Tooltip } from 'react-tooltip';
import Tree, { decorators } from './components/tree';
import treeStyle from './explorer-style';
import './explorer.css';
import './tool-tip.css';

import ModalContent from './modal-content';
import ModalGetName from './modal-get-name';
import ModalProgress from './modal-progress';
import IconButton from './icon-button';
import Icon from './icon';
import { ICONS } from './svg-icons';
import api, { isProtectedResource } from './api';
import { USER_DATA_PATH } from './constants';
import {
  classifyUploadItems,
  collectUploadItemsFromDataTransfer,
  destinationForDropTarget,
  hasFileDrag,
} from './model/explorer-drop';
import { moveSectionInOrder, orderSections } from './model/section-order';
import { MIN_SECTION_HEIGHT } from './model/ui-actions';
import { isTopLevelCodeDirectory, projectForResource } from './model/buffer-project';
import ScrollArea from './components/scroll-area';
import { ensurePanelGestureGuard } from './panel-gesture-guard';
import UpdateProjectDialog from './components/update-project-dialog';
import prettyBytes from 'pretty-bytes';

const SECTION_DRAG_TYPE = 'application/x-maiden-section';
const DUST_DRAG_TYPE = 'application/x-maiden-dust';

// Filled on dragstart so dragover can validate (getData is empty until drop).
let dustDragSources = null;

// Later multi-select will return the selection when it contains the dragged node.
export const sourcesForDrag = (node) => {
  if (!node || !node.url) {
    return [];
  }
  return [node.url];
};

const parentResourceUrl = (resource) => {
  if (!resource) {
    return null;
  }
  const idx = resource.lastIndexOf('/');
  if (idx <= 0) {
    return null;
  }
  return resource.slice(0, idx);
};

const resourceIsOrBelow = (resource, ancestor) =>
  Boolean(resource && ancestor && (resource === ancestor || resource.startsWith(`${ancestor}/`)));

const resolveDropDestination = (targetNode) => {
  if (!targetNode || !targetNode.url) {
    return null;
  }
  if (targetNode.children !== undefined) {
    return targetNode.url;
  }
  return parentResourceUrl(targetNode.url);
};

const isValidDustMove = (sources, destination) => {
  if (!destination || !Array.isArray(sources) || sources.length === 0) {
    return false;
  }
  let anyMoves = false;
  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i];
    if (!source) {
      continue;
    }
    if (resourceIsOrBelow(destination, source)) {
      return false;
    }
    if (parentResourceUrl(source) !== destination) {
      anyMoves = true;
    }
  }
  return anyMoves;
};

const findNodeByUrl = (nodes, url) => {
  if (!nodes || !url) {
    return null;
  }
  const list = Array.isArray(nodes) ? nodes : [nodes];
  for (let i = 0; i < list.length; i += 1) {
    const node = list[i];
    if (!node) {
      continue;
    }
    if (node.url === url) {
      return node;
    }
    if (node.children) {
      const found = findNodeByUrl(node.children, url);
      if (found) {
        return found;
      }
    }
  }
  return null;
};

// Toolbar passes Immutable Maps; the context menu passes plain tree nodes.
const selectionFields = (selection) => {
  if (!selection) {
    return null;
  }
  if (typeof selection.get === 'function') {
    return {
      url: selection.get('url'),
      name: selection.get('name'),
      virtual: Boolean(selection.get('virtual')),
      isDirectory: selection.has('children'),
    };
  }
  return {
    url: selection.url,
    name: selection.name,
    virtual: Boolean(selection.virtual),
    isDirectory: selection.children !== undefined,
  };
};

const TreeHeader = (props) => {
  const { node, onToggleDesignated } = props;
  const className = cx(
    'explorer-entry',
    'noselect',
    { dirty: node.modified },
    { 'active-buffer': node.activeBuffer },
    { 'active-selection': node.activeNode },
  );

  const project = node.designatable ? projectForResource(node.url) : null;
  const playTooltip = project
    ? node.designated
      ? `clear designated play script for "${project}"`
      : `set designated play script for "${project}"`
    : null;
  const playTooltipId = project ? `explorer-play-${node.url}` : null;

  const playToggle = node.designatable ? (
    <span style={{ display: 'contents' }}>
      <button
        type="button"
        className={cx('explorer-play-toggle', { 'is-designated': node.designated })}
        aria-label={playTooltip}
        aria-pressed={Boolean(node.designated)}
        data-tooltip-id={playTooltipId}
        data-tooltip-content={playTooltip}
        data-tooltip-place="right"
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          if (onToggleDesignated) {
            onToggleDesignated(node);
          }
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <Icon icon={ICONS.play3} size={14} color="currentColor" />
      </button>
      {playTooltipId ? (
        <Tooltip
          id={playTooltipId}
          place="right"
          delayShow={1000}
          delayHide={500}
          className="customTooltip"
          positionStrategy="fixed"
          openEvents={{ mouseenter: true, focus: true }}
          closeEvents={{ mouseleave: true, blur: true }}
        />
      ) : null}
    </span>
  ) : null;

  return (
    <span className={className}>
      <span className="explorer-entry-name">{node.name}</span>
      {node.loading ? (
        <span className="explorer-tree-loading" role="status" aria-label="Loading">
          <span className="explorer-tree-bubble" aria-hidden="true" />
        </span>
      ) : null}
      {playToggle || node.modified ? (
        <span className="explorer-entry-trailing">
          {playToggle}
          {node.modified ? <span className="modified-dot" aria-hidden="true" /> : null}
        </span>
      ) : null}
    </span>
  );
};

// Build once per owner so Header keeps a stable component type. Recreating it
// on each render remounts the row label between clicks and breaks double-click pin.
const createExplorerDecorators = (getOnToggleDesignated) => ({
  ...decorators,
  Header: (headerProps) => (
    <TreeHeader {...headerProps} onToggleDesignated={getOnToggleDesignated()} />
  ),
});

const SectionHeader = (props) => {
  let buttons;
  if (props.showTools) {
    buttons = props.tools.map((tool) => (
      <IconButton
        key={tool.name}
        tooltipMessage={tool.tooltipMessage}
        tooltipPosition={tool.tooltipPosition}
        action={() => props.buttonAction(tool.name)}
        icon={tool.icon}
        size="12"
        padding="1"
        color="hsl(0, 0%, 59%)"
        dark
      />
    ));
  }

  return (
    <div
      className={cx('explorer-header', {
        'drag-over': props.dragOver,
        'dust-drag-over': props.dustDragOver,
      })}
      draggable
      onDragStart={props.onDragStart}
      onDragEnd={props.onDragEnd}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onDrop={props.onDrop}
      onClick={props.headerClickAction}
    >
      <span className="section-name">{props.name}</span>
      <span
        className={cx('section-tools', { opaque: props.showTools })}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        draggable={false}
        onDragStart={(e) => e.preventDefault()}
      >
        {buttons}
      </span>
      {props.canResize ? (
        <div
          className="explorer-section-resize"
          data-panel-gesture-block
          onPointerDown={props.onResizePointerDown}
          onClick={(e) => e.stopPropagation()}
          draggable={false}
          onDragStart={(e) => e.preventDefault()}
        />
      ) : null}
    </div>
  );
};

class Section extends Component {
  constructor(props) {
    super(props);
    this.state = {
      showTools: false,
      dragging: false,
      dragOver: false,
      fileDropHighlightUrl: undefined,
      resizing: false,
    };
    this.explorerDecorators = createExplorerDecorators(() => this.onToggleDesignated);
  }

  componentDidMount() {
    ensurePanelGestureGuard();
    this.section.onmouseenter = () => {
      this.setState({
        showTools: true,
      });
    };
    this.section.onmouseleave = () => {
      this.setState({
        showTools: false,
      });
    };
    if (!this.isCollapsed()) {
      this.hasBeenExpanded = true;
      this.maybeLoadDirectory();
    }
  }

  componentWillUnmount() {
    this.endResizeListeners();
  }

  componentDidUpdate(prevProps) {
    const wasCollapsed = prevProps.collapsedCategories.has(prevProps.sectionNode.url);
    if (!this.isCollapsed()) {
      this.hasBeenExpanded = true;
    }
    if (wasCollapsed && !this.isCollapsed()) {
      this.maybeLoadDirectory();
    }
  }

  endResizeListeners = () => {
    if (this.capturedResizeTarget && this.capturedResizePointerId != null) {
      try {
        this.capturedResizeTarget.releasePointerCapture(this.capturedResizePointerId);
      } catch (err) {
        // Pointer may already have been released.
      }
      this.capturedResizeTarget = null;
      this.capturedResizePointerId = null;
    }
    if (this.resizeMove) {
      window.removeEventListener('pointermove', this.resizeMove, true);
      this.resizeMove = null;
    }
    if (this.resizeUp) {
      window.removeEventListener('pointerup', this.resizeUp, true);
      window.removeEventListener('pointercancel', this.resizeUp, true);
      this.resizeUp = null;
    }
  };

  maybeLoadDirectory = () => {
    const node = this.props.sectionNode;
    if (node && Array.isArray(node.children) && node.children.length === 0) {
      this.props.directoryRead(node.url);
    }
  };

  isCollapsed = () => this.props.collapsedCategories.has(this.props.sectionNode.url);

  isInSection = (resource) => {
    const sectionUrl = this.props.sectionNode.url;
    return resource === sectionUrl || resource.startsWith(`${sectionUrl}/`);
  };

  onToggle = (node, toggled) => {
    this.props.explorerActiveNode(node);
    if (node.children) {
      this.props.explorerToggleNode(node, toggled);
      if (toggled && node.children.length === 0) {
        this.props.directoryRead(node.url);
      }
    } else {
      this.props.bufferSelect(node.url);
    }
  };

  onDoubleClick = (node) => {
    if (!node.children && this.props.tabPin) {
      this.props.tabPin(node.url);
    }
  };

  onToggleDesignated = (node) => {
    if (!this.props.playScriptSelect || !node || !node.url) {
      return;
    }
    const project = projectForResource(node.url);
    if (!project) {
      return;
    }
    if (node.designated) {
      this.props.playScriptSelect(project, null);
    } else {
      this.props.playScriptSelect(project, node.url);
    }
  };

  onHeaderToggle = () => {
    // Ignore the click that often follows a drag or resize gesture.
    if (this.state.dragging || this.dragMoved || this.state.resizing || this.resizeMoved) {
      return;
    }
    const url = this.props.sectionNode.url;
    if (this.props.autoHideSections && this.isCollapsed()) {
      this.props.explorerToggleCategory(url, {
        exclusive: true,
        sectionUrls: this.props.sectionUrls || [],
      });
      return;
    }
    this.props.explorerToggleCategory(url);
  };

  onResizePointerDown = (event) => {
    // Splitter between this section and the expanded section above it.
    // Drag down: this section shrinks, section above grows; below is unchanged.
    // The last expanded section always fills remaining space, so only the
    // section above gets a locked pixel height when this is last.
    const prevName = this.props.prevExpandedName;
    if (!this.props.canResize || !prevName || !this.props.onSectionResizeStart) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const startY = event.clientY;
    const startHeights = this.props.onSectionResizeStart() || {};
    const name = this.props.name;
    const isLast = this.props.isLastExpanded;
    const startCurrent =
      startHeights[name] ||
      (this.section && Math.round(this.section.getBoundingClientRect().height)) ||
      MIN_SECTION_HEIGHT;
    const startPrev = startHeights[prevName] || MIN_SECTION_HEIGHT;
    const target = event.currentTarget;

    if (target && target.setPointerCapture) {
      target.setPointerCapture(event.pointerId);
      this.capturedResizeTarget = target;
      this.capturedResizePointerId = event.pointerId;
    }

    this.resizeMoved = false;
    this.setState({ resizing: true });

    this.resizeMove = (moveEvent) => {
      moveEvent.preventDefault();
      moveEvent.stopPropagation();
      const delta = Math.round(moveEvent.clientY - startY);
      if (Math.abs(delta) > 2) {
        this.resizeMoved = true;
      }

      // Positive delta (drag down): current smaller, previous larger.
      let nextCurrent = startCurrent - delta;
      let nextPrev = startPrev + delta;

      if (nextCurrent < MIN_SECTION_HEIGHT) {
        nextPrev -= MIN_SECTION_HEIGHT - nextCurrent;
        nextCurrent = MIN_SECTION_HEIGHT;
      }
      if (nextPrev < MIN_SECTION_HEIGHT) {
        nextCurrent -= MIN_SECTION_HEIGHT - nextPrev;
        nextPrev = MIN_SECTION_HEIGHT;
      }

      const heights = { ...startHeights, [prevName]: nextPrev };
      // Keep a recorded height for non-last sections; the last section fills
      // whatever space remains in the panel.
      if (!isLast) {
        heights[name] = nextCurrent;
      }

      if (this.props.explorerSetSectionHeights) {
        this.props.explorerSetSectionHeights(heights);
      }
    };

    this.resizeUp = (upEvent) => {
      if (upEvent) {
        upEvent.preventDefault();
        upEvent.stopPropagation();
      }
      this.endResizeListeners();
      this.setState({ resizing: false });
      window.setTimeout(() => {
        this.resizeMoved = false;
      }, 0);
    };

    window.addEventListener('pointermove', this.resizeMove, true);
    window.addEventListener('pointerup', this.resizeUp, true);
    window.addEventListener('pointercancel', this.resizeUp, true);
  };

  onDragStart = (event) => {
    // Suppress the click that browsers fire on the drag source after a drag.
    this.dragMoved = true;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SECTION_DRAG_TYPE, this.props.name);
    event.dataTransfer.setData('text/plain', this.props.name);
    this.setState({ dragging: true });
  };

  onDragEnd = () => {
    this.setState({ dragging: false, dragOver: false });
    // Clear after the trailing click from the gesture.
    window.setTimeout(() => {
      this.dragMoved = false;
    }, 0);
  };

  onDragOver = (event) => {
    const types = [...event.dataTransfer.types];
    if (hasFileDrag(event.dataTransfer)) {
      this.onFileDragOver(event, null, null);
      return;
    }
    if (types.includes(DUST_DRAG_TYPE)) {
      const destination = this.props.sectionNode && this.props.sectionNode.url;
      if (!isValidDustMove(dustDragSources || [], destination)) {
        event.dataTransfer.dropEffect = 'none';
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (this.props.onDustDragOverDestination) {
        this.props.onDustDragOverDestination(destination);
      }
      return;
    }
    if (!types.includes(SECTION_DRAG_TYPE)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (!this.state.dragOver) {
      this.setState({ dragOver: true });
    }
  };

  onDragLeave = (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    if (this.state.dragOver || this.state.fileDropHighlightUrl) {
      this.setState({ dragOver: false, fileDropHighlightUrl: undefined });
    }
    if (this.props.onDustDragLeave) {
      this.props.onDustDragLeave();
    }
  };

  onDrop = (event) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onFileDrop(event, null, null);
      return;
    }
    event.preventDefault();
    const types = [...event.dataTransfer.types];
    // Drop targets never receive dragend; clear drag UI state here.
    this.setState({ dragOver: false, dragging: false, fileDropHighlightUrl: undefined });

    if (types.includes(DUST_DRAG_TYPE) || event.dataTransfer.getData(DUST_DRAG_TYPE)) {
      let sources = [];
      try {
        sources = JSON.parse(event.dataTransfer.getData(DUST_DRAG_TYPE) || '[]');
      } catch (err) {
        sources = dustDragSources || [];
      }
      const destination = this.props.sectionNode && this.props.sectionNode.url;
      if (this.props.onDustDrop) {
        this.props.onDustDrop(sources, destination);
      }
      return;
    }

    const draggedName =
      event.dataTransfer.getData(SECTION_DRAG_TYPE) || event.dataTransfer.getData('text/plain');
    if (this.props.onSectionDrop) {
      this.props.onSectionDrop(draggedName, this.props.name);
    }
  };

  canDragNode = (node) => Boolean(node && node.url && !isProtectedResource(node.url));

  onNodeDragStart = (event, node) => {
    if (this.props.onDustDragStart) {
      this.props.onDustDragStart(event, node);
    }
  };

  onNodeDragEnd = (event, node) => {
    if (this.props.onDustDragEnd) {
      this.props.onDustDragEnd(event, node);
    }
  };

  onNodeDragOver = (event, node, parentNode) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onFileDragOver(event, node, parentNode);
      return;
    }
    if (this.props.onDustNodeDragOver) {
      this.props.onDustNodeDragOver(event, node);
    }
  };

  onNodeDragLeave = (event, node, parentNode) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onFileDragLeave(event, node, parentNode);
      return;
    }
    if (this.props.onDustNodeDragLeave) {
      this.props.onDustNodeDragLeave(event, node);
    }
  };

  onNodeDrop = (event, node, parentNode) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onFileDrop(event, node, parentNode);
      return;
    }
    if (this.props.onDustNodeDrop) {
      this.props.onDustNodeDrop(event, node);
    }
  };

  // Empty space under/around rows drops into this section's root.
  isDustEventOverTreeRow = (event) => {
    const target = event.target;
    return Boolean(target && target.closest && target.closest('.explorer-tree-row'));
  };

  onTreePadDragOver = (event) => {
    if (hasFileDrag(event.dataTransfer)) {
      if (this.isDustEventOverTreeRow(event)) {
        return;
      }
      this.onFileDragOver(event, null, null);
      return;
    }
    if (![...event.dataTransfer.types].includes(DUST_DRAG_TYPE)) {
      return;
    }
    if (this.isDustEventOverTreeRow(event)) {
      return;
    }
    const destination = this.props.sectionNode && this.props.sectionNode.url;
    if (!isValidDustMove(dustDragSources || [], destination)) {
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (this.props.onDustDragOverDestination) {
      this.props.onDustDragOverDestination(destination);
    }
  };

  onTreePadDragLeave = (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    if (this.state.fileDropHighlightUrl || this.state.dragOver) {
      this.setState({ fileDropHighlightUrl: undefined, dragOver: false });
    }
    if (this.props.onDustDragLeave) {
      this.props.onDustDragLeave();
    }
  };

  onTreePadDrop = (event) => {
    if (this.isDustEventOverTreeRow(event)) {
      return;
    }
    if (hasFileDrag(event.dataTransfer)) {
      this.onFileDrop(event, null, null);
      return;
    }
    if (
      ![...event.dataTransfer.types].includes(DUST_DRAG_TYPE) &&
      !event.dataTransfer.getData(DUST_DRAG_TYPE)
    ) {
      return;
    }
    event.preventDefault();
    let sources = [];
    try {
      sources = JSON.parse(event.dataTransfer.getData(DUST_DRAG_TYPE) || '[]');
    } catch (err) {
      sources = dustDragSources || [];
    }
    const destination = this.props.sectionNode && this.props.sectionNode.url;
    if (this.props.onDustDrop) {
      this.props.onDustDrop(sources, destination);
    }
  };

  resolveFileDropDestination = (node, parentNode) => {
    if (!node) {
      return {
        url: this.props.sectionNode.url,
        name: this.props.sectionNode.name,
      };
    }
    return destinationForDropTarget({
      ...node,
      parentUrl: parentNode ? parentNode.url : this.props.sectionNode.url,
      parentName: parentNode ? parentNode.name : this.props.sectionNode.name,
    });
  };

  onFileDragOver = (event, node, parentNode) => {
    if (!hasFileDrag(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    const dest = this.resolveFileDropDestination(node, parentNode);
    if (!dest) {
      return;
    }
    const highlightSection = dest.url === this.props.sectionNode.url;
    if (this.state.fileDropHighlightUrl !== dest.url || this.state.dragOver !== highlightSection) {
      this.setState({
        fileDropHighlightUrl: dest.url,
        dragOver: highlightSection,
      });
    }
  };

  onFileDragLeave = (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    if (this.state.fileDropHighlightUrl || this.state.dragOver) {
      this.setState({ fileDropHighlightUrl: undefined, dragOver: false });
    }
  };

  onFileDrop = (event, node, parentNode) => {
    if (!hasFileDrag(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const dest = this.resolveFileDropDestination(node, parentNode);
    this.setState({
      fileDropHighlightUrl: undefined,
      dragOver: false,
      dragging: false,
    });
    if (dest && this.props.onFilesDropped) {
      this.props.onFilesDropped(dest, event.dataTransfer, this.props.sectionNode.url);
    }
  };

  onToolClick = (name) => {
    console.log('activeNode: ', this.props.activeNode ? this.props.activeNode.toJS() : undefined);
    const selectedResource = this.props.activeNode ? this.props.activeNode.get('url') : undefined;
    const selectionInSection = selectedResource && this.isInSection(selectedResource);

    if (name === 'new-folder') {
      let selectedNode = this.props.sectionNode;
      if (selectionInSection && this.props.activeNode) {
        selectedNode = {
          name: this.props.activeNode.get('name'),
          url: selectedResource,
        };
        if (this.props.activeNode.has('children')) {
          selectedNode.children = [];
        }
      }
      this.handleNewFolder(selectedNode);
      return;
    }

    if (name === 'add') {
      const sibling = selectionInSection ? selectedResource : this.props.sectionNode.url;
      this.props.scriptCreate(
        sibling, // sibling / parent resource
        undefined, // initial buffer contents
        undefined, // buffer name
        this.getCategory(),
      );
      return;
    }

    // remaining tools need an active selection in this section
    if (this.props.activeNode === undefined || !selectionInSection) {
      return;
    }

    const activeResource = selectedResource;
    const activeResourceIsDir = this.props.activeNode.has('children');

    // Download is read-only and allowed on protected nodes (same as the context menu).
    if (name === 'download') {
      if (this.props.resourceDownload) {
        this.props.resourceDownload(activeResource, activeResourceIsDir);
      }
      return;
    }

    if (isProtectedResource(activeResource)) {
      console.log('ignoring tool, active resource is protected', activeResource);
      return;
    }

    switch (name) {
      case 'duplicate':
        if (activeResourceIsDir) {
          console.log('duplicate directory not implemented');
        } else {
          this.props.scriptDuplicate(activeResource);
        }
        break;

      case 'remove':
        this.handleRemove(this.props.activeNode);
        break;

      case 'rename':
        this.handleRename(this.props.activeNode);
        break;

      default:
        console.log(name);
        break;
    }
  };

  handleRemove = (selection) => {
    const fields = selectionFields(selection);
    if (!fields || !fields.url) {
      console.log('handleRemove: selection undefined?');
      return;
    }

    const removeModalCompletion = (choice) => {
      console.log('remove:', choice);
      if (choice === 'ok') {
        this.props.resourceDelete(fields.url);
      }
      this.props.hideModal();
    };

    const content = (
      <ModalContent
        message={`Delete "${fields.name}"?`}
        supporting="This operation cannot be undone."
        buttonAction={removeModalCompletion}
      />
    );

    this.props.showModal(content);
  };

  handleRename = (selection) => {
    const fields = selectionFields(selection);
    if (!fields || !fields.url) {
      console.log('handleRename: selection undefined?');
      return;
    }

    const complete = (choice, name) => {
      console.log('rename:', choice, name);
      if (name && choice === 'ok') {
        this.props.resourceRename(fields.url, name, fields.virtual);
      }
      this.props.hideModal();
    };

    const content = (
      <ModalGetName
        message="Rename"
        buttonAction={complete}
        selectedResource={fields.url}
        initialName={fields.name}
      />
    );

    this.props.showModal(content);
  };

  handleNewFolder = (selectedNode) => {
    // if no selected node, validate/create against section directory names
    // if selected node is file, validate/create against siblings name
    // if selected node is dir, validate/create against *children* of dir
    const fields = selectionFields(selectedNode);
    if (!fields || !fields.url) {
      return;
    }
    const category = this.getCategory();
    const selectedResource = fields.url;
    const selectionIsDir = fields.isDirectory;

    const complete = (choice, name) => {
      console.log('new folder:', choice, name);
      if (name && choice === 'ok') {
        const newResource = selectionIsDir
          ? api.childResourceForName(name, selectedResource)
          : api.siblingResourceForName(name, selectedResource, category);
        this.props.directoryCreate(newResource, name, category);
      }
      this.props.hideModal();
    };

    let message = 'New Folder';
    if (selectionIsDir) {
      message += ` (${fields.name})`;
    }

    const content = (
      <ModalGetName
        message={message}
        buttonAction={complete}
        selectedResource={selectedResource}
        category={category}
      />
    );

    this.props.showModal(content);
  };

  onNodeContextMenu = (event, node) => {
    if (this.props.onNodeContextMenu) {
      this.props.onNodeContextMenu(event, node);
    }
  };

  getCategory() {
    // listing root lookups and sibling URL fabrication use the dust root name
    return this.props.category;
  }

  render() {
    const data = this.props.sectionNode.children || [];
    const isCollapsed = this.isCollapsed();
    const storedHeight = this.props.sectionHeights && this.props.sectionHeights[this.props.name];
    // Non-last expanded sections lock to pixel heights when multiple are open.
    // The last expanded section always grows to fill the remaining panel space.
    const useFixedHeight =
      !isCollapsed && !this.props.isLastExpanded && this.props.lockHeights && storedHeight;

    // Keep the scroll pane mounted after the first expand so scrollTop survives
    // collapse/show cycles (display:none preserves scroll position).
    const keepScrollPane = !isCollapsed || this.hasBeenExpanded;
    const dustDragOverSectionRoot = Boolean(
      this.props.dustDragOverUrl &&
      this.props.sectionNode &&
      this.props.dustDragOverUrl === this.props.sectionNode.url,
    );
    const tree = keepScrollPane ? (
      <Tree
        style={treeStyle}
        data={data}
        onToggle={this.onToggle}
        onDoubleClick={this.onDoubleClick}
        decorators={this.explorerDecorators}
        canDragNode={this.canDragNode}
        onNodeDragStart={this.onNodeDragStart}
        onNodeDragEnd={this.onNodeDragEnd}
        onNodeDragOver={this.onNodeDragOver}
        onNodeDragLeave={this.onNodeDragLeave}
        onNodeDrop={this.onNodeDrop}
        onNodeContextMenu={this.onNodeContextMenu}
        dragOverUrl={this.props.dustDragOverUrl}
        dropHighlightUrl={this.state.fileDropHighlightUrl}
        contextMenuUrl={this.props.contextMenuUrl}
      />
    ) : null;

    let sectionStyle;
    if (this.props.isLastExpanded && !isCollapsed) {
      sectionStyle = {
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        minHeight: MIN_SECTION_HEIGHT,
      };
    } else if (useFixedHeight) {
      // flex-shrink so oversized stored heights cannot push later sections
      // below the visible explorer area after collapse/expand.
      sectionStyle = {
        flexGrow: 0,
        flexShrink: 1,
        flexBasis: `${storedHeight}px`,
        minHeight: MIN_SECTION_HEIGHT,
      };
    }

    return (
      <div
        className={cx('explorer-section', {
          dragging: this.state.dragging,
          'drag-over': this.state.dragOver,
          'is-expanded': !isCollapsed,
          'is-resizing': this.state.resizing,
        })}
        style={sectionStyle}
        ref={(elem) => {
          this.section = elem;
          if (this.props.sectionDomRef) {
            this.props.sectionDomRef(elem);
          }
        }}
      >
        <SectionHeader
          name={this.props.name}
          tools={this.props.tools}
          buttonAction={this.onToolClick}
          headerClickAction={this.onHeaderToggle}
          showTools={!isCollapsed && this.state.showTools}
          dragOver={this.state.dragOver}
          dustDragOver={dustDragOverSectionRoot}
          canResize={!isCollapsed && this.props.canResize}
          onResizePointerDown={this.onResizePointerDown}
          onDragStart={this.onDragStart}
          onDragEnd={this.onDragEnd}
          onDragOver={this.onDragOver}
          onDragLeave={this.onDragLeave}
          onDrop={this.onDrop}
        />
        {keepScrollPane ? (
          <ScrollArea className={cx('explorer-section-tree', { 'is-collapsed-pane': isCollapsed })}>
            <div
              className="explorer-dust-drop-pad"
              onDragOver={this.onTreePadDragOver}
              onDragLeave={this.onTreePadDragLeave}
              onDrop={this.onTreePadDrop}
            >
              {tree}
            </div>
          </ScrollArea>
        ) : null}
      </div>
    );
  }
}

const fileTools = [
  {
    name: 'add',
    icon: ICONS.plus,
    tooltipMessage: 'new file',
  },
  {
    name: 'remove',
    icon: ICONS.minus,
    tooltipMessage: 'delete file',
  },
  {
    name: 'duplicate',
    icon: ICONS.copy,
    tooltipMessage: 'duplicate file',
  },
  {
    name: 'new-folder',
    icon: ICONS['folder-plus'],
    tooltipMessage: 'new folder',
  },
  {
    name: 'rename',
    icon: ICONS.pencil,
    tooltipMessage: 'rename file/folder',
  },
  {
    name: 'download',
    icon: ICONS.download3,
    tooltipMessage: 'download',
  },
];

const sectionSharedProps = (props, sectionUrls, lockHeights, dustHandlers) => ({
  tools: fileTools,
  category: USER_DATA_PATH,
  collapsedCategories: props.collapsedCategories,
  autoHideSections: props.autoHideSections,
  sectionHeights: props.sectionHeights || {},
  sectionUrls,
  lockHeights,
  explorerToggleCategory: props.explorerToggleCategory,
  explorerSetSectionHeights: props.explorerSetSectionHeights,
  explorerToggleNode: props.explorerToggleNode,
  explorerActiveNode: props.explorerActiveNode,
  bufferSelect: props.bufferSelect,
  tabPin: props.tabPin,
  directoryRead: props.directoryRead,
  directoryCreate: props.directoryCreate,
  scriptCreate: props.scriptCreate,
  scriptDuplicate: props.scriptDuplicate,
  resourceDelete: props.resourceDelete,
  resourceRename: props.resourceRename,
  resourceMove: props.resourceMove,
  playScriptSelect: props.playScriptSelect,
  showModal: props.showModal,
  hideModal: props.hideModal,
  activeBuffer: props.activeBuffer,
  activeNode: props.activeNode,
  dustDragOverUrl: dustHandlers.dustDragOverUrl,
  onDustDragStart: dustHandlers.onDustDragStart,
  onDustDragEnd: dustHandlers.onDustDragEnd,
  onDustNodeDragOver: dustHandlers.onDustNodeDragOver,
  onDustNodeDragLeave: dustHandlers.onDustNodeDragLeave,
  onDustNodeDrop: dustHandlers.onDustNodeDrop,
  onDustDragOverDestination: dustHandlers.onDustDragOverDestination,
  onDustDragLeave: dustHandlers.onDustDragLeave,
  onDustDrop: dustHandlers.onDustDrop,
  onNodeContextMenu: dustHandlers.onNodeContextMenu,
  contextMenuUrl: dustHandlers.contextMenuUrl,
  onFilesDropped: dustHandlers.onFilesDropped,
});

class Explorer extends Component {
  constructor(props) {
    super(props);
    this.sectionRefs = {};
    // Track section URLs we have already applied the default collapse policy to.
    this.seenSectionUrls = new Set();
    this.explorerDecorators = createExplorerDecorators(() => this.onToggleDesignated);
    this.state = {
      dustDragOverUrl: null,
      contextMenu: null,
      looseFileDropHighlightUrl: undefined,
    };
  }

  componentWillUnmount() {
    this.endContextMenuListeners();
  }

  endContextMenuListeners = () => {
    if (this.contextMenuPointerDown) {
      window.removeEventListener('pointerdown', this.contextMenuPointerDown, true);
      this.contextMenuPointerDown = null;
    }
    if (this.contextMenuKeyDown) {
      window.removeEventListener('keydown', this.contextMenuKeyDown, true);
      this.contextMenuKeyDown = null;
    }
    if (this.contextMenuScroll) {
      window.removeEventListener('scroll', this.contextMenuScroll, true);
      this.contextMenuScroll = null;
    }
  };

  closeContextMenu = () => {
    this.endContextMenuListeners();
    if (this.state.contextMenu) {
      this.setState({ contextMenu: null });
    }
  };

  openContextMenu = (event, node) => {
    event.preventDefault();
    event.stopPropagation();
    if (!node || !node.url) {
      return;
    }
    this.endContextMenuListeners();
    this.setState({
      contextMenu: {
        node,
        x: event.clientX,
        y: event.clientY,
      },
    });

    this.contextMenuPointerDown = (ev) => {
      if (this.contextMenuEl && this.contextMenuEl.contains(ev.target)) {
        return;
      }
      this.closeContextMenu();
    };
    this.contextMenuKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        this.closeContextMenu();
      }
    };
    this.contextMenuScroll = () => {
      this.closeContextMenu();
    };
    window.addEventListener('pointerdown', this.contextMenuPointerDown, true);
    window.addEventListener('keydown', this.contextMenuKeyDown, true);
    window.addEventListener('scroll', this.contextMenuScroll, true);
  };

  handleContextRename = (selection) => {
    const fields = selectionFields(selection);
    if (!fields || !fields.url) {
      return;
    }
    const complete = (choice, name) => {
      if (name && choice === 'ok') {
        this.props.resourceRename(fields.url, name, fields.virtual);
      }
      this.props.hideModal();
    };
    this.props.showModal(
      <ModalGetName
        message="Rename"
        buttonAction={complete}
        selectedResource={fields.url}
        initialName={fields.name}
      />,
    );
  };

  handleContextRemove = (selection) => {
    const fields = selectionFields(selection);
    if (!fields || !fields.url) {
      return;
    }
    const removeModalCompletion = (choice) => {
      if (choice === 'ok') {
        this.props.resourceDelete(fields.url);
      }
      this.props.hideModal();
    };
    this.props.showModal(
      <ModalContent
        message={`Delete "${fields.name}"?`}
        supporting="This operation cannot be undone."
        buttonAction={removeModalCompletion}
      />,
    );
  };

  handleContextNewFolder = (selectedNode) => {
    const fields = selectionFields(selectedNode);
    if (!fields || !fields.url) {
      return;
    }
    const category = USER_DATA_PATH;
    const complete = (choice, name) => {
      if (name && choice === 'ok') {
        const newResource = fields.isDirectory
          ? api.childResourceForName(name, fields.url)
          : api.siblingResourceForName(name, fields.url, category);
        this.props.directoryCreate(newResource, name, category);
      }
      this.props.hideModal();
    };
    let message = 'New Folder';
    if (fields.isDirectory) {
      message += ` (${fields.name})`;
    }
    this.props.showModal(
      <ModalGetName
        message={message}
        buttonAction={complete}
        selectedResource={fields.url}
        category={category}
      />,
    );
  };

  handleContextUpdate = (selection) => {
    const fields = selectionFields(selection);
    if (!fields || !fields.url || !fields.name || !this.props.updateProject) {
      return;
    }
    const { name } = fields;
    const projectUrl = `/api/v1/project/${encodeURIComponent(name)}`;

    this.props.showModal(
      <UpdateProjectDialog
        name={name}
        projectUrl={projectUrl}
        updateProject={this.props.updateProject}
        showModal={this.props.showModal}
        onDismiss={this.props.hideModal}
        onUpdated={() => {
          if (this.props.getProjectSummary) {
            this.props.getProjectSummary();
          }
          if (this.props.refreshDustSubtree) {
            this.props.refreshDustSubtree(fields.url);
          }
        }}
      />,
    );
  };

  handleContextDownload = (resourceUrl, isDirectory) => {
    if (!resourceUrl) {
      return;
    }
    // Directories must be archived; single files are sent without a zip.
    const zip = isDirectory ? 'true' : 'false';
    const href = `/api/v1/dust/download?url=${encodeURIComponent(resourceUrl)}&zip=${zip}`;
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.setAttribute('download', '');
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };

  onContextMenuAction = (action) => {
    const menu = this.state.contextMenu;
    this.closeContextMenu();
    if (!menu || !menu.node) {
      return;
    }
    const { node } = menu;
    const fields = selectionFields(node);
    const protectedNode = fields && isProtectedResource(fields.url);

    switch (action) {
      case 'rename':
        if (!protectedNode) {
          this.handleContextRename(node);
        }
        break;
      case 'duplicate':
        if (!protectedNode && fields && !fields.isDirectory && this.props.scriptDuplicate) {
          this.props.scriptDuplicate(fields.url);
        }
        break;
      case 'delete':
        if (!protectedNode) {
          this.handleContextRemove(node);
        }
        break;
      case 'download':
        if (fields && fields.url) {
          this.handleContextDownload(fields.url, Boolean(fields.isDirectory));
        }
        break;
      case 'new-folder':
        this.handleContextNewFolder(node);
        break;
      case 'update':
        if (fields && fields.isDirectory && isTopLevelCodeDirectory(fields.url)) {
          this.handleContextUpdate(node);
        }
        break;
      default:
        break;
    }
  };

  renderContextMenu = () => {
    const menu = this.state.contextMenu;
    if (!menu || !menu.node) {
      return null;
    }
    const fields = selectionFields(menu.node);
    const protectedNode = Boolean(fields && isProtectedResource(fields.url));
    const isDirectory = Boolean(fields && fields.isDirectory);
    const canUpdateProject = isDirectory && fields && isTopLevelCodeDirectory(fields.url);
    const items = [
      { id: 'rename', label: 'rename...', disabled: protectedNode },
      { id: 'duplicate', label: 'duplicate', disabled: protectedNode || isDirectory },
      { id: 'delete', label: 'delete...', disabled: protectedNode },
      { id: 'download', label: 'download...' },
      { id: 'sep', separator: true },
      { id: 'new-folder', label: 'new folder...' },
    ];
    if (canUpdateProject) {
      items.push({ id: 'sep-update', separator: true });
      items.push({ id: 'update', label: 'update...' });
    }

    return (
      <ul
        className="explorer-context-menu"
        style={{ left: menu.x, top: menu.y }}
        role="menu"
        ref={(el) => {
          this.contextMenuEl = el;
        }}
      >
        {items.map((item) => {
          if (item.separator) {
            return (
              <li key={item.id} className="explorer-context-menu-separator" role="separator" />
            );
          }
          return (
            <li key={item.id} role="none">
              <button
                type="button"
                className="explorer-context-menu-item"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => this.onContextMenuAction(item.id)}
              >
                {item.label}
              </button>
            </li>
          );
        })}
      </ul>
    );
  };

  onToggleDesignated = (node) => {
    if (!this.props.playScriptSelect || !node || !node.url) {
      return;
    }
    const project = projectForResource(node.url);
    if (!project) {
      return;
    }
    if (node.designated) {
      this.props.playScriptSelect(project, null);
    } else {
      this.props.playScriptSelect(project, node.url);
    }
  };

  componentDidMount() {
    this.collapseNewNonCodeSections();
  }

  componentDidUpdate(prevProps) {
    this.collapseNewNonCodeSections();

    const collapsedChanged = prevProps.collapsedCategories !== this.props.collapsedCategories;
    const heightChanged =
      (prevProps.style && prevProps.style.height) !== (this.props.style && this.props.style.height);
    if (collapsedChanged || heightChanged) {
      // Wait a frame so section refs reflect the new expanded/collapsed DOM.
      window.requestAnimationFrame(() => this.fitExpandedSectionHeights());
    }
  }

  // First time we see a non-code section, start it collapsed (code stays open).
  collapseNewNonCodeSections = () => {
    if (!this.props.explorerCollapseSections) {
      return;
    }
    const sectionNodes = this.getOrderedSectionNodes();
    if (sectionNodes.length === 0) {
      return;
    }

    const collapsed = this.props.collapsedCategories;
    const toCollapse = [];
    sectionNodes.forEach((node) => {
      if (this.seenSectionUrls.has(node.url)) {
        return;
      }
      this.seenSectionUrls.add(node.url);
      if (node.name !== 'code' && !(collapsed && collapsed.has(node.url))) {
        toCollapse.push(node.url);
      }
    });

    if (toCollapse.length > 0) {
      this.props.explorerCollapseSections(toCollapse);
    }
  };

  getOrderedSectionNodes = () => {
    const dustNode = (this.props.data || []).find((n) => n.name === USER_DATA_PATH);
    const dustChildren = dustNode && dustNode.children ? dustNode.children : [];
    return orderSections(
      dustChildren.filter((n) => n.children !== undefined),
      this.props.sectionOrder,
    );
  };

  // Keep non-last fixed heights from exceeding the panel so the last section
  // (and anything below) stays reachable after collapse/expand cycles.
  fitExpandedSectionHeights = () => {
    const explorer = this.explorer;
    if (!explorer || !this.props.explorerSetSectionHeights) {
      return;
    }

    const sectionNodes = this.getOrderedSectionNodes();
    const collapsed = this.props.collapsedCategories;
    const expanded = sectionNodes.filter((node) => !(collapsed && collapsed.has(node.url)));
    if (expanded.length < 2) {
      return;
    }

    let collapsedHeaders = 0;
    sectionNodes.forEach((node) => {
      if (!(collapsed && collapsed.has(node.url))) {
        return;
      }
      const el = this.sectionRefs[node.name];
      if (el) {
        collapsedHeaders += el.getBoundingClientRect().height;
      }
    });

    const nonLast = expanded.slice(0, -1);
    const available = explorer.clientHeight - collapsedHeaders;
    // Leave at least a minimum strip for the last expanded section.
    const roomForNonLast = Math.max(0, available - MIN_SECTION_HEIGHT);
    const stored = this.props.sectionHeights || {};

    let sum = 0;
    const measured = nonLast.map((node) => {
      const el = this.sectionRefs[node.name];
      const fallback = el ? Math.round(el.getBoundingClientRect().height) : MIN_SECTION_HEIGHT;
      const height = Math.max(MIN_SECTION_HEIGHT, stored[node.name] || fallback);
      sum += height;
      return { name: node.name, height };
    });

    if (sum <= roomForNonLast) {
      return;
    }

    const next = {};
    let allocated = 0;
    measured.forEach((item, index) => {
      if (index === measured.length - 1) {
        next[item.name] = Math.max(MIN_SECTION_HEIGHT, roomForNonLast - allocated);
        return;
      }
      const scaled = Math.max(MIN_SECTION_HEIGHT, Math.floor((item.height / sum) * roomForNonLast));
      next[item.name] = scaled;
      allocated += scaled;
    });

    const changed = measured.some((item) => stored[item.name] !== next[item.name]);
    if (changed) {
      this.props.explorerSetSectionHeights(next);
    }
  };

  canDragNode = (node) => Boolean(node && node.url && !isProtectedResource(node.url));

  findLocalMoveConflicts = (sources, destination) => {
    const destNode = findNodeByUrl(this.props.data, destination);
    if (!destNode || !Array.isArray(destNode.children)) {
      return [];
    }
    const byName = new Map(destNode.children.map((child) => [child.name, child]));
    const conflicts = [];
    const seen = new Set();
    sources.forEach((source) => {
      const sourceNode = findNodeByUrl(this.props.data, source);
      const base = (sourceNode && sourceNode.name) || source.split('/').pop();
      let decoded = base;
      try {
        decoded = decodeURIComponent(base);
      } catch (e) {
        decoded = base;
      }
      const existing = byName.get(decoded) || byName.get(base);
      if (!existing || existing.url === source) {
        return;
      }
      if (seen.has(existing.url)) {
        return;
      }
      seen.add(existing.url);
      conflicts.push({
        name: existing.name,
        url: existing.url,
        isDirectory: existing.children !== undefined,
      });
    });
    return conflicts;
  };

  showMoveOverwriteConfirm = (sources, destination, conflicts) => {
    if (!this.props.showModal) {
      return;
    }
    const complete = (choice) => {
      this.props.hideModal();
      if (choice === 'ok') {
        this.performDustMove(sources, destination, true, conflicts);
      }
    };
    const content = (
      <ModalContent
        message="Replace existing files?"
        supporting="These destination entries will be overwritten."
        buttonAction={complete}
      >
        <ul className="explorer-move-conflicts">
          {conflicts.map((conflict) => (
            <li key={conflict.url}>
              {conflict.name}
              {conflict.isDirectory ? ' (folder)' : ''}
            </li>
          ))}
        </ul>
      </ModalContent>
    );
    this.props.showModal(content);
  };

  performDustMove = (sources, destination, overwrite = false, knownConflicts = null) => {
    if (!this.props.resourceMove || !isValidDustMove(sources, destination)) {
      return;
    }

    if (!overwrite) {
      const localConflicts = this.findLocalMoveConflicts(sources, destination);
      const virtualOnly = sources.every((source) => {
        const node = findNodeByUrl(this.props.data, source);
        return Boolean(node && node.virtual);
      });
      if (virtualOnly && localConflicts.length > 0) {
        this.showMoveOverwriteConfirm(sources, destination, localConflicts);
        return;
      }
    }

    const runMove = () => {
      this.props.resourceMove(sources, destination, {
        overwrite,
        onConflicts: (conflicts) => {
          const annotated = (conflicts || []).map((conflict) => {
            const node = findNodeByUrl(this.props.data, conflict.url);
            return {
              ...conflict,
              isDirectory: Boolean(node && node.children !== undefined),
            };
          });
          this.showMoveOverwriteConfirm(sources, destination, annotated);
        },
      });
    };

    if (overwrite && knownConflicts && knownConflicts.length > 0) {
      // Virtual sources overwrite persisted destinations via delete-then-retarget.
      const virtualSources = sources.filter((source) => {
        const node = findNodeByUrl(this.props.data, source);
        return Boolean(node && node.virtual);
      });
      const deletes = knownConflicts.filter((conflict) =>
        virtualSources.some((source) => {
          const node = findNodeByUrl(this.props.data, source);
          const name = (node && node.name) || decodeURIComponent(source.split('/').pop());
          return name === conflict.name;
        }),
      );
      if (deletes.length > 0 && this.props.resourceDelete) {
        let pending = deletes.length;
        deletes.forEach((conflict) => {
          this.props.resourceDelete(conflict.url, () => {
            pending -= 1;
            if (pending <= 0) {
              runMove();
            }
          });
        });
        return;
      }
    }

    runMove();
  };

  onDustDragStart = (event, node) => {
    const sources = sourcesForDrag(node);
    dustDragSources = sources;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(DUST_DRAG_TYPE, JSON.stringify(sources));
    event.dataTransfer.setData('text/plain', node.url || '');
  };

  onDustDragEnd = () => {
    dustDragSources = null;
    if (this.state.dustDragOverUrl) {
      this.setState({ dustDragOverUrl: null });
    }
  };

  onDustDragOverDestination = (destination, highlightUrl) => {
    const mark = highlightUrl || destination;
    if (this.state.dustDragOverUrl !== mark) {
      this.setState({ dustDragOverUrl: mark });
    }
  };

  onDustDragLeave = () => {
    if (this.state.dustDragOverUrl) {
      this.setState({ dustDragOverUrl: null });
    }
  };

  onDustNodeDragOver = (event, node) => {
    if (![...event.dataTransfer.types].includes(DUST_DRAG_TYPE)) {
      return;
    }
    const destination = resolveDropDestination(node);
    if (!isValidDustMove(dustDragSources || [], destination)) {
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    // Highlight the directory that will receive the drop (file → parent).
    const highlightUrl = node.children !== undefined ? node.url : destination;
    this.onDustDragOverDestination(destination, highlightUrl);
  };

  onDustNodeDragLeave = (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    this.onDustDragLeave();
  };

  onDustNodeDrop = (event, node) => {
    event.preventDefault();
    let sources = [];
    try {
      sources = JSON.parse(event.dataTransfer.getData(DUST_DRAG_TYPE) || '[]');
    } catch (err) {
      sources = dustDragSources || [];
    }
    const destination = resolveDropDestination(node);
    this.setState({ dustDragOverUrl: null });
    dustDragSources = null;
    this.performDustMove(sources, destination, false);
  };

  onDustDrop = (sources, destination) => {
    this.setState({ dustDragOverUrl: null });
    dustDragSources = null;
    this.performDustMove(sources, destination, false);
  };

  onLooseToggle = (node, toggled) => {
    this.props.explorerActiveNode(node);
    if (node.children) {
      this.props.explorerToggleNode(node, toggled);
      if (toggled && node.children.length === 0) {
        this.props.directoryRead(node.url);
      }
    } else {
      this.props.bufferSelect(node.url);
    }
  };

  onLooseDoubleClick = (node) => {
    if (!node.children && this.props.tabPin) {
      this.props.tabPin(node.url);
    }
  };

  onSectionDrop = (draggedName, targetName) => {
    const dustNode = (this.props.data || []).find((n) => n.name === USER_DATA_PATH);
    const dustChildren = dustNode && dustNode.children ? dustNode.children : [];
    const sectionNodes = dustChildren.filter((n) => n.children !== undefined);
    const sectionNames = new Set(sectionNodes.map((n) => n.name));
    if (!sectionNames.has(draggedName) || !sectionNames.has(targetName)) {
      return;
    }
    const nextOrder = moveSectionInOrder(
      sectionNodes,
      this.props.sectionOrder,
      draggedName,
      targetName,
    );
    if (this.props.explorerReorderSections) {
      this.props.explorerReorderSections(nextOrder);
    }
  };

  getDustNode = () => (this.props.data || []).find((n) => n.name === USER_DATA_PATH);

  ensureSectionExpanded = (sectionUrl) => {
    if (
      sectionUrl &&
      this.props.collapsedCategories &&
      this.props.collapsedCategories.has(sectionUrl) &&
      this.props.explorerToggleCategory
    ) {
      this.props.explorerToggleCategory(sectionUrl);
    }
  };

  showUploadProgress = ({ index, total, name, bytesLoaded, bytesTotal }) => {
    this.pendingUploadProgress = { index, total, name, bytesLoaded, bytesTotal };
    if (this.uploadProgressFrame != null) {
      return;
    }
    this.uploadProgressFrame = window.requestAnimationFrame(() => {
      this.uploadProgressFrame = null;
      const progress = this.pendingUploadProgress;
      if (!progress) {
        return;
      }
      const supporting =
        progress.total > 1
          ? `${progress.index + 1} of ${progress.total}: ${progress.name}`
          : progress.name;
      this.props.showModal(
        <ModalProgress
          message="Uploading..."
          supporting={supporting}
          bytesLoaded={progress.bytesLoaded}
          bytesTotal={progress.bytesTotal}
          buttonAction={() => {
            if (this.uploadAbortController) {
              this.uploadAbortController.abort();
            }
          }}
        />,
      );
    });
  };

  uploadFiles = async (destinationUrl, files, directories = []) => {
    if (!this.props.filesUpload || ((!files || files.length === 0) && directories.length === 0)) {
      return;
    }

    this.uploadAbortController = new AbortController();
    const { signal } = this.uploadAbortController;
    const list = files || [];
    const bytesTotal = list.reduce((sum, item) => sum + ((item.file || item).size || 0), 0);
    const firstName =
      (list[0] && (list[0].relativePath || list[0].name)) ||
      (directories[0] ? `folder ${directories[0]}` : 'files');

    this.showUploadProgress({
      index: 0,
      total: Math.max(list.length, 1),
      name: firstName,
      bytesLoaded: 0,
      bytesTotal,
    });

    let result;
    try {
      result = await this.props.filesUpload(destinationUrl, list, {
        signal,
        directories,
        onProgress: (progress) => {
          this.showUploadProgress(progress);
        },
      });
    } finally {
      if (this.uploadProgressFrame != null) {
        window.cancelAnimationFrame(this.uploadProgressFrame);
        this.uploadProgressFrame = null;
      }
      this.pendingUploadProgress = null;
      this.uploadAbortController = null;
    }

    if (result && result.insufficientSpace) {
      const { needed, available } = result.insufficientSpace;
      this.props.showModal(
        <ModalContent
          message="Not enough space"
          supporting={`Need ${prettyBytes(needed)}; ${prettyBytes(available)} available.`}
          confirmOnly
          buttonAction={() => this.props.hideModal()}
        />,
      );
      return;
    }

    if (result && result.failed && result.failed.length > 0) {
      const detail = result.failed.map((f) => `${f.name}: ${f.error}`).join(', ');
      this.props.showModal(
        <ModalContent
          message="Upload failed"
          supporting={detail}
          confirmOnly
          buttonAction={() => this.props.hideModal()}
        />,
      );
      return;
    }

    this.props.hideModal();
  };

  onFilesDropped = async (destination, dataTransfer, sectionUrl) => {
    if (!destination || !destination.url) {
      return;
    }

    this.ensureSectionExpanded(sectionUrl);

    this.props.showModal(
      <ModalProgress
        message="Reading dropped files..."
        supporting="Preparing upload"
        buttonAction={() => this.props.hideModal()}
      />,
    );

    let collected;
    try {
      collected = await collectUploadItemsFromDataTransfer(dataTransfer);
    } catch (e) {
      this.props.showModal(
        <ModalContent
          message="Upload failed"
          supporting="Could not read the dropped files or folders."
          confirmOnly
          buttonAction={() => this.props.hideModal()}
        />,
      );
      return;
    }

    const { files, directories } = collected;
    if (files.length === 0 && directories.length === 0) {
      this.props.hideModal();
      return;
    }

    const virtualPaths = this.props.virtualNamesForDirectory
      ? this.props.virtualNamesForDirectory(destination.url)
      : [];

    let classified;
    try {
      classified = await classifyUploadItems(destination.url, files, virtualPaths);
    } catch (e) {
      this.props.showModal(
        <ModalContent
          message="Upload failed"
          supporting="Could not check for existing files."
          confirmOnly
          buttonAction={() => this.props.hideModal()}
        />,
      );
      return;
    }

    const { newFiles, overwriteFiles, blockedByDirectory } = classified;

    if (overwriteFiles.length === 0) {
      if (blockedByDirectory.length > 0 && newFiles.length === 0 && directories.length === 0) {
        this.props.showModal(
          <ModalContent
            message="Nothing to upload"
            supporting={`Skipped (folder/file conflict): ${blockedByDirectory.join(', ')}`}
            confirmOnly
            buttonAction={() => this.props.hideModal()}
          />,
        );
        return;
      }
      await this.uploadFiles(destination.url, newFiles, directories);
      return;
    }

    const parts = [`Replace: ${overwriteFiles.map((f) => f.relativePath || f.name).join(', ')}`];
    if (newFiles.length > 0) {
      parts.push(`Also uploading: ${newFiles.map((f) => f.relativePath || f.name).join(', ')}`);
    }
    if (blockedByDirectory.length > 0) {
      parts.push(`Skipped (folder/file conflict): ${blockedByDirectory.join(', ')}`);
    }

    this.props.showModal(
      <ModalContent
        message="Replace existing files?"
        supporting={parts.join(' ')}
        buttonAction={(choice) => {
          this.props.hideModal();
          if (choice === 'ok') {
            this.uploadFiles(destination.url, [...newFiles, ...overwriteFiles], directories);
          } else {
            this.uploadFiles(destination.url, newFiles, directories);
          }
        }}
      />,
    );
  };

  resolveLooseDropDestination = (node, parentNode) => {
    const dustNode = this.getDustNode();
    if (!node) {
      if (!dustNode) {
        return undefined;
      }
      return { url: dustNode.url, name: dustNode.name };
    }
    return destinationForDropTarget({
      ...node,
      parentUrl: parentNode ? parentNode.url : dustNode && dustNode.url,
      parentName: parentNode ? parentNode.name : dustNode && dustNode.name,
    });
  };

  onLooseNodeDragOver = (event, node, parentNode) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onLooseFileDragOver(event, node, parentNode);
      return;
    }
    this.onDustNodeDragOver(event, node);
  };

  onLooseNodeDragLeave = (event, node) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onLooseFileDragLeave(event);
      return;
    }
    this.onDustNodeDragLeave(event, node);
  };

  onLooseNodeDrop = (event, node, parentNode) => {
    if (hasFileDrag(event.dataTransfer)) {
      this.onLooseFileDrop(event, node, parentNode);
      return;
    }
    this.onDustNodeDrop(event, node);
  };

  onLooseFileDragOver = (event, node, parentNode) => {
    if (!hasFileDrag(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    const dest = this.resolveLooseDropDestination(node, parentNode);
    if (dest && this.state.looseFileDropHighlightUrl !== dest.url) {
      this.setState({ looseFileDropHighlightUrl: dest.url });
    }
  };

  onLooseFileDragLeave = (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    if (this.state.looseFileDropHighlightUrl) {
      this.setState({ looseFileDropHighlightUrl: undefined });
    }
  };

  onLooseFileDrop = (event, node, parentNode) => {
    if (!hasFileDrag(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const dest = this.resolveLooseDropDestination(node, parentNode);
    this.setState({ looseFileDropHighlightUrl: undefined });
    if (dest) {
      this.onFilesDropped(dest, event.dataTransfer, undefined);
    }
  };

  // Snapshot current expanded section heights before a resize drag so siblings keep size.
  onSectionResizeStart = () => {
    const dustNode = (this.props.data || []).find((n) => n.name === USER_DATA_PATH);
    const dustChildren = dustNode && dustNode.children ? dustNode.children : [];
    const sectionNodes = orderSections(
      dustChildren.filter((n) => n.children !== undefined),
      this.props.sectionOrder,
    );
    const heights = {};
    sectionNodes.forEach((node) => {
      if (this.props.collapsedCategories && this.props.collapsedCategories.has(node.url)) {
        return;
      }
      const el = this.sectionRefs[node.name];
      if (el) {
        heights[node.name] = Math.round(el.getBoundingClientRect().height);
      }
    });
    if (this.props.explorerSetSectionHeights) {
      this.props.explorerSetSectionHeights(heights);
    }
    return heights;
  };

  render() {
    const dustNode = (this.props.data || []).find((n) => n.name === USER_DATA_PATH);
    const dustChildren = dustNode && dustNode.children ? dustNode.children : [];
    const sectionNodes = orderSections(
      dustChildren.filter((n) => n.children !== undefined),
      this.props.sectionOrder,
    );
    const looseNodes = dustChildren.filter((n) => n.children === undefined);
    const sectionUrls = sectionNodes.map((n) => n.url);
    const expandedCount = sectionNodes.filter(
      (n) => !(this.props.collapsedCategories && this.props.collapsedCategories.has(n.url)),
    ).length;
    const lockHeights = expandedCount >= 2;
    const contextMenuUrl =
      this.state.contextMenu && this.state.contextMenu.node
        ? this.state.contextMenu.node.url
        : null;
    const dustHandlers = {
      dustDragOverUrl: this.state.dustDragOverUrl,
      onDustDragStart: this.onDustDragStart,
      onDustDragEnd: this.onDustDragEnd,
      onDustNodeDragOver: this.onDustNodeDragOver,
      onDustNodeDragLeave: this.onDustNodeDragLeave,
      onDustNodeDrop: this.onDustNodeDrop,
      onDustDragOverDestination: this.onDustDragOverDestination,
      onDustDragLeave: this.onDustDragLeave,
      onDustDrop: this.onDustDrop,
      onNodeContextMenu: this.openContextMenu,
      contextMenuUrl,
      onFilesDropped: this.onFilesDropped,
    };
    const shared = sectionSharedProps(this.props, sectionUrls, lockHeights, dustHandlers);

    let lastExpandedName;
    for (let i = sectionNodes.length - 1; i >= 0; i -= 1) {
      const node = sectionNodes[i];
      if (!(this.props.collapsedCategories && this.props.collapsedCategories.has(node.url))) {
        lastExpandedName = node.name;
        break;
      }
    }

    // Drop refs for sections that no longer exist.
    Object.keys(this.sectionRefs).forEach((name) => {
      if (!sectionNodes.some((n) => n.name === name)) {
        delete this.sectionRefs[name];
      }
    });

    return (
      <div
        className={`explorer${this.props.hidden ? ' hidden' : ''}`} // FIXME: change this to use classname
        style={{ height: this.props.style && this.props.style.height }}
        ref={(elem) => (this.explorer = elem)}
      >
        {looseNodes.length > 0 ? (
          <ScrollArea className="explorer-section-tree explorer-loose-tree">
            <Tree
              style={treeStyle}
              data={looseNodes}
              onToggle={this.onLooseToggle}
              onDoubleClick={this.onLooseDoubleClick}
              decorators={this.explorerDecorators}
              canDragNode={this.canDragNode}
              onNodeDragStart={this.onDustDragStart}
              onNodeDragEnd={this.onDustDragEnd}
              onNodeDragOver={this.onLooseNodeDragOver}
              onNodeDragLeave={this.onLooseNodeDragLeave}
              onNodeDrop={this.onLooseNodeDrop}
              onNodeContextMenu={this.openContextMenu}
              dragOverUrl={this.state.dustDragOverUrl}
              dropHighlightUrl={this.state.looseFileDropHighlightUrl}
              contextMenuUrl={contextMenuUrl}
              onTreeDragOver={(event) => this.onLooseFileDragOver(event, null, null)}
              onTreeDragLeave={this.onLooseFileDragLeave}
              onTreeDrop={(event) => this.onLooseFileDrop(event, null, null)}
            />
          </ScrollArea>
        ) : null}
        {sectionNodes.map((sectionNode, index) => {
          const isExpanded = !(
            this.props.collapsedCategories && this.props.collapsedCategories.has(sectionNode.url)
          );
          let prevExpandedName;
          if (isExpanded) {
            for (let i = index - 1; i >= 0; i -= 1) {
              const candidate = sectionNodes[i];
              if (!(
                this.props.collapsedCategories && this.props.collapsedCategories.has(candidate.url)
              )) {
                prevExpandedName = candidate.name;
                break;
              }
            }
          }
          return (
            <Section
              key={sectionNode.url}
              name={sectionNode.name}
              sectionNode={sectionNode}
              {...shared}
              resourceDownload={this.handleContextDownload}
              prevExpandedName={prevExpandedName}
              isLastExpanded={sectionNode.name === lastExpandedName}
              canResize={lockHeights && !!prevExpandedName}
              onSectionDrop={this.onSectionDrop}
              onSectionResizeStart={this.onSectionResizeStart}
              sectionDomRef={(el) => {
                if (el) {
                  this.sectionRefs[sectionNode.name] = el;
                } else {
                  delete this.sectionRefs[sectionNode.name];
                }
              }}
            />
          );
        })}
        {this.renderContextMenu()}
      </div>
    );
  }
}

export default Explorer;
