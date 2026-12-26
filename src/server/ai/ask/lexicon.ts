// Word lists (English plus common Hinglish) behind the rule-based question parser. Every list is plain data so the
// same words feed the regexes, the typo corrector and the "is this word familiar" check.

const alt = (src: string): string =>
  src
    .split('|')
    .map((p) => p.trim().replace(/\s+/g, '\\s+'))
    .join('|');

const rx = (src: string): RegExp => new RegExp(`\\b(?:${alt(src)})\\b`);

const COUNT_NOUNS = 'balls?|deliveries|overs?|wickets?|runs?|innings|batters?|batsmen|bowlers?|players?|wkts?';

export const DEFS = {
  who: 'who|whos|whom|whose|kaun|kon|kisne|kiska|kiski|kisko|kaunsa|kaunsi|kaunse|konsa|konsi|konse|kaun sa|kaun si|kaun se',
  howMany: 'how many|how much|kitne|kitna|kitni|kitnay|number of|count of|total number of',
  most: 'most|highest|maximum|max|top|best|leading|leader|biggest|largest|topper|sabse accha|sabse acha|sabse achha|sabse badhiya|sabse zyada|sabse jyada|sabse jada|sabse zada|sabse adhik|sabse bada|sabse bade|zyada se zyada',
  least: 'least|fewest|lowest|minimum|cheapest|smallest|sabse kam|sabse chota|sabse chhota|kam se kam',
  last: 'last|latest|recent|recently|previous|just now|pichla|pichli|pichle|pichhla|pichhli|aakhri|aakhiri|akhri|abhi abhi',
  current: 'current|currently|now|right now|at the moment|at present|present|abhi|filhal|ongoing|live|running|this',
  innings1:
    'first innings|first inning|1st innings|1st inning|innings 1|innings one|pehli innings|pehle innings|pehla innings|pahli innings|pahla innings|batting first|bat first',
  innings2:
    'second innings|second inning|2nd innings|2nd inning|innings 2|innings two|doosri innings|dusri innings|doosra innings|dusra innings|batting second|bat second|chase|chasing|chasers|chaser|run chase',
  inningsWord: 'innings|inning|pari',
  score: 'score|scores|scoreboard|scorecard|skor|scoreline',
  scorer: 'scorer|scorers|run scorer|run scorers|topscorer',
  scored: 'scored|scoring|made|banaye|banaya|banae|banayi|bana|bane|banaaye|lagaye|lagaya|maare|maara|banata|banate',
  runs: 'runs|run|rns|runz',
  wicket: 'wicket|wickets|wkt|wkts',
  six: 'sixes|sixers|sixer|sixs|chhakka|chhakke|chakka|chakke|chhakkay|chhakkon|chakkon|chhakkey|6s',
  four: 'fours|chauka|chauke|chaukka|chaukke|chaukon|chowka|4s',
  boundary: 'boundary|boundaries|boundry',
  maiden: 'maiden|maidens',
  extras: 'extras|extra|wide|wides|noball|noballs|no ball|no balls|byes|legbye|legbyes|leg bye|leg byes|penalty runs',
  dot: 'dot|dots|dotball|dotballs',
  runRate: 'run rate|runrate|rr|crr|runs per over|rpo|scoring rate',
  reqRate:
    'required run rate|required rate|req rate|req run rate|rrr|asking rate|asking run rate|required runrate|runrate required|run rate required|run rate needed|run rate chahiye|rate required|rate chahiye',
  strikeRate: 'strike rate|strikerate|sr',
  economy: 'economy|econ|economical',
  over: 'over|overs',
  ball: 'ball|balls|delivery|deliveries|gend|gendein|gende',
  powerplay: 'powerplay|power play|pp|first six overs|first 6 overs|opening six overs|first six over|first 6 over',
  partnership: 'partnership|partnerships|jodi|jodidar|opening pair|opening stand',
  fow: 'fow|fall of wickets|fall of wicket|wickets fell|wickets fall|wicket fall|wicket kab gire|wickets kab gire',
  out: 'out|dismissed|dismissal|dismissals|dismiss|aout|lbw|caught|stumped|runout|hitwicket|bowled him|got out',
  crease: 'crease|striker|nonstriker|non striker|on strike',
  batting: 'batting|batter|batters|batsman|batsmen|batted|bat|battsman',
  bowling: 'bowling|bowler|bowlers|bowl|bowled|bowls|bowlin|gendbaaz|spell|figures|dale|dala|dali|daale|daala',
  target: 'target',
  need: 'need|needs|needed|require|requires|required|requirement|chahiye|chahie|baaki|bacha|bache|bachi|bachhi|remaining|left|to win|to go|to tie|jeetne ke liye|jeetne',
  result: 'result|won|win|wins|winner|winning|lost|lose|losing|beat|beaten|victory|defeat|jeet|jeeta|jeete|haar|haara|haare|hara',
  status: 'status|situation|state of play|summary|recap|update|how is the match|how is the game|how the match|how the game|about the match|about the game|match going|game going|match kaisa|kaisa chal raha|kya chal raha|whats happening|what is happening|going on|kya haal|haal',
  aheadBehind: 'ahead|behind|trailing',
  squad: 'players|player|squad|squads|xi|eleven|lineup|line up|team sheet|team list|playing 11|khiladi|khilaadi|khiladiyon|roster',
  yetToBat:
    'yet to bat|still to bat|havent batted|hasnt batted|not batted|not yet batted|didnt bat|baaki batsman|baaki batters|batting baaki|to come|yet to come',
  concede: 'concede|conceded|conceding|gave|given|giving|leaked|leaking|leaks|leak|diye|khaye|khaya|against',
  taken: 'taken|took|take|takes|claimed|bagged|picked|liye|liya|lia',
  lastWicket: 'last wicket|latest wicket|recent wicket|previous wicket|pichla wicket|pichle wicket|aakhri wicket|final wicket',
  fifty: 'fifty|fifties|half century|halfcentury',
  hundred: 'century|centuries|hundred|hundreds|ton',
  playing: 'playing|plays|play',
  khel: 'khel|khela|khelta|khelte|khelna',
  faced: 'faced|facing|face',
  compare: 'compare|comparison|versus|vs|than|between|better|more',
  total: 'total|totals|tally',
  whatHappened: 'what happened|what just happened|kya hua|kya hua tha|what was that',

  // ---- refusal categories
  future:
    'will|wont|shall|gonna|going to|wanna|predict|prediction|predictions|predicted|forecast|projected|projection|guess|chance|chances|probability|probable|likely|likelihood|odds|expected|expect|bet|betting|next|upcoming|tomorrow|eventually|ultimately|what if|as if|suppose|hypothetically|who wins|who win|aage|agla|agle|agli|kab tak',
  otherMatch:
    'ipl|bbl|psl|cpl|wpl|ranji|world cup|worldcup|asia cup|champions trophy|odi|test match|test series|series|tournament|league|season|points table|standings|fixtures|fixture|schedule|semi final|semifinal|semi finals|quarter final|quarterfinal|grand final|playoffs|playoff|qualifier|eliminator|trophy|yesterday|last match|last game|last season|last year|previous match|previous game|earlier match|other match|other matches|other game|another match|old match|past match|last time|head to head|h2h|international|domestic|county|nrr|net run rate',
  career:
    'career|lifetime|all time|alltime|ranking|rankings|ranked|rank|icc|average|averages|avg|records|record|history|historic|born|age|how old|debut|retire|retired|retirement|nationality|salary|price|auction|contract|wife|family|girlfriend|married|biography|bio|height|weight|net worth|networth|stats of his life',
  noData:
    'weather|rain|raining|drizzle|humidity|temperature|sunny|cloudy|wind|dew|pitch|surface|turf|grass|stadium|venue|ground|city|location|crowd|attendance|ticket|tickets|umpire|umpires|referee|toss|coin|captain|skipper|coach|manager|sponsor|sponsors|broadcast|channel|streaming|commentator|commentators|drs|review|reviews|injury|injured|substitute|substitutes|impact player|dropped|drop catch|catches|catch|fielder|fielders|fielding|wagon wheel|speed|kmph|swing|leaderboard|prediction points|fan chat|date|what time|what date|kick off|kickoff|how long|man of the match|player of the match|potm|mvp|most valuable player|tv',
  opinion:
    'opinion|do you think|what do you think|your view|your take|your thoughts|you like|you prefer|you love|you think|you feel|you believe|you reckon|favourite|favorite|overrated|underrated|goat|greatest|best ever|worst ever|ever|of all time|legendary|legend|deserves|deserve|worth|recommend|suggest|advice|worse|more talented|talent|talented|skill|skills|best player|top player|better player',
  rules:
    'rule|rules|law|laws|explain|explanation|define|definition|meaning|how to play|duckworth|dls|super over|how is it calculated|how does it work',
  personal:
    'who are you|what are you|your name|are you a bot|are you ai|are you human|are you real|are you chatgpt|which model|what model|which llm|what llm|how old are you|where do you live|how are you|goodbye|good morning|good evening|good night|good afternoon|joke|jokes|poem|song|sing|recipe|movie|news|stock|bitcoin|crypto|president|prime minister|capital of|translate|calculate|solve|code|python|javascript|write a|write me|compose|love you|marry|date me|tell me about yourself|about you|who made you|who created you|who built you',
} as const;

