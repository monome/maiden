import React, { Component } from 'react';
import { initVimMode } from 'monaco-vim';
import { EmacsExtension } from 'monaco-emacs';

import api from './api';
import { commandService, editorService, keyService, keyboardModeFromHandler } from './services';
import { ensureMonaco } from './monaco-setup';
import { themeNameForEditorTheme } from './theme/maiden-themes';

import './editor.css';

// Match Ace's default editor chrome (font stack + normal line-height at 12px).
const EDITOR_FONT_SIZE = 12;
const EDITOR_LINE_HEIGHT = 16;
const EDITOR_FONT_FAMILY = 'Monaco, Menlo, "Ubuntu Mono", Consolas, source-code-pro, monospace';

// Flush unsaved Monaco edits into Redux/localStorage after idle typing.
const RECOVERY_IDLE_MS = 5000;

/** Badge labels for vim modes we surface (visual stays unmarked). */
function vimBadgeLabel(modeName) {
  if (modeName === 'normal') {
    return 'normal';
  }
  if (modeName === 'insert') {
    return 'insert';
  }
  if (modeName === 'replace') {
    return 'overwrite';
  }
  return null;
}

function snapshotSelection(selection) {
  return {
    selectionStartLineNumber: selection.selectionStartLineNumber,
    selectionStartColumn: selection.selectionStartColumn,
    positionLineNumber: selection.positionLineNumber,
    positionColumn: selection.positionColumn,
  };
}

function selectionsMatch(a, b) {
  return (
    a.selectionStartLineNumber === b.selectionStartLineNumber &&
    a.selectionStartColumn === b.selectionStartColumn &&
    a.positionLineNumber === b.positionLineNumber &&
    a.positionColumn === b.positionColumn
  );
}

function sameAnchor(a, b) {
  return (
    a.selectionStartLineNumber === b.selectionStartLineNumber &&
    a.selectionStartColumn === b.selectionStartColumn
  );
}

function selectionIsEmpty(selection) {
  return (
    selection.selectionStartLineNumber === selection.positionLineNumber &&
    selection.selectionStartColumn === selection.positionColumn
  );
}

function isScrollControlTarget(root, target) {
  if (!(target instanceof Element) || !root || !root.contains(target)) {
    return false;
  }
  const control = target.closest('.scrollbar, .minimap');
  return Boolean(control && root.contains(control));
}

/** Space to keep between the badge and Monaco's right chrome (minimap / scrollbar). */
const BADGE_RIGHT_GAP = 6;

/** Pixels from the host's right edge so the badge sits left of minimap/scrollbar. */
function badgeRightOffset(editor) {
  if (!editor) {
    return BADGE_RIGHT_GAP;
  }
  const info = editor.getLayoutInfo();
  // Scrollbars overlay the content box in Monaco, so derive chrome from the
  // explicit minimap + scrollbar widths rather than contentWidth remainder.
  const minimapWidth = (info.minimap && info.minimap.width) || 0;
  const rightChrome = minimapWidth + (info.verticalScrollbarWidth || 0);
  return rightChrome + BADGE_RIGHT_GAP;
}

class Editor extends Component {
  constructor(props) {
    super(props);
    this.modified = false;
    this.models = new Map();
    this.vimMode = null;
    this.emacsMode = null;
    this.vimModeChangeHandler = null;
    this.vimPromptObserver = null;
    this.editor = null;
    this.monaco = null;
    this.contentListener = null;
    this.keyDownListener = null;
    this.layoutListener = null;
    this.recoveryTimer = null;
    this.appliedRevealId = null;
    this.containerRef = React.createRef();
    this.vimPromptRef = React.createRef();
    this.state = {
      keyboardMode: keyboardModeFromHandler(
        props.editorOptions && props.editorOptions.keyBoardHandler,
      ),
      vimBadge: null,
      emacsChord: '',
      badgeRight: BADGE_RIGHT_GAP,
    };
  }

