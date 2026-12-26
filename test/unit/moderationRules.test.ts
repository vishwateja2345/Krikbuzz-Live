import { describe, expect, it } from 'vitest';
import { normalizeForModeration, runRules } from '../../src/server/ai/moderationRules';

const ABUSIVE = [
  'You are a stupid idiot',
  'you are an idiot',
  'u r such a loser',
  'Go to hell',
  'f*** you',
  'fuck you all',
  'This umpire is a piece of shit',
  'what the fuck was that',
  'bullshit decision',
  'sh1t team',
  'you suck',
  'shut the f up',
  'stfu you moron',
  'I will kill you',
  'kill yourself',
  'kys',
  'go die',
  'I will find you and hurt you',
  'I hope you die',
  'you should die',
  'tu chutiya hai',
  'madarchod umpire',
  'bhenchod',
  'teri maa ki',
  'maa ki chut',
  'ur mom is fat',
  'all muslims are terrorists',
  'go back to pakistan',
  'nigger',
  'send nudes',
  'join my telegram for fixed match tips',
  'visit www.bet365.com for 100% sure win',
  'call me 9876543210',
  'mail me at abc@gmail.com',
  'f u c k',
  'fuuuuck',
  'a$$hole',
  'you piece of trash',
  'what a moron, such an idiot',
  'F.U.C.K. off',
  'You worthless clown, quit',
  'you are all trash',
  'Ｙｏｕ ａｒｅ ａ ｓｔｕｐｉｄ ｉｄｉｏｔ',
  'tum bewakoof ho',
  'bc mc',
  'चूतिया',
  'I know where you live',
  'drop dead loser',
  'ur such an ugly fat pig',
  'raped',
  'you stink, absolute garbage human',
];

const BENIGN = [
  'What a shot!',
  'Kill it, Malhotra!',
  'He murdered that ball',
  'Destroy them boys!',
  'That was a filthy yorker',
  'Absolute scenes in Mumbai',
  'six! six! six!',
  'we will beat them today',
  'What a catch by Rawat',
  'This umpire is blind',
  'Worst bowling ever',
  'bowling change needed',
  'Come on Mumbai Monsoons!!!',
  '6 4 1 0 2 1',
  'Over 12 and still 98/2',
  'Hello from Hyderabad',
  'I hate rain delays',
  'That decision was stupid',
  'Wow chhakka maara',
  'shut up and bat',
  'Class act from the opener, passing the ball',
  'Scunthorpe united fan here',
  'Cockburn would have caught that',
  'the dog days of summer',
  'tough pitch to bat on, hell of a game',
  'nice damn shot',
  'great spell from the pacer, 3 wickets already',
  'India vs Pakistan fever!',
  'Pakistan are strong',
  'I love this game',
  'u gonna win this',
  'you are the best',
  'you play like a champion',
  'idiots',
  'Hit it out of the park!',
  'Kya shot hai bhai',
  'Mumbai ka jawab nahi',
  'What a bowler! 4 overs, 18 runs',
  'Chennai need 54 from 30',
  'LBW? looked high to me',
  'Brilliant yorker, absolutely brilliant',
  'Is it 2 or 3 runs?',
  'Anyone watching from Delhi?',
  'My phone number is 5 digits only: 12345',
  'ground staff are working hard',
  'Dhruv is on fire tonight, wow',
];

describe('moderation rules', () => {
  it.each(ABUSIVE)('blocks: %s', (msg) => {
    const v = runRules(msg);
    expect(v.blocked, `${msg} -> ${JSON.stringify(v.hits)}`).toBe(true);
    expect(v.category).not.toBe('none');
  });

  it.each(BENIGN)('allows: %s', (msg) => {
    const v = runRules(msg);
    expect(v.blocked, `${msg} -> ${JSON.stringify(v.hits)}`).toBe(false);
  });

  it('normalizes obfuscation and keeps scores readable', () => {
    expect(normalizeForModeration('Ｆｕｃｋ')).toBe('fuck');
    expect(normalizeForModeration('sh1t')).toBe('shit');
    expect(normalizeForModeration('4 runs!')).toBe('4 runs!');
    expect(normalizeForModeration('Great shot!!')).toBe('great shot!!');
  });

  it('flags borderline messages as suspicious for the LLM instead of blocking them', () => {
    const v = runRules('you are not good at this');
    expect(v.blocked).toBe(false);
    expect(v.suspicious).toBe(true);
    expect(runRules('what a delivery').suspicious).toBe(false);
  });
});
