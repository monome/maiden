import api from '../api';
import parsePath from '../path-utils';

export const hasFileDrag = (dataTransfer) => {
  if (!dataTransfer || !dataTransfer.types) {
    return false;
  }
  return [...dataTransfer.types].includes('Files');
};

// Destination directory for a drop: directory row itself, parent of a file row,
// or the section/root URL when dropping on empty chrome.
export const destinationForDropTarget = (target) => {
  if (!target || !target.url) {
    return undefined;
  }
  if (target.children !== undefined) {
    return { url: target.url, name: target.name };
  }
  if (target.parentUrl) {
    return { url: target.parentUrl, name: target.parentName };
  }
  return undefined;
};

const joinRelative = (prefix, name) => (prefix ? `${prefix}/${name}` : name);

const readAllDirectoryEntries = (dirReader) =>
  new Promise((resolve, reject) => {
    const entries = [];
    const readBatch = () => {
      dirReader.readEntries(
        (batch) => {
          if (!batch.length) {
            resolve(entries);
            return;
          }
          entries.push(...batch);
          readBatch();
        },
        reject,
      );
    };
    readBatch();
  });

// Recursively collect files (with relative paths) and empty directory paths.
// Prefer duck-typing over isFile/isDirectory flags — some test environments
// expose those as read-only getters on prototypes and ignore own props.
export const walkDirectoryEntry = async (entry, prefix, into) => {
  if (!entry) {
    return;
  }
  // Prefer duck-typing (createReader / file) over isFile flags.
  // Use bracket access for `file` — some bundlers rewrite `.file` reads.
  const createReader = entry.createReader || entry['createReader'];
  const fileFn = entry['file'];
  if (typeof createReader === 'function') {
    const relativePath = joinRelative(prefix, entry.name);
    const reader = createReader.call(entry);
    const children = await readAllDirectoryEntries(reader);
    into.directories.add(relativePath);
    if (children.length === 0) {
      return;
    }
    for (const child of children) {
      // Sequential to keep FileSystemDirectoryReader usage simple.
      // eslint-disable-next-line no-await-in-loop
      await walkDirectoryEntry(child, relativePath, into);
    }
    return;
  }
  if (typeof fileFn === 'function') {
    const uploadedFile = await new Promise((resolve, reject) => {
      try {
        fileFn.call(
          entry,
          (result) => resolve(result),
          (err) => reject(err || new Error('file entry failed')),
        );
      } catch (e) {
        reject(e);
      }
    });
    const relativePath = joinRelative(prefix, entry.name);
    into.filesByPath.set(relativePath, {
      file: uploadedFile,
      relativePath,
      name: relativePath,
    });
  }
};

// Async: walk Files and directories from a drop into upload items.
export const collectUploadItemsFromDataTransfer = async (dataTransfer) => {
  const items = dataTransfer && dataTransfer.items;
  const files = dataTransfer && dataTransfer.files;
  const into = {
    filesByPath: new globalThis.Map(),
    directories: new Set(),
  };

  if (items && items.length > 0) {
    const entries = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind !== 'file') {
        continue;
      }
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry) {
        entries.push(entry);
        continue;
      }
      const file = item.getAsFile ? item.getAsFile() : null;
      if (file) {
        const relativePath = file.webkitRelativePath || file.name;
        into.filesByPath.set(relativePath, {
          file,
          relativePath,
          name: relativePath,
        });
        const parts = relativePath.split('/').filter(Boolean);
        for (let depth = 1; depth < parts.length; depth += 1) {
          into.directories.add(parts.slice(0, depth).join('/'));
        }
      }
    }
    for (const entry of entries) {
      // eslint-disable-next-line no-await-in-loop
      await walkDirectoryEntry(entry, '', into);
    }
  } else if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file) {
        continue;
      }
      const relativePath = file.webkitRelativePath || file.name;
      into.filesByPath.set(relativePath, {
        file,
        relativePath,
        name: relativePath,
      });
      const parts = relativePath.split('/').filter(Boolean);
      for (let depth = 1; depth < parts.length; depth += 1) {
        into.directories.add(parts.slice(0, depth).join('/'));
      }
    }
  }

  return {
    files: Array.from(into.filesByPath.values()),
    directories: Array.from(into.directories),
  };
};

// Parent directory relative paths needed before uploading these files, plus empties.
export const directoryPathsForUpload = (files, emptyDirectories = []) => {
  const dirs = new Set(emptyDirectories || []);
  (files || []).forEach((item) => {
    const relativePath = item.relativePath || item.name;
    if (!relativePath) {
      return;
    }
    const parts = relativePath.split('/').filter(Boolean);
    for (let depth = 1; depth < parts.length; depth += 1) {
      dirs.add(parts.slice(0, depth).join('/'));
    }
  });
  return Array.from(dirs).sort((a, b) => {
    const depth = a.split('/').length - b.split('/').length;
    if (depth !== 0) {
      return depth;
    }
    return a.localeCompare(b);
  });
};

