import React, { Component } from 'react';
import cx from 'classname';
import { resourceBasename } from '../model/buffer-project';
import './editor-tab-bar.css';

export const EDITOR_TAB_BAR_HEIGHT = 29;

const EditorTab = (props) => {
  const { tab, isActive, modified, onSelect, onPin, onClose } = props;
  const resource = tab.get('resource');
  const pinned = tab.get('pinned');
  const label = resourceBasename(resource) || resource;

  return (
    <button
      type="button"
      className={cx('editor-tab', {
        'editor-tab-active': isActive,
        'editor-tab-ephemeral': !pinned,
        'editor-tab-modified': modified,
      })}
      onClick={() => onSelect(resource)}
      onDoubleClick={(event) => {
        event.preventDefault();
        if (!pinned) {
          onPin(resource);
        }
      }}
    >
      <span className="editor-tab-label">{label}</span>
      <span
        className="editor-tab-close"
        role="button"
        tabIndex={-1}
        onClick={(event) => {
          event.stopPropagation();
          onClose(resource);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <svg
          className="editor-tab-close-icon"
          width="7.5"
          height="7.5"
          viewBox="0 0 10 10"
          aria-hidden="true"
        >
          <path
            d="M1.5 1.5 L8.5 8.5 M8.5 1.5 L1.5 8.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.083"
            strokeLinecap="square"
          />
        </svg>
      </span>
    </button>
  );
};

const ProjectBadge = ({ project }) => {
  if (!project) {
    return <div className="editor-tab-bar-badge" />;
  }

  return (
    <div className="editor-tab-bar-badge">
      <span className="editor-project-badge">
        <span className="editor-project-badge-name">{project}</span>
      </span>
    </div>
  );
};

class EditorTabBar extends Component {
  constructor(props) {
    super(props);
    this.state = {
      scrollable: false,
      thumbWidth: 0,
      thumbLeft: 0,
      railVisible: false,
    };
    this.viewportRef = React.createRef();
    this.rowRef = React.createRef();
  }

  componentDidMount() {
    this.observe();
    this.updateThumb();
    const viewport = this.viewportRef.current;
    if (viewport) {
      viewport.addEventListener('wheel', this.handleWheel, { passive: false });
    }
  }

  componentDidUpdate(prevProps) {
    if (prevProps.tabs !== this.props.tabs || prevProps.activeBuffer !== this.props.activeBuffer) {
      this.updateThumb();
      this.scrollActiveTabIntoView();
    }
  }

  componentWillUnmount() {
    const viewport = this.viewportRef.current;
    if (viewport) {
      viewport.removeEventListener('wheel', this.handleWheel);
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }
  }

  observe = () => {
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    if (!this.resizeObserver) {
      this.resizeObserver = new ResizeObserver(() => this.updateThumb());
    }
    if (this.viewportRef.current) {
      this.resizeObserver.observe(this.viewportRef.current);
    }
    if (this.rowRef.current) {
      this.resizeObserver.observe(this.rowRef.current);
    }
  };

  updateThumb = () => {
    const viewport = this.viewportRef.current;
    if (!viewport) {
      return;
    }
    const { clientWidth, scrollWidth, scrollLeft } = viewport;
    const scrollable = scrollWidth > clientWidth + 1;
    let thumbWidth = 0;
    let thumbLeft = 0;
    if (scrollable && clientWidth > 0) {
      thumbWidth = Math.max(24, Math.round((clientWidth / scrollWidth) * clientWidth));
      const maxLeft = clientWidth - thumbWidth;
      const maxScroll = scrollWidth - clientWidth;
      thumbLeft = maxScroll > 0 ? Math.round((scrollLeft / maxScroll) * maxLeft) : 0;
    }
    if (
      this.state.scrollable !== scrollable ||
      this.state.thumbWidth !== thumbWidth ||
      this.state.thumbLeft !== thumbLeft
    ) {
      this.setState({ scrollable, thumbWidth, thumbLeft });
    }
  };

  scrollActiveTabIntoView = () => {
    const viewport = this.viewportRef.current;
    const row = this.rowRef.current;
    if (!viewport || !row) {
      return;
    }
    const active = row.querySelector('.editor-tab-active');
    if (!active) {
      return;
    }
    const tabLeft = active.offsetLeft;
    const tabRight = tabLeft + active.offsetWidth;
    const viewLeft = viewport.scrollLeft;
    const viewRight = viewLeft + viewport.clientWidth;
    if (tabLeft < viewLeft) {
      viewport.scrollLeft = tabLeft;
    } else if (tabRight > viewRight) {
      viewport.scrollLeft = tabRight - viewport.clientWidth;
    }
  };

  handleScroll = () => {
    this.updateThumb();
  };

  handleWheel = (event) => {
    const viewport = this.viewportRef.current;
    if (!viewport || !this.state.scrollable) {
      return;
    }
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (delta === 0) {
      return;
    }
    event.preventDefault();
    viewport.scrollLeft += delta;
  };

  handlePointerEnter = () => {
    if (this.state.scrollable) {
      this.setState({ railVisible: true });
    }
  };

  handlePointerLeave = () => {
    this.setState({ railVisible: false });
  };

  handleRailPointerDown = (event) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    const viewport = this.viewportRef.current;
    if (!viewport) {
      return;
    }
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const { clientWidth, scrollWidth } = viewport;
    const { thumbWidth } = this.state;
    const maxLeft = clientWidth - thumbWidth;
    const nextLeft = Math.min(maxLeft, Math.max(0, x - thumbWidth / 2));
    const maxScroll = scrollWidth - clientWidth;
    viewport.scrollLeft = maxScroll > 0 && maxLeft > 0 ? (nextLeft / maxLeft) * maxScroll : 0;
  };

  handleThumbPointerDown = (event) => {
    const viewport = this.viewportRef.current;
    if (!viewport) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const startX = event.clientX;
    const startScrollLeft = viewport.scrollLeft;
    const { clientWidth, scrollWidth } = viewport;
    const maxScroll = scrollWidth - clientWidth;
    const maxLeft = clientWidth - this.state.thumbWidth;
    const scrollPerPixel = maxLeft > 0 ? maxScroll / maxLeft : 0;
    const target = event.currentTarget;

    if (target.setPointerCapture) {
      target.setPointerCapture(event.pointerId);
    }

    const onMove = (moveEvent) => {
      moveEvent.preventDefault();
      const delta = moveEvent.clientX - startX;
      viewport.scrollLeft = Math.min(
        maxScroll,
        Math.max(0, startScrollLeft + delta * scrollPerPixel),
      );
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  };

  render() {
    const { tabs, activeBuffer, buffers, project, onSelect, onPin, onClose } = this.props;
    const { scrollable, thumbWidth, thumbLeft, railVisible } = this.state;

    return (
      <div className="editor-tab-bar">
        <div
          className="editor-tab-bar-tabs"
          onPointerEnter={this.handlePointerEnter}
          onPointerLeave={this.handlePointerLeave}
        >
          <div
            className="editor-tab-bar-tabs-viewport"
            ref={this.viewportRef}
            onScroll={this.handleScroll}
          >
            <div className="editor-tab-bar-tabs-row" ref={this.rowRef}>
              {(tabs || []).map((tab) => {
                const resource = tab.get('resource');
                const buffer = buffers && buffers.get(resource);
                return (
                  <EditorTab
                    key={resource}
                    tab={tab}
                    isActive={resource === activeBuffer}
                    modified={Boolean(buffer && buffer.get('modified'))}
                    onSelect={onSelect}
                    onPin={onPin}
                    onClose={onClose}
                  />
                );
              })}
            </div>
          </div>
          {scrollable ? (
            <div
              className={cx('editor-tab-bar-scroll-rail', { 'is-visible': railVisible })}
              onPointerDown={this.handleRailPointerDown}
            >
              <div
                className="editor-tab-bar-scroll-thumb"
                style={{ width: thumbWidth, left: thumbLeft }}
                onPointerDown={this.handleThumbPointerDown}
              />
            </div>
          ) : null}
        </div>
        <ProjectBadge project={project} />
      </div>
    );
  }
}

export default EditorTabBar;
