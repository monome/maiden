import { Map } from 'immutable';
import {
  hasFileDrag,
  destinationForDropTarget,
  collectUploadItemsFromDataTransfer,
  directoryPathsForUpload,
  classifyDropConflicts,
  classifyUploadItems,
  resourceForDroppedFile,
  resourceForRelativePath,
  virtualNamesUnder,
  virtualPathsUnder,
  walkDirectoryEntry,
} from './explorer-drop';

describe('hasFileDrag', () => {
  it('detects Files type', () => {
    expect(hasFileDrag({ types: ['Files'] })).toBe(true);
    expect(hasFileDrag({ types: ['text/plain'] })).toBe(false);
    expect(hasFileDrag(null)).toBe(false);
  });
});

describe('destinationForDropTarget', () => {
  it('uses a directory row as the destination', () => {
    expect(
      destinationForDropTarget({
        url: '/api/v1/dust/code/awake',
        name: 'awake',
        children: [],
      }),
    ).toEqual({ url: '/api/v1/dust/code/awake', name: 'awake' });
  });

  it('uses the parent for a file row', () => {
    expect(
      destinationForDropTarget({
        url: '/api/v1/dust/code/awake/awake.lua',
        name: 'awake.lua',
        parentUrl: '/api/v1/dust/code/awake',
        parentName: 'awake',
      }),
    ).toEqual({ url: '/api/v1/dust/code/awake', name: 'awake' });
  });

  it('returns undefined without a url', () => {
    expect(destinationForDropTarget({})).toBeUndefined();
  });
});

describe('collectUploadItemsFromDataTransfer', () => {
  it('keeps the last duplicate basename for flat files', async () => {
    const first = { name: 'a.lua' };
    const second = { name: 'a.lua' };
    const fileEntry = { isDirectory: false, isFile: true, name: 'a.lua' };

    const dataTransfer = {
      items: [
        {
          kind: 'file',
          webkitGetAsEntry: () => fileEntry,
          getAsFile: () => first,
        },
        {
          kind: 'file',
          webkitGetAsEntry: () => fileEntry,
          getAsFile: () => second,
        },
      ],
      files: [],
    };

    // walk uses entry.file(); stub it
    fileEntry.file = (cb) => cb(second);

    const result = await collectUploadItemsFromDataTransfer(dataTransfer);
    expect(result.directories).toEqual([]);
    expect(result.files.map((f) => f.relativePath)).toEqual(['a.lua']);
    expect(result.files[0].file).toBe(second);
  });

  it('falls back to files list when items are unavailable', async () => {
    const file = { name: 'b.lua' };
    const result = await collectUploadItemsFromDataTransfer({ files: [file] });
    expect(result.files.map((f) => f.relativePath)).toEqual(['b.lua']);
    expect(result.directories).toEqual([]);
  });

  it('walks nested directory entries', async () => {
    const nestedFile = { name: 'n.lua', size: 3 };
    const makeDir = (name, children) => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        const queue = [children];
        return {
          readEntries: (cb) => {
            cb(queue.shift() || []);
          },
        };
      },
    });
    const fileEntry = {
      isFile: true,
      isDirectory: false,
      name: 'n.lua',
      file: (success) => {
        success(nestedFile);
      },
    };
    const rootDirEntry = makeDir('pack', [
      makeDir('sub', [fileEntry]),
      makeDir('empty', []),
    ]);

    const into = { filesByPath: new globalThis.Map(), directories: new Set() };
    await walkDirectoryEntry(rootDirEntry, '', into);
    expect(Array.from(into.directories).sort()).toEqual(['pack', 'pack/empty', 'pack/sub']);
    expect(Array.from(into.filesByPath.keys())).toEqual(['pack/sub/n.lua']);
    expect(into.filesByPath.get('pack/sub/n.lua').file).toBe(nestedFile);
  });
});

describe('directoryPathsForUpload', () => {
  it('collects parent dirs and empty dirs depth-first', () => {
    expect(
      directoryPathsForUpload(
        [{ relativePath: 'a/b/c.lua' }, { relativePath: 'a/d.lua' }],
        ['a/empty'],
      ),
    ).toEqual(['a', 'a/b', 'a/empty']);
  });
});

