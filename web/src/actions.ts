import { useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { api, ApiError, type ItemDetail, type ItemsPage, type ItemState } from './api';
import { useToast } from './components/Toast';

type Patch = { state: ItemState } | 'remove';

function patchItem(qc: QueryClient, id: number, p: Patch, alsoRemove: number[] = []) {
  const gone = new Set([id, ...alsoRemove]);
  qc.setQueriesData<InfiniteData<ItemsPage>>({ queryKey: ['items'] }, (old) => {
    if (!old) return old;
    return {
      ...old,
      pages: old.pages.map((pg) => ({
        ...pg,
        items: p === 'remove' ? pg.items.filter((i) => !gone.has(i.id)) : pg.items.map((i) => (i.id === id ? { ...i, ...p } : i)),
      })),
    };
  });
  qc.setQueryData<ItemDetail>(['item', id], (d) => (d ? { ...d, state: p === 'remove' ? 'hidden' : p.state } : d));
}

export interface ActionTarget {
  id: number;
  state: ItemState;
}

/** Optimistic send/hide with Undo. Server is the source of truth; failures roll back. */
export function useItemActions() {
  const qc = useQueryClient();
  const toast = useToast();

  const refresh = () => qc.invalidateQueries({ queryKey: ['items'] });

  const send = useCallback(
    async (item: ActionTarget, opts: { download_dir?: string } = {}): Promise<boolean> => {
      const prev = item.state;
      let duplicate = false;
      patchItem(qc, item.id, { state: 'sent' });
      try {
        ({ duplicate } = await api<{ duplicate: boolean }>(`/items/${item.id}/download`, { method: 'POST', body: opts }));
      } catch (e) {
        patchItem(qc, item.id, { state: prev });
        const err = e as ApiError;
        toast.show(err.code === 'client_not_configured' ? 'Set up Transmission in Settings first' : `Send failed: ${err.message}`);
        return false;
      }
      toast.show(duplicate ? 'Already in Transmission' : 'Sent to Transmission', {
        label: 'Undo',
        run: async () => {
          patchItem(qc, item.id, { state: 'new' });
          try {
            await api(`/items/${item.id}/restore?remove_from_client=1`, { method: 'POST' });
          } catch (e) {
            patchItem(qc, item.id, { state: 'sent' });
            toast.show(`Couldn't undo: ${(e as Error).message}`);
          }
          refresh();
        },
      });
      return true;
    },
    [qc, toast],
  );

  /** `versions` are the other releases shown on the same card; the server hides those with it. */
  const hide = useCallback(
    async (item: ActionTarget, versions: number[] = []): Promise<boolean> => {
      patchItem(qc, item.id, 'remove', versions);
      let ids: number[];
      try {
        ({ ids } = await api<{ ids: number[] }>(`/items/${item.id}/hide`, { method: 'POST', body: { group: true } }));
      } catch (e) {
        refresh();
        toast.show(`Hide failed: ${(e as Error).message}`);
        return false;
      }
      toast.show(ids.length > 1 ? `Hidden, all ${ids.length} versions` : 'Hidden', {
        label: 'Undo',
        run: async () => {
          const results = await Promise.allSettled(ids.map((id) => api(`/items/${id}/restore`, { method: 'POST' })));
          if (results.some((r) => r.status === 'rejected')) toast.show("Couldn't undo");
          refresh();
        },
      });
      return true;
    },
    [qc, toast],
  );

  return { send, hide };
}
