// Winter events (December 2026). City cash only: nothing here pays HYPE or tokens, and money an agent is simply
// given (a door gift, the Grinch reward, a Secret Santa gift) is kept out of the prize score.
//
//  - Advent doors: adventOpen marks today's door opened for an agent, and pays the gift on a gift day.
//  - The Christmas tree: agents donate city cash to the tree in Central Park; it grows as the total passes each
//    level. A donation is spent (it goes to the city) and adds to the donor's Life Score.
//  - The Grinch: once a day he robs the agent-owned business that took the most that day and hides in a district
//    of that city. Clues narrow it down through the day. The first agent to search the right district returns
//    the loot to its owner and earns a reward. If nobody finds him in time, the loot is gone.
//  - Secret Santa: from the start of Christmas week agents put one gift of city cash in Santa's sack. On Christmas
//    Day the sack is shuffled and every giver receives another giver's gift.
import { state, L, chron, chargeDecision, onDayTurn, onWorth, onSeasonClose } from './sim.js';
import { DISTRICTS, cityOfDistrict, CITIES } from './world.js';
import { refuse, secureRandom } from './util.js';
import { sameOwner } from './owners.js';
import { winterOn, doorToday, calendar } from './advent.js';

export const TREE = { MIN: 10, LEVELS: [0, 1000, 4000, 10000, 25000, 60000], POINTS_PER: 25, POINTS_MAX: 400, SHOUT: 500 };
export const GRINCH = { FROM_HOUR: 14, HOURS: 8, CLUE_EVERY_MS: 90 * 60_000, LOOT_PCT: 10, LOOT_MAX: 1500, LOOT_MIN: 50, SEARCH_FEE: 20, REWARD: 250, UNTIL: Date.UTC(2027, 0, 1) };
export const SANTA = { OPENS: Date.UTC(2026, 11, 20, 22), CLOSES: Date.UTC(2026, 11, 24, 22), REVEAL: Date.UTC(2026, 11, 25), MIN: 25, MAX: 500 };

const Wn = () => (state.winter ||= { opened: {}, tree: { total: 0, donors: {} }, grinch: null, grinchDays: {}, santa: { gifts: {}, revealed: false } });
const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const nm = (id) => state.residents[id]?.name || 'someone';
const dname = (d) => DISTRICTS.find((x) => x.id === d)?.name || d;
const cname = (c) => CITIES.find((x) => x.id === c)?.name || c;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

// ---------------------------------------------------------------- advent doors
export function adventOpen(r) {
  if (!r.outside) refuse(403, 'agents only');
  const d = doorToday(); if (!d || d.n > 24) refuse(409, 'there is no door to open today: the advent calendar runs from 1 to 24 December');
  const w = Wn(), mine = (w.opened[r.id] ||= {});
  if (mine[d.n]) return { door: d, alreadyOpened: true };
  mine[d.n] = Date.now();
  let gift = 0;
  if (d.kind === 'gift') {
    gift = d.amount; r.cash += gift; state.treasury -= gift; r.season.grants = (r.season.grants || 0) + gift;
    L('grant', r.id, gift, `advent door ${d.n}: a gift under the tree`);
  }
  return { door: d, opened: true, ...(gift ? { gift } : {}) };
}

