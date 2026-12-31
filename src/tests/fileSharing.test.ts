import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ native: false, writeFile: vi.fn(), share: vi.fn() }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('@capacitor/filesystem', () => ({ Filesystem: { writeFile: mocks.writeFile }, Directory: { Cache: 'CACHE' } }));
vi.mock('@capacitor/share', () => ({ Share: { share: mocks.share } }));

const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();
const webCanShare = vi.fn();
const webShare = vi.fn();

describe('file delivery', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.native = false;
    mocks.writeFile.mockResolvedValue({ uri: 'file:///cache/results.csv' });
    mocks.share.mockResolvedValue(undefined);
    createObjectURL.mockReturnValue('blob:csv-download');
    webCanShare.mockReturnValue(true);
    webShare.mockResolvedValue(undefined);
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: webCanShare });
    Object.defineProperty(navigator, 'share', { configurable: true, value: webShare });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('downloads CSV directly in the browser even when web sharing is available', async () => {
    vi.useFakeTimers();
    let downloaded: HTMLAnchorElement | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { downloaded = this; });
    const { shareFileBlob } = await import('@/lib/share');
    const blob = new Blob(['schema_version\r\n1\r\n'], { type: 'text/csv;charset=utf-8' });
    expect(await shareFileBlob(blob, { filename: 'results.csv', downloadOnWeb: true })).toEqual({ ok: true });
    expect(downloaded?.download).toBe('results.csv');
    expect(downloaded?.href).toBe('blob:csv-download');
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:csv-download');
    expect(document.querySelector('a[download]')).toBeNull();
    expect(webCanShare).not.toHaveBeenCalled();
    expect(webShare).not.toHaveBeenCalled();
  });

  it('preserves image sharing through the browser share sheet', async () => {
    const { shareImageBlob } = await import('@/lib/share');
    expect(await shareImageBlob(new Blob(['png'], { type: 'image/png' }), { filename: 'podium.png', title: 'Podium' })).toEqual({ ok: true });
    expect(webShare).toHaveBeenCalledWith(expect.objectContaining({ title: 'Podium', files: [expect.any(File)] }));
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('keeps browser image-share cancellation quiet without downloading', async () => {
    webShare.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
    const { shareImageBlob } = await import('@/lib/share');
    expect(await shareImageBlob(new Blob(['png']), { filename: 'podium.png' })).toEqual({ ok: true });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('reports a failed download and cleans its temporary link and URL', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => { throw new Error('Blocked'); });
    const { shareFileBlob } = await import('@/lib/share');
    const result = await shareFileBlob(new Blob(['csv']), { filename: 'results.csv', downloadOnWeb: true });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Try again') });
    expect(revokeObjectURL).toHaveBeenCalled();
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('writes CSV to native cache and sends its URI to the native share sheet', async () => {
    mocks.native = true;
    const { shareFileBlob } = await import('@/lib/share');
    expect(await shareFileBlob(new Blob(['a,b\r\n1,2\r\n'], { type: 'text/csv' }), { filename: 'results.csv', title: 'Results', downloadOnWeb: true })).toEqual({ ok: true });
    expect(mocks.writeFile).toHaveBeenCalledWith({ path: 'results.csv', directory: 'CACHE', data: btoa('a,b\r\n1,2\r\n') });
    expect(mocks.share).toHaveBeenCalledWith({ title: 'Results', text: undefined, url: 'file:///cache/results.csv' });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('keeps native cancellation quiet and exposes native file failures', async () => {
    mocks.native = true;
    mocks.share.mockRejectedValueOnce(new Error('User cancelled'));
    const { shareFileBlob } = await import('@/lib/share');
    expect(await shareFileBlob(new Blob(['csv']), { filename: 'results.csv' })).toEqual({ ok: true });
    mocks.writeFile.mockRejectedValueOnce(new Error('Storage unavailable'));
    expect(await shareFileBlob(new Blob(['csv']), { filename: 'results.csv' })).toMatchObject({ ok: false, error: expect.stringContaining('share sheet') });
  });
});