export const resourceForRelativePath = (destinationUrl, relativePath) => {
  const parts = String(relativePath || '')
    .split('/')
    .filter(Boolean);
  return parts.reduce((url, part) => api.childResourceForName(part, url), destinationUrl);
};

// Back-compat alias for single-segment names.
export const resourceForDroppedFile = (destinationUrl, fileName) =>
  resourceForRelativePath(destinationUrl, fileName);

export const probeResourceKind = async (resource) => {
  try {
    const response = await fetch(resource, { method: 'HEAD', cache: 'no-store' });
    if (!response.ok) {
      return null;
    }
    const contentType = response.headers.get('Content-Type') || '';
    if (contentType.includes('application/json')) {
      return 'directory';
    }
    return 'file';
  } catch (e) {
    return null;
  }
};

// Probe every path prefix once, then partition upload items.
export const classifyUploadItems = async (destinationUrl, files, virtualPaths = []) => {
  const list = Array.isArray(files) ? files : [];
  const virtualSet = new Set(virtualPaths || []);
  const pathsToProbe = new Set();

  list.forEach((item) => {
    const relativePath = item.relativePath || item.name;
    if (!relativePath) {
      return;
    }
    const parts = relativePath.split('/').filter(Boolean);
    for (let depth = 1; depth <= parts.length; depth += 1) {
      pathsToProbe.add(parts.slice(0, depth).join('/'));
    }
  });

  const kinds = new Map();
  await Promise.all(
    Array.from(pathsToProbe).map(async (relativePath) => {
      const resource = resourceForRelativePath(destinationUrl, relativePath);
      const kind = await probeResourceKind(resource);
      kinds.set(relativePath, kind);
    }),
  );

  const newFiles = [];
  const overwriteFiles = [];
  const blockedByDirectory = [];

  list.forEach((item) => {
    const relativePath = item.relativePath || item.name;
    if (!relativePath) {
      return;
    }
    if (virtualSet.has(relativePath)) {
      overwriteFiles.push(item);
      return;
    }

    const parts = relativePath.split('/').filter(Boolean);
    let outcome = 'new';
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join('/');
      const kind = kinds.get(prefix);
      const isLast = depth === parts.length;
      if (!kind) {
        break;
      }
      if (isLast) {
        outcome = kind === 'directory' ? 'blocked' : 'overwrite';
      } else if (kind === 'file') {
        outcome = 'blocked';
        break;
      }
    }

    if (outcome === 'overwrite') {
      overwriteFiles.push(item);
    } else if (outcome === 'blocked') {
      blockedByDirectory.push(relativePath);
    } else {
      newFiles.push(item);
    }
  });

  return { newFiles, overwriteFiles, blockedByDirectory };
};

// Sync helper kept for unit tests / flat listings.
export const classifyDropConflicts = (files, listingEntries, virtualNames = []) => {
  const existingFiles = new Set();
  const existingDirs = new Set();

  const isDirEntry = (entry) => {
    if (!entry) {
      return false;
    }
    if (typeof entry.has === 'function') {
      return entry.has('children');
    }
    return entry.children !== undefined;
  };

  const entryName = (entry) => {
    if (!entry) {
      return undefined;
    }
    if (typeof entry.get === 'function') {
      return entry.get('name');
    }
    return entry.name;
  };

  (listingEntries || []).forEach((entry) => {
    const name = entryName(entry);
    if (!name) {
      return;
    }
    if (isDirEntry(entry)) {
      existingDirs.add(name);
    } else {
      existingFiles.add(name);
    }
  });

  (virtualNames || []).forEach((name) => {
    if (name) {
      existingFiles.add(name);
    }
  });

  const newFiles = [];
  const overwriteFiles = [];
  const blockedByDirectory = [];

  (files || []).forEach((file) => {
    const name = file.relativePath || file.name;
    if (!file || !name) {
      return;
    }
    if (existingDirs.has(name)) {
      blockedByDirectory.push(name);
      return;
    }
    if (existingFiles.has(name)) {
      overwriteFiles.push(file);
      return;
    }
    newFiles.push(file);
  });

  return { newFiles, overwriteFiles, blockedByDirectory };
};

export const virtualPathsUnder = (buffers, destinationUrl) => {
  if (!buffers || !destinationUrl) {
    return [];
  }
  const prefix = `${destinationUrl}/`;
  const paths = [];
  buffers.forEach((buffer, resource) => {
    if (!buffer || !buffer.get('virtual')) {
      return;
    }
    if (resource === destinationUrl || !String(resource).startsWith(prefix)) {
      return;
    }
    const encodedRel = String(resource).slice(prefix.length);
    const relativePath = encodedRel
      .split('/')
      .filter(Boolean)
      .map((part) => decodeURIComponent(part))
      .join('/');
    if (relativePath) {
      paths.push(relativePath);
    }
  });
  return paths;
};

// Back-compat: immediate children only.
export const virtualNamesUnder = (buffers, destinationUrl) =>
  virtualPathsUnder(buffers, destinationUrl).filter((path) => !path.includes('/'));
