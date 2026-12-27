import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { fetchImageBlobUrl, type ListItem } from '../api';
import { tint } from '../lib';
import { CATEGORY_ICON, Icon } from './Icon';

/** Loads an image from our server once it is close to the screen. Image requests need the auth header, hence the blob. */
export function LazyImage({ path, className, onReady }: { path: string; className?: string; onReady?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (near || !ref.current) return;
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setNear(true), { rootMargin: '400px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [near]);

  const { data: src } = useQuery({ queryKey: ['img', path], queryFn: () => fetchImageBlobUrl(path), enabled: near, staleTime: Infinity, gcTime: Infinity, retry: 1 });
  return (
    <div ref={ref} className={`lazy${className ? ` ${className}` : ''}`}>
      {src && (
        <img
          src={src}
          alt=""
          draggable={false}
          className={loaded ? 'loaded' : ''}
          onLoad={() => {
            setLoaded(true);
            onReady?.();
          }}
        />
      )}
    </div>
  );
}

/**
 * Poster for a list card. NSFW items never load theirs here, and items without one get a cover
 * drawn from their category; `titled` prints the name on it, for sizes where it can be read.
 */
export function Poster({ item, titled = false }: { item: ListItem; titled?: boolean }) {
  if (item.poster && !item.nsfw) {
    return (
      <div className="poster" style={tint(item)}>
        <LazyImage path={item.poster} />
      </div>
    );
  }
  return (
    <div className={`poster drawn${item.category === 'Music' ? ' vinyl' : ''}${titled ? ' titled' : ''}`} style={tint({ color: null, category: item.category })}>
      {titled && <span className="drawn-title">{item.name}</span>}
      <Icon name={item.nsfw ? 'hide' : CATEGORY_ICON[item.category]} size={titled ? 28 : 24} />
    </div>
  );
}
