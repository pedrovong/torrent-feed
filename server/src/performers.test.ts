import { describe, expect, it } from 'vitest';
import { parsePerformer, performerNames } from './performers.js';

describe('names in a title', () => {
  it.each([
    ['SomeSite 26 12 27 Jane Doe XXX 480p MP4-XXX [XC]', ['Jane Doe']],
    ['SomeSite 26 12 27 Jane Doe And Ann Lee XXX 1080p MP', ['Jane Doe', 'Ann Lee']],
    ['[SomeSite] Jane Doe Goes To Town (26.12.26)[720p][x264].mp4', ['Jane Doe', 'Jane Doe Goes']],
    ['[SomeSite] Jane Doe, Ann Lee &amp; May Fox Playhouse (26.12.26)[720p].mp4', ['Jane Doe', 'Ann Lee', 'May Fox Playhouse', 'May Fox']],
    ["Jane Doe - A bet's a bet [MP4-1080p]", ['Jane Doe']],
    ['Some Compilation 4 (2026)', []],
    ['[Circle (Artist Name)] Some Title [English].zip', []],
    ['[Artist AI Works] Some Character (Some Show)', []],
    ['[作者] Some Title', []],
  ])('%s', (title, names) => expect(performerNames(title)).toEqual(names));
});

describe('performer pages', () => {
  const page = (age: string, professions: string, href = '/pics/Jane%20Doe.jpg') => `<h1>Jane Doe</h1><div id="profimg"><a class="img" href="${href}"></a></div>
    <div class="info-item"><span class="label">Age:</span> <span class="value">${age}</span></div>
    <div class="info-item"><span class="label">Professions:</span> <span class="value">${professions}</span></div>`;

  it('takes the profile photo of an adult performer', () => {
    expect(parsePerformer(page('30 years old', 'Porn Star'))).toEqual({ name: 'Jane Doe', image_url: 'https://www.babepedia.com/pics/Jane%20Doe.jpg' });
  });

  it('takes nothing when that is not certain', () => {
    expect(parsePerformer(page('30 years old', 'Actress, Singer'))).toBeNull();
    expect(parsePerformer(page('17 years old', 'Porn Star'))).toBeNull();
    expect(parsePerformer(page('', 'Porn Star'))).toBeNull();
    expect(parsePerformer(page('30 years old', 'Porn Star', 'https://elsewhere.test/a.jpg'))).toBeNull();
    expect(parsePerformer('<h1>Search results</h1>')).toBeNull();
  });
});
