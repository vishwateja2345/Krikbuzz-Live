import type { BallLike } from './templates';

/**
 * Role checks: a name that is allowed in the line must also be attached to the right job. The player who bats, bowls,
 * is out, takes the catch or the stumping comes from the stored delivery; the text around each name is matched with
 * small anchored patterns on a bounded window, so the cost is linear in the line.
 */

type Names = (b: BallLike) => readonly string[];

const PREFIX_WINDOW = 32;
const SUFFIX_WINDOW = 56;

const out: Names = (b) => (b.dismissal ? [b.dismissal.playerOut] : []);
const bowler: Names = (b) => [b.bowler];
const striker: Names = (b) => [b.batter];
const nonStriker: Names = (b) => [b.nonStriker];
const batters: Names = (b) => [b.batter, ...(b.dismissal ? [b.dismissal.playerOut] : [])];
const fielder: Names = (b) => (b.dismissal?.fielder ? [b.dismissal.fielder] : []);

const catcher: Names = (b) => {
  const d = b.dismissal;
  if (!d) return [];
  if (d.kind === 'caught') return fielder(b);
  return d.kind === 'caught_bowled' ? [b.bowler] : [];
};

const stumper: Names = (b) => {
  switch (b.dismissal?.kind) {
    case 'bowled': return [b.bowler];
    case 'hitwicket': return out(b);
    case 'stumped':
    case 'runout': return fielder(b);
    default: return [];
  }
};

const credited: Names = (b) => {
  switch (b.dismissal?.kind) {
    case 'runout': return fielder(b);
    case 'stumped': return [b.bowler, ...fielder(b)];
    default: return b.dismissal ? [b.bowler] : [];
  }
};

const dismisser: Names = (b) => (b.dismissal?.kind === 'runout' ? fielder(b) : b.dismissal ? [b.bowler, ...fielder(b)] : []);

interface Rule {
  re: RegExp;
  who: Names;
  /** Rules about a dismissal only fire on a wicket; the event checks already reject dismissal words elsewhere. */
  wicketOnly: boolean;
  /** Skip the rule when the text after the name matches this ("off Mukherjee's bat" names the batter, not the bowler). */
  unless?: RegExp;
}

const AUX = String.raw`(?:is|was|has been|gets|got|being|looks|goes)`;
const NOT_OUT_OF = String.raw`(?!\s+(?:of|to|there|here|wide|on|in|side)\b)`;
const BATTING = 'hits|smashes|punishes|drives|pulls|sweeps|cuts|flicks|plays|defends|blocks|launches|steers|clips|glances|lofts|slams|nudges|works|pushes|dabs|digs|edges|mistimes|reaches|scores|adds|swings|slogs|heaves|blasts|crunches|whacks|dispatches|guides|taps|tucks|chips|paddles|ramps|scoops|goes big';
const BOWLING = 'bowls|sends down|delivers|strays|sprays|keeps it|serves up|dishes up|fires|pitches|oversteps|bangs|angles|slips in|tosses|floats|darts|lands|bowled (?:a|an|the|it|one|his|her|that|another|short|full|wide|well|tight)';

const BEFORE: Rule[] = [
  { re: /\b(?:caught(?: and bowled)?|c ?& ?b) by $/, who: catcher, wicketOnly: true },
  { re: /\bcatch (?:by|from|of|taken by) $/, who: catcher, wicketOnly: true },
  { re: /\b(?:run ?out|stumped) by $/, who: fielder, wicketOnly: true },
  { re: /\b(?:dismissed|removed) by $/, who: dismisser, wicketOnly: true },
  { re: /\b(?:bowled by|lbw (?:to|b|bowled by)|beaten by|trapped by|castled by) $/, who: bowler, wicketOnly: true },
  { re: /\b(?:dismisses|removes|traps|castles|cleans up|dismissal of|wicket of|scalp of|dismissing|removing) $/, who: out, wicketOnly: true },
  { re: /\boff $/, who: bowler, wicketOnly: false, unless: /^\s+(?:bat|blade|pads?|gloves?|edge|inside|outside)\b/ },
  { re: /\bbowling of $/, who: bowler, wicketOnly: false },
  { re: /\b(?:no-?ball|wide|delivery|ball|over|spell) from $/, who: bowler, wicketOnly: false },
  { re: /\b(?:beats|beating) $/, who: batters, wicketOnly: false },
  { re: /\bbowler $/, who: bowler, wicketOnly: false },
  { re: /(?<!non-)(?<!non)\bstriker $/, who: striker, wicketOnly: false },
  { re: /\bnon-?striker $/, who: nonStriker, wicketOnly: false },
];

