import React, { Component } from 'react';
import cx from 'classname';

import './tree.css';

const Loading = ({ style }) => <div style={style}>loading...</div>;

// Lucide chevron-right / chevron-down (https://lucide.dev/icons/)
const ChevronRight = ({ size }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ display: 'block' }}
  >
    <path d="m9 18 6-6-6-6" />
  </svg>
);

const ChevronDown = ({ size }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ display: 'block' }}
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const Toggle = ({ style, toggled }) => {
  const { height, width } = style;
  const size = Math.max(height || 12, width || 12);

  return (
    <span style={style.base} className="explorer-tree-chevron">
      {toggled ? <ChevronDown size={size} /> : <ChevronRight size={size} />}
    </span>
  );
};

const Header = ({ node, style }) => (
  <div style={style.base}>
    <div style={style.title}>{node.name}</div>
  </div>
);

class Container extends Component {
  render() {
    const {
      style,
      decorators,
      terminal,
      onClick,
      onDoubleClick,
      node,
      draggable,
      onDragStart,
      onDragEnd,
      onDragOver,
      onDragLeave,
      onDrop,
      onContextMenu,
      dragOver,
      contextMenuTarget,
    } = this.props;
    const ToggleDecorator = decorators.Toggle;
    const HeaderDecorator = decorators.Header;
    const rowStyle = {
      ...style.container,
      display: 'flex',
      alignItems: 'center',
    };

    return (
      <div
        className={cx('explorer-tree-row', {
          'dust-drag-over': dragOver,
          'context-menu-target': contextMenuTarget,
        })}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
        style={rowStyle}
        role="presentation"
        draggable={Boolean(draggable)}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {!terminal ? (
          <span className="explorer-tree-toggle">
            <ToggleDecorator style={style.toggle} toggled={!!node.toggled} />
          </span>
        ) : (
          <span className="explorer-tree-toggle-spacer" />
        )}
        <HeaderDecorator node={node} style={style.header} />
      </div>
    );
  }
}

export const decorators = {
  Loading,
  Toggle,
  Header,
  Container,
};

class TreeNode extends Component {
  dragMoved = false;

  onClick = () => {
    const { node, onToggle } = this.props;
    if (this.dragMoved) {
      return;
    }
    if (onToggle) {
      onToggle(node, !node.toggled);
    }
  };

  onDoubleClick = () => {
    const { node, onDoubleClick } = this.props;
    if (onDoubleClick) {
      onDoubleClick(node);
    }
  };

  onDragStart = (event) => {
    const { node, onNodeDragStart, canDragNode } = this.props;
    if (canDragNode && !canDragNode(node)) {
      event.preventDefault();
      return;
    }
    this.dragMoved = true;
    if (onNodeDragStart) {
      onNodeDragStart(event, node);
    }
  };

  onDragEnd = (event) => {
    const { node, onNodeDragEnd } = this.props;
    if (onNodeDragEnd) {
      onNodeDragEnd(event, node);
    }
    window.setTimeout(() => {
      this.dragMoved = false;
    }, 0);
  };

  onDragOver = (event) => {
    const { node, onNodeDragOver } = this.props;
    if (onNodeDragOver) {
      onNodeDragOver(event, node);
      // Keep the section empty-pad handler from also claiming this drop.
      event.stopPropagation();
    }
  };

  onDragLeave = (event) => {
    const { node, onNodeDragLeave } = this.props;
    if (onNodeDragLeave) {
      onNodeDragLeave(event, node);
      event.stopPropagation();
    }
  };

  onDrop = (event) => {
    const { node, onNodeDrop } = this.props;
    if (onNodeDrop) {
      onNodeDrop(event, node);
      event.stopPropagation();
    }
  };

  onContextMenu = (event) => {
    const { node, onNodeContextMenu } = this.props;
    if (onNodeContextMenu) {
      onNodeContextMenu(event, node);
    }
  };

