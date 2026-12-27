import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { api, ApiError, CATEGORIES, itemsQuery, type Category, type ItemsPage, type ListItem, type PollResponse, type Status } from '../api';
import { ItemList } from '../components/ItemList';
import { Menu, MenuButton } from '../components/Menu';
import { Icon } from '../components/Icon';
import { PullToRefresh } from '../components/PullToRefresh';
import { Shelf } from '../components/Shelf';
import { SkeletonRows } from '../components/SwipeRow';
import { useToast } from '../components/Toast';
import { scrollToTop, tint } from '../lib';
import { updateConfig, useConfig, type FeedSort, type SortOrder } from '../store';

const SORT_OPTIONS: Array<{ value: FeedSort; label: string; natural: SortOrder }> = [
  { value: 'score', label: 'For you', natural: 'desc' },
  { value: 'date', label: 'Date', natural: 'desc' },
  { value: 'seeders', label: 'Seeders', natural: 'desc' },
  { value: 'leechers', label: 'Leechers', natural: 'desc' },
  { value: 'title', label: 'Title', natural: 'asc' },
];

/** Two soft lights behind the page, in the colours of the most popular artwork, so the glass has something to pick up. */
function glow(items: ListItem[] = []): CSSProperties {
  const tints = [...new Set(items.filter((i) => i.color).map((i) => tint(i)['--tint']))];
  return (tints.length ? { '--glow-a': tints[0], '--glow-b': tints[1] ?? tints[0] } : {}) as CSSProperties;
}

