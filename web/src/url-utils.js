import api from './api';

const DUST_ROOT = 'dust/';
const EDIT_PREFIX = 'edit/';

export const resourceToEditPath = (resource) => {
  const sub = api.fileFromResource(resource);
  return sub ? `#${EDIT_PREFIX}${DUST_ROOT}${sub}` : null;
};

export const pathToResource = (path) => {
  const i = path.indexOf(DUST_ROOT);
  const sub = i !== -1 ? path.substring(i + DUST_ROOT.length) : null;
  return sub ? api.resourceForScript(sub, 'dust') : null;
};

// Map a filesystem path that contains a dust/ segment to a Maiden API resource.
// Segments are percent-encoded so names with spaces or # match explorer URLs.
export const resourceForDustPath = (fsPath) => {
  const path = String(fsPath || '');
  const i = path.indexOf(DUST_ROOT);
  if (i === -1) {
    return null;
  }
  const sub = path.substring(i + DUST_ROOT.length);
  if (!sub) {
    return null;
  }
  const encoded = sub
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return encoded ? api.resourceForScript(encoded, 'dust') : null;
};

export const isEditPath = (path) => path && path.startsWith(EDIT_PREFIX);