describe('classifyDropConflicts', () => {
  const listing = [
    { name: 'keep.lua' },
    { name: 'subdir', children: [] },
    { name: 'existing.lua' },
  ];

  it('partitions new, overwrite, and directory-blocked names', () => {
    const files = [
      { name: 'new.lua' },
      { name: 'existing.lua' },
      { name: 'subdir' },
      { name: 'draft.lua' },
    ];
    const result = classifyDropConflicts(files, listing, ['draft.lua']);
    expect(result.newFiles.map((f) => f.name)).toEqual(['new.lua']);
    expect(result.overwriteFiles.map((f) => f.name)).toEqual(['existing.lua', 'draft.lua']);
    expect(result.blockedByDirectory).toEqual(['subdir']);
  });

  it('accepts immutable listing entries', () => {
    const entries = [
      new Map({ name: 'existing.lua' }),
      new Map({ name: 'folder', children: [] }),
    ];
    const result = classifyDropConflicts([{ name: 'existing.lua' }, { name: 'folder' }], entries);
    expect(result.overwriteFiles.map((f) => f.name)).toEqual(['existing.lua']);
    expect(result.blockedByDirectory).toEqual(['folder']);
  });
});

describe('classifyUploadItems', () => {
  it('classifies nested paths from probed kinds', async () => {
    const originalFetch = global.fetch;
    global.fetch = async (resource) => {
      const path = String(resource);
      if (path.endsWith('/existing.lua')) {
        return { ok: true, headers: { get: () => 'text/plain' } };
      }
      if (path.endsWith('/lib')) {
        return { ok: true, headers: { get: () => 'application/json' } };
      }
      if (path.endsWith('/lib/foo.lua')) {
        return { ok: true, headers: { get: () => 'text/plain' } };
      }
      if (path.endsWith('/blocked')) {
        return { ok: true, headers: { get: () => 'text/plain' } };
      }
      return { ok: false, status: 404, headers: { get: () => null } };
    };

    const result = await classifyUploadItems(
      '/api/v1/dust/code',
      [
        { relativePath: 'new.lua', file: { name: 'new.lua' } },
        { relativePath: 'existing.lua', file: { name: 'existing.lua' } },
        { relativePath: 'lib/foo.lua', file: { name: 'foo.lua' } },
        { relativePath: 'lib/bar.lua', file: { name: 'bar.lua' } },
        { relativePath: 'blocked/x.lua', file: { name: 'x.lua' } },
        { relativePath: 'virtual.lua', file: { name: 'virtual.lua' } },
      ],
      ['virtual.lua'],
    );

    global.fetch = originalFetch;

    expect(result.newFiles.map((f) => f.relativePath)).toEqual(['new.lua', 'lib/bar.lua']);
    expect(result.overwriteFiles.map((f) => f.relativePath).sort()).toEqual([
      'existing.lua',
      'lib/foo.lua',
      'virtual.lua',
    ]);
    expect(result.blockedByDirectory).toEqual(['blocked/x.lua']);
  });
});

describe('resourceForRelativePath', () => {
  it('builds nested child resource urls', () => {
    expect(resourceForRelativePath('/api/v1/dust/code', 'pack/sub/hi.lua')).toBe(
      '/api/v1/dust/code/pack/sub/hi.lua',
    );
  });

  it('escapes each segment', () => {
    expect(resourceForDroppedFile('/api/v1/dust/code', 'hi.lua')).toBe(
      '/api/v1/dust/code/hi.lua',
    );
    expect(resourceForRelativePath('/api/v1/dust/code', 'a b/c#d.lua')).toBe(
      '/api/v1/dust/code/a%20b/c%23d.lua',
    );
  });
});

describe('virtualPathsUnder', () => {
  it('returns nested virtual buffer relative paths', () => {
    const buffers = new Map({
      '/api/v1/dust/code/draft.lua': new Map({ virtual: true }),
      '/api/v1/dust/code/awake/nested.lua': new Map({ virtual: true }),
      '/api/v1/dust/code/real.lua': new Map({ virtual: false }),
    });
    expect(virtualPathsUnder(buffers, '/api/v1/dust/code').sort()).toEqual([
      'awake/nested.lua',
      'draft.lua',
    ]);
    expect(virtualNamesUnder(buffers, '/api/v1/dust/code')).toEqual(['draft.lua']);
  });
});
