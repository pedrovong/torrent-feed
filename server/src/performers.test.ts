import { expect, it, vi } from 'vitest';

vi.stubEnv('DATA_DIR', '/tmp/tf-performers-test');
const { matchPerformers, readPerformers } = await import('./performers.js');

const person = (names: string, file: string) => ({ names: { value: names }, img: { value: `http://commons.wikimedia.org/wiki/Special:FilePath/${file}` } });
const people = readPerformers({ results: { bindings: [person('Jane Doe|Janey|Jane D. Doe', 'Jane%20Doe.jpg'), person('Ann Lee', 'b.jpg'), person('Ann Lee Fox', 'c.jpg')] } });

it.each([
  ['SomeSite 26 12 27 Jane Doe And Ann Lee XXX 1080p MP', ['Jane Doe', 'Ann Lee']],
  ['Some.Words.First.Ann.Lee.Fox.In.Town - MP4 HD', ['Ann Lee Fox']],
  ['[SomeSite] Jane Doe &amp; Jane D. Doe (26.12.26)[720p].mp4', ['Jane Doe']],
  ['Janey At Home XXX', []],
  ['Janet Doe XXX', []],
  ['[Circle (Ann Lee)] Some Title [English].zip', []],
  ['[Ann Lee AI] Some Character', []],
])('finds performers in %s', (title, names) => expect(matchPerformers(title, people).map((p) => p.name)).toEqual(names));

it('asks for a reasonably sized photo over https', () => {
  expect(people.get('jane doe')?.image_url).toBe('https://commons.wikimedia.org/wiki/Special:FilePath/Jane%20Doe.jpg?width=960');
});
