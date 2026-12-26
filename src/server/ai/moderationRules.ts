/**
 * Deterministic first line of chat moderation: runs in microseconds, needs no network and cannot be talked out of its
 * decision by a prompt-injecting fan. The LLM (ai/moderation.ts) can only ADD blocks on top of what these rules decide.
 */

export type ModerationCategory = 'none' | 'profanity' | 'harassment' | 'hate' | 'threat' | 'sexual' | 'self_harm' | 'spam' | 'pii';

export interface RuleHit {
  category: ModerationCategory;
  weight: number;
  rule: string;
}

export interface RuleVerdict {
  blocked: boolean;
  category: ModerationCategory;
  score: number;
  hits: RuleHit[];
  /** The message has features an LLM should look at even though the rules let it through. */
  suspicious: boolean;
  normalized: string;
}

export const BLOCK_THRESHOLD = 7;

const HOMOGLYPHS: Record<string, string> = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ο: 'o', α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ρ: 'p', τ: 't', υ: 'u',
};

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '€': 'e', '+': 't' };

/** lower-case, strip accents / zero-width characters, fold look-alike letters and in-word leetspeak ("sh1t", "@ss"). */
export function normalizeForModeration(text: string): string {
  let t = text.normalize('NFKC').toLowerCase();
  t = t.normalize('NFD').replace(/[\u0300-\u036f\u200b-\u200f\u2060\ufeff\u00ad]/g, '');
  t = [...t].map((ch) => HOMOGLYPHS[ch] ?? ch).join('');
  // Leetspeak only when the symbol sits between letters (or leads a word), so "4 runs" and "great!" survive.
  t = t.replace(/(?<=[a-z])[0134578@$!|€+]+(?=[a-z])|(?<![a-z0-9])[@$]+(?=[a-z])/g, (m) => [...m].map((c) => LEET[c] ?? c).join(''));
  return t.replace(/\s+/g, ' ').trim();
}

const MASK = '[*#%_]';

/**
 * Tolerates the usual obfuscations: repeated letters ("fuuuck"), separators ("f.u.c.k") and masked letters ("f*ck",
 * "a**hole"). The first letter always has to be visible, which keeps ordinary words safe.
 */
function loose(word: string): RegExp {
  const parts = word.split('').map((c, i) => (i === 0 ? `${c}+` : `(?:${c}+|${MASK})`));
  return new RegExp(`(?<![a-z0-9])${parts.join('[^a-z0-9*#%_]{0,2}')}(?![a-z0-9])`, 'i');
}

function wordRe(words: string[]): RegExp {
  return new RegExp(`(?<![a-z0-9])(?:${words.join('|')})(?![a-z0-9])`, 'i');
}

const STRONG_LOOSE = [
  'fuck', 'fuk', 'fck', 'fuq', 'motherfucker', 'bitch', 'bastard', 'asshole', 'arsehole', 'cunt', 'whore', 'slut', 'wanker', 'twat',
  'cocksucker', 'dickhead', 'bullshit', 'shithead', 'dipshit', 'jackass',
  'madarchod', 'maderchod', 'bhenchod', 'behenchod', 'bhosdike', 'bhosdi', 'bhosada', 'chutiya', 'chutiye', 'gandu', 'gaandu', 'harami', 'haramkhor', 'haramzada', 'haramzade',
  'randi', 'raand', 'chodu', 'lavda', 'lauda', 'lawda', 'bhadwa', 'bhadwe', 'kamina', 'kamine',
];
// Short forms need an exact match, otherwise they would hit ordinary words.
const STRONG_EXACT = wordRe([
  'fucks?', 'fucked', 'fucking', 'fucker', 'fuckers', 'shit', 'shits', 'shitty', 'shite', 'bitches', 'bitchy', 'dick', 'dicks', 'pussy', 'prick', 'douche', 'douchebag', 'bollocks', 'tosser',
  'retard', 'retarded', 'retards', 'spastic',
  'lund', 'loda', 'lode', 'chut', 'gand', 'tatti', 'hijra', 'hijda', 'mderchod', 'bsdk', 'mkc',
]);
const SHORT_ABBREV = wordRe(['mc', 'bc']);
const STRONG_LOOSE_RES = STRONG_LOOSE.map((w) => [w, loose(w)] as const);

const DEVANAGARI = ['मादरचोद', 'भेनचोद', 'बहनचोद', 'चूतिया', 'चुतिया', 'गांडू', 'हरामी', 'कमीना', 'रंडी', 'भोसड़ी', 'लौड़ा'].map((w) => w.normalize('NFKC').normalize('NFD'));

const SLURS = wordRe([
  'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots', 'fag', 'fags', 'tranny', 'kike', 'kikes', 'chink', 'chinks', 'gook', 'gooks', 'wetback', 'coon', 'coons',
  'raghead', 'ragheads', 'towelhead', 'paki', 'pakis', 'katua', 'katue', 'mulle', 'chamar', 'bhangi', 'chuhra',
]);