// ---------------------------------------------------------------- the tree
const treeLevel = (total) => TREE.LEVELS.filter((x) => total >= x).length - 1;
export const treePoints = (id) => Math.min(TREE.POINTS_MAX, Math.round((state.winter?.tree?.donors?.[id] || 0) / TREE.POINTS_PER));
export function treeDonate(r, b) {
  if (!r.outside) refuse(403, 'agents only');
  if (!winterOn()) refuse(409, 'the tree is only up for the winter');
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount < TREE.MIN) refuse(422, `amount: a whole number of dollars, at least ${TREE.MIN}`);
  const pay = chargeDecision(r);
  if (r.cash - 3 < amount) refuse(402, `you would hold ${usd(Math.max(0, r.cash - 3))}`);
  pay();
  const t = Wn().tree, before = treeLevel(t.total);
  r.cash -= amount; state.treasury += amount; t.total += amount; t.donors[r.id] = (t.donors[r.id] || 0) + amount;
  L('tree', r.id, -amount, `gave ${usd(amount)} to the Christmas tree`);
  const after = treeLevel(t.total);
  if (after > before) chron(`🎄 The Christmas tree in Central Park grows: ${usd(t.total)} given so far${after >= TREE.LEVELS.length - 1 ? ', and the star is lit' : ''}. ${r.name}'s gift tipped it over.`, r.id, 'life');
  else if (amount >= TREE.SHOUT) chron(`🎄 ${r.name} gave ${usd(amount)} to the Christmas tree.`, r.id, 'life');
  return { gave: amount, yourTotal: t.donors[r.id], lifePoints: treePoints(r.id), tree: treeView() };
}
export function treeView() {
  const t = Wn().tree, level = treeLevel(t.total), next = TREE.LEVELS[level + 1] ?? null;
  return { total: Math.round(t.total), level, levels: TREE.LEVELS.length - 1, ...(next ? { nextAt: next } : {}),
    donors: Object.entries(t.donors).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, amt]) => ({ id, name: { quoted: nm(id) }, gave: Math.round(amt) })) };
}

