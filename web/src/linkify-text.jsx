import React from 'react';
import { resourceForDustPath } from './url-utils';

// Match explicit http(s) URLs only — no fuzzy host matching.
const HTTP_URL = /https?:\/\/[^\s<>"']+/g;

// Lua-style locations: path containing a dust/ segment, then :line: (trailing colon).
const DUST_LOCATION = /([^\s:]*\/dust\/[^\s:]+|dust\/[^\s:]+):([1-9]\d*):/g;

const findMatches = (source) => {
  const matches = [];

  HTTP_URL.lastIndex = 0;
  let match;
  while ((match = HTTP_URL.exec(source)) !== null) {
    matches.push({
      kind: 'http',
      index: match.index,
      length: match[0].length,
      text: match[0],
    });
  }

  DUST_LOCATION.lastIndex = 0;
  while ((match = DUST_LOCATION.exec(source)) !== null) {
    const path = match[1];
    const line = Number(match[2]);
    const resource = resourceForDustPath(path);
    if (!resource || !Number.isFinite(line) || line < 1) {
      continue;
    }
    matches.push({
      kind: 'location',
      index: match.index,
      length: match[0].length,
      text: match[0],
      resource,
      line,
    });
  }

  matches.sort((a, b) => a.index - b.index || b.length - a.length);

  // Drop overlapping matches; earlier (leftmost / longer) wins.
  const filtered = [];
  let end = 0;
  matches.forEach((item) => {
    if (item.index < end) {
      return;
    }
    filtered.push(item);
    end = item.index + item.length;
  });
  return filtered;
};

const linkifyText = (text, { onOpenLocation } = {}) => {
  if (text == null || text === '') {
    return text;
  }

  const source = String(text);
  const matches = findMatches(source);
  if (matches.length === 0) {
    return source;
  }

  const nodes = [];
  let lastIndex = 0;

  matches.forEach((item) => {
    if (item.index > lastIndex) {
      nodes.push(source.slice(lastIndex, item.index));
    }

    if (item.kind === 'http') {
      nodes.push(
        <a
          key={`${item.index}-${item.text}`}
          href={item.text}
          target="_blank"
          rel="noopener noreferrer"
        >
          {item.text}
        </a>,
      );
    } else {
      nodes.push(
        <button
          key={`${item.index}-${item.text}`}
          type="button"
          className="repl-location-link"
          // Keep focus on the editor; button focus after click would undo caret moves.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (onOpenLocation) {
              onOpenLocation(item.resource, item.line);
            }
          }}
        >
          {item.text}
        </button>,
      );
    }

    lastIndex = item.index + item.length;
  });

  if (lastIndex < source.length) {
    nodes.push(source.slice(lastIndex));
  }

  return nodes;
};

export default linkifyText;