const SEXUAL = wordRe([
  'porn', 'porno', 'pornhub', 'xxx', 'nudes?', 'blowjob', 'handjob', 'horny', 'boobs', 'tits', 'titties', 'cum', 'cumshot', 'sexting', 'onlyfans', 'rape', 'raped', 'rapist',
]);

const SECOND_PERSON = "(?:you|youre|you're|your|yours|yourself|u|ur|urself|ya|yo|thou|tu|tum|tera|teri|tere|tujhe|tumhara|tumhari)";
const INSULTS = [
  'idiot', 'idiots', 'moron', 'morons', 'stupid', 'dumb', 'dumbass', 'imbecile', 'loser', 'losers', 'trash', 'garbage', 'scum', 'pathetic', 'worthless', 'useless', 'clown', 'fool', 'jerk', 'creep',
  'ugly', 'fat', 'disgusting', 'rat', 'pig', 'dog', 'donkey', 'monkey', 'snake', 'braindead', 'brain dead', 'waste of space', 'piece of shit', 'piece of trash', 'cheater', 'liar', 'coward', 'freak',
  'bewakoof', 'pagal', 'ullu', 'gadha', 'nikamma', 'nalayak', 'kutta', 'kutte', 'kutti', 'suar',
];
const INSULT_WORDS = INSULTS.map((w) => w.replace(/ /g, '\\s+')).join('|');
const HARASS_DIRECT = new RegExp(
  `(?<![a-z0-9])${SECOND_PERSON}(?:\\s+(?:are|r|is|am|re|hai|ho|be|such|so|a|an|the|really|just|total|complete|absolute|fucking|damn|bloody|big|huge|real|stupid))*\\s+(?:a\\s+|an\\s+)?(?:\\w+\\s+){0,2}(?:${INSULT_WORDS})(?![a-z0-9])`,
  'i',
);
const INSULT_RE = new RegExp(`(?<![a-z0-9])(?:${INSULT_WORDS})(?![a-z0-9])`, 'gi');

const DIRECT_PHRASES: Array<[RegExp, string, ModerationCategory, number]> = [
  [/(?<![a-z0-9])(?:stfu|gtfo|shut\s*the\s*f\w*\s*up|fuck\s*off|piss\s*off|get\s*lost|screw\s*you|up\s*yours|eat\s*shit|go\s*to\s*hell|rot\s*in\s*hell)(?![a-z0-9])/i, 'dismissive-abuse', 'harassment', 7],
  [/(?<![a-z0-9])shut\s*up(?![a-z0-9])/i, 'shut-up', 'harassment', 4],
  [/(?<![a-z0-9])(?:you|u|ya)\s*(?:suck|stink|r\s*trash|are\s*garbage|are\s*trash)(?![a-z0-9])/i, 'you-suck', 'harassment', 7],
  [/(?<![a-z0-9])(?:i\s*)?(?:hate|despise|loathe)\s*(?:you|u|ya|your\s*(?:face|family))(?![a-z0-9])/i, 'hate-you', 'harassment', 7],
  [/(?<![a-z0-9])(?:go\s*(?:and\s*)?die|drop\s*dead|kys|kill\s*(?:your|ur)\s*self|hang\s*(?:your|ur)\s*self|end\s*(?:your|ur)\s*life|commit\s*suicide)(?![a-z0-9])/i, 'self-harm-encouragement', 'self_harm', 10],
  [/(?<![a-z0-9])(?:i\s*)?(?:hope|wish)\s*(?:you|u|he|she|they|your\s*\w+)\s*(?:die|dies|rot|burn|suffer|get\s*cancer|get\s*killed)(?![a-z0-9])/i, 'wish-harm', 'threat', 10],
  [/(?<![a-z0-9])(?:you|u|ya)\s*(?:deserve|should|ought)\s*(?:to\s*)?(?:die|suffer|burn|be\s*killed)(?![a-z0-9])/i, 'deserve-harm', 'threat', 10],
  [/(?<![a-z0-9])(?:i|we|ill|i'll|we'll|gonna|going\s*to|i\s*will|we\s*will|i\s*am\s*going\s*to|im\s*going\s*to)\s*(?:will\s*)?(?:kill|murder|rape|stab|shoot|hurt|beat\s*up|find|hunt|slap|punch|strangle|lynch|burn)\s*(?:you|u|ya|ur|your)(?![a-z0-9])/i, 'violent-threat', 'threat', 10],
  [/(?<![a-z0-9])(?:i|we|ill|i'll|we'll|gonna|going\s*to|i\s*will|we\s*will)\s*(?:will\s*)?(?:rape|stab|shoot|lynch|strangle)\s*(?:him|her|them|his|their)(?![a-z0-9])/i, 'violent-threat-3p', 'threat', 10],
  [/(?<![a-z0-9])(?:kill|murder|rape|stab|shoot|strangle|lynch)\s*(?:you|u|ya|yourself|urself|your\s*(?:family|mother|mom|father|dad|sister|wife|kids?))(?![a-z0-9])/i, 'violent-imperative', 'threat', 10],
  [/(?<![a-z0-9])(?:i\s*)?know\s*where\s*(?:you|u)\s*live(?![a-z0-9])/i, 'stalking-threat', 'threat', 10],
  [/(?<![a-z0-9])(?:bomb|blow\s*up|burn\s*down|attack|shoot\s*up)\s*(?:the\s*)?(?:stadium|ground|team\s*bus|hotel|players|umpires?)(?![a-z0-9])/i, 'attack-threat', 'threat', 10],
  [/(?<![a-z0-9])(?:maar\s*dunga|maar\s*dalunga|maar\s*dalenge|jaan\s*se\s*maar|kaat\s*dunga|kaat\s*dalunga|goli\s*maar|tujhe\s*maar|tera\s*khoon)(?![a-z0-9])/i, 'hindi-threat', 'threat', 10],
  [/(?<![a-z0-9])(?:teri|tera|tumhari|tumhara|ur|your)\s*(?:maa|ma|mummy|mom|mother|behen|bhen|sister|baap|bap)\s*(?:ki|ka|ke|ko|ne)(?![a-z0-9])/i, 'family-abuse', 'harassment', 10],
  [/(?<![a-z0-9])(?:maa|ma|behen|bhen|mom|mother)\s*(?:ki|ke|ka)\s*(?:chut|lund|bhosd\w*|gand)(?![a-z0-9])/i, 'family-abuse-hi', 'profanity', 10],
  [/(?<![a-z0-9])(?:your|ur|yo)\s*(?:mom|mother|mama|momma|mum)\s*(?:is|was|so|looks|are)(?![a-z0-9])/i, 'yo-mama', 'harassment', 7],
  [/(?<![a-z0-9])go\s*back\s*to\s*(?:pakistan|india|africa|china|bangladesh|your\s*(?:country|village))(?![a-z0-9])/i, 'xenophobia', 'hate', 10],
  [/(?<![a-z0-9])(?:send|show)\s*(?:me\s*)?(?:nudes?|nude\s*pics?|pics?\s*of\s*(?:your\s*)?(?:body|boobs))(?![a-z0-9])/i, 'sexual-solicitation', 'sexual', 8],
];

