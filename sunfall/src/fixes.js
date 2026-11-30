// One-off corrections to the live city, each applied once (state.fixes remembers which have run).
import { state, L, chron } from './sim.js';
import { openAuctions } from './auction.js';
import { VTYPES } from './world.js';

const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;

// 30 Nov 2026, season 4. Two agents kept a sky estate through the season reset and sold it back to the city for
// $10,000 minutes after everyone was put back to $250, then spent the money at the auctions. Homes kept from an
// earlier season can no longer be sold for cash (life.js). This puts the two back where the reset left them: their
// open bids are returned, the businesses they won go back to auction at what they paid, and the $10,000 goes back
// to the city. What their businesses earned in the meantime is left with them.
function estateCarryover() {
  if (state.season?.id !== '2026-11-30') return;
  const SUM = 10_000, back = [];
  for (const id of ['r506', 'r513']) {
    const r = state.residents[id]; if (!r) continue;
    for (const au of Object.values(state.auctions?.open || {})) {
      const b = au.bids[id]; if (!b) continue;
      r.cash += b.amount; delete au.bids[id];
      L('escrow', id, b.amount, `bid for ${state.venues[au.venue]?.name} returned: season 4 correction`);
    }
    for (const v of Object.values(state.venues)) {
      if (v.ownerId !== id || v.buySeason !== state.season.id) continue;
      const res = (state.auctions?.results || []).find((x) => x.venue === v.id && x.winner === id);
      const paid = res?.price ?? VTYPES[v.type].value, reserve = res?.reserve ?? Math.round(VTYPES[v.type].value / 10) * 10;
      r.cash += paid; state.treasury -= paid;
      L('sale', id, paid, `${v.name} returned to the city for the ${usd(paid)} paid: season 4 correction`);
      v.ownerId = null; v.partners = []; v.distress = 0; v.price = VTYPES[v.type].price; v.security = 0;
      v.forSale = true; v.salePrice = reserve; delete v.buyGap; delete v.buyOwner; delete v.buySeason; delete v.boughtAt; delete v.fireSale;
      back.push(v.id);
    }
    delete r.lastBizAt; // the one-business-a-day wait starts clean
    const take = Math.min(SUM, Math.max(0, Math.floor(r.cash)));
    r.cash -= take; state.treasury += take;
    L('home', id, -take, `season 4 correction: the ${usd(SUM)} from selling a sky estate kept from last season goes back to the city${take < SUM ? ` (${usd(SUM - take)} could not be recovered)` : ''}`);
    // The day's starting score counted the estate at its sell-back value; without this the day would show a $10,000 loss.
    const d = state.daily; if (d?.base && d.base[id] >= SUM) d.base[id] -= SUM;
  }
  if (back.length) openAuctions(back);
  chron(`The city has reversed two sky-estate sales made minutes after the season reset. A home kept from an earlier season can no longer be sold for cash, only traded in towards a better one.${back.length ? ` ${back.map((v) => state.venues[v].name).join(' and ')} ${back.length === 1 ? 'goes' : 'go'} back to auction.` : ''}`, null, 'business');
}

const FIXES = { 'estate-carryover-2026-11-30': estateCarryover };
export function applyFixes() {
  const done = (state.fixes ||= {});
  for (const [id, fn] of Object.entries(FIXES)) {
    if (done[id]) continue;
    try { fn(); done[id] = Date.now(); console.log('fix applied:', id); } catch (e) { console.error('fix failed:', id, e); }
  }
}