  componentDidMount() {
    this.monaco = ensureMonaco();
    const opts = this.props.editorOptions || {};
    const theme = themeNameForEditorTheme(opts.editorTheme);

    // Before the editor exists, so this capture listener is registered ahead of
    // Monaco's selectionchange handler (installed when the textarea focuses).
    this.installMouseSelectionGuard();

    this.editor = this.monaco.editor.create(this.containerRef.current, {
      model: null,
      automaticLayout: false,
      wordWrap: 'on',
      renderLineHighlight: 'line',
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      fontSize: EDITOR_FONT_SIZE,
      fontFamily: EDITOR_FONT_FAMILY,
      lineHeight: EDITOR_LINE_HEIGHT,
      lineNumbers: 'on',
      glyphMargin: false,
      folding: true,
      showFoldingControls: 'always',
      minimap: { enabled: Boolean(opts.minimap) },
      tabSize: opts.tabSize || 2,
      insertSpaces: opts.useSoftTabs !== false,
      theme,
      quickSuggestions: true,
      suggestOnTriggerCharacters: true,
      wordBasedSuggestions: 'currentDocument',
      snippetSuggestions: 'inline',
    });
    this.installMouseSelectionRestore();

    this.keyDownListener = this.editor.onKeyDown((e) => {
      const cmd = keyService.findCommand(e.browserEvent);
      if (cmd) {
        e.preventDefault();
        e.browserEvent.stopPropagation();
        cmd();
      }
    });

    this.layoutListener = this.editor.onDidLayoutChange(() => {
      this.updateBadgeOffset();
    });

    this.switchToBuffer(this.props.bufferName, this.props.value);
    this.applyKeyboardHandler(opts.keyBoardHandler);
    this.layout();
    this.applyRevealRequest(this.props.revealRequest);

    this.props.editorConfig(api.editorConfigResource());
    commandService.registerCommand('eval', () => this.handleEval());
    window.addEventListener('pagehide', this.flushRecovery);
  }

  componentDidUpdate(prevProps) {
    if (!this.editor) {
      return;
    }

    const bufferChanged = prevProps.bufferName !== this.props.bufferName;
    const sizeChanged =
      prevProps.width !== this.props.width || prevProps.height !== this.props.height;

    if (bufferChanged || (sizeChanged && this.modified)) {
      this.clearRecoveryTimer();
      if (prevProps.bufferName && this.modified) {
        this.props.bufferChange(prevProps.bufferName, this.getValue());
      }
      this.modified = false;
    }

    if (bufferChanged) {
      this.switchToBuffer(this.props.bufferName, this.props.value);
    } else if (
      this.props.value !== prevProps.value &&
      this.editor.getValue() !== this.props.value
    ) {
      const model = this.editor.getModel();
      if (model) {
        model.setValue(this.props.value || '');
      }
      this.modified = false;
    }

    if (sizeChanged) {
      this.layout();
    }

    if (
      this.props.editorOptions &&
      JSON.stringify(this.props.editorOptions) !== JSON.stringify(prevProps.editorOptions)
    ) {
      this.applyEditorOptions(this.props.editorOptions);
    }

    if (this.props.revealRequest !== prevProps.revealRequest || bufferChanged) {
      this.applyRevealRequest(this.props.revealRequest);
    }
  }

  componentWillUnmount() {
    window.removeEventListener('pagehide', this.flushRecovery);
    this.clearRecoveryTimer();
    if (this.props.bufferName && this.editor) {
      this.props.bufferChange(this.props.bufferName, this.getValue());
    }
    this.disposeKeyboardModes();
    if (this.contentListener) {
      this.contentListener.dispose();
      this.contentListener = null;
    }
    if (this.keyDownListener) {
      this.keyDownListener.dispose();
      this.keyDownListener = null;
    }
    if (this.layoutListener) {
      this.layoutListener.dispose();
      this.layoutListener = null;
    }
    this.disposeMouseSelectionGuard();
    this.models.forEach((model) => model.dispose());
    this.models.clear();
    if (this.editor) {
      this.editor.dispose();
      this.editor = null;
    }
  }

  getValue = () => {
    if (!this.editor) {
      return this.props.value || '';
    }
    return this.editor.getValue();
  };

  bufferWillSave = (bufferName) => {
    if (bufferName !== this.props.bufferName) {
      console.log('buffer save mismatch ', bufferName, ' vs ', this.props.bufferName);
    }
    this.clearRecoveryTimer();
    this.props.bufferChange(this.props.bufferName, this.getValue());
  };

