import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { api, type ItemDetail, type ListItem, type ServerSettings } from '../api';
import { useItemActions } from '../actions';
import { LazyImage, Poster } from '../components/Art';
import { SentTag, formatEta, progressText, sentClass, useDownloads } from '../components/Downloads';
import { Icon } from '../components/Icon';
import { Seeders } from '../components/SwipeRow';
import { useToast } from '../components/Toast';
import { ImageBlock, NsfwGate, Section } from '../components/ui';
import { formatAge, formatSize, haptic, subtitle, tint } from '../lib';
import { closeItem, type Screen } from '../nav';
import { rememberFolder, useConfig } from '../store';

const DISMISS_THRESHOLD = 80;
const VERSIONS_SHOWN = 4;

export function Detail({ id: openedId, screen }: { id: number; screen: Screen }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { send, hide } = useItemActions();
  const { recentFolders } = useConfig();

  // Picking another version swaps what the page shows without leaving it.
  const [id, setId] = useState(openedId);
  const { data: item, error } = useQuery({
    queryKey: ['item', id],
    queryFn: () => api<ItemDetail>(`/items/${id}`),
    placeholderData: (prev) => prev,
    refetchInterval: (q) => (q.state.data?.details_status === 'pending' || q.state.data?.images.some((i) => i.status === 'pending') ? 2000 : q.state.data?.art_pending ? 4000 : false),
  });
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api<ServerSettings>('/settings'), staleTime: 60_000 });

  const [folder, setFolder] = useState<string | null>(null);
  const downloadDir = folder ?? settings?.download_dir ?? '';
  const [reveal, setReveal] = useState(false);
  const [allVersions, setAllVersions] = useState(false);

  // Part of what smart picks learn from; nothing depends on it arriving.
  useEffect(() => void api(`/items/${openedId}/opened`, { method: 'POST' }).catch(() => {}), [openedId]);

  // Slide-out animation state
  const [dx, setDx] = useState(0);
  const [settle, setSettle] = useState(false);
  const [closing, setClosing] = useState(false);
  const dxRef = useRef(0);
  const g = useRef<{ x: number; y: number; dragging: boolean; crossed: boolean } | null>(null);

  const close = (direction: 'left' | 'right') => {
    setSettle(true);
    setClosing(true);
    dxRef.current = direction === 'left' ? -window.innerWidth : window.innerWidth;
    setDx(dxRef.current);
    window.setTimeout(() => closeItem(screen), 200);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close('right');
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Swipe either way to go back. Touch only, so text can still be selected with a mouse.
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' || (e.target as HTMLElement).closest('input,textarea')) return;
    g.current = { x: e.clientX, y: e.clientY, dragging: false, crossed: false };
    setSettle(false);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const s = g.current;
    if (!s) return;
    const ddx = e.clientX - s.x;
    const ddy = e.clientY - s.y;
    if (!s.dragging) {
      if (Math.abs(ddy) > 8 && Math.abs(ddy) > Math.abs(ddx)) return void (g.current = null);
      if (Math.abs(ddx) <= 12) return;
      s.dragging = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    dxRef.current = ddx;
    setDx(ddx);
    const past = Math.abs(ddx) > DISMISS_THRESHOLD;
    if (past && !s.crossed) haptic();
    s.crossed = past;
  };
  const onUp = (e: PointerEvent<HTMLDivElement>, cancelled = false) => {
    const s = g.current;
    g.current = null;
    if (!s?.dragging) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!cancelled && Math.abs(dxRef.current) > DISMISS_THRESHOLD) return close(dxRef.current < 0 ? 'left' : 'right');
    setSettle(true);
    dxRef.current = 0;
    setDx(0);
  };

  const sent = item?.state === 'sent';
  const progress = useDownloads(sent ? [id] : [])[id];
  const switching = !!item && item.id !== id;

  const download = async () => {
    if (!item || sent || switching) return;
    const ok = await send(item, { download_dir: downloadDir || undefined });
    if (ok && folder) rememberFolder(folder);
  };

  const dismiss = async () => {
    if (!item) return;
    close('right');
    await hide(item, item.releases.filter((r) => r.state === 'new').map((r) => r.id));
  };

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.show(`${what} copied`);
    } catch {
      toast.show("Couldn't copy");
    }
  };

  const retry = async () => {
    await api(`/items/${id}/refresh-details`, { method: 'POST' });
    qc.invalidateQueries({ queryKey: ['item', id] });
  };

  const covered = !!item?.nsfw && !reveal;
  const images = item?.images ?? [];
  // The catalogue's poster is already at the top of the page.
  const extraImages = item?.poster && item.poster_source ? [] : images.filter((i) => i.status !== 'failed');
  const failedImages = images.filter((i) => i.status === 'failed').length;

  return (
    <>
      <div className={`scrim detail-scrim${closing ? ' closing' : ''}`} onClick={() => close('right')} />
      <div
        className={`detail${settle ? ' settle' : ''}`}
        role="dialog"
        aria-label={item?.name ?? 'Details'}
        style={{ ...(item ? tint(item) : {}), transform: dx ? `translateX(${dx}px)` : undefined }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={(e) => onUp(e)}
        onPointerCancel={(e) => onUp(e, true)}
        onTransitionEnd={() => setSettle(false)}
      >
        <button className="circle-btn glass detail-back" onClick={() => close('right')} aria-label="Back">
          <Icon name="back" />
        </button>

        <div className="detail-scroll">
          {error && !item && <div className="empty detail-wait">{(error as Error).message}</div>}
          {!item && !error && <div className="empty detail-wait skeleton">Loading…</div>}
          {item && (
            <>
              <Hero item={item} covered={covered} />

              <div className="detail-body">
                {covered && item.poster && (
                  <button className="pill-btn" style={{ marginBottom: 14 }} onClick={() => setReveal(true)}>
                    Show artwork
                  </button>
                )}
                {item.genres.length > 0 && (
                  <div className="tags">
                    {item.genres.map((t) => (
                      <span className="tag" key={t}>
                        {t}
                      </span>
                    ))}
                  </div>
                )}

                <Section label={item.releases.length > 1 ? `Versions (${item.releases.length})` : 'Release'}>
                  <Versions item={item} selected={id} onSelect={setId} all={allVersions} onAll={() => setAllVersions(true)} />
                </Section>

                <Section label="About">
                  <div className="prose">
                    {item.details_status === 'pending' && item.description.length + item.summary.length === 0 && <p className="hint skeleton">Fetching details…</p>}
                    {item.details_status === 'failed' && (
                      <>
                        <p style={{ color: 'var(--error)', fontSize: 13 }}>{item.details_error ?? 'Could not fetch details.'}</p>
                        <button className="pill-btn" onClick={retry}>
                          Retry
                        </button>
                      </>
                    )}
                    {item.details_status === 'ok' && item.description.length + item.summary.length === 0 && <p className="hint">No description available.</p>}
                    {item.summary.map((p, i) => (
                      <p key={`s${i}`}>{p}</p>
                    ))}
                    {item.summary.length > 0 && <p className="hint">From {item.catalogue}.</p>}
                    {item.summary.length > 0 && item.description.length > 0 && <h3 className="prose-label">From the uploader</h3>}
                    {item.description.map((p, i) => (
                      <p key={i}>{p}</p>
                    ))}
                    {item.cast.length > 0 && (
                      <p className="cast">
                        <span>With</span> {item.cast.join(', ')}
                      </p>
                    )}
                    {item.details_status === 'ok' && (item.details_source || item.details_error) && (
                      <p className="hint">
                        {item.details_source ? `About this title, from ${item.details_source}. ` : ''}
                        {item.details_error ? "The uploader's own page couldn't be loaded." : ''}
                      </p>
                    )}
                    {item.details_url && (
                      <p>
                        <a href={item.details_url} target="_blank" rel="noopener noreferrer">
                          Open source page
                        </a>
                      </p>
                    )}
                  </div>
                </Section>

                {(extraImages.length > 0 || failedImages > 0) && (
                  <Section
                    label="Images"
                    right={
                      item.nsfw && reveal ? (
                        <button className="link-action small" onClick={() => setReveal(false)}>
                          Hide images
                        </button>
                      ) : failedImages ? (
                        `${failedImages} couldn't be loaded`
                      ) : undefined
                    }
                  >
                    <NsfwGate hidden={covered && extraImages.length > 0} onShow={() => setReveal(true)} label={extraImages.length === 1 ? 'Show image' : `Show ${extraImages.length} images`}>
                      {extraImages.map((im) => (
                        <ImageBlock key={im.id} image={im} />
                      ))}
                      {item.poster_source && images.some((i) => i.status === 'ok') && <p className="hint">Poster from {item.poster_source}, not from the uploader.</p>}
                    </NsfwGate>
                  </Section>
                )}

                <div className="folds">
                  {item.files.length > 0 && (
                    <details className="fold">
                      <summary>
                        Files <span>{item.files.length}</span>
                      </summary>
                      {item.files.slice(0, 100).map((f, i) => (
                        <div className="file-row" key={i}>
                          <span>{f.path}</span>
                          <span>{formatSize(f.size_bytes)}</span>
                        </div>
                      ))}
                      {item.files.length > 100 && (
                        <div className="file-row">
                          <span>… and {item.files.length - 100} more</span>
                        </div>
                      )}
                    </details>
                  )}
                  <details className="fold">
                    <summary>
                      Download folder <span>{downloadDir || 'Transmission default'}</span>
                    </summary>
                    <div className="fold-pad">
                      <input
                        className="input"
                        list="recent-folders"
                        aria-label="Download folder"
                        value={downloadDir}
                        placeholder="Transmission default"
                        onChange={(e) => setFolder(e.target.value)}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                      <datalist id="recent-folders">
                        {[...new Set([...recentFolders, settings?.download_dir ?? ''])].filter(Boolean).map((f) => (
                          <option key={f} value={f} />
                        ))}
                      </datalist>
                    </div>
                  </details>
                  <details className="fold">
                    <summary>Technical details</summary>
                    <div className="fold-pad tech">
                      <div className="mono">{item.title}</div>
                      <div className="hint">
                        {item.category} · {item.origin ?? item.source_name} · {item.leechers} leechers
                      </div>
                      {item.info_hash && (
                        <button className="mono" onClick={() => copy(item.info_hash!, 'Hash')} title="Copy hash">
                          {item.info_hash}
                        </button>
                      )}
                      {item.magnet && (
                        <button className="pill-btn" onClick={() => copy(item.magnet!, 'Magnet link')}>
                          Copy magnet
                        </button>
                      )}
                    </div>
                  </details>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="detail-bar">
          {sent ? (
            <div className={`btn-main${sentClass(true, progress)}`} role="status">
              <span className="sent-fill" style={{ width: `${(progress?.percent ?? 0) * 100}%` }} />
              <span className="sent-label">
                {progress ? progressText(progress) : 'Sent to Transmission'}
                {progress?.state === 'downloading' && formatEta(progress.eta) && <small>{formatEta(progress.eta)}</small>}
              </span>
            </div>
          ) : (
            <button className="btn-main" disabled={!item || switching} onClick={download}>
              <Icon name="download" size={19} />
              Download{item?.size_bytes ? <small>{formatSize(item.size_bytes)}</small> : null}
            </button>
          )}
          <button className="btn-sec glass" disabled={!item} onClick={dismiss}>
            Hide
          </button>
        </div>
      </div>
    </>
  );
}

/** Artwork, name and rating. While covered it shows no image and requests none. */
function Hero({ item, covered }: { item: ItemDetail; covered: boolean }) {
  const facts = [subtitle(item), item.origin ?? item.source_name, `${formatAge(item.published_at)}${formatAge(item.published_at) === 'now' ? '' : ' ago'}`].filter(Boolean);
  return (
    <header className={`hero${!covered && item.backdrop ? ' wide' : ''}`}>
      {!covered && (item.backdrop ?? item.poster) && (
        <LazyImage key={item.backdrop ?? item.poster} path={(item.backdrop ?? item.poster)!} className={`hero-bg${item.backdrop ? '' : ' blurred'}`} />
      )}
      <div className="hero-row">
        <div className="hero-poster">
          <Poster item={covered ? item : { ...item, nsfw: false }} />
        </div>
        <div className="hero-text">
          <h1 className="detail-title">{item.name}</h1>
          <div className="row-sub">
            {facts.map((f, i) => (i === 0 && subtitle(item) ? <strong key={i}>{f}</strong> : <span key={i}>{f}</span>))}
            {item.rating !== null && <span className="rating">★ {item.rating.toFixed(1)}</span>}
          </div>
        </div>
      </div>
    </header>
  );
}

function Versions({ item, selected, onSelect, all, onAll }: { item: ItemDetail; selected: number; onSelect: (id: number) => void; all: boolean; onAll: () => void }) {
  const list: ListItem[] = item.releases.length ? item.releases : [item];
  // Keep the chosen one in view even when it falls below the fold.
  const shown = all || list.length <= VERSIONS_SHOWN + 1 ? list : list.filter((r, i) => i < VERSIONS_SHOWN || r.id === selected);
  return (
    <div className="versions" role="radiogroup" aria-label="Version">
      {shown.map((r) => {
        const [res, ...rest] = /^\d+p$/.test(r.tags[0] ?? '') ? r.tags : ['', ...r.tags];
        return (
          <button key={r.id} role="radio" aria-checked={r.id === selected} className={`version${r.id === selected ? ' on' : ''}`} onClick={() => onSelect(r.id)}>
            <span className="version-res">{res === '2160p' ? '4K' : res || '–'}</span>
            <span className="version-main">
              <span className="version-tags">{rest.join(' · ') || r.category}</span>
              <span className="version-raw">{r.title}</span>
            </span>
            <span className="version-side">
              {r.state === 'sent' ? <SentTag /> : <Seeders n={r.seeders} />}
              <span>{formatSize(r.size_bytes)}</span>
            </span>
          </button>
        );
      })}
      {shown.length < list.length && (
        <button className="version-more" onClick={onAll}>
          Show all {list.length} versions
        </button>
      )}
    </div>
  );
}
