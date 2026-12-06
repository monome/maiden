import React, { Component } from 'react';
import linkifyText from './linkify-text';
import ScrollArea from './components/scroll-area';
import './repl.css';

const AT_BOTTOM_PX = 2;

class ReplOutput extends Component {
  getSnapshotBeforeUpdate(prevProps) {
    if (prevProps.lines === this.props.lines || !this.output) {
      return null;
    }
    const { scrollTop, scrollHeight, clientHeight } = this.output;
    return { stickToBottom: scrollHeight - scrollTop - clientHeight <= AT_BOTTOM_PX };
  }

  componentDidUpdate(_prevProps, _prevState, snapshot) {
    if (snapshot && snapshot.stickToBottom && this.output) {
      this.output.scrollTop = this.output.scrollHeight;
    }
  }

  componentDidMount() {
    if (this.output) {
      this.output.scrollTop = this.output.scrollHeight;
    }
  }

  render() {
    const { onOpenLocation } = this.props;
    const lines = this.props.lines.map((l, key) => (
      <div className="repl-line" key={key}>
        {linkifyText(l, { onOpenLocation })}
      </div>
    ));

    return (
      <ScrollArea className="repl-output" viewportRef={(elem) => (this.output = elem)}>
        {lines}
      </ScrollArea>
    );
  }
}

class ReplInput extends Component {
  constructor(props) {
    super(props);
    this.historyIdx = 0;
  }

  onKeyDown = (event) => {
    let history;

    switch (event.keyCode) {
      case 13: // return
        event.preventDefault();
        this.props.sendCommand(this.input.value);
        this.input.value = '';
        this.historyIdx = 0;
        break;

      case 38: // up arrow
        event.preventDefault();
        history = this.props.history;
        if (this.historyIdx < history.size) {
          this.input.value = history.get(this.historyIdx);
          this.historyIdx += 1;
        }
        break;

      case 40: // down arrow
        event.preventDefault();
        this.historyIdx -= 1;
        if (this.historyIdx < 0) {
          this.historyIdx = 0;
          this.input.value = '';
        } else {
          this.input.value = this.props.history.get(this.historyIdx);
        }
        break;

      default:
        break;
    }
  };

  componentDidMount() {
    this.input.focus();
  }

  render() {
    return (
      <div className="repl-input">
        <span className="label">&gt;&gt;</span>
        <textarea
          className="value"
          ref={(e) => {
            this.input = e;
          }}
          onKeyDown={this.onKeyDown}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          rows={1}
        />
      </div>
    );
  }
}

class Repl extends Component {
  sendCommand = (text) => {
    this.props.replSend(this.props.activeRepl, text);
  };

  render() {
    let lines = this.props.buffers.get(this.props.activeRepl);
    if (lines === undefined) {
      lines = [];
    }
    const history = this.props.history.get(this.props.activeRepl);
    const style = {
      height: this.props.height,
      width: this.props.width,
    };

    let content;
    if (this.props.renderChild) {
      content = this.props.children;
    } else {
      content = <ReplOutput lines={lines} onOpenLocation={this.props.onOpenLocation} />;
    }

    return (
      <div className="repl" style={style}>
        {content}
        <ReplInput sendCommand={this.sendCommand} history={history} />
      </div>
    );
  }
}

export default Repl;
