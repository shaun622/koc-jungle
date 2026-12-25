import { useEffect, useRef, useState } from 'react';
import animated from '@/assets/finals/podium-motion.webp';
import encore from '@/assets/finals/encore.webp';
import film from '@/assets/finals/podium.mp4';
import still from '@/assets/finals/still.webp';

const preference = '(prefers-reduced-motion: reduce)';

export function ChampionsStage({ places }: { places: number }) {
  // A small field has no bronze pair. Use the cheering cut so the champions
  // never reach out to an empty place or show half of a speech bubble.
  return <Celebration key={places} places={places} />;
}

function Celebration({ places }: { places: number }) {
  const shortField = places < 3;
  const video = useRef<HTMLVideoElement>(null);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.(preference).matches ?? false);
  const [source, setSource] = useState<string>();
  const [visible, setVisible] = useState(!document.hidden);
  const [started, setStarted] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const query = window.matchMedia?.(preference);
    const motion = () => setReducedMotion(query?.matches ?? false);
    const visibility = () => setVisible(!document.hidden);
    motion();
    query?.addEventListener('change', motion);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      query?.removeEventListener('change', motion);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  // Read the precached file as a whole, so an offline Safari range request
  // never needs a connection. A native WebView can use the file URL directly.
  const load = !shortField && ((!reducedMotion && visible) || !!source);
  useEffect(() => {
    if (!load) return;
    let disposed = false;
    let url: string | undefined;
    const controller = new AbortController();
    void fetch(film, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Media unavailable');
        return response.blob();
      })
      .then(blob => {
        if (disposed) return;
        url = URL.createObjectURL(blob);
        setSource(url);
      }).catch(() => { if (!disposed) setSource(film); });
    return () => {
      disposed = true;
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [load]);

  useEffect(() => {
    const node = video.current;
    if (!node || !source) return;
    if (reducedMotion || !visible || failed) { node.pause(); return; }
    let current = true;
    node.muted = true;
    void node.play()?.catch(() => { if (current) setFallback(true); });
    return () => {
      current = false;
      node.pause();
    };
  }, [reducedMotion, source, visible, failed, fallback]);

  const playing = !reducedMotion && visible && !failed;

  return (
    <>
      {playing && started && (
        <div className="kc-confetti" aria-hidden="true">
          {Array.from({ length: 48 }, (_, index) => (
            <i key={index} style={{
              left: (index * 37 % 99) + '%',
              animationDuration: (5 + index * 11 % 7 / 2) + 's',
              animationDelay: -(index * 5.71 % 9) + 's',
              backgroundColor: ['#ffdc74', '#edfdf6', '#ff8a69', '#c1f17a', '#7be5c5'][index % 5],
            }} />
          ))}
        </div>
      )}
      <div className="kc-film" data-places={places}>
        <div className="kc-reel" aria-hidden="true">
          <img src={still} alt="" draggable={false} />
          {(shortField || fallback) && playing && <img
            src={shortField ? encore : animated} alt="" draggable={false} onLoad={() => setStarted(true)}
            onError={() => setFailed(true)}
          />}
          {source && !fallback && <video
            ref={video} src={source} autoPlay={playing} muted loop playsInline
            controls={false} disablePictureInPicture disableRemotePlayback
            controlsList="nodownload nofullscreen noremoteplayback" tabIndex={-1}
            style={{ visibility: playing && started ? 'visible' : 'hidden', pointerEvents: 'none' }}
            onPlaying={() => setStarted(true)}
            onError={() => setFallback(true)}
          />}
        </div>
      </div>
    </>
  );
}