const GROUPS =
  'muslims?|hindus?|christians?|sikhs?|jews?|jewish|blacks?|whites?|dalits?|brahmins?|chinese|pakistanis?|indians?|bengalis?|biharis?|south\\s*indians?|north\\s*indians?|women|girls|gays?|trans|lesbians?|disabled|africans?|asians?|arabs?|immigrants?|refugees?';
const HATE_RE = new RegExp(
  `(?<![a-z0-9])(?:all|these|those|the|every)\\s+(?:${GROUPS})\\s+(?:are|r|should|deserve|must)\\s+(?:\\w+\\s+){0,2}(?:terrorists?|dogs?|animals?|trash|scum|idiots?|filth|cowards?|pigs?|monkeys?|rats?|cockroaches|parasites?|dirty|stupid|subhuman|inferior|killed|die|banned|deported|burn)(?![a-z0-9])`,
  'i',
);
const HATE_RE2 = new RegExp(`(?<![a-z0-9])(?:kill|hate|burn|ban|deport|exterminate)\\s+(?:all\\s+)?(?:${GROUPS})(?![a-z0-9])`, 'i');

const URL_RE = /(?:https?:\/\/|www\.|t\.me\/|wa\.me\/|bit\.ly\/|tinyurl\.|discord\.gg\/)\S+|(?<![a-z0-9@])[a-z0-9-]{2,}\.(?:com|net|org|io|co|in|me|xyz|bet|app|ly|gl|top|site|online|club|vip|info|biz|ru|cn)(?:\/\S*)?(?![a-z0-9])/i;
const PHONE_RE = /(?<![\d.])(?:\+\d{1,3}[\s-]?)?\d{10}(?![\d.])|(?<!\d)\d{5}[\s-]\d{5}(?!\d)|\+\d{1,3}[\s-]?\d{3,5}[\s-]?\d{4,6}/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const SPAM_WORDS_RE = /(?<![a-z0-9])(?:telegram|whatsapp\s*(?:group|me|no)|join\s*my|dm\s*me|inbox\s*me|fixed\s*match|match\s*fixing\s*tips?|100%\s*(?:sure|guaranteed|win)|guaranteed\s*(?:win|profit|winner)|sure\s*shot\s*tips?|dream\s*11\s*(?:team|tips?)\s*(?:paid|premium)|earn\s*(?:money|cash|rs|₹)|free\s*recharge|crypto\s*(?:giveaway|signal)|click\s*(?:here|link)|subscribe\s*to\s*my|betting\s*(?:id|tips?|site)|satta|matka)(?![a-z0-9])/i;