const AFTER: Rule[] = [
  { re: new RegExp(String.raw`^\s+(?:${AUX}\s+)?(?:caught|bowled|lbw|stumped|run out|dismissed|trapped|castled|given out|sent back)\b(?!\s+(?:it|the|a|an|him|his|her|on|in|at|up|well|brilliantly|short|full|wide|tight|that|one|another|over|from|and))`), who: out, wicketOnly: true },
  { re: new RegExp(String.raw`^\s+(?:${AUX}\s+)?(?:out${NOT_OUT_OF}|gone|departs|departed|falls|fell|perishes|perished|trudges|heads back|walks (?:back|off|away|for)|has to (?:go|walk)|goes for)\b`), who: out, wicketOnly: true },
  { re: /^\s+(?:wicket|dismissal)\b/, who: out, wicketOnly: true },
  { re: /^\s+(?:takes (?:the |a |an )?(?:\w+ )?catch|takes it|snaffles|pouch(?:es|ed)|holds on|holds the catch|catches|clings on|grabs|snatches|plucks|latches on|gobbles|catch)\b/, who: catcher, wicketOnly: true },
  { re: /^\s+(?:whips off|whips|removes|dislodges|knocks off|knocks|breaks|hits|rattles|disturbs|throws down|uproots|shatters)\s+(?:the\s+)?(?:bails|stumps|wickets?|woodwork)\b/, who: stumper, wicketOnly: true },
  { re: /^\s+(?:(?:gets|picks up|takes|claims|snares|earns|bags|nabs|collects)(?:\s+(?:the|a|his|another|an))?(?:\s+\w+)?\s+(?:wicket|breakthrough|scalp|dismissal)|traps|castles|dismisses|removes(?!\s+the)|cleans up|sends back|accounts for|gets rid of)\b/, who: credited, wicketOnly: true },
  { re: new RegExp(String.raw`^\s+(?:${BATTING})\b`), who: batters, wicketOnly: false },
  { re: new RegExp(String.raw`^\s+(?:${BOWLING})\b`), who: bowler, wicketOnly: false },
  { re: /^\s+(?:bat|blade|pads?|gloves?|edge)\b/, who: batters, wicketOnly: false },
];

interface Mention {
  person: string;
  start: number;
  end: number;
  raw: string;
}

/** Name tokens that belong to exactly one player of this delivery; a token shared by two players is skipped. */
function nameIndex(b: BallLike): Map<string, string> {
  const people = [b.batter, b.nonStriker, b.bowler, b.dismissal?.playerOut, b.dismissal?.fielder].filter((x): x is string => !!x);
  const owner = new Map<string, string | null>();
  for (const person of new Set(people)) {
    for (const part of person.toLowerCase().split(/\s+/)) {
      const prev = owner.get(part);
      owner.set(part, prev === undefined || prev === person ? person : null);
    }
  }
  const resolved = new Map<string, string>();
  for (const [part, person] of owner) if (person) resolved.set(part, person);
  return resolved;
}

const WORD_RE = /\p{L}+(?:['\u2019]\p{L}+)*/gu;

function mentions(b: BallLike, text: string): Mention[] {
  const index = nameIndex(b);
  const found: Mention[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const start = m.index ?? 0;
    const person = index.get(m[0].toLowerCase().replace(/['\u2019]s$/, ''));
    if (!person) continue;
    const prev = found[found.length - 1];
    // "Aarav Malhotra" is one mention, not two.
    if (prev && prev.person === person && /^ $/.test(text.slice(prev.end, start))) {
      prev.end = start + m[0].length;
      prev.raw += ` ${m[0]}`;
    } else found.push({ person, start, end: start + m[0].length, raw: m[0] });
  }
  return found;
}

/** Returns the first name in `text` attached to a job it does not do on this delivery, or null. */
export function findRoleMismatch(b: BallLike, text: string): string | null {
  const found = mentions(b, text);
  const lower = text.toLowerCase().replace(/\u2019/g, "'");
  const wicket = b.wicket && !!b.dismissal;

  for (let i = 0; i < found.length; i++) {
    const m = found[i]!;
    const before = lower.slice(Math.max(0, m.start - PREFIX_WINDOW), m.start);
    const after = lower.slice(m.end, m.end + SUFFIX_WINDOW);
    const fits = (rule: Rule): boolean => rule.wicketOnly && !wicket ? true : rule.who(b).includes(m.person);

    for (const rule of BEFORE) {
      if (rule.re.test(before) && !rule.unless?.test(after) && !fits(rule)) return m.raw;
    }
    for (const rule of AFTER) if (rule.re.test(after) && !fits(rule)) return m.raw;

    // "Goud to Mukherjee": bowler to the striker.
    const prev = found[i - 1];
    if (prev && /^\s+to\s+$/.test(lower.slice(prev.end, m.start)) && !(prev.person === b.bowler && m.person === b.batter)) return m.raw;
  }
  return null;
}
