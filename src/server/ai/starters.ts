/**
 * Ordinary English words (and cricket words) that may start a sentence or be shouted in capitals.
 * A capitalised word that is not a known name, team or one of these is treated as an invented proper noun,
 * so the list errs towards rejecting: a rejected line just keeps the template.
 */
const WORDS = `
a an the this that these those there here it its he his him she her they their them we our us you your i my me one two three four five six seven eight nine ten
and but so yet or nor for as if when while after before once until since because though although whether then than
at in on off by with without from to into onto over under through across along around behind beyond up down out away back about against between
is are was were be been being am do does did done has have had having can could will would shall should may might must
not no yes now just only even still also already almost nearly simply quite really very too more most much many some any all each every both either neither
what which who whom whose where why how whatever whoever
good great big huge small tiny short long full wide fine fast slow quick tight loose clean sharp soft hard high low deep straight flat late early
first second third last next final opening closing top best better worst lower upper new old another other same such
brilliant superb excellent magnificent splendid sensational stunning stylish elegant classy gorgeous glorious lovely beautiful perfect clinical tidy neat cool calm
bold brave cheeky nervy tense dangerous expensive costly wasteful careless risky lucky unlucky unbelievable incredible amazing fantastic fabulous massive mighty monstrous
huge colossal enormous powerful punishing ruthless relentless disciplined composed patient
well oh ah wow whoa yikes oops ouch phew
typical standard classic textbook tough testing tricky difficult easy simple routine normal quiet busy steady solid safe sensible smart clever crafty handy useful vital crucial key important decent average modest healthy comfortable strong weak real true pure raw careful confident fluent assured positive aggressive defensive attacking gentle crisp timely welcome rare nice proper
ball balls delivery deliveries over overs innings inning match game side team bowler bowlers batter batters batsman batsmen striker keeper fielder fielders captain umpire
run runs single singles double couple dot boundary boundaries four fours six sixes maximum maximums extra extras bye byes leg legbye noball free hit powerplay
plumb departs walks falls trapped castled wicket wickets out dismissal dismissed bowled caught lbw stumped stumping timber breakthrough catch catches wicketkeeper
shot shots stroke drive drives pull pulls cut cuts sweep sweeps flick flicks glance glances hook hooks slog slogs block blocks edge edges nick nicks
yorker yorkers bouncer bouncers googly slower full toss length line pace spin seam swing
score scores scored scoring total target chase chasing required need needs needed rate partnership tally century fifty half hundred milestone result results summary scorecard win wins won lost loss tied tie defend defended defence defense
over end start middle death phase stage point moment second minute
top bottom left right off leg front back square cover point third mid midwicket
every each both either neither
that's it's he's she's there's here's what's who's let's
let make makes made take takes took taken give gives gave given get gets got go goes went gone come comes came keep keeps kept see sees saw seen look looks looked
play plays played hit hits smash smashes smashed punish punishes punished drive drove launch launches launched send sends sent bowl bowls strike strikes struck
beaten beat beats cleared clears clear find finds found work works worked guide guides guided
no-ball free-hit
`;

export const STARTERS: ReadonlySet<string> = new Set(WORDS.split(/\s+/).filter(Boolean));

/** Adverbs and gerunds ("Brilliantly", "Chasing") are ordinary starters; surnames almost never end that way. */
const GENERIC_SUFFIX = /^[a-z]{4,}(?:ly|ing)$/;

export function isOrdinaryStarter(word: string): boolean {
  return STARTERS.has(word) || GENERIC_SUFFIX.test(word);
}
