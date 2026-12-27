import * as cheerio from 'cheerio';
import { safeFetch } from './safeFetch.js';

/**
 * Photos of the performers named in an adult video's title, from Babepedia (no key). Only asked when
 * someone opens the item, and only the names are sent.
 */

const BASE = 'https://www.babepedia.com';
const MAX_LOOKUPS = 6; // pages per item
const MAX_PEOPLE = 3;
const GAP_MS = 500;

const DATE = /(?:^|\s)(?:20)?\d{2}[ .-]\d{2}[ .-]\d{2}(?=\s|$)/;
const JOINED = /\s*(?:,|&|\+|\band\b|\bwith\b|\bfeat\b|\bft\b)\s*/i;

/**
 * Names that may be in the title, likeliest first. Scene releases read "Site 26 12 27 First Last Scene title XXX",
 * others "[Site] First Last Scene title (26.12.27)" or "First Last - Scene title".
 * Comics and drawings name their artist instead, so those give nothing.
 */
export function performerNames(raw: string): string[] {
  if (/\.(?:zip|rar|cbz|cbr|pdf|epub)\b|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|\b(?:hentai|doujin|manga|comics?\b|anime\b|ai\b)/i.test(raw)) return [];
  const title = raw.replace(/&amp;/gi, '&').replace(/[._]+/g, ' ').replace(/\s(?:XXX|\d{3,4}p|MP4)\b.*$/i, ' ');
  const bracket = /^\s*\[[^\]]+\]\s*(.+)$/.exec(title);
  const date = DATE.exec(title);
  let text: string;
  if (bracket) text = bracket[1];
  else if (date?.index) text = title.slice(date.index + date[0].length);
  else if (/\s-\s/.test(title)) text = title.split(/\s-\s/)[0];
  else return [];
  text = text.replace(/[([].*$/, '').replace(DATE, ' ');

  const out: string[] = [];
  for (const part of text.split(JOINED)) {
    const words = part.trim().split(/\s+/);
    if (words.length < 2 || !words.slice(0, 2).every((w) => /^\p{Lu}[\p{L}'’-]*$/u.test(w))) break; // the scene's title has begun
    const two = words.slice(0, 2).join(' ');
    const three = words.length > 2 && /^\p{L}[\p{L}'’-]*$/u.test(words[2]) ? [words.slice(0, 3).join(' ')] : [];
    // With nothing after it, the third word is probably part of the name.
    out.push(...(words.length === 3 ? [...three, two] : [two, ...three]));
    if (words.length > 3) break;
  }
  return out.slice(0, MAX_LOOKUPS);
}

export interface Performer {
  name: string;
  image_url: string;
}

/** Null unless the page is about an adult performer of 18 or over, so a namesake's photo is never used. */
export function parsePerformer(html: string): Performer | null {
  const $ = cheerio.load(html);
  const fact = (label: string) =>
    $('.info-item')
      .filter((_, e) => $(e).find('.label').text().trim() === label)
      .find('.value')
      .text();
  if (!/porn|adult|hotwife|cam ?girl/i.test(fact('Professions:')) || !(parseInt(fact('Age:'), 10) >= 18)) return null;
  const href = $('#profimg a.img').attr('href');
  const name = $('h1').first().text().trim();
  if (!href || !name) return null;
  const url = new URL(href, BASE);
  return url.pathname.startsWith('/pics/') ? { name, image_url: url.toString() } : null;
}

export async function findPerformers(title: string): Promise<Performer[]> {
  const found: Performer[] = [];
  let last = '';
  for (const name of performerNames(title)) {
    if (last && (name.startsWith(`${last} `) || last.startsWith(`${name} `))) continue; // the same person, longer or shorter
    if (found.length >= MAX_PEOPLE) break;
    const res = await safeFetch(`${BASE}/babe/${encodeURIComponent(name.replace(/ /g, '_'))}`, {
      headers: { accept: 'text/html', 'user-agent': 'TorrentFeed/0.1' },
      maxBytes: 2 * 1024 * 1024,
    });
    if (res.status !== 404 && res.status >= 400) throw new Error(`Babepedia returned HTTP ${res.status}`);
    const person = res.status === 404 ? null : parsePerformer(res.body.toString('utf8'));
    if (person) {
      if (!found.some((p) => p.name === person.name)) found.push(person);
      last = name;
    }
    await new Promise((r) => setTimeout(r, GAP_MS));
  }
  return found;
}
