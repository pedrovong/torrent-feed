import { expect, it, vi } from 'vitest';

vi.stubEnv('DATA_DIR', '/tmp/tf-stashdb-test');
const { findOnStash, parseScene } = await import('./stashdb.js');

it.each([
  ['SomeSite 26 12 27 Jane Doe And Ann Lee XXX 480p MP4-XXX [XC]', 'SomeSite Jane Doe And Ann Lee', '2026-12-27', ['Jane Doe', 'Ann Lee']],
  ['[SomeSite] Jane Doe Goes To Town (26.12.26)[720p][x264][xFans].mp4', 'SomeSite Jane Doe Goes To Town', '2026-12-26', ['Jane Doe', 'Jane Doe Goes']],
  ["Jane Doe - A bet's a bet [MP4-1080p]", "Jane Doe - A bet's a bet", null, ['Jane Doe']],
  ['OnlyFans 2026 Jane Doe Goes To Town XXX 1080p MP4-P2P [XC]', 'OnlyFans 2026 Jane Doe Goes To Town', null, ['Jane Doe', 'Jane Doe Goes']],
  ['SomeSite - Jane Doe - Her Day In Town', 'SomeSite - Jane Doe - Her Day In Town', null, ['Jane Doe']],
  ['Some.Film.4.2026.1080p', 'Some Film 4 2026', null, ['Some Film 4', 'Some Film']],
])('reads %s', (title, term, date, people) => expect(parseScene(title)).toMatchObject({ term, date, people }));

const image = (url: string, width = 100) => ({ url, width, height: 100 });
const scene = (title: string, release_date: string, cast: string, file: string) => ({
  title, release_date, studio: { name: 'Some Site', parent: null }, images: [image('small.jpg', 50), image(file)], performers: [{ as: null, performer: { name: cast, aliases: [] } }],
});
const scenes = [scene('Other Day', '2026-01-01', 'Jane Doe', 'wrong.jpg'), scene('At The Lake', '2026-12-26', 'Jane Doe', 'lake.jpg')];
const performers = [
  { name: 'Ann Leeds', aliases: [], age: 30, images: [image('leeds.jpg')] },
  { name: 'Annie', aliases: ['Ann Lee'], age: 30, images: [image('ann.jpg')] },
  { name: 'May Fox', aliases: [], age: 17, images: [image('no.jpg')] },
];
const search = vi.fn(async (query: string) => (query.includes('searchScenes') ? { searchScenes: { scenes } } : { searchPerformers: { performers } }));

it('takes the scene with the same date and performer, or the same title', async () => {
  expect(await findOnStash('SomeSite 26 12 27 Jane Doe XXX 480p', search)).toEqual({ about: 'Some Site: At The Lake', image_urls: ['lake.jpg'] });
  expect(await findOnStash('Jane Doe - At the Lake [MP4-1080p]', search)).toMatchObject({ image_urls: ['lake.jpg'] });
});

it('falls back to performers of that exact name, and never a minor', async () => {
  expect(await findOnStash('SomeSite 26 05 05 Ann Lee XXX', search)).toEqual({ about: 'Annie', image_urls: ['ann.jpg'] });
  expect(await findOnStash('SomeSite 26 05 05 May Fox XXX', search)).toBeNull();
});

it('finds a name in the middle of a title, but only a main name', async () => {
  const none = async (query: string) => (query.includes('searchScenes') ? { searchScenes: { scenes: [] } } : { searchPerformers: { performers } });
  expect(await findOnStash('Lovely Ann Leeds (SOMESITE) 2026.540p', none)).toEqual({ about: 'Ann Leeds', image_urls: ['leeds.jpg'] });
  expect(await findOnStash('Lovely Tall Ann Lee At Home XXX', none)).toBeNull();
  // Similar scenes name her, so an alias is good enough.
  const similar = [{ ...scenes[0], performers: [{ as: null, performer: { name: 'Annie', aliases: ['Ann Lee'] } }] }];
  const known = [{ ...performers[1] }];
  const cast = async (query: string) => (query.includes('searchScenes') ? { searchScenes: { scenes: similar } } : { searchPerformers: { performers: known } });
  expect(await findOnStash('Lovely Tall Ann Lee At Home XXX', cast)).toMatchObject({ image_urls: ['ann.jpg'] });
});

it('never asks about comics or drawings', async () => {
  search.mockClear();
  expect(await findOnStash('[Circle (Jane Doe)] Some Title [English].zip', search)).toBeNull();
  expect(search).not.toHaveBeenCalled();
});
