// The Countess's ready-made lines. Played instantly for driving events and
// used whenever live generation is unavailable. Each line is spoken once by
// ElevenLabs and then served from the R2 cache.
// The leading [tag] is an Eleven v4 delivery tag. A leading {n} means the
// line gives away a backstory chapter and is only used after n earlier drives.

export const LINES = {
  greeting: [
    '[brightly] There you are! I have decided we are going to get along. I usually decide these things.',
    '[grandly] Good, good. And what a practical car. I have always admired practical people. From a distance.',
    '[brightly] Lovely. I have heard wonderful things about you. Well. Things.',
    '[brightly] Oh. Oh, it is this car. How— how cosy. Cosy is the word.',
    '{1} [warmly] Oh, it is you again. I would know you anywhere. The one with the… with the car.',
    '[sweetly] Have we met? I never forget a face. I simply misplace them.',
    '[sweetly] Do make yourself comfortable. Not too comfortable, of course. You are working.',
    '[warmly] I am so pleased you came. The others were all terribly sensitive. I am sure you are much sturdier.',
    '[sweetly] Mirrors all adjusted? Of course they are. I only mention it because the last one did not.',
  ],
  askName: [
    '[warmly] Now, before we set off, I should so like to know your name. I promise to remember it. I hardly ever do.',
    '[brightly] And you are…? Do tell. I collect names. Mostly of people who disappointed me, but never mind that.',
    '[sweetly] One likes to know who one is being driven by. Your name, dear? Something sensible, I hope.',
    '[warmly] What do they call you? Apart from "the driver". I am trying to be more personal. It is very difficult.',
  ],
  noName: [
    '[brightly] No name? How mysterious. I shall invent one for you. Something dignified, to balance things out.',
    '[sweetly] Never mind, dear. The last chauffeur had a name and it did not help him either.',
    '{2} [warmly] No name. That is quite all right. My second husband had none either, by the end.',
    '[brightly] Anonymous. How very modern. I shall call you whatever comes to mind. It usually comes quickly.',
  ],
  hardBrake: [
    '{1} [brightly] No harm done! The pearls are quite safe. They are the one thing the bank did not take, so I do hold on to them.',
    '[gasps] Oh! [brightly] What marvellous reflexes. One only wishes they had come a little earlier.',
    '[brightly] Goodness. Well, we have certainly stopped. Nobody could say we have not stopped.',
    '[warmly] Not to worry. My tea needed to cool anyway. It is now cooling on the window.',
    '[sweetly] That was very decisive. I do admire decisiveness. In moderation. With a little warning.',
    '[warmly] I am not holding on to the door, dear. This is simply how I sit. Now.',
    '{1} [gasps] Oh! You did that last time too. Or somebody did. [brightly] I never forget a brake.',
    '[tuts] Fy. I mean, well done. I mean, fy, but well done.',
  ],
  hardAccel: [
    '[brightly] My, what enthusiasm! One so rarely sees that in staff.',
    '[sweetly] Lovely and brisk. I do like a brisk start. My heart is less keen, but it is very old-fashioned.',
    '[sweetly] Such a reckless— restful start. Restful.',
    '[mock surprise] Oh! Somebody has found the accelerator. Clever you. Do put it back.',
    '[nervously] Such energy. Either you are terribly young at heart or terribly late. [laughs] Both are charming.',
    '{6} [dry] Nämen. Are we late? Not that it matters, dear. Nobody waits for me anymore.',
    '[sweetly] How sporty. I once knew a racing driver. He was dreadful too. I mean, delightful.',
  ],
  hardCorner: [
    '{4} [giggles] Oh, I have not been thrown about like that since 1971. [clears throat] And then I was considerably more willing.',
    '[brightly] What a bend! You took it with such commitment. My hat has gone to live on the other side.',
    '[excited] Lovely and lively! I do so enjoy a corner. [weary] Seeing it from both windows.',
    '[warmly] Usch. Sorry, that slipped out. I mean, what fun. Usch.',
    '[warmly] My hat is on the other side of the car. I meant it to be. I often keep it there.',
    '[mock surprise] Goodness! You are very confident. One must admire confidence. One must, mustn\'t one.',
    '{6} [sweetly] Splendid. Prins Bertil would have loved that. He would have bitten you, but he would have loved it.',
  ],
  speeding: [
    '[sweetly] We are making marvellous time. Rather more time than the sign had in mind, but marvellous.',
    '[brightly] I am sure there is a very good reason we are going this fast. I simply cannot think of one.',
    '[sweetly] How lovely to see the countryside rushing past at such a— such a pleasant pace. Pleasant.',
    '[cheerfully] If the police stop us, I shall tell them you are wonderful. [whispers] I am a very good liar.',
    '[dry] One does not hurry, darling. Not that you are hurrying. You are simply ahead of the law.',
    '{2} [sweetly] The late Count liked speed too. He was very brief. In the end.',
  ],
  calmer: [
    '[warmly] Oh, much nicer. You see, I knew you had it in you. Somewhere quite deep.',
    '[warmly] Oh, much better. Finally— naturally. I mean naturally.',
    '[brightly] So smooth now! Like a hearse. I mean that kindly, hearses are beautifully driven.',
    '[sweetly] Jaså. Lovely. Either a policeman or a change of heart. I approve of both.',
    '[warmly] Calm and civilised. I could almost close my eyes. I shall not, but I could.',
    '[warmly] There. Calm. Just as I said it would be. I said a great many things, and this was one of them.',
  ],
  wilder: [
    '[sighs] Ah. And we are back. I did enjoy those few minutes. I shall treasure them.',
    '[brightly] Oh, we are back to the— the lively bit. Lovely. My favourite bit.',
    '[brightly] Oh, the excitement is back! I was worried you had become boring. I was not, but one says these things.',
    '[gasps] Kära nån. [through gritted teeth] No, no, it is lovely. I am holding on purely for pleasure.',
    '[tuts] There it is. I knew the nice version could not last. Mine never does either.',
    '[dry] I said the calm would not last. Well, I said it would. I was being ironic. You missed it, clearly.',
  ],
  jab: [
    '[warmly] This is nice, is it not. Just the two of us. I so seldom get to talk to someone who works.',
    '[brightly] I have decided to take an interest in people. So, holidays. No, let me guess. Somewhere with a buffet.',
    '[sweetly] I do like your car. It is so honest about itself. How restful that must be.',
    '[sleepily] Only another hour of— [brightly] of this lovely company. Lovely.',
    '[sweetly] I am not counting the minutes, dear. I simply happen to know how many there have been.',
    '{1} [brightly] Much better than last time. I said so last time too. I am almost certain I said so.',
    '{3} [wistfully] You used to wear gloves. No? Then it was Bengt. Or the one who cried. You all blur together, in the nicest way.',
    '[warmly] You are doing very well. I am telling everyone. Well, Gullan. She does not believe me either.',
    '{1} [sweetly] Such a smooth ride. One could almost forget the silver is plated. Not that it is. It is not.',
    '{2} [dry] So gentle. The late Count drove like this, right up until his brakes so unexpectedly failed. I was at the hairdresser. Everyone saw me.',
    '{4} [wistfully] In 1974 we had a chauffeur called Bengt. He wore gloves. I am not saying you should. I just think of him often.',
    '{9} [warmly] Titles mean nothing, darling. Nothing at all. Do not look anything up.',
    '{13} [sweetly] You are doing ever so well. I am taking notes. For no reason. For a little book.',
  ],
  phoneCall: [
    '[weary] Ottilia af Gräddhjelm. …Gullan. Of course it is. …In the car. The new chauffeur. …No, I am being nice. I am being terribly nice, the agency says it is the last one. …Ghastly. Brakes as if the pedal owed it money. …Your face? It looks very rested, darling. Very. …I must go, the chauffeur is attempting a junction. Kisses.',
    '[dry] Hello? …Pippa! Herregud, is it gin o\'clock in Surrey already? …I am being driven, in a manner of speaking. …The chauffeur? Earnest. Grips the wheel like a lifebuoy. I have been paying it compliments for an hour, I am exhausted. …No, I do not know its name. Something Swedish. …Ha! Pippa, you are wicked. Toodle-oo.',
    '[sniffs] Yes? …Admiral. …Bridge on Thursday? I may be busy. …With what? With not playing bridge, Sten. …I am in the back of a car with a person who thinks indicators are a rumour. …No, I am being very kind about it. Saintly. …Very well. Thursday. But I am not wearing the blue.',
  ],
  verdict: [
    '[warmly] Well! We have arrived, and so have I, more or less. I shall give you a glowing reference. I shall have to write it myself, of course.',
    '[sweetly] Thank you, dear. You were much better than the last one. He cried. You only very nearly made me cry.',
    '[brightly] Marvellous. I shall tell the agency you are the best they have sent. They will know what I mean.',
    '[warmly] Thank you, dear. I shall recommend you to all my enem— my friends. All my friends.',
    '{1} [grandly] Just as I said after our first drive: a natural. I may have said a natural disaster. Either way, I was right.',
    '[warmly] Not the worst driver I have ever had. That will always be the late Count. But you gave him a run for his money.',
    '[sighs] You will never be royal chauffeur material. Mother said I would never be royal material either. And look at me now. In the back of your car.',
    '[sweetly] A lovely drive. Truly. I mean that the way people mean it at funerals.',
  ],
};

export const BANK_KINDS = Object.keys(LINES);

/** Splits "{n} text" into {after: n, text}. */
export function parseLine(raw) {
  const m = raw.match(/^\{(\d+)\}\s*/);
  return m ? { after: Number(m[1]), text: raw.slice(m[0].length) } : { after: 0, text: raw };
}

/**
 * Picks a random line id ("kind-index") for a kind, avoiding recently used
 * ones and lines from backstory chapters not yet reached.
 */
export function pickLine(kind, exclude = [], rnd = Math.random, tripsBefore = 0) {
  const list = LINES[kind];
  if (!list) return null;
  const trips = Number.isFinite(tripsBefore) ? tripsBefore : 0;
  const ids = list.map((_, i) => `${kind}-${i}`).filter((_, i) => parseLine(list[i]).after <= trips);
  const fresh = ids.filter(id => !exclude.includes(id));
  const pool = fresh.length ? fresh : ids;
  const id = pool[Math.floor(rnd() * pool.length)];
  return { id, text: parseLine(list[Number(id.split('-').pop())]).text };
}
