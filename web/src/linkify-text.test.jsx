import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import linkifyText from './linkify-text';

const renderNodes = (nodes) => {
  if (typeof nodes === 'string' || nodes == null) {
    return String(nodes ?? '');
  }
  return renderToStaticMarkup(createElement('div', null, ...nodes));
};

describe('linkifyText', () => {
  it('turns a dust path:line: token into a location button', () => {
    const onOpenLocation = vi.fn();
    const html = renderNodes(
      linkifyText('/home/we/dust/code/flint/flint.lua:536:', { onOpenLocation }),
    );
    expect(html).toContain('class="repl-location-link"');
    expect(html).toContain('/home/we/dust/code/flint/flint.lua:536:');
  });

  it('linkifies several dust locations on one line', () => {
    const html = renderNodes(
      linkifyText('a /home/we/dust/code/a.lua:10: b /home/we/dust/code/b.lua:20: c', {
        onOpenLocation: () => {},
      }),
    );
    expect(html.match(/repl-location-link/g)).toHaveLength(2);
  });

  it('leaves norns paths as plain text', () => {
    const text = '/home/we/norns/lua/core/clock.lua:42:';
    const result = linkifyText(text, { onOpenLocation: () => {} });
    expect(result).toBe(text);
  });

  it('still linkifies http URLs', () => {
    const html = renderNodes(linkifyText('see https://monome.org/docs for more'));
    expect(html).toContain('href="https://monome.org/docs"');
  });

  it('maps the clicked location to a Maiden resource and line', () => {
    const onOpenLocation = vi.fn();
    const nodes = linkifyText('/home/we/dust/code/flint/flint.lua:536:', { onOpenLocation });
    const button = nodes.find((node) => node && node.type === 'button');
    expect(button).toBeTruthy();
    button.props.onClick();
    expect(onOpenLocation).toHaveBeenCalledWith('/api/v1/dust/code/flint/flint.lua', 536);
  });

  it('ignores line 0', () => {
    const text = '/home/we/dust/code/flint/flint.lua:0:';
    const result = linkifyText(text, { onOpenLocation: () => {} });
    expect(result).toBe(text);
  });
});
