/**
 * Which items never get images: drawn adult work, because many of the characters are minors, and adult items
 * that suggest anyone under 18. When in doubt an item is blocked. The rule holds for looking up, downloading,
 * keeping and showing images, on every path; use IMAGES_BLOCKED from db.ts to test an item.
 */

// Enough on their own, whatever the item is filed under.
const ALWAYS = /\b(?:hentai|doujin\w*|ero ?manga|loli(?:s|con|ta|tas)?|shota(?:s|con)?|jail ?bait|pthc|pre ?teens?|child ?porn)\b/i;
const DRAWN = /\b(?:zip|rar|7z|cbz|cbr|pdf|epub)\b|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|\b(?:manga|manhwa|manhua|comics?|anime|ecchi|futa(?:nari)?|cartoons?|animat(?:ed|ions?)|3d ?cg|cgi?|sfm|blender|vtuber|visual novel|eroge|rule ?34|ai)\b/i;
// "Teen" often means 18 or 19 in this trade, but a title can't tell us. "Eighteen" and "nineteen" are fine.
const MINOR = /(?<!eigh|nine|can|velve)teen|\b(?:under ?age[d]?|minors?|child(?:ren)?|kids?|toddlers?|infants?|tweens?|school ?(?:girl|boy)s?|(?:high|middle|elementary|junior high) ?school\w*|(?:little|young|barely legal) ?(?:girl|boy)s?|barely legal|jk|js|jc|(?:[1-9]|1[0-7]) ?(?:yo|y o|yrs?|years?)(?: old)?)\b/i;
const DRAWN_SITES = /^https?:\/\/(?:[^/]*\.)?(?:tokyotosho\.info|nyaa\.si)\//i; // what they list as NSFW is nearly all drawn

/** Separators become spaces, and "SchoolGirls" becomes two words. */
const words = (s: string) => s.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const either = (rule: RegExp, s: string) => rule.test(words(s)) || rule.test(s);

/** 2: blocked. 1: blocked if the item is adult. 0: fine. */
export function imageRule(title: string, url: string | null, tags = ''): 0 | 1 | 2 {
  if (either(ALWAYS, title) || either(ALWAYS, tags)) return 2;
  return DRAWN_SITES.test(url ?? '') || [title, tags].some((s) => either(DRAWN, s) || either(MINOR, s)) ? 1 : 0;
}

/** For titles already known to be adult. */
export const isBlockedTitle = (title: string) => imageRule(title, null) > 0;

/** Whether a feed's own labels rule images out; null when it gave none. */
export function labelsBlock(labels: string | undefined, adult: boolean): 0 | 1 | null {
  if (!labels?.trim()) return null;
  const rule = imageRule(labels, null);
  return rule === 2 || (rule === 1 && adult) ? 1 : 0;
}

/** Whether an adult item's description or file names rule images out. Only clear words count: descriptions say a lot. */
export const textBlocks = (text: string) => either(ALWAYS, text) || either(MINOR, text) || /\bmanga\b/i.test(text);
