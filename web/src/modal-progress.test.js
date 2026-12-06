import { formatBytes } from './modal-progress';

describe('formatBytes', () => {
  it('formats common sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.05 kB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.15 MB');
  });
});