  render() {
    const {
      node,
      style,
      decorators: propsDecorators,
      onToggle,
      onDoubleClick,
      canDragNode,
      dragOverUrl,
      contextMenuUrl,
    } = this.props;
    const nodeDecorators = { ...propsDecorators, ...(node.decorators || {}) };
    const terminal = !node.children;
    const headerStyle = { ...style, container: style.container };
    const NodeContainer = nodeDecorators.Container;
    const draggable = !canDragNode || canDragNode(node);

    return (
      <li style={style.base}>
        <NodeContainer
          decorators={nodeDecorators}
          node={node}
          onClick={this.onClick}
          onDoubleClick={this.onDoubleClick}
          onContextMenu={this.onContextMenu}
          style={headerStyle}
          terminal={terminal}
          draggable={draggable}
          onDragStart={this.onDragStart}
          onDragEnd={this.onDragEnd}
          onDragOver={this.onDragOver}
          onDragLeave={this.onDragLeave}
          onDrop={this.onDrop}
          dragOver={Boolean(dragOverUrl && dragOverUrl === node.url)}
          contextMenuTarget={Boolean(contextMenuUrl && contextMenuUrl === node.url)}
        />
        {node.toggled ? this.renderChildren(nodeDecorators, onToggle, onDoubleClick) : null}
      </li>
    );
  }

  renderChildren(nodeDecorators, onToggle, onDoubleClick) {
    const {
      node,
      style,
      decorators: propsDecorators,
      onNodeDragStart,
      onNodeDragEnd,
      onNodeDragOver,
      onNodeDragLeave,
      onNodeDrop,
      onNodeContextMenu,
      canDragNode,
      dragOverUrl,
      contextMenuUrl,
    } = this.props;
    const LoadingDecorator = nodeDecorators.Loading;

    if (node.loading) {
      return (
        <ul style={style.subtree} className="explorer-tree-subtree">
          <li>
            <LoadingDecorator style={style.loading} />
          </li>
        </ul>
      );
    }

    let { children } = node;
    if (!Array.isArray(children)) {
      children = children ? [children] : [];
    }

    return (
      <ul style={style.subtree} className="explorer-tree-subtree">
        {children.map((child, index) => (
          <TreeNode
            key={child.url || child.id || index}
            decorators={propsDecorators}
            node={child}
            onToggle={onToggle}
            onDoubleClick={onDoubleClick}
            onNodeDragStart={onNodeDragStart}
            onNodeDragEnd={onNodeDragEnd}
            onNodeDragOver={onNodeDragOver}
            onNodeDragLeave={onNodeDragLeave}
            onNodeDrop={onNodeDrop}
            onNodeContextMenu={onNodeContextMenu}
            canDragNode={canDragNode}
            dragOverUrl={dragOverUrl}
            contextMenuUrl={contextMenuUrl}
            style={style}
          />
        ))}
      </ul>
    );
  }
}

class Tree extends Component {
  render() {
    const {
      data: propsData,
      onToggle,
      onDoubleClick,
      style,
      decorators: propsDecorators,
      onNodeDragStart,
      onNodeDragEnd,
      onNodeDragOver,
      onNodeDragLeave,
      onNodeDrop,
      onNodeContextMenu,
      canDragNode,
      dragOverUrl,
      contextMenuUrl,
    } = this.props;
    const data = Array.isArray(propsData) ? propsData : [propsData];
    const treeDecorators = propsDecorators || decorators;

    return (
      <ul className="explorer-tree" style={style.tree.base}>
        {data.map((node, index) => (
          <TreeNode
            key={node.url || node.id || index}
            decorators={treeDecorators}
            node={node}
            onToggle={onToggle}
            onDoubleClick={onDoubleClick}
            onNodeDragStart={onNodeDragStart}
            onNodeDragEnd={onNodeDragEnd}
            onNodeDragOver={onNodeDragOver}
            onNodeDragLeave={onNodeDragLeave}
            onNodeDrop={onNodeDrop}
            onNodeContextMenu={onNodeContextMenu}
            canDragNode={canDragNode}
            dragOverUrl={dragOverUrl}
            contextMenuUrl={contextMenuUrl}
            style={style.tree.node}
          />
        ))}
      </ul>
    );
  }
}

export default Tree;
