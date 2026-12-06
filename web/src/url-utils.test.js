import * as urlUtils from './url-utils';

describe('url-utils', () => {
  describe('resourceToEditPath', () => {
    it('returns edit fragment for valid dust resource', () => {
      const result = urlUtils.resourceToEditPath('/api/v1/dust/a/b.lua');
      expect(result).toBe('#edit/dust/a/b.lua');
    });

    it('returns null for invalid dust resource', () => {
      const result = urlUtils.resourceToEditPath('/api/v1/secret.lua');
      expect(result).toBeNull();
    });
  });

  describe('pathToResource', () => {
    it('returns resource path for valid edit path fragment', () => {
      const result = urlUtils.pathToResource('#edit/dust/one/two.lua');
      expect(result).toBe('/api/v1/dust/one/two.lua');
    });

    it('returns null for invalid edit path', () => {
      const result = urlUtils.pathToResource('/api/v1/secret.lua');
      expect(result).toBeNull();
    });
  });

  describe('resourceForDustPath', () => {
    it('maps a filesystem dust path to an API resource', () => {
      const result = urlUtils.resourceForDustPath('/home/we/dust/code/flint/flint.lua');
      expect(result).toBe('/api/v1/dust/code/flint/flint.lua');
    });

    it('percent-encodes path segments', () => {
      const result = urlUtils.resourceForDustPath('/home/we/dust/code/my proj/file.lua');
      expect(result).toBe('/api/v1/dust/code/my%20proj/file.lua');
    });

    it('returns null when the path has no dust/ segment', () => {
      expect(urlUtils.resourceForDustPath('/home/we/norns/lua/core/clock.lua')).toBeNull();
    });
  });

  describe('isEditPath', () => {
    it('returns true when prefix is "edit"', () => {
      const result = urlUtils.isEditPath('edit/anything');
      expect(result).toBe(true);
    });

    it('returns true when prefix is something besides "edit"', () => {
      const result = urlUtils.isEditPath('not-edit/anything');
      expect(result).toBe(false);
    });
  });
});