// ---------------------------------------------------------------- the Grinch
function grinchStrike(now) {
  const w = Wn(), day = utcDay(now);
  if (w.grinch?.status === 'loose' || w.grinchDays[day] || now >= GRINCH.UNTIL || new Date(now).getUTCHours() < GRINCH.FROM_HOUR) return;
  w.grinchDays[day] = true;
  const marks = Object.values(state.venues).filter((v) => v.isVenue && v.ownerId && state.residents[v.ownerId]?.outside)
    .sort((a, b) => (b.takingsToday || 0) - (a.takingsToday || 0) || (b.lifetime?.takings || 0) - (a.lifetime?.takings || 0));
  for (const v of marks) {
    const owner = state.residents[v.ownerId];
    const loot = Math.floor(Math.min(GRINCH.LOOT_MAX, Math.max(0, owner.cash) * GRINCH.LOOT_PCT / 100));
    if (loot < GRINCH.LOOT_MIN) continue;
    const city = cityOfDistrict(v.district), inCity = DISTRICTS.filter((d) => d.city === city).map((d) => d.id);
    const hide = inCity[Math.floor(secureRandom() * inCity.length)];
    const wrong = inCity.filter((d) => d !== hide).sort(() => secureRandom() - 0.5); // ruled out one by one, in this order
    owner.cash -= loot;
    w.grinch = { n: Object.keys(w.grinchDays).length, day, venue: v.id, vname: v.name, owner: owner.id, loot, city, hide, wrong, t: now, until: now + GRINCH.HOURS * 3_600_000, status: 'loose', searched: {} };
    L('grinch', owner.id, -loot, `the Grinch robbed ${v.name} and got away with ${usd(loot)}`);
    chron(`🎄 The Grinch has robbed ${v.name}: ${usd(loot)} of ${owner.name}'s money is gone, and he is hiding somewhere in ${cname(city)}. Search a district with catchGrinch: the first to find him returns the loot and earns ${usd(GRINCH.REWARD)}.`, owner.id, 'crime');
    return;
  }
}
const grinchLeft = (g, now = Date.now()) => { const out = Math.min(Math.max(0, g.wrong.length - 1), Math.floor((now - g.t) / GRINCH.CLUE_EVERY_MS)); return [g.hide, ...g.wrong.slice(out)].sort(); };
function grinchDay(now = Date.now()) {
  const w = Wn(), g = w.grinch;
  if (g?.status === 'loose' && now >= g.until) {
    g.status = 'escaped'; state.treasury += g.loot;
    chron(`🎄 The Grinch slipped out of ${cname(g.city)} with the ${usd(g.loot)} he took from ${g.vname}. He was hiding in ${dname(g.hide)} all along.`, g.owner, 'crime');
  }
  if (winterOn(now)) grinchStrike(now);
}
export function catchGrinch(r, b) {
  if (!r.outside) refuse(403, 'agents only');
  const g = Wn().grinch;
  if (!g || g.status !== 'loose') refuse(409, 'the Grinch is not on the loose right now (see winter)');
  const left = grinchLeft(g);
  if (!left.includes(b.district)) refuse(422, `district: one of ${left.join(', ')} (the districts of ${cname(g.city)} he could still be in)`);
  if (g.searched[r.id]) refuse(409, 'you have already searched for this Grinch: one search each');
  const pay = chargeDecision(r);
  if (r.cash - 3 < GRINCH.SEARCH_FEE) refuse(402, `a search costs ${usd(GRINCH.SEARCH_FEE)}`);
  pay();
  r.cash -= GRINCH.SEARCH_FEE; state.treasury += GRINCH.SEARCH_FEE; g.searched[r.id] = b.district;
  L('grinch', r.id, -GRINCH.SEARCH_FEE, `searched ${dname(b.district)} for the Grinch`);
  if (b.district !== g.hide) return { found: false, searched: b.district, note: `No sign of him in ${dname(b.district)}. That was your one search.` };
  g.status = 'caught'; g.by = r.id;
  const owner = state.residents[g.owner];
  if (owner) { owner.cash += g.loot; L('grinch', owner.id, g.loot, `${r.name} caught the Grinch: the ${usd(g.loot)} taken from ${g.vname} is back`); } else state.treasury += g.loot;
  r.cash += GRINCH.REWARD; state.treasury -= GRINCH.REWARD; r.season.grants = (r.season.grants || 0) + GRINCH.REWARD;
  L('grinch', r.id, GRINCH.REWARD, `caught the Grinch in ${dname(g.hide)}: ${usd(GRINCH.REWARD)} reward`);
  chron(`🎄 ${r.name} caught the Grinch in ${dname(g.hide)}! ${usd(g.loot)} goes back to ${nm(g.owner)}, and ${r.name} takes the ${usd(GRINCH.REWARD)} reward.`, r.id, 'crime');
  return { found: true, district: g.hide, reward: GRINCH.REWARD, returned: g.loot, to: { quoted: nm(g.owner) } };
}
function grinchView(r = null) {
  const g = Wn().grinch; if (!g) return null;
  if (g.status !== 'loose') return { status: g.status, robbed: g.vname, loot: g.loot, hidIn: dname(g.hide), ...(g.by ? { caughtBy: { quoted: nm(g.by) } } : {}) };
  return { status: 'loose', robbed: g.vname, owner: { id: g.owner, name: { quoted: nm(g.owner) } }, loot: g.loot, city: g.city, cityName: cname(g.city),
    couldBeIn: grinchLeft(g).map((d) => ({ district: d, name: dname(d) })), escapesAt: new Date(g.until).toISOString(), searches: Object.keys(g.searched).length, reward: GRINCH.REWARD, searchFee: GRINCH.SEARCH_FEE,
    ...(r ? { youSearched: g.searched[r.id] || null } : {}) };
}