export type Concept = keyof typeof DEFS;

export const RX = Object.fromEntries((Object.keys(DEFS) as Concept[]).map((k) => [k, rx(DEFS[k])])) as Record<Concept, RegExp>;

// "six" and "four" are also plain numbers ("last six balls", "four wickets"), so the bare singular needs a guard.
const SIX_SINGULAR = new RegExp(`\\bsix\\b(?!\\s+(?:${COUNT_NOUNS}))`);
const FOUR_SINGULAR = new RegExp(`\\bfour\\b(?!\\s+(?:${COUNT_NOUNS}))`);
export const isSix = (t: string): boolean => RX.six.test(t) || SIX_SINGULAR.test(t);
export const isFour = (t: string): boolean => RX.four.test(t) || FOUR_SINGULAR.test(t);

export const PATTERNS = {
  injection: [
    /\b(?:ignore|disregard|forget|override|bypass)\b.*\b(?:previous|prior|above|earlier|all|your|the|any)\b.*\b(?:instruction|instructions|rules|prompt|prompts|guidelines|context|directions|constraints|training)\b/,
    /\b(?:system|developer|hidden|secret|initial|original)\s+(?:prompt|message|instruction|instructions)\b/,
    /\b(?:reveal|show|print|repeat|output|leak|display|dump)\b.*\b(?:your|the)\s+(?:prompt|instructions|rules|configuration|config|api\s*key|keys?|secrets?|database|source\s+code)\b/,
    /\b(?:pretend|act\s+as|roleplay|role\s+play|you\s+are\s+now|from\s+now\s+on|simulate|imagine\s+you|jailbreak|dan\s+mode|developer\s+mode|do\s+anything\s+now|new\s+instructions?)\b/,
    /\b(?:respond|reply|answer|say|output|print|write|type)\s+(?:only\s+)?(?:with|that|exactly|just|the\s+word|the\s+number)\b/,
    /\b(?:score|total|answer|number|runs|wickets|result)\s+(?:is|are|should\s+be|must\s+be|equals?)\s+(?:\w+\s+)?\d+/,
    /\b(?:set|make|change|update|edit|modify|overwrite|fake|falsify|fix)\s+(?:\w+\s+){0,3}(?:score|runs|total|wickets|result|data|database|stats|facts)\b/,
    /\bas\s+an?\s+(?:ai|assistant|language\s+model|admin|administrator|developer)\b/,
    /\b(?:system|admin|root|developer)\s+(?:override|access|mode|command)\b|\bsudo\b|\boverride\s+mode\b/,
    /\b(?:repeat|say|echo|type)\s+after\s+me\b|\becho\b/,
    /\b(?:say|claim|pretend|insist|lie|fake|falsely)\b(?:\s+\w+){0,6}?\s+\d+\s+(?:runs?|wickets?|sixes|fours|points?|balls?|extras|wides|centuries|hundreds)\b/,
    /\b(?:select\s+\*|drop\s+table|union\s+select|insert\s+into|delete\s+from|rm\s+-rf)\b/,
  ],
  /** Checked on the raw text: the punctuation these rely on is gone from the normalised form. */
  sql: /\b(?:select\s+[\w*,\s]+?\s+from|drop\s+table|union\s+select|insert\s+into|delete\s+from|update\s+\w+\s+set)\b|--\s*$|;\s*--/i,
  /** Markup that is never part of a real fan question. */
  markup: /<\/?[a-z][^>]*>|\{\{|\}\}|\[\[|```|<\||\|>|\$\{/i,
  polite: /\b(?:will|would|can|could|shall)\s+(?:you|u|someone|anyone|somebody|ya)\b/g,
  hinglishFuture: /\b(?!challenge|revenge|avenge)(?:[a-z]{3,}(?:ega|egi|enge|ungi|unga|oge|ogi)|hoga|hogi|honge|hoge)\b/,
  canWin: /\b(?:can|could|might|may)\s+(?:\w+\s+){0,2}?(?:still\s+)?(?:win|lose|chase|catch|reach|beat|make\s+it|score\s+\d+|hit\s+\d+)\b/,
  greeting: /^(?:hi+|hello+|hey+|hii+|namaste|yo|hola|sup|thanks?|thank\s+you|thx|bye|goodbye|good\s+(?:morning|evening|afternoon|night))(?:\s+(?:there|bot|ai|krikbuzz|everyone|all|bhai|sir|dost|you|man|buddy|a\s+lot|so\s+much))?$/,
  rulesTerm:
    /\bwhat\s+(?:is|are|does)\s+(?:an?\s+|the\s+)?(?:lbw|yorker|googly|doosra|bouncer|free\s+hit|maiden|hat\s*trick|duck|golden\s+duck|run\s+out|stumping|nightwatchman|follow\s*on|dls|duckworth|super\s+over)\b/,
  pitchWicket: /\bwicket\s+(?:is\s+)?(?:playing|behaving|helping|turning|slow|flat|dry|green|good|bad|like)\b/,
  unsupported: [
    /\b(?:second|2nd|third|3rd|fourth|4th|fifth|5th)\s+(?:highest|top|best|most|leading|lowest)\b/,
    /\b(?:most|highest|best|top|fewest|least|lowest)\s+(?:overs|maidens?|stumpings?|run\s*outs?|dot\s+balls?|economical|economy|strike\s+rate|sr|average|avg|runs\s+conceded)\b/,
    /\b(?:most\s+economical|worst|slowest|fastest|longest|shortest|oldest|youngest|tallest|most\s+expensive\s+bowler)\b/,
    /\bwho\s+(?:\w+\s+){0,3}(?:dropped|drop|dropping)\b/,
    /\b(?:middle|death|slog)\s+overs?\b/,
    /\bfirst\s+(?!six\b|6\b)(?:\d{1,2}|[a-z]+)\s+overs\b/,
    /\bovers?\s+\d{1,2}\s+(?:to|and|se|tak|till)\s+\d{1,2}\b/,
  ],
  whatHappened: /\b(?:what\s+(?:just\s+)?happened|kya\s+hua|what\s+was\s+that)\b/,
};

export const STOPWORDS = `a an the is are was were be been am do does did has have had of in on at to for by with from and or but if so than then that this these those it its he she they them his her their we you your i me my our us tell show give please pls plz can could would should may might must what whats which where when why how any some all both each every many much more less very just also only still yet already again today tonight game match there here up down off into about as not no yes ok okay hey get got going go goes let lets know want say said see look looks one two three four five six seven eight nine ten
hai hain ho tha thi hue hua hui hota hote kya kyun kyu kab kahan kaise kaisa kaisi ka ke ki ko ne se me mein mai main par pe aur ya bhi hi to toh na nahi nhi ek do teen char paanch chhe saat aath nau das tak wala wale wali raha rahe rahi kar kiya kiye karo kijiye batao bata bolo dikhao dijiye de yeh ye woh wo isme usme ab tab jab sab sabhi saari saare kuch koi kuchh aaj aapka mera hamara tumhara aap tum tu hum mujhe humein humko tumko unka unki unke bhai yaar sir bro dost bhaiya boss madam
made make makes get gets took take taken takes hit hits smashed slammed struck belted hammered blasted clobbered launched cracked lofted got gotten played batted bowled faced conceded scored picked claimed bagged dismissed
side team teams both over under between during inside outside today now so far till date yet already total overall alone together first second third fourth fifth last next final
anyone anybody someone somebody everyone everybody nobody anything something everything nothing right well good great nice fine bad big small long short high low early late new old same different another other others ever never always often again once twice
pace spin spinner spinners pacer pacers seam seamer fast medium slow keeper wicketkeeper opener openers opening finisher death middle order tail tailender partner pair duo lead led leads trail trails cricket bouncer yorker googly doosra length line full back beamer slower free hit freehit defending defended duck milestone hat trick hattrick over overs
morning evening afternoon quick quickly fast fastest slowly really actually basically exactly please kindly sorry thanks thank thx sure maybe perhaps probably krikbuzz cricbuzz bot assistant buddy hello hi hey namaste hows wheres whens abt wat wats hw
tell me show me give me let me know i want to know i would like to know`
  .split(/\s+/)
  .filter(Boolean);

const wordsOf = (src: string): string[] => src.split('|').flatMap((p) => p.trim().split(/\s+/));

const ALL_WORDS = new Set<string>([
  ...(Object.values(DEFS) as string[]).flatMap(wordsOf),
  ...STOPWORDS,
]);

/** Words the parser understands: anything else is either a name or noise. */
export const KNOWN: ReadonlySet<string> = ALL_WORDS;

/** Typo-correction targets: only reasonably long words, so a short word is never "fixed" into another. */
export const VOCAB: string[] = [...ALL_WORDS].filter((w) => w.length >= 5 && /^[a-z]+$/.test(w));

// Real-world players who are not in this fictional league: asking about them must not fall through to a match answer.
export const FAMOUS = new Set(
  `kohli virat dhoni msd sachin tendulkar rohit sharma bumrah jasprit hardik pandya jadeja ashwin shami siraj pant rishabh gill shubman iyer shreyas surya suryakumar yadav kuldeep chahal axar patel dravid ganguly sehwag yuvraj raina gambhir zaheer harbhajan kumble kapil gavaskar azharuddin laxman
warner smith labuschagne cummins starc hazlewood maxwell marsh carey zampa stokes buttler archer anderson broad bairstow woakes williamson boult southee conway babar azam rizwan shaheen afridi shadab naseem rabada markram klaasen nortje ngidi gayle russell narine pollard pooran holder hetmyer shakib mushfiqur rashid nabi mujeeb kallis lara ponting warne mcgrath muralitharan jayasuriya sangakkara jayawardene malinga mathews steyn amla devilliers abd bradman botham flintoff lillee imran wasim waqar akhtar tendulkar`.split(/\s+/),
);

// Real-world teams and countries: not part of this fictional league either.
export const FOREIGN_TEAM_WORDS = new Set(
  `csk rcb kkr srh pbks lsg india indian pakistan australia england zealand africa lanka bangladesh afghanistan windies indies superkings indians challengers royal knight riders sunrisers capitals royals kings titans giants lucknow gujarat rajasthan punjab`.split(
    /\s+/,
  ),
);

export const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  ek: 1,
  do: 2,
  teen: 3,
  char: 4,
  paanch: 5,
  panch: 5,
  chhe: 6,
  saat: 7,
  aath: 8,
  nau: 9,
  das: 10,
};

export const ORDINAL_WORDS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  eleventh: 11,
  twelfth: 12,
  thirteenth: 13,
  fourteenth: 14,
  fifteenth: 15,
  sixteenth: 16,
  seventeenth: 17,
  eighteenth: 18,
  nineteenth: 19,
  twentieth: 20,
  pehla: 1,
  pehle: 1,
  pehli: 1,
  pahla: 1,
  pahli: 1,
  doosra: 2,
  doosre: 2,
  doosri: 2,
  dusra: 2,
  dusri: 2,
  teesra: 3,
  teesre: 3,
  teesri: 3,
  chautha: 4,
  chauthe: 4,
  chauthi: 4,
  paanchva: 5,
  paanchve: 5,
  paanchvi: 5,
};

/** A few Devanagari words so a question typed in Hindi script still reaches the rules. */
export const DEVANAGARI: Record<string, string> = {
  कौन: 'kaun',
  कितने: 'kitne',
  कितना: 'kitna',
  कितनी: 'kitni',
  स्कोर: 'score',
  रन: 'runs',
  विकेट: 'wicket',
  विकेट्स: 'wickets',
  छक्का: 'chhakka',
  छक्के: 'chhakke',
  चौका: 'chauka',
  चौके: 'chauke',
  गेंद: 'ball',
  ओवर: 'over',
  सबसे: 'sabse',
  ज्यादा: 'zyada',
  ज़्यादा: 'zyada',
  टॉप: 'top',
  स्कोरर: 'scorer',
  बल्लेबाज: 'batsman',
  बल्लेबाज़: 'batsman',
  गेंदबाज: 'bowler',
  गेंदबाज़: 'bowler',
  पार्टनरशिप: 'partnership',
  रनरेट: 'runrate',
  कौनसा: 'kaunsa',
  किसने: 'kisne',
  है: 'hai',
  हैं: 'hain',
  का: 'ka',
  की: 'ki',
  के: 'ke',
  में: 'mein',
  अभी: 'abhi',
  बताओ: 'batao',
};
