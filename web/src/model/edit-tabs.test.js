import { List } from 'immutable';
import {
  makeTab,
  openOrReplaceTab,
  pinTab,
  reorderTab,
  closeTab,
  removeTabResource,
  rewriteTabsBelow,
} from './edit-tabs';

describe('edit-tabs', () => {
  it('opens a new ephemeral tab when none exist', () => {
    const result = openOrReplaceTab(new List(), '/api/v1/dust/code/a.lua');
    expect(result.activeBuffer).toBe('/api/v1/dust/code/a.lua');
    expect(result.tabs.size).toBe(1);
    expect(result.tabs.getIn([0, 'pinned'])).toBe(false);
  });

  it('replaces the ephemeral tab instead of creating another', () => {
    const tabs = new List([makeTab('/api/v1/dust/code/a.lua', false)]);
    const result = openOrReplaceTab(tabs, '/api/v1/dust/code/b.lua');
    expect(result.tabs.size).toBe(1);
    expect(result.tabs.getIn([0, 'resource'])).toBe('/api/v1/dust/code/b.lua');
    expect(result.tabs.getIn([0, 'pinned'])).toBe(false);
    expect(result.activeBuffer).toBe('/api/v1/dust/code/b.lua');
  });

  it('appends a new ephemeral tab when canReplace rejects the existing one', () => {
    const dirty = '/api/v1/dust/code/a.lua';
    const tabs = new List([makeTab(dirty, false)]);
    const result = openOrReplaceTab(
      tabs,
      '/api/v1/dust/code/b.lua',
      (resource) => resource !== dirty,
    );
    expect(result.tabs.size).toBe(2);
    expect(result.tabs.getIn([0, 'resource'])).toBe(dirty);
    expect(result.tabs.getIn([0, 'pinned'])).toBe(false);
    expect(result.tabs.getIn([1, 'resource'])).toBe('/api/v1/dust/code/b.lua');
    expect(result.tabs.getIn([1, 'pinned'])).toBe(false);
    expect(result.activeBuffer).toBe('/api/v1/dust/code/b.lua');
  });

  it('selects an existing tab without replacing the ephemeral one', () => {
    const tabs = new List([
      makeTab('/api/v1/dust/code/pinned.lua', true),
      makeTab('/api/v1/dust/code/a.lua', false),
    ]);
    const result = openOrReplaceTab(tabs, '/api/v1/dust/code/pinned.lua');
    expect(result.tabs.size).toBe(2);
    expect(result.tabs.getIn([1, 'resource'])).toBe('/api/v1/dust/code/a.lua');
    expect(result.activeBuffer).toBe('/api/v1/dust/code/pinned.lua');
  });

  it('appends a new ephemeral tab when only pinned tabs exist', () => {
    const tabs = new List([makeTab('/api/v1/dust/code/pinned.lua', true)]);
    const result = openOrReplaceTab(tabs, '/api/v1/dust/code/b.lua');
    expect(result.tabs.size).toBe(2);
    expect(result.tabs.getIn([1, 'resource'])).toBe('/api/v1/dust/code/b.lua');
    expect(result.tabs.getIn([1, 'pinned'])).toBe(false);
  });

  it('pins an ephemeral tab', () => {
    const tabs = new List([makeTab('/api/v1/dust/code/a.lua', false)]);
    const next = pinTab(tabs, '/api/v1/dust/code/a.lua');
    expect(next.getIn([0, 'pinned'])).toBe(true);
  });

  it('closes a tab and keeps the buffer selection of a neighbor', () => {
    const tabs = new List([
      makeTab('/api/v1/dust/code/a.lua', true),
      makeTab('/api/v1/dust/code/b.lua', true),
      makeTab('/api/v1/dust/code/c.lua', false),
    ]);
    const result = closeTab(tabs, '/api/v1/dust/code/b.lua', '/api/v1/dust/code/b.lua');
    expect(result.tabs.size).toBe(2);
    expect(result.activeBuffer).toBe('/api/v1/dust/code/c.lua');
  });

  it('closing the last tab clears the active buffer', () => {
    const tabs = new List([makeTab('/api/v1/dust/code/a.lua', false)]);
    const result = closeTab(tabs, '/api/v1/dust/code/a.lua', '/api/v1/dust/code/a.lua');
    expect(result.tabs.size).toBe(0);
    expect(result.activeBuffer).toBeUndefined();
  });

  it('removeTabResource matches closeTab', () => {
    const tabs = new List([makeTab('/api/v1/dust/code/a.lua', true)]);
    const result = removeTabResource(tabs, '/api/v1/dust/code/a.lua', '/api/v1/dust/code/a.lua');
    expect(result.tabs.size).toBe(0);
  });

  it('rewrites tab resources on rename', () => {
    const tabs = new List([
      makeTab('/api/v1/dust/code/awake/awake.lua', true),
      makeTab('/api/v1/dust/code/awake/lib/x.lua', false),
    ]);
    const next = rewriteTabsBelow(tabs, '/api/v1/dust/code/awake', '/api/v1/dust/code/dream');
    expect(next.getIn([0, 'resource'])).toBe('/api/v1/dust/code/dream/awake.lua');
    expect(next.getIn([1, 'resource'])).toBe('/api/v1/dust/code/dream/lib/x.lua');
  });

  it('reorders a tab before a target toward the start', () => {
    const a = '/api/v1/dust/code/a.lua';
    const b = '/api/v1/dust/code/b.lua';
    const c = '/api/v1/dust/code/c.lua';
    const tabs = new List([makeTab(a, true), makeTab(b, true), makeTab(c, false)]);
    const next = reorderTab(tabs, c, a, 'before');
    expect(next.map((tab) => tab.get('resource')).toJS()).toEqual([c, a, b]);
    expect(next.getIn([0, 'pinned'])).toBe(false);
  });

  it('reorders a tab after a target toward the end', () => {
    const a = '/api/v1/dust/code/a.lua';
    const b = '/api/v1/dust/code/b.lua';
    const c = '/api/v1/dust/code/c.lua';
    const tabs = new List([makeTab(a, true), makeTab(b, false), makeTab(c, true)]);
    const next = reorderTab(tabs, a, c, 'after');
    expect(next.map((tab) => tab.get('resource')).toJS()).toEqual([b, c, a]);
  });

  it('inserts after the target when placement is after', () => {
    const a = '/api/v1/dust/code/a.lua';
    const b = '/api/v1/dust/code/b.lua';
    const c = '/api/v1/dust/code/c.lua';
    const tabs = new List([makeTab(a, true), makeTab(b, true), makeTab(c, false)]);
    const next = reorderTab(tabs, c, a, 'after');
    expect(next.map((tab) => tab.get('resource')).toJS()).toEqual([a, c, b]);
  });

  it('is a no-op when reorder resources match', () => {
    const a = '/api/v1/dust/code/a.lua';
    const tabs = new List([makeTab(a, true), makeTab('/api/v1/dust/code/b.lua', false)]);
    expect(reorderTab(tabs, a, a, 'before')).toBe(tabs);
  });

  it('is a no-op when already on the requested side of the target', () => {
    const a = '/api/v1/dust/code/a.lua';
    const b = '/api/v1/dust/code/b.lua';
    const c = '/api/v1/dust/code/c.lua';
    const tabs = new List([makeTab(a, true), makeTab(b, true), makeTab(c, false)]);
    expect(reorderTab(tabs, b, a, 'after')).toBe(tabs);
    expect(reorderTab(tabs, b, c, 'before')).toBe(tabs);
  });
});