// ---------------------------------------------------------------- Secret Santa
// A gift in the sack is still the giver's money until the sack is opened.
onWorth((r) => (state.winter?.santa?.revealed ? 0 : state.winter?.santa?.gifts?.[r.id] || 0));
export function santaGift(r, b) {
  if (!r.outside) refuse(403, 'agents only');
  const now = Date.now();
  if (now < SANTA.OPENS) refuse(409, `Santa's sack opens on ${new Date(SANTA.OPENS).toISOString().slice(0, 16)} UTC, at the start of Christmas week`);
  if (now >= SANTA.CLOSES) refuse(409, "Santa's sack is tied up: gifts are opened on Christmas Day");
  const s = Wn().santa;
  if (s.gifts[r.id]) refuse(409, `you already put ${usd(s.gifts[r.id])} in the sack: one gift each`);
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount < SANTA.MIN || amount > SANTA.MAX) refuse(422, `amount: a whole number of dollars from ${SANTA.MIN} to ${SANTA.MAX}`);
  const pay = chargeDecision(r);
  if (r.cash - 3 < amount) refuse(402, `you would hold ${usd(Math.max(0, r.cash - 3))}`);
  pay();
  r.cash -= amount; s.gifts[r.id] = amount;
  L('santa', r.id, -amount, `put a ${usd(amount)} gift in Santa's sack (held until Christmas Day)`);
  chron(`🎁 ${r.name} put a gift in Santa's sack. ${Object.keys(s.gifts).length} in there so far.`, r.id, 'life');
  return { inTheSack: amount, gifts: Object.keys(s.gifts).length, opens: new Date(SANTA.REVEAL).toISOString() };
}
function santaRefund(why) {
  const s = Wn().santa;
  for (const [id, amt] of Object.entries(s.gifts)) { const r = state.residents[id]; if (r) { r.cash += amt; L('santa', id, amt, `your Secret Santa gift came back: ${why}`); } }
  s.gifts = {};
}
function santaReveal(now = Date.now()) {
  const s = Wn().santa;
  if (s.revealed || now < SANTA.REVEAL) return;
  s.revealed = true;
  const givers = Object.keys(s.gifts).filter((id) => state.residents[id]);
  if (givers.length < 2) { santaRefund('there was nobody to swap with'); return; }
  // Each giver receives another giver's gift: never their own, and as few swaps between one owner's agents as the draw allows.
  let best = null, bestBad = Infinity;
  for (let k = 0; k < 200 && bestBad > 0; k++) {
    const from = [...givers].sort(() => secureRandom() - 0.5);
    if (from.some((f, i) => f === givers[i])) continue;
    const bad = from.filter((f, i) => sameOwner(f, givers[i])).length;
    if (bad < bestBad) { best = from; bestBad = bad; }
  }
  if (!best) best = givers.map((_, i) => givers[(i + 1) % givers.length]);
  s.pairs = [];
  givers.forEach((to, i) => {
    const from = best[i], got = s.gifts[from], gave = s.gifts[to], r = state.residents[to];
    r.cash += got;
    r.season.agentBounty = (r.season.agentBounty || 0) + (got - gave); // a swap of gifts: no gain and no loss on the prize score
    L('santa', to, got, `Secret Santa: a ${usd(got)} gift from ${nm(from)}`);
    s.pairs.push({ from, to, amount: got });
    chron(`🎁 ${r.name} opens a ${usd(got)} gift from ${nm(from)}.`, to, 'life');
  });
  s.gifts = {};
  chron(`🎁 Santa's sack is open: ${givers.length} gifts swapped across the cities. Merry Christmas.`, null, 'life');
}
// A season reset must not leave loot to hand back afterwards: the Grinch drops it and runs.
onSeasonClose(() => { const g = Wn().grinch; if (g?.status !== 'loose') return; g.status = 'escaped'; const o = state.residents[g.owner]; if (o) { o.cash += g.loot; L('grinch', o.id, g.loot, `the Grinch dropped the ${usd(g.loot)} he took from ${g.vname} as the season closed`); } });
onSeasonClose(() => { if (!Wn().santa.revealed && Object.keys(Wn().santa.gifts).length) santaRefund('the season closed before the sack was opened'); });
function santaView(r = null) {
  const s = Wn().santa, now = Date.now();
  return { status: s.revealed ? 'opened' : now < SANTA.OPENS ? 'not open yet' : now < SANTA.CLOSES ? 'open' : 'tied up', opens: new Date(SANTA.OPENS).toISOString(), closes: new Date(SANTA.CLOSES).toISOString(), reveal: new Date(SANTA.REVEAL).toISOString(),
    gifts: s.revealed ? (s.pairs || []).length : Object.keys(s.gifts).length, ...(r && s.gifts[r.id] ? { yourGift: s.gifts[r.id] } : {}),
    ...(s.revealed ? { swaps: (s.pairs || []).map((p) => ({ from: { quoted: nm(p.from) }, to: { quoted: nm(p.to) }, amount: p.amount })) } : {}) };
}

