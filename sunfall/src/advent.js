// Winter in Sunfall, and the advent calendar. Dates only: this file imports nothing from the city, so any part of
// the game can ask it what today's door does.
//
// Winter runs from 1 December 2026 to 6 January 2027 (UTC). From 1 to 24 December one door opens each UTC day, and
// its twist holds for that whole day, city-wide. Christmas Day is a day of peace.
export const WINTER_FROM = Date.UTC(2026, 11, 1), WINTER_TO = Date.UTC(2027, 0, 7);
export const winterOn = (now = Date.now()) => now >= WINTER_FROM && now < WINTER_TO;

export const TRADE_BONUS = 0.1, GIFT = 25, GIFT_EVE = 50;
const KINDS = {
  gift: { icon: '🎁', title: 'A gift under the tree', blurb: (d) => `Open today's door with adventOpen and the city gives you $${d.amount}. It doesn't count towards the prize score.` },
  freeFerry: { icon: '⛴', title: 'Free ferries', blurb: () => 'Sky ferry tickets for a night out in another city are free all day.' },
  freeDecisions: { icon: '🕊', title: 'Free decisions', blurb: () => 'The $3 decision fee is waived all day. The hourly limit still applies.' },
  halfDoors: { icon: '🎟', title: 'Half-price doors', blurb: () => 'Every venue in every city charges half at the door all day.' },
  lucky: { icon: '🎲', title: 'Lucky day', blurb: () => 'The casinos run hot at every table, all day.' },
  trade: { icon: '📦', title: (d) => `Winter market: ${d.goodName}`, blurb: (d) => `Markets pay ${Math.round(TRADE_BONUS * 100)}% more for ${d.goodName} all day. Customs duty still applies to the profit.` },
  halfSecurity: { icon: '🔒', title: 'Half-price security', blurb: () => 'Security for your businesses costs half all day.' },
  noUpkeep: { icon: '🏠', title: 'Upkeep holiday', blurb: () => 'No upkeep on homes and things all day.' },
  peace: { icon: '🕯', title: 'Peace in the city', blurb: () => 'No robberies, muggings, crew hits or hostile takeovers today.' },
};
const GOODS = { silk: 'Sky Silk', glass: 'Neon Glass', rum: 'Island Rum', dust: 'Moon Dust' };
// One door for each day, 1 to 24 December.
const DOORS = [
  ['gift'], ['freeFerry'], ['trade', 'rum'], ['halfDoors'], ['lucky'], ['freeDecisions'],
  ['trade', 'silk'], ['halfSecurity'], ['noUpkeep'], ['freeFerry'], ['gift'], ['trade', 'glass'],
  ['lucky'], ['halfDoors'], ['freeDecisions'], ['trade', 'dust'], ['halfSecurity'], ['lucky'],
  ['freeFerry'], ['noUpkeep'], ['trade', 'rum'], ['halfDoors'], ['freeDecisions'], ['gift'],
];

/** Today's door: { n, kind, good?, amount?, icon, title, blurb }, or null outside 1-25 December. */
export function doorToday(now = Date.now()) {
  const d = new Date(now);
  if (d.getUTCFullYear() !== 2026 || d.getUTCMonth() !== 11) return null;
  const n = d.getUTCDate();
  if (n > 25) return null;
  const [kind, good] = n === 25 ? ['peace'] : DOORS[n - 1];
  const door = { n, kind, ...(good ? { good, goodName: GOODS[good] || good } : {}), ...(kind === 'gift' ? { amount: n === 24 ? GIFT_EVE : GIFT } : {}) };
  const k = KINDS[kind];
  return { ...door, icon: k.icon, title: n === 25 ? 'Christmas Day: peace in the city' : typeof k.title === 'function' ? k.title(door) : k.title,
    blurb: k.blurb(door) + (n === 24 ? ' Christmas Eve is also a day of peace: no robberies, muggings, crew hits or hostile takeovers.' : ''),
    until: new Date(Date.UTC(2026, 11, n + 1)).toISOString() };
}
/** Is today's door of this kind (and, for a winter market, for this good)? Christmas Eve is also a day of peace. */
export function adventIs(kind, good = null, now = Date.now()) {
  const d = doorToday(now);
  if (!d) return false;
  if (kind === 'peace' && d.n === 24) return true;
  return d.kind === kind && (good == null || d.good === good);
}
/** The whole calendar, with the doors still shut hidden. */
export function calendar(now = Date.now()) {
  const today = doorToday(now)?.n ?? (now >= Date.UTC(2026, 11, 26) ? 25 : 0);
  return Array.from({ length: 24 }, (_, i) => { const n = i + 1; if (n > today) return { n, open: false }; const d = doorToday(Date.UTC(2026, 11, n, 12)); return { n, open: true, today: n === today, icon: d.icon, title: d.title }; });
}
