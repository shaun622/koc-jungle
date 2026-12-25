import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChampionsStage } from '@/components/ChampionsStage';

let query: MediaQueryList;
let hidden = false;
let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;
const createUrl = vi.fn(() => 'blob:celebration');
const revokeUrl = vi.fn();

beforeEach(() => {
  hidden = false;
  query = new EventTarget() as MediaQueryList;
  Object.defineProperty(query, 'matches', { value: false, writable: true });
  vi.stubGlobal('matchMedia', vi.fn(() => query));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['film']) })));
  vi.stubGlobal('URL', { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function loadedVideo() {
  await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
  return document.querySelector('video')!;
}

function visibility(next: boolean) {
  act(() => {
    hidden = next;
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function reducedMotion(next: boolean) {
  act(() => {
    Object.defineProperty(query, 'matches', { value: next, writable: true });
    query.dispatchEvent(new Event('change'));
  });
}

it('automatically loops muted media without player buttons or native controls', async () => {
  const view = render(<ChampionsStage places={3} />);
  const video = await loadedVideo();
  expect(video.src).toBe('blob:celebration');
  expect(video.loop).toBe(true);
  expect(video.autoplay).toBe(true);
  expect(video.muted).toBe(true);
  expect(video.controls).toBe(false);
  expect(video.tabIndex).toBe(-1);
  expect(video).toHaveAttribute('disablepictureinpicture');
  expect(video).toHaveAttribute('disableremoteplayback');
  expect(screen.queryByRole('button')).toBeNull();
  expect(play).toHaveBeenCalled();
  view.unmount();
  expect(revokeUrl).toHaveBeenCalledWith('blob:celebration');
});

it('uses the cheering cut for a smaller podium and starts the story for three pairs', async () => {
  const view = render(<ChampionsStage places={2} />);
  expect(document.querySelectorAll('img')[1].src).toContain('encore.webp');
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).toBeNull();
  reducedMotion(true);
  expect(document.querySelectorAll('img')).toHaveLength(1);
  reducedMotion(false);
  view.rerender(<ChampionsStage places={3} />);
  expect((await loadedVideo()).loop).toBe(true);
  expect(document.querySelectorAll('img')).toHaveLength(1);
});

it('pauses in the background and resumes the loop automatically when visible', async () => {
  render(<ChampionsStage places={3} />);
  const video = await loadedVideo();
  fireEvent.playing(video);
  expect(document.querySelectorAll('.kc-confetti i')).toHaveLength(48);
  const previousPlayCount = play.mock.calls.length;
  const previousPauseCount = pause.mock.calls.length;
  visibility(true);
  expect(pause.mock.calls.length).toBeGreaterThan(previousPauseCount);
  expect(video).toHaveStyle({ visibility: 'hidden' });
  expect(document.querySelector('.kc-confetti')).toBeNull();
  visibility(false);
  await waitFor(() => expect(play.mock.calls.length).toBeGreaterThan(previousPlayCount));
  expect(screen.queryByRole('button')).toBeNull();
});

it('starts with a still for reduced motion and follows preference changes in either direction', async () => {
  Object.defineProperty(query, 'matches', { value: true, writable: true });
  render(<ChampionsStage places={3} />);
  expect(document.querySelectorAll('img')).toHaveLength(1);
  expect(document.querySelector('video')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  reducedMotion(false);
  const video = await loadedVideo();
  fireEvent.playing(video);
  reducedMotion(true);
  expect(video).toHaveStyle({ visibility: 'hidden' });
  expect(document.querySelector('.kc-confetti')).toBeNull();
  const previousPlayCount = play.mock.calls.length;
  reducedMotion(false);
  await waitFor(() => expect(play.mock.calls.length).toBeGreaterThan(previousPlayCount));
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['NotAllowedError', 'NotSupportedError'])('keeps celebrating with WebP after %s', async name => {
  play.mockRejectedValue(new DOMException('Cannot play video', name));
  render(<ChampionsStage places={3} />);
  await waitFor(() => expect(document.querySelectorAll('img')).toHaveLength(2));
  expect(document.querySelector('video')).toBeNull();
  const animation = document.querySelectorAll('img')[1];
  expect(animation.getAttribute('src')).toContain('podium-motion.webp');
  fireEvent.load(animation);
  expect(document.querySelector('.kc-confetti')).not.toBeNull();
  visibility(true);
  expect(document.querySelectorAll('img')).toHaveLength(1);
  visibility(false);
  expect(document.querySelectorAll('img')).toHaveLength(2);
  fireEvent.error(document.querySelectorAll('img')[1]);
  expect(document.querySelectorAll('img')).toHaveLength(1);
  expect(document.querySelector('.kc-confetti')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});
