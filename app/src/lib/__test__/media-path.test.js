import * as FileSystem from 'expo-file-system';
import {
  MISSING_PREFIX,
  isMissingMedia,
  isRemoteMedia,
  localSubDir,
  localUriFor,
  resolveLocalMedia,
} from '../media-path';

jest.mock('expo-file-system', () => ({
  documentDirectory: 'file:///doc/',
  getInfoAsync: jest.fn(),
}));

const IMG = 'http://host:3000/images/file_1.jpg';
const ATT = 'https://host/attachments/report.pdf?v=2';

describe('media-path', () => {
  beforeEach(() => {
    FileSystem.getInfoAsync.mockReset();
  });

  it('isRemoteMedia matches only http(s) urls under a media dir', () => {
    expect(isRemoteMedia(IMG)).toBe(true);
    expect(isRemoteMedia(ATT)).toBe(true);
    expect(isRemoteMedia('file:///doc/images/file_1.jpg')).toBe(false); // local file
    expect(isRemoteMedia('/images/file_1.jpg')).toBe(false); // server path, not absolute
    expect(isRemoteMedia('http://host/other/file_1.jpg')).toBe(false); // not a media dir
    expect(isRemoteMedia(null)).toBe(false);
    expect(isRemoteMedia(42)).toBe(false);
  });

  it('a missing marker is not remote (never re-downloaded) and is detected as missing', () => {
    const marked = `${MISSING_PREFIX}${IMG}`;
    expect(isRemoteMedia(marked)).toBe(false); // excluded from the download/pending set
    expect(isMissingMedia(marked)).toBe(true);
    expect(isMissingMedia(IMG)).toBe(false);
    expect(isMissingMedia('file:///doc/images/x.jpg')).toBe(false);
    expect(isMissingMedia(null)).toBe(false);
  });

  it('localUriFor maps to documentDirectory/<sub>/<hash>-<basename>, dropping the query', () => {
    expect(localSubDir(IMG)).toBe('images');
    expect(localSubDir(ATT)).toBe('attachments');
    // <hash>-<basename>, query stripped.
    expect(localUriFor(IMG)).toMatch(/^file:\/\/\/doc\/images\/[a-z0-9]+-file_1\.jpg$/);
    expect(localUriFor(ATT)).toMatch(/^file:\/\/\/doc\/attachments\/[a-z0-9]+-report\.pdf$/);
    expect(localUriFor(ATT)).not.toContain('?'); // v=2 dropped
  });

  it('localUriFor disambiguates two media that share a basename, and dedupes identical urls', () => {
    const a = 'http://host/images/a/photo.jpg';
    const b = 'http://host/images/b/photo.jpg';
    // Same basename, different folder → DIFFERENT local files (no collision, #14).
    expect(localUriFor(a)).not.toBe(localUriFor(b));
    // Identical url (e.g. registration + monitoring sharing a photo) → SAME file.
    expect(localUriFor(a)).toBe(localUriFor('http://host/images/a/photo.jpg'));
    // Query string doesn't change the identity.
    expect(localUriFor(`${a}?token=x`)).toBe(localUriFor(a));
  });

  it('resolveLocalMedia returns the local path when the file is downloaded', async () => {
    FileSystem.getInfoAsync.mockResolvedValue({ exists: true });
    // Expected path is whatever localUriFor computes — kept in step, not hardcoded.
    await expect(resolveLocalMedia(IMG)).resolves.toBe(localUriFor(IMG));
    // same path the downloader writes to — no drift
    expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(localUriFor(IMG));
  });

  it('resolveLocalMedia keeps the remote url when the file is not downloaded', async () => {
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    await expect(resolveLocalMedia(IMG)).resolves.toBe(IMG);
  });

  it('resolveLocalMedia leaves a non-remote uri untouched and never hits disk', async () => {
    await expect(resolveLocalMedia('file:///doc/images/x.jpg')).resolves.toBe(
      'file:///doc/images/x.jpg',
    );
    expect(FileSystem.getInfoAsync).not.toHaveBeenCalled();
  });
});
