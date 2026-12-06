import { Map } from 'immutable';
import { bufferIsEditable, bufferIsAudio, bufferIsImage } from './edit-helpers';

const buffer = (contentType) => new Map({ contentType });

describe('bufferIsImage', () => {
  it('returns true for image/png', () => {
    expect(bufferIsImage(buffer('image/png'))).toBe(true);
  });

  it('returns true for image/svg+xml', () => {
    expect(bufferIsImage(buffer('image/svg+xml'))).toBe(true);
  });

  it('returns true when content-type has parameters', () => {
    expect(bufferIsImage(buffer('image/png; charset=binary'))).toBe(true);
  });

  it('returns false for audio buffers', () => {
    expect(bufferIsImage(buffer('audio/wav'))).toBe(false);
    expect(bufferIsAudio(buffer('audio/wav'))).toBe(true);
  });

  it('returns false for text buffers', () => {
    expect(bufferIsImage(buffer('text/plain'))).toBe(false);
    expect(bufferIsEditable(buffer('text/plain'))).toBe(true);
  });
});