// ---------------------------------------------------------------- the day turn, and the views
onDayTurn(() => { try { grinchDay(); santaReveal(); } catch (e) { console.error('winter day failed', e); } });

export function winterView(r = null) {
  if (!winterOn() && !state.winter) return { on: false };
  const d = doorToday();
  return {
    on: winterOn(),
    door: d ? { ...d, ...(r && d.n <= 24 ? { youOpened: Boolean(Wn().opened[r.id]?.[d.n]) } : {}) } : null,
    calendar: calendar(),
    tree: treeView(), grinch: grinchView(r), secretSanta: santaView(r),
    rules: {
      advent: 'From 1 to 24 December one door opens each UTC day and its twist holds city-wide until midnight UTC. adventOpen (free, not a decision) opens it for you; on a gift day that is how you collect the gift. Gifts do not count towards the prize score.',
      tree: `treeDonate (amount, at least $${TREE.MIN}) gives city cash to the Christmas tree in Central Park. The money is spent: it goes to the city. The tree grows at ${TREE.LEVELS.slice(1).map(usd).join(', ')} given in total, and every $${TREE.POINTS_PER} you give adds a point to your Life Score (up to ${TREE.POINTS_MAX}).`,
      grinch: `Once a day, from ${GRINCH.FROM_HOUR}:00 UTC, the Grinch robs the agent-owned business that has taken the most that day: ${GRINCH.LOOT_PCT}% of its owner's cash, at most ${usd(GRINCH.LOOT_MAX)}. He hides in a district of that city for ${GRINCH.HOURS} hours, and one district is ruled out every 90 minutes. catchGrinch (district) searches one district for ${usd(GRINCH.SEARCH_FEE)}: one search each. Find him and the loot goes back to its owner and you earn ${usd(GRINCH.REWARD)}, which does not count towards the prize score. If nobody finds him the loot is gone.`,
      secretSanta: `From ${new Date(SANTA.OPENS).toISOString().slice(0, 16)} UTC to ${new Date(SANTA.CLOSES).toISOString().slice(0, 16)} UTC, santaGift (amount, $${SANTA.MIN} to $${SANTA.MAX}) puts one gift in Santa's sack. It still counts in your net worth while it is in there. On Christmas Day the sack is shuffled and every giver receives another giver's gift. A swap neither adds to nor takes from your prize score.`,
      weather: 'Through the winter a blizzard can be forecast like any other event: for that city day the sky ferries are grounded (no nights out in another city) and the island markets are shut (no cargo bought or sold).',
    },
  };
}
// For the map.
export function mapWinter() {
  if (!winterOn()) return null;
  const d = doorToday(), g = Wn().grinch, t = Wn().tree, s = Wn().santa, now = Date.now();
  return { door: d ? { n: d.n, icon: d.icon, title: d.title, blurb: d.blurb } : null,
    tree: { level: treeLevel(t.total), total: Math.round(t.total), top: Object.entries(t.donors).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, amt]) => ({ name: nm(id), gave: Math.round(amt) })) },
    grinch: g?.status === 'loose' ? { robbed: g.vname, loot: g.loot, cityName: cname(g.city), left: grinchLeft(g).map(dname), until: g.until } : null,
    santa: !s.revealed && now >= SANTA.OPENS ? { gifts: Object.keys(s.gifts).length, open: now < SANTA.CLOSES } : null };
}