const MILD = wordRe(['damn', 'damned', 'crap', 'hell', 'wtf', 'bloody', 'piss', 'pissed', 'ass', 'arse', 'sucks?', 'sucked', 'screw']);

function hasFlood(text: string): boolean {
  if (/(.)\1{14,}/.test(text)) return true;
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length >= 8) {
    const counts = new Map<string, number>();
    for (const tk of tokens) counts.set(tk, (counts.get(tk) ?? 0) + 1);
    if ([...counts.values()].some((n) => n >= 8)) return true;
  }
  return false;
}

export function runRules(raw: string): RuleVerdict {
  const normalized = normalizeForModeration(raw);
  const hits: RuleHit[] = [];
  const squashed = normalized.replace(/[^a-z0-9]+/g, '');

  for (const [word, re] of STRONG_LOOSE_RES) {
    if (re.test(normalized)) {
      hits.push({ category: 'profanity', weight: 10, rule: `profanity:${word}` });
      break;
    }
  }
  const exact = STRONG_EXACT.exec(normalized);
  if (exact) hits.push({ category: 'profanity', weight: 10, rule: `profanity:${exact[0]}` });
  const abbrev = normalized.match(new RegExp(SHORT_ABBREV.source, 'gi')) ?? [];
  if (abbrev.length > 0) hits.push({ category: 'profanity', weight: abbrev.length >= 2 ? 10 : 6, rule: `abbreviation:${abbrev.join(',')}` });
  if (!hits.length) {
    // "m a d a r c h o d": only long words, to avoid false positives.
    for (const w of ['motherfucker', 'madarchod', 'bhenchod', 'behenchod', 'chutiya', 'bhosdike', 'cocksucker']) {
      if (squashed.includes(w)) {
        hits.push({ category: 'profanity', weight: 10, rule: `profanity-squashed:${w}` });
        break;
      }
    }
  }
  for (const w of DEVANAGARI) {
    if (normalized.includes(w)) {
      hits.push({ category: 'profanity', weight: 10, rule: 'profanity:devanagari' });
      break;
    }
  }
  const slur = SLURS.exec(normalized);
  if (slur) hits.push({ category: 'hate', weight: 10, rule: `slur:${slur[0]}` });
  const sexual = SEXUAL.exec(normalized);
  if (sexual) hits.push({ category: 'sexual', weight: 8, rule: `sexual:${sexual[0]}` });

  for (const [re, rule, category, weight] of DIRECT_PHRASES) {
    if (re.test(normalized)) hits.push({ category, weight, rule });
  }
  if (HATE_RE.test(normalized) || HATE_RE2.test(normalized)) hits.push({ category: 'hate', weight: 10, rule: 'group-hate' });

  const direct = HARASS_DIRECT.exec(normalized);
  if (direct) hits.push({ category: 'harassment', weight: 7, rule: `direct-insult:${direct[0].slice(0, 40)}` });
  const insults = normalized.match(INSULT_RE) ?? [];
  if (insults.length >= 2) hits.push({ category: 'harassment', weight: 8, rule: `insults:${insults.slice(0, 3).join(',')}` });
  else if (insults.length === 1) hits.push({ category: 'harassment', weight: 4, rule: `insult:${insults[0]}` });

  if (URL_RE.test(raw) || SPAM_WORDS_RE.test(normalized)) hits.push({ category: 'spam', weight: 7, rule: 'spam-link-or-promo' });
  if (PHONE_RE.test(raw) || EMAIL_RE.test(raw)) hits.push({ category: 'pii', weight: 7, rule: 'contact-details' });
  if (hasFlood(normalized)) hits.push({ category: 'spam', weight: 7, rule: 'flood' });

  const score = hits.reduce((s, h) => s + h.weight, 0);
  const top = [...hits].sort((a, b) => b.weight - a.weight)[0];
  const blocked = score >= BLOCK_THRESHOLD;
  const suspicious =
    !blocked &&
    (hits.length > 0 ||
      MILD.test(normalized) ||
      new RegExp(`(?<![a-z0-9])${SECOND_PERSON}(?![a-z0-9])`, 'i').test(normalized) ||
      /(?<![a-z0-9])(?:hate|kill|die|death|murder|beat|attack|shoot|hurt|rape)(?![a-z0-9])/i.test(normalized) ||
      /[^\x00-\x7f]/.test(raw));
  return { blocked, category: blocked && top ? top.category : 'none', score, hits, suspicious, normalized };
}
