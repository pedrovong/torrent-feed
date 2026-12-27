import { afterEach, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import net from 'node:net';

process.env.ALLOW_PRIVATE_HOSTS = '1';
const { safeFetch } = await import('./safeFetch.js');

afterEach(() => vi.restoreAllMocks());

it('gives far-away servers more than 250 ms to connect', () => {
  expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(3000);
});

it('says why none of the addresses of a site could be reached', async () => {
  const both = [{ address: '127.0.0.1', family: 4 }, { address: '127.0.0.2', family: 4 }];
  vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (e: null, a: dns.LookupAddress[]) => void) => cb(null, both)) as never);
  await expect(safeFetch('http://both.test:47999/')).rejects.toThrow('connect ECONNREFUSED 127.0.0.1:47999; connect ECONNREFUSED 127.0.0.2:47999');
});
