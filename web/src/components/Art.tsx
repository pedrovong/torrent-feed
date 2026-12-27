import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type Ref } from 'react';
import { api, fetchImageBlobUrl, type Cover, type ListItem } from '../api';
import { tint } from '../lib';
import { useConfig } from '../store';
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
 * Poster for a list card. NSFW items only get theirs when the user turned those images on. Items
 * without one get a cover drawn from their category; `titled` prints the name on it, for sizes where it can be read.
 */
export function Poster({ item, titled = false }: { item: ListItem; titled?: boolean }) {
  const { nsfwImages } = useConfig();
  if (item.nsfw && !nsfwImages) return <DrawnPoster item={item} titled={titled} />;
  if (item.poster) return <ArtPoster item={item} path={item.poster} />;
  return item.nsfw ? <FoundPoster item={item} titled={titled} /> : <DrawnPoster item={item} titled={titled} />;
}

function ArtPoster({ item, path }: { item: ListItem; path: string }) {
  return (
    <div className="poster" style={tint(item)}>
      <LazyImage path={path} />
    </div>
  );
}

function DrawnPoster({ item, titled, looking, ref }: { item: ListItem; titled: boolean; looking?: boolean; ref?: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} className={`poster drawn${item.category === 'Music' ? ' vinyl' : ''}${titled ? ' titled' : ''}${looking ? ' looking' : ''}`} style={tint({ color: null, category: item.category })}>
      {titled && <span className="drawn-title">{item.name}</span>}
      <Icon name={item.nsfw ? 'hide' : CATEGORY_ICON[item.category]} size={titled ? 28 : 24} />
    </div>
  );
}

/** An NSFW item's image, which the server looks for once the card has stayed on screen for a moment. */
function FoundPoster({ item, titled }: { item: ListItem; titled: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  const { data: cover } = useQuery({
    queryKey: ['cover', item.id],
    queryFn: ({ signal }) => api<Cover>(`/items/${item.id}/cover`, { signal }),
    enabled: seen,
    staleTime: 5 * 60_000,
    refetchInterval: (q) => (q.state.data?.pending ? 3000 : false),
  });
  const url = cover?.url;

  useEffect(() => {
    if (url || !ref.current) return;
    let timer: number | undefined;
    const io = new IntersectionObserver((entries) => {
      window.clearTimeout(timer);
      if (entries.at(-1)!.isIntersecting) timer = window.setTimeout(() => setSeen(true), 500);
      else setSeen(false);
    });
    io.observe(ref.current);
    return () => {
      window.clearTimeout(timer);
      io.disconnect();
    };
  }, [url]);

  return url ? <ArtPoster item={item} path={url} /> : <DrawnPoster ref={ref} item={item} titled={titled} looking={seen && cover?.pending} />;
}