export function Feed() {
  const { feedSort: sort, feedOrder: order, feedCategory, showShelf } = useConfig();
  const category = feedCategory || 'All'; // 'All' leaves NSFW out; it only shows when picked.
  const [menuOpen, setMenuOpen] = useState(false);
  const [polling, setPolling] = useState(false);
  const [baseline, setBaseline] = useState<number | null>(null);
  const qc = useQueryClient();
  const toast = useToast();

  const feed = useInfiniteQuery({
    queryKey: ['items', 'feed', sort, order, category],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api<ItemsPage>(
        itemsQuery({ // Picks are for deciding on, so what's already sent is left out.
          state: sort === 'score' ? 'new' : 'new,sent', sort, order, category, since_days: 7, limit: 50, cursor: pageParam }),
        { signal },
      ),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
    staleTime: 15_000,
    // Artwork for new titles is looked up in the background; pick it up as it arrives.
    refetchInterval: (q) => (q.state.data && q.state.data.pages.length <= 2 && q.state.data.pages.some((p) => p.items.some((i) => i.art_pending)) ? 15_000 : false),
  });

  // Under the 'items' key so that sending or hiding something updates the shelf too.
  const popular = useInfiniteQuery({
    queryKey: ['items', 'popular', category],
    enabled: showShelf && sort === 'date',
    initialPageParam: undefined,
    queryFn: ({ signal }) => api<ItemsPage>(itemsQuery({ state: 'new', sort: 'seeders', category, since_days: 3, limit: 100 }), { signal }),
    getNextPageParam: () => undefined,
    staleTime: 60_000,
  });

  const picks = useInfiniteQuery({
    queryKey: ['items', 'picks', category],
    enabled: showShelf && sort === 'date',
    initialPageParam: undefined,
    queryFn: ({ signal }) => api<ItemsPage>(itemsQuery({ state: 'new', sort: 'score', category, since_days: 7, limit: 60 }), { signal }),
    getNextPageParam: () => undefined,
    staleTime: 60_000,
  });
  // The shelf needs three different titles with artwork; until there are that many, popular ones stand in.
  const forYou = (picks.data?.pages[0].items ?? []).filter((i) => i.score_reason && i.poster && !i.nsfw);
  const hasPicks = new Set(forYou.map((i) => i.name)).size >= 3;

  const status = useQuery({
    queryKey: ['status', baseline, category],
    queryFn: () => api<Status>(`/status${baseline ? `?since=${baseline}&category=${category}` : ''}`),
    refetchInterval: 30_000,
  });

  useEffect(() => {
    if (baseline === null && status.data) setBaseline(status.data.newest_created_at ?? 0);
  }, [baseline, status.data]);

  const refresh = useCallback(async () => {
    await feed.refetch();
    const s = await qc.fetchQuery({ queryKey: ['status', null], queryFn: () => api<Status>('/status'), staleTime: 0 });
    setBaseline(s.newest_created_at ?? 0);
  }, [feed, qc]);

  // Poll every source now, reload the list, and tell the user what happened.
  const pollNow = async () => {
    if (polling) return;
    setPolling(true);
    try {
      const r = await api<PollResponse>('/ingest/poll', { method: 'POST' });
      await refresh();
      const failed = r.results.filter((x) => !x.ok);
      if (r.results.length === 0) toast.show('No enabled feeds to refresh');
      else if (failed.length === r.results.length) toast.show(`Refresh failed: ${failed[0].error ?? 'unknown error'}`);
      else {
        const msg = r.added > 0 ? `${r.added} new item${r.added === 1 ? '' : 's'} added` : 'No new items';
        toast.show(failed.length ? `${msg} (${failed.length} feed${failed.length === 1 ? '' : 's'} failed)` : msg);
      }
    } catch (e) {
      toast.show((e as Error).message);
    } finally {
      setPolling(false);
    }
  };

  const items = feed.data?.pages.flatMap((p) => p.items) ?? [];
  const newCount = status.data?.new_since ?? 0;
  const err = feed.error as ApiError | null;

  return (
    <div className="screen wide ambient" style={glow(popular.data?.pages[0].items)}>
      <PullToRefresh busy={polling} onRefresh={() => void pollNow()} />
      <div className="head feed-head">
        <div>
          <div className="eyebrow">{new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}</div>
          <h1 className="title feed">Today</h1>
        </div>
        <MenuButton onClick={() => setMenuOpen(true)} />
      </div>
      <Menu open={menuOpen} onClose={() => setMenuOpen(false)} onRefresh={() => void pollNow()} refreshing={polling} />

      <div className="sort-bar">
        <label className="sort-pick glass">
          <span>Show</span>
          <select value={feedCategory} onChange={(e) => updateConfig({ feedCategory: e.target.value as Category | '' })} aria-label="Filter by category">
            <option value="">All</option>
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label className="sort-pick glass">
          <span>Sort</span>
          <select value={sort} onChange={(e) => {
              const next = SORT_OPTIONS.find((o) => o.value === e.target.value)!;
              updateConfig({ feedSort: next.value, feedOrder: next.natural });
            }} aria-label="Sort feed">
            {SORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <button
          className="sort-dir glass"
          onClick={() => updateConfig({ feedOrder: order === 'asc' ? 'desc' : 'asc' })}
          aria-label={order === 'asc' ? 'Ascending, tap for descending' : 'Descending, tap for ascending'}
        >
          <Icon name={order === 'asc' ? 'up' : 'down'} size={16} />
        </button>
      </div>

      {newCount > 0 && (
        <div className="new-pill">
          <button
            className="glass"
            onClick={() => {
              scrollToTop();
              void refresh();
            }}
          >
            {newCount} new
          </button>
        </div>
      )}

      {err && !feed.isFetching && (
        <div className="banner" role="alert">
          <div>
            <strong>Can't reach server</strong>
            <span className="sub">{err.message}</span>
          </div>
          <button className="pill-btn" onClick={() => feed.refetch()}>
            Retry
          </button>
        </div>
      )}

      {showShelf && sort === 'date' && <Shelf title={hasPicks ? 'For you' : 'Popular right now'} items={hasPicks ? forYou : popular.data?.pages[0].items ?? []} screen="feed" />}

      <div className="pad">
        {feed.isPending && !err ? (
          <SkeletonRows />
        ) : items.length === 0 && !err && feedCategory ? (
          <div className="empty">
            <div>{feedCategory === 'Other' ? 'Nothing under Other' : `No ${feedCategory} items`} from the last 7 days.</div>
            <button className="pill-btn" style={{ marginTop: 14 }} onClick={() => updateConfig({ feedCategory: '' })}>
              Show all categories
            </button>
          </div>
        ) : items.length === 0 && !err ? (
          <div className="empty">
            <div>Nothing here.</div>
            <div style={{ fontSize: 13, marginTop: 6 }}>New items appear as your sources are polled.</div>
            <button className="pill-btn" style={{ marginTop: 14 }} onClick={pollNow}>
              Poll now
            </button>
          </div>
        ) : (
          <ItemList items={items} screen="feed" byDay={sort === 'date' && order === 'desc'} hasNextPage={!!feed.hasNextPage} isFetchingNextPage={feed.isFetchingNextPage} fetchNextPage={() => feed.fetchNextPage()} />
        )}
      </div>
    </div>
  );
}