  bufferWasSaved = (bufferName) => {
    if (this.props.bufferName === bufferName) {
      this.modified = false;
      this.clearRecoveryTimer();
    }
  };

  clearRecoveryTimer = () => {
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  };

  flushRecovery = () => {
    this.clearRecoveryTimer();
    if (this.props.bufferName && this.editor && this.modified) {
      this.props.bufferChange(this.props.bufferName, this.getValue());
    }
  };

  scheduleRecoveryFlush = () => {
    this.clearRecoveryTimer();
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.flushRecovery();
    }, RECOVERY_IDLE_MS);
  };

  modelUriFor(bufferName) {
    const key = bufferName || 'untitled';
    return this.monaco.Uri.parse(`inmemory://maiden/${encodeURIComponent(key)}`);
  }

  getOrCreateModel(bufferName, value) {
    const key = bufferName || 'untitled';
    let model = this.models.get(key);
    if (model) {
      return model;
    }
    const languageId = editorService.getLanguageId(bufferName);
    model = this.monaco.editor.createModel(value || '', languageId, this.modelUriFor(bufferName));
    model.setEOL(this.monaco.editor.EndOfLineSequence.LF);
    this.models.set(key, model);
    return model;
  }

  // Drop an in-memory model so discarded edits cannot resurface on reopen.
  disposeBuffer = (bufferName) => {
    const key = bufferName || 'untitled';
    const model = this.models.get(key);
    if (!model) {
      return;
    }
    if (this.editor && this.editor.getModel() === model) {
      this.editor.setModel(null);
    }
    model.dispose();
    this.models.delete(key);
    if (this.props.bufferName === bufferName) {
      this.clearRecoveryTimer();
      this.modified = false;
    }
  };

  attachContentListener() {
    if (this.contentListener) {
      this.contentListener.dispose();
    }
    this.contentListener = this.editor.onDidChangeModelContent(() => {
      if (!this.modified) {
        this.modified = true;
        this.props.bufferChange(this.props.bufferName, this.getValue());
      }
      this.scheduleRecoveryFlush();
    });
  }

  switchToBuffer(bufferName, value) {
    const model = this.getOrCreateModel(bufferName, value);
    // If the model already exists but the prop value is a fresh load for this
    // resource, keep the in-memory model (it holds undo + unsaved edits).
    this.editor.setModel(model);
    this.attachContentListener();
  }

  applyEditorOptions(opts) {
    const cloned = { ...(opts || {}) };
    const theme = themeNameForEditorTheme(cloned.editorTheme);
    this.monaco.editor.setTheme(theme);

    this.editor.updateOptions({
      minimap: { enabled: Boolean(cloned.minimap) },
      tabSize: cloned.tabSize || 2,
      insertSpaces: cloned.useSoftTabs !== false,
      wordWrap: 'on',
    });

    this.applyKeyboardHandler(cloned.keyBoardHandler);
  }

  disposeKeyboardModes() {
    if (this.vimPromptObserver) {
      this.vimPromptObserver.disconnect();
      this.vimPromptObserver = null;
    }
    if (this.vimMode && this.vimModeChangeHandler) {
      this.vimMode.off('vim-mode-change', this.vimModeChangeHandler);
      this.vimModeChangeHandler = null;
    }
    if (this.vimMode) {
      this.vimMode.dispose();
      this.vimMode = null;
    }
    if (this.emacsMode) {
      this.emacsMode.dispose();
      this.emacsMode = null;
    }
    if (this.vimPromptRef.current) {
      this.vimPromptRef.current.replaceChildren();
      this.vimPromptRef.current.style.display = 'none';
    }
  }

  syncVimPromptVisibility = () => {
    const node = this.vimPromptRef.current;
    if (!node) {
      return;
    }
    // monaco-vim always mounts mode/key spans; only surface the strip for
    // command-line inputs (`:`, `/`) or notifications.
    const hasInput = Boolean(node.querySelector('input'));
    const notif = node.querySelector('.vim-notification');
    const hasNotif = Boolean(notif && notif.textContent);
    node.style.display = hasInput || hasNotif ? 'block' : 'none';
  };

  applyKeyboardHandler(keyBoardHandler) {
    const mode = keyboardModeFromHandler(keyBoardHandler);
    this.disposeKeyboardModes();

    const nextState = { keyboardMode: mode, vimBadge: null, emacsChord: '' };

    if (mode === 'vim') {
      // Pass a prompt node so `:` / search still have a DOM target; mode is
      // shown via the floating badge instead of a status strip.
      this.vimMode = initVimMode(this.editor, this.vimPromptRef.current);
      nextState.vimBadge = 'normal';
      this.vimModeChangeHandler = (ev) => {
        this.setState({ vimBadge: vimBadgeLabel(ev.mode) });
      };
      this.vimMode.on('vim-mode-change', this.vimModeChangeHandler);
      if (this.vimPromptRef.current) {
        this.vimPromptObserver = new MutationObserver(this.syncVimPromptVisibility);
        this.vimPromptObserver.observe(this.vimPromptRef.current, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        this.syncVimPromptVisibility();
      }
    } else if (mode === 'emacs') {
      this.emacsMode = new EmacsExtension(this.editor);
      this.emacsMode.onDidChangeKey((str) => {
        this.setState({ emacsChord: str || '' });
      });
      this.emacsMode.start();
    }

    this.setState(nextState, () => this.layout());
  }

  layout() {
    if (!this.editor) {
      return;
    }
    this.editor.layout({ width: this.props.width, height: this.props.height });
    this.updateBadgeOffset();
  }

  // Monaco copies the selection into a hidden textarea and can treat a later
  // `selectionchange` as a new editor selection. Scrolling moves that textarea.
  // A minimap or scrollbar press also blurs it, and the browser reports a
  // collapsed caret, which drops the highlight. Native line selection is dropped
  // when those nodes are recycled. Hold the range for the gesture and put it
  // back if a scroll-driven update lands.
  noteScroll() {
    this.lastScrollAt = Date.now();
  }

  // A scroll can report a new caret before the scroll event itself is delivered.
  scrollMovedAnchor(seenAt) {
    return this.lastScrollAt && this.lastScrollAt >= seenAt - 50;
  }

  noteSelectionActivity(holdMs) {
    const until = Date.now() + holdMs;
    if (until > this.suppressTextAreaSelectionUntil) {
      this.suppressTextAreaSelectionUntil = until;
    }
  }

  selectionChangeSuppressed() {
    return (
      this.scrollControlDown ||
      this.pointerSelecting ||
      Date.now() < this.suppressTextAreaSelectionUntil ||
      Date.now() < this.selectionHoldUntil
    );
  }

  expireSelectionHold() {
    if (this.scrollControlDown) {
      return;
    }
    if (this.selectionHoldUntil && Date.now() >= this.selectionHoldUntil) {
      this.selectionHoldUntil = 0;
      this.heldSelection = null;
    }
  }

  clearSelectionHold() {
    this.heldSelection = null;
    this.selectionHoldUntil = 0;
  }

  rememberSelection(selection, versionId) {
    this.lastGoodSelection = selection;
    if (typeof versionId === 'number') {
      this.lastGoodVersion = versionId;
      return;
    }
    const model = this.editor && this.editor.getModel();
    this.lastGoodVersion = model ? model.getVersionId() : 0;
  }

  // A scroll inside an edit can be delivered before the cursor moves, while
  // getSelection() still describes the range being replaced.
  selectionIsStaleForHold(selection) {
    const model = this.editor && this.editor.getModel();
    if (!model || !this.lastGoodSelection || typeof this.lastGoodVersion !== 'number') {
      return false;
    }
    return (
      model.getVersionId() !== this.lastGoodVersion &&
      selectionsMatch(selection, this.lastGoodSelection)
    );
  }

  holdActive() {
    return (
      Boolean(this.heldSelection) &&
      (this.scrollControlDown || Date.now() < this.selectionHoldUntil)
    );
  }

  captureHold(holdMs) {
    this.expireSelectionHold();
    if (!this.heldSelection && this.editor) {
      const selection = this.editor.getSelection();
      if (
        selection &&
        !selection.isEmpty() &&
        !this.selectionIsStaleForHold(snapshotSelection(selection))
      ) {
        this.heldSelection = snapshotSelection(selection);
        this.rememberSelection(this.heldSelection);
      }
    }
    if (!this.heldSelection) {
      return;
    }
    const until = Date.now() + holdMs;
    if (until > this.selectionHoldUntil) {
      this.selectionHoldUntil = until;
    }
    this.noteSelectionActivity(holdMs);
  }

  // Releasing a drag can blur the textarea or report a new caret, immediately
  // or after a short delay, depending on which element is under the pointer.
  finishTextDrag() {
    this.pointerSelecting = false;
    this.dragAnchor = null;
    const selection = this.editor && this.editor.getSelection();
    if (!selection || selection.isEmpty()) {
      if (selection) {
        this.rememberSelection(snapshotSelection(selection));
      }
      this.suppressTextAreaSelectionUntil = Date.now() + 500;
      return;
    }
    this.heldSelection = snapshotSelection(selection);
    this.rememberSelection(this.heldSelection);
    const until = Date.now() + 2000;
    this.selectionHoldUntil = until;
    this.suppressTextAreaSelectionUntil = until;
  }

  beginScrollControlHold() {
    if (!this.editor) {
      return;
    }
    const selection = this.editor.getSelection();
    if (!selection || selection.isEmpty()) {
      return;
    }
    this.heldSelection = snapshotSelection(selection);
    this.rememberSelection(this.heldSelection);
    this.scrollControlDown = true;
    this.selectionHoldUntil = Date.now() + 60000;
    this.suppressTextAreaSelectionUntil = this.selectionHoldUntil;
  }

  restoreSelection(selection) {
    this.restoringSelection = true;
    try {
      this.editor.setSelection(selection);
    } finally {
      this.restoringSelection = false;
    }
  }

  installMouseSelectionGuard() {
    const root = this.containerRef.current;
    this.suppressTextAreaSelectionUntil = 0;
    this.selectionHoldUntil = 0;
    this.pointerSelecting = false;
    this.scrollControlDown = false;
    this.lastGoodSelection = null;
    this.lastGoodVersion = null;
    this.heldSelection = null;
    this.dragAnchor = null;
    this.acceptNextAnchor = false;
    this.lastScrollAt = 0;
    this.restoringSelection = false;

    this.onSelectionGuardPointerDown = (event) => {
      if (event.button !== 0 || !root || !root.contains(event.target)) {
        return;
      }
      if (isScrollControlTarget(root, event.target)) {
        // Keep the hidden textarea focused. A blur collapses its selection and
        // the browser copies that caret back into the editor.
        event.preventDefault();
        this.beginScrollControlHold();
        return;
      }
      this.scrollControlDown = false;
      this.selectionHoldUntil = 0;
      this.heldSelection = null;
      this.dragAnchor = null;
      this.acceptNextAnchor = true;
      this.pointerSelecting = true;
      this.noteSelectionActivity(60000);
    };

    this.onSelectionGuardMouseDown = (event) => {
      if (event.button !== 0 || !isScrollControlTarget(root, event.target)) {
        return;
      }
      event.preventDefault();
      if (!this.scrollControlDown) {
        this.beginScrollControlHold();
      }
    };

    this.onSelectionGuardPointerUp = (event) => {
      if (event.type !== 'pointercancel' && event.button !== 0) {
        return;
      }
      if (this.scrollControlDown) {
        this.scrollControlDown = false;
        const until = Date.now() + 1000;
        this.selectionHoldUntil = until;
        this.suppressTextAreaSelectionUntil = until;
      }
      if (!this.pointerSelecting) {
        return;
      }
      this.finishTextDrag();
    };

    this.onSelectionGuardKeyDown = (event) => {
      if (this.pointerSelecting || this.scrollControlDown) {
        return;
      }
      if (
        event.key === 'Shift' ||
        event.key === 'Control' ||
        event.key === 'Alt' ||
        event.key === 'Meta' ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      // A real key should move or replace the selection. Drop the drag hold
      // first so this keydown is not restored back to the old range.
      this.acceptNextAnchor = true;
      this.dragAnchor = null;
      if (this.holdActive() || Date.now() < this.suppressTextAreaSelectionUntil) {
        this.clearSelectionHold();
        this.suppressTextAreaSelectionUntil = 0;
      }
    };

    this.onSelectionGuardWheel = (event) => {
      if (
        !root ||
        !root.contains(event.target) ||
        this.pointerSelecting ||
        this.scrollControlDown
      ) {
        return;
      }
      this.noteScroll();
      this.captureHold(1000);
    };

    this.onSelectionChangeCapture = (event) => {
      if (!this.selectionChangeSuppressed()) {
        return;
      }
      event.stopImmediatePropagation();
    };

    window.addEventListener('keydown', this.onSelectionGuardKeyDown, true);
    window.addEventListener('pointerdown', this.onSelectionGuardPointerDown, true);
    window.addEventListener('mousedown', this.onSelectionGuardMouseDown, true);
    window.addEventListener('pointerup', this.onSelectionGuardPointerUp, true);
    window.addEventListener('pointercancel', this.onSelectionGuardPointerUp, true);
    window.addEventListener('wheel', this.onSelectionGuardWheel, { capture: true, passive: true });
    document.addEventListener('selectionchange', this.onSelectionChangeCapture, true);
  }

  installMouseSelectionRestore() {
    this.scrollRestoreListener = this.editor.onDidScrollChange(() => {
      this.noteScroll();
      if (this.pointerSelecting || this.scrollControlDown) {
        return;
      }
      this.captureHold(1000);
    });
    this.selectionRestoreListener = this.editor.onDidChangeCursorSelection((event) => {
      if (this.restoringSelection) {
        return;
      }
      const selection = snapshotSelection(event.selection);
      // Typing, delete, and paste change the model version. Those edits
      // replace the selection; a scroll hold must not paint the old range.
      if (
        typeof event.oldModelVersionId === 'number' &&
        event.oldModelVersionId !== event.modelVersionId
      ) {
        this.clearSelectionHold();
        this.rememberSelection(selection, event.modelVersionId);
        return;
      }
      if (this.pointerSelecting) {
        // The first update of a drag places the anchor. Later updates, including
        // auto-scroll, may only move the caret. A scroll that picks a new start
        // is put back.
        if (this.acceptNextAnchor || !this.dragAnchor) {
          this.acceptNextAnchor = false;
          this.dragAnchor = selection;
          this.rememberSelection(selection, event.modelVersionId);
          return;
        }
        if (!sameAnchor(selection, this.dragAnchor)) {
          const kept = selectionIsEmpty(selection)
            ? this.dragAnchor
            : {
                selectionStartLineNumber: this.dragAnchor.selectionStartLineNumber,
                selectionStartColumn: this.dragAnchor.selectionStartColumn,
                positionLineNumber: selection.positionLineNumber,
                positionColumn: selection.positionColumn,
              };
          this.dragAnchor = kept;
          this.rememberSelection(kept, event.modelVersionId);
          this.restoreSelection(kept);
          return;
        }
        this.dragAnchor = selection;
        this.rememberSelection(selection, event.modelVersionId);
        return;
      }
      if (this.holdActive()) {
        if (!selectionsMatch(selection, this.heldSelection)) {
          this.restoreSelection(this.heldSelection);
        }
        return;
      }
      if (
        this.lastGoodSelection &&
        !sameAnchor(selection, this.lastGoodSelection) &&
        event.modelVersionId === this.lastGoodVersion &&
        !this.acceptNextAnchor
      ) {
        const previous = this.lastGoodSelection;
        const seenAt = Date.now();
        if (this.lastScrollAt && Date.now() - this.lastScrollAt < 2000) {
          this.restoreSelection(previous);
          return;
        }
        queueMicrotask(() => {
          if (!this.editor || !this.scrollMovedAnchor(seenAt)) {
            return;
          }
          this.rememberSelection(previous, event.modelVersionId);
          this.restoreSelection(previous);
        });
      }
      if (
        event.source === 'keyboard' &&
        this.selectionChangeSuppressed() &&
        this.lastGoodSelection &&
        event.modelVersionId === this.lastGoodVersion &&
        !selectionsMatch(selection, this.lastGoodSelection)
      ) {
        this.restoreSelection(this.lastGoodSelection);
        return;
      }
      this.rememberSelection(selection, event.modelVersionId);
    });
  }

  disposeMouseSelectionGuard() {
    this.pointerSelecting = false;
    this.scrollControlDown = false;
    this.suppressTextAreaSelectionUntil = 0;
    this.selectionHoldUntil = 0;
    this.lastGoodSelection = null;
    this.lastGoodVersion = null;
    this.heldSelection = null;
    this.dragAnchor = null;
    this.acceptNextAnchor = false;
    if (this.selectionRestoreListener) {
      this.selectionRestoreListener.dispose();
      this.selectionRestoreListener = null;
    }
    if (this.scrollRestoreListener) {
      this.scrollRestoreListener.dispose();
      this.scrollRestoreListener = null;
    }
    if (this.onSelectionGuardPointerDown) {
      window.removeEventListener('keydown', this.onSelectionGuardKeyDown, true);
      window.removeEventListener('pointerdown', this.onSelectionGuardPointerDown, true);
      window.removeEventListener('mousedown', this.onSelectionGuardMouseDown, true);
      window.removeEventListener('pointerup', this.onSelectionGuardPointerUp, true);
      window.removeEventListener('pointercancel', this.onSelectionGuardPointerUp, true);
      window.removeEventListener('wheel', this.onSelectionGuardWheel, { capture: true });
      document.removeEventListener('selectionchange', this.onSelectionChangeCapture, true);
    }
  }

  updateBadgeOffset() {
    const next = badgeRightOffset(this.editor);
    if (this.state.badgeRight !== next) {
      this.setState({ badgeRight: next });
    }
  }

  applyRevealRequest = (request) => {
    if (!request || !this.editor) {
      return;
    }
    if (request.resource !== this.props.bufferName) {
      return;
    }
    if (request.id === this.appliedRevealId) {
      return;
    }
    const model = this.editor.getModel();
    if (!model) {
      return;
    }

    this.appliedRevealId = request.id;
    const lineCount = model.getLineCount();
    const target = Math.max(1, Math.min(lineCount, Math.floor(Number(request.line)) || 1));
    const apply = () => {
      if (!this.editor || this.editor.getModel() !== model) {
        return;
      }
      this.editor.setPosition({ lineNumber: target, column: 1 });
      this.editor.revealLineInCenter(target);
      this.editor.focus();
      if (this.props.onRevealComplete) {
        this.props.onRevealComplete(request.id);
      }
    };
    // Double rAF: wait for model switch / layout, and beat button-focus after click.
    requestAnimationFrame(() => requestAnimationFrame(apply));
  };

  revealLine = (line) => {
    this.applyRevealRequest({
      id: `direct-${Date.now()}`,
      resource: this.props.bufferName,
      line,
    });
  };

  handleEval() {
    if (!this.editor) {
      return;
    }
    const selection = this.editor.getSelection();
    const model = this.editor.getModel();
    if (!model) {
      return;
    }
    let code = model.getValueInRange(selection);
    if (code === '') {
      code = model.getLineContent(selection.startLineNumber);
    }
    this.props.selectionEval(code.replace(/--.*\n/g, ';').replace(/\n/g, ';'));
  }

  render() {
    const width = `${this.props.width}px`;
    const height = `${this.props.height}px`;
    const { keyboardMode, vimBadge, emacsChord, badgeRight } = this.state;
    const showVimBadge = keyboardMode === 'vim' && vimBadge;
    const showEmacsBadge = keyboardMode === 'emacs' && emacsChord;
    const badgeStyle = { right: badgeRight };

    return (
      <div className="monaco-editor-host" style={{ width, height }}>
        <div
          ref={this.containerRef}
          className="monaco-editor-container"
          style={{ width, height }}
        />
        {showVimBadge && (
          <div className="monaco-editor-mode-badge" style={badgeStyle} aria-live="polite">
            {vimBadge}
          </div>
        )}
        {showEmacsBadge && (
          <div className="monaco-editor-mode-badge" style={badgeStyle} aria-live="polite">
            {emacsChord}
          </div>
        )}
        <div ref={this.vimPromptRef} className="monaco-editor-vim-prompt" />
      </div>
    );
  }
}

export default Editor;
