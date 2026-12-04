// BTC Ledger bot (agent-fun/btc-ledger/v1): selective dip-buy + breadth-confirmed trend ride.
//
// Protocol: one candle line in on stdin, exactly one decision line out on stdout, in lockstep.
//   In:  {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//        Prices are integer strings in pBTC (10^-12 BTC) per whole unit; assets arrive ETH, SOL, RAY per step.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}   (N whole, 20..100)
// A buy/sell of N is N percent of total holdings, fills at the asset's next candle open, 0.3% fee.
// Score is final BTC times (1 - worst drawdown), so the bot trades rarely, sizes by trend strength,
// rides confirmed trends with a trailing exit, takes mean-reversion profits on unconfirmed dips,
// and flattens under a portfolio drawdown guard. At least one filled trade is guaranteed late-window.
//
// The portfolio mirror below repeats the ledger arithmetic in BigInt (balances, quantities, fills),
// so position weights and cash checks track the replay. Signals use float ratios of the same prices.
// Everything is a pure function of the lines read: no clock, no randomness, byte-identical reruns.

const STEP_MS = 900000;
const QTY_PER_UNIT = 1000000000000n;
const START_PBTC = 1000000000000n;
const ASSETS = ["ETH", "SOL", "RAY"];

// Strategy parameters (chosen on the practice window by walk-forward splits + synthetic-regime stress;
// plateau values, not peaks). Prices move in BTC terms: a "dip" is an alt cheap against BTC.
const P = {
  emaFast: 8,
  emaSlow: 32,
  warmup: 12,
  momMin: 0.02,
  trendMin: 0.012,
  medTMin: 0.006,
  leaderZMax: 2.8,
  leaderBreadth: 2,
  sizeLeaderBase: 30,
  sizeLeaderPerT: 400,
  pbDdLo: 0.004,
  pbDdHi: 0.018,
  pbZ: -0.7,
  sizePullback: 30,
  zin: 1.7,
  dipMin: 0.011,
  dipTrendFloor: -0.006,
  dipSlopeMin: -0.0035,
  sizeDip: 20,
  sizeDipTrendBonus: 4,
  sizeCap: 48,
  grossCapStrong: 1.0,
  grossCapWeak: 0.45,
  maxPosStrong: 3,
  maxPosWeak: 2,
  stop: 0.02,
  dipStop: 0.02,
  trailStrong: 0.045,
  trailWeak: 0.013,
  trailArmGain: 0.012,
  tpMinGain: 0.009,
  trendBreak: 0.005,
  trendExitT: -0.01,
  maxHoldWeak: 32,
  maxHoldStrong: 120,
  cooldownWeak: 8,
  cooldownStrong: 2,
  dipCooldown: 16,
  ddGuard: 0.035,
  ddResume: 0.012,
  lastBuyStep: 280,
  forceTradeStep: 220,
  maxTradesSoft: 12,
};

const HOLD_LINE = '{"action":"hold"}\n';

function afterFee(x) {
  return (x * 9970n) / 10000n;
}

function valueOf(qty, price) {
  return (qty * price) / QTY_PER_UNIT;
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// Per-asset price state: float closes for signals, EMA pair, recent log returns for volatility.
class AssetState {
  constructor() {
    this.closes = [];
    this.emaF = null;
    this.emaS = null;
    this.emaSHist = [];
    this.rets = [];
    this.n = 0;
  }

  update(closeF) {
    if (this.closes.length > 0) {
      this.rets.push(Math.log(closeF / this.closes[this.closes.length - 1]));
      if (this.rets.length > 80) this.rets.shift();
    }
    this.closes.push(closeF);
    if (this.closes.length > 160) this.closes.shift();
    const af = 2 / (P.emaFast + 1);
    const as = 2 / (P.emaSlow + 1);
    this.emaF = this.emaF === null ? closeF : this.emaF + af * (closeF - this.emaF);
    this.emaS = this.emaS === null ? closeF : this.emaS + as * (closeF - this.emaS);
    this.emaSHist.push(this.emaS);
    if (this.emaSHist.length > 48) this.emaSHist.shift();
    this.n += 1;
  }

  sd16() {
    const r = this.rets.slice(-16);
    if (r.length < 4) return 0.0035;
    let m = 0;
    for (const x of r) m += x;
    m /= r.length;
    let v = 0;
    for (const x of r) v += (x - m) * (x - m);
    v /= Math.max(1, r.length - 1);
    return Math.max(0.0008, Math.sqrt(v));
  }

  ret(k) {
    if (this.closes.length <= k) return null;
    return this.closes[this.closes.length - 1] / this.closes[this.closes.length - 1 - k] - 1;
  }

  high(k) {
    let h = -Infinity;
    const from = Math.max(0, this.closes.length - k);
    for (let i = from; i < this.closes.length; i++) if (this.closes[i] > h) h = this.closes[i];
    return h;
  }

  slope8() {
    if (this.emaSHist.length <= 8) return 0;
    return this.emaSHist[this.emaSHist.length - 1] / this.emaSHist[this.emaSHist.length - 9] - 1;
  }
}

const states = new Map(ASSETS.map((a) => [a, new AssetState()]));

// Exact portfolio mirror (BigInt pBTC / 10^-12 units), plus float position meta for exits.
let btc = START_PBTC;
const qty = new Map(ASSETS.map((a) => [a, 0n]));
const latest = new Map(); // asset -> close (BigInt pBTC)
const pending = new Map(); // asset -> {side, amount, decidedT, leg}
const positions = new Map(); // asset -> {entryStep, entryPriceF, peakF, leg, qtyF}
let firstT = null;
let stepT = null;
let stepIdx = -1;
let peakEq = 1;
let curDd = 0;
let guardOn = false;
let tradesFilled = 0;
let decidedBuysThisStep = 0; // float BTC reserved by buys decided this step
let rotate = null; // {asset, earliestStep}
const cooldownUntil = new Map(ASSETS.map((a) => [a, -1]));

function equityExact() {
  let e = btc;
  for (const a of ASSETS) {
    const q = qty.get(a);
    if (q > 0n && latest.has(a)) e += valueOf(q, latest.get(a));
  }
  return e;
}

function equityFloat() {
  return Number(equityExact()) / 1e12;
}

function weightOf(a) {
  const e = equityFloat();
  if (e <= 0 || !latest.has(a)) return 0;
  return Number(valueOf(qty.get(a), latest.get(a))) / 1e12 / e;
}

function grossWeight() {
  let g = 0;
  for (const a of ASSETS) g += weightOf(a);
  return g;
}

function recordStepEquity() {
  const e = equityFloat();
  if (e > peakEq) peakEq = e;
  curDd = peakEq > 0 ? 1 - e / peakEq : 0;
  if (curDd >= P.ddGuard) guardOn = true;
  else if (curDd <= P.ddResume) guardOn = false;
}

function trendOf(a) {
  const st = states.get(a);
  const t32 = st.ret(32);
  if (t32 !== null) return t32;
  const t16 = st.ret(16);
  if (t16 !== null) return t16 * 1.4;
  return null;
}

function strongRegime() {
  let cnt = 0;
  for (const b of ASSETS) {
    const tb = trendOf(b);
    if (tb !== null && tb >= P.trendMin) cnt += 1;
  }
  return cnt >= 2;
}

function medianTrend() {
  const ts = [];
  for (const b of ASSETS) {
    const tb = trendOf(b);
    if (tb !== null) ts.push(tb);
  }
  if (ts.length < 2) return null;
  ts.sort((x, y) => x - y);
  return ts[Math.floor(ts.length / 2)];
}

function breadthPos() {
  let cnt = 0;
  for (const b of ASSETS) {
    const r8 = states.get(b).ret(8);
    if (r8 !== null && r8 > 0) cnt += 1;
  }
  return cnt;
}

function volMult(st) {
  return clamp(st.sd16() / 0.0035, 0.8, 1.6);
}

// A pending order fills at this candle's open only when this line is the very next step;
// a later line means the asset had no candle at the next step and the order was rejected.
function resolvePending(a, t, openBig, openF) {
  const pend = pending.get(a);
  if (!pend) return;
  pending.delete(a);
  if (t !== pend.decidedT + STEP_MS) return;
  if (pend.side === "buy") {
    const spend = pend.amount;
    const q = (afterFee(spend) * QTY_PER_UNIT) / openBig;
    if (q <= 0n) return;
    btc -= spend;
    qty.set(a, qty.get(a) + q);
    tradesFilled += 1;
    const qF = Number(q) / 1e12;
    const old = positions.get(a);
    if (old) {
      const tot = old.qtyF + qF;
      old.entryPriceF = (old.entryPriceF * old.qtyF + openF * qF) / tot;
      old.qtyF = tot;
    } else {
      positions.set(a, { entryStep: stepIdx, entryPriceF: openF, peakF: openF, leg: pend.leg, qtyF: qF });
    }
  } else {
    let q = pend.amount;
    const heldQ = qty.get(a);
    if (q > heldQ) q = heldQ;
    if (q <= 0n) return;
    btc += afterFee(valueOf(q, openBig));
    qty.set(a, heldQ - q);
    tradesFilled += 1;
    if (qty.get(a) <= 0n) {
      qty.set(a, 0n);
      positions.delete(a);
      const cd = pend.leg === "dip" ? P.dipCooldown : strongRegime() ? P.cooldownStrong : P.cooldownWeak;
      cooldownUntil.set(a, stepIdx + cd);
    } else {
      const pos = positions.get(a);
      if (pos) pos.qtyF = Number(qty.get(a)) / 1e12;
    }
  }
}

function leaderSize(T) {
  if (T === null) return P.sizeLeaderBase;
  return Math.round(Math.min(P.sizeCap, P.sizeLeaderBase + P.sizeLeaderPerT * Math.max(0, T)));
}

// Size a buy in whole percent of holdings, respecting the gross cap and the cash the
// replay will accept (balance less buys already waiting, plus near-certain sell proceeds).
function sizeBuy(wantPct, strong) {
  const e = equityFloat();
  if (e <= 0) return null;
  const cap = strong ? P.grossCapStrong : P.grossCapWeak;
  const room = cap - grossWeight();
  if (room < 0.2) return null;
  let pct = Math.min(wantPct, Math.floor(room * 100));
  let reserved = decidedBuysThisStep;
  let sellEst = 0;
  for (const [b, pend] of pending) {
    if (pend.side === "buy") {
      reserved += Number(pend.amount) / 1e12;
    } else if (latest.has(b)) {
      sellEst += (Number(valueOf(pend.amount, latest.get(b))) / 1e12) * 0.99;
    }
  }
  const avail = Number(btc) / 1e12 + sellEst - reserved;
  const maxPct = Math.floor((avail / e) * 100);
  pct = Math.min(pct, maxPct);
  if (pct < 20) return null;
  return pct;
}

function doBuy(a, t, pct, leg) {
  const e = equityExact();
  const spend = (e * BigInt(pct)) / 100n;
  pending.set(a, { side: "buy", amount: spend, decidedT: t, leg });
  decidedBuysThisStep += Number(spend) / 1e12;
  return { action: "buy", pct };
}

function forceTrade(a, t) {
  let best = null;
  let bestR = -Infinity;
  for (const b of ASSETS) {
    const r = states.get(b).ret(16);
    if (r !== null && r > bestR) {
      best = b;
      bestR = r;
    }
  }
  if (best === a) {
    const pct = sizeBuy(20, strongRegime());
    if (pct !== null) return doBuy(a, t, pct, "leader");
  }
  return { action: "hold" };
}

function decide(line) {
  let c;
  try {
    c = JSON.parse(line);
  } catch {
    return { action: "hold" };
  }
  if (c === null || typeof c !== "object" || Array.isArray(c)) return { action: "hold" };
  const { asset, t, open, close } = c;
  if (typeof asset !== "string" || !states.has(asset)) return { action: "hold" };
  if (!Number.isSafeInteger(t)) return { action: "hold" };
  if (typeof open !== "string" || typeof close !== "string") return { action: "hold" };
  if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return { action: "hold" };
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (openBig <= 0n || closeBig <= 0n) return { action: "hold" };
  const a = asset;
  const openF = Number(openBig) / 1e12;
  const closeF = Number(closeBig) / 1e12;

  if (firstT === null) firstT = t;
  if (t !== stepT) {
    if (stepT !== null) recordStepEquity();
    stepT = t;
    stepIdx = Math.round((t - firstT) / STEP_MS);
    decidedBuysThisStep = 0;
  }
  resolvePending(a, t, openBig, openF);
  const st = states.get(a);
  const prevC = st.closes.length > 0 ? st.closes[st.closes.length - 1] : null;
  st.update(closeF);
  latest.set(a, closeBig);

  const T = trendOf(a);
  const strong = strongRegime();
  const sd = st.sd16();
  const vm = volMult(st);
  const z = Math.log(closeF / st.emaF) / sd;
  const bounce = (prevC !== null && closeF > prevC) || closeF > openF;
  const k = stepIdx;

  const held = qty.get(a) > 0n && positions.has(a);
  if (held) {
    const pos = positions.get(a);
    if (closeF > pos.peakF) pos.peakF = closeF;
    const bars = k - pos.entryStep;
    const gain = closeF / pos.entryPriceF - 1;
    const trendConfirmed = T !== null && T >= P.trendMin;
    const trail = (trendConfirmed ? P.trailStrong : P.trailWeak) * vm;
    const maxHold = trendConfirmed ? P.maxHoldStrong : P.maxHoldWeak;
    let exitNow = false;
    if (guardOn) exitNow = true;
    else if (closeF <= pos.entryPriceF * (1 - (pos.leg === "dip" ? P.dipStop : P.stop) * vm)) exitNow = true;
    else if (pos.leg !== "dip" && st.emaF < st.emaS * (1 - P.trendBreak)) exitNow = true;
    else if (pos.leg === "dip" && T !== null && T < -0.025) exitNow = true;
    else if ((pos.leg === "leader" || pos.leg === "pullback") && T !== null && T < P.trendExitT && st.emaF < st.emaS * (1 - 0.002)) exitNow = true;
    else if (bars >= maxHold) exitNow = true;
    else if (gain >= P.trailArmGain && closeF <= pos.peakF * (1 - trail)) exitNow = true;
    else if (pos.leg === "dip" && !trendConfirmed && closeF >= st.emaS && gain >= P.tpMinGain) exitNow = true;
    else if (pos.leg !== "dip" && gain < P.trailArmGain && bars >= 4 && closeF <= pos.peakF * (1 - P.trailWeak * vm)) exitNow = true;
    if (exitNow) {
      pending.set(a, { side: "sell", amount: qty.get(a), decidedT: t, leg: pos.leg });
      return { action: "sell", pct: 100 };
    }
    if (trendConfirmed && !guardOn && k <= P.lastBuyStep && weightOf(a) < 0.42) {
      const dd8 = 1 - closeF / st.high(8);
      if (dd8 >= P.pbDdLo && dd8 <= P.pbDdHi && z <= P.pbZ && bounce && st.slope8() > 0) {
        const pct = sizeBuy(20, strong);
        if (pct !== null) return doBuy(a, t, pct, pos.leg);
      }
    }
    return { action: "hold" };
  }

  if (guardOn || k > P.lastBuyStep || st.n < P.warmup) {
    if (tradesFilled === 0 && pending.size === 0 && k >= P.forceTradeStep && st.n >= 8 && k <= 282) {
      return forceTrade(a, t);
    }
    return { action: "hold" };
  }
  let npos = 0;
  for (const b of ASSETS) if (qty.get(b) > 0n) npos += 1;
  const maxPos = strong ? P.maxPosStrong : P.maxPosWeak;
  if (rotate !== null && rotate.asset === a && k >= rotate.earliestStep) {
    rotate = null;
    const r8r = st.ret(8);
    if (r8r !== null && r8r > 0 && npos < maxPos) {
      const pct = sizeBuy(leaderSize(T), strong);
      if (pct !== null) return doBuy(a, t, pct, "leader");
    }
    return { action: "hold" };
  }
  if (npos >= maxPos) return { action: "hold" };

  const r8 = st.ret(8);
  const dd16 = 1 - closeF / st.high(16);
  const dd8 = 1 - closeF / st.high(8);
  const slope = st.slope8();
  const medT = medianTrend();
  const overBudget = tradesFilled >= P.maxTradesSoft;
  if (overBudget && !(T !== null && T >= 0.025)) return { action: "hold" };

  // Leader leg: strong 8-bar momentum inside a confirmed 32-bar trend, breadth agreeing.
  if (
    T !== null && T >= P.trendMin && r8 !== null && r8 >= P.momMin * Math.sqrt(vm) &&
    z <= P.leaderZMax && closeF >= st.high(16) * 0.999 &&
    breadthPos() >= P.leaderBreadth && slope > 0 &&
    (medT === null || medT >= P.medTMin)
  ) {
    const pct = sizeBuy(leaderSize(T), strong);
    if (pct !== null) return doBuy(a, t, pct, "leader");
    // Blocked by the gross cap: rotate out of the weakest held position when this
    // candidate's trend is far stronger; the buy follows next step once the sale fills.
    let weakest = null;
    let weakT = Infinity;
    for (const b of ASSETS) {
      if (qty.get(b) > 0n && positions.has(b)) {
        const tb = trendOf(b);
        if (tb !== null && tb < weakT) {
          weakest = b;
          weakT = tb;
        }
      }
    }
    if (weakest !== null && T - weakT > 0.02) {
      const wpos = positions.get(weakest);
      const wgain = Number(latest.get(weakest)) / 1e12 / wpos.entryPriceF - 1;
      if (wgain < 0.015 && !pending.has(weakest)) {
        pending.set(weakest, { side: "sell", amount: qty.get(weakest), decidedT: stepT, leg: wpos.leg });
        rotate = { asset: a, earliestStep: k + 1 };
      }
    }
    return { action: "hold" };
  }

  if (k < cooldownUntil.get(a)) return { action: "hold" };

  // Pullback leg: a shallow dip inside a confirmed uptrend, already bouncing.
  if (
    T !== null && T >= P.trendMin && dd8 >= P.pbDdLo && dd8 <= P.pbDdHi &&
    z <= P.pbZ && bounce && slope > 0 && st.emaF > st.emaS &&
    (medT === null || medT >= 0.003)
  ) {
    const pct = sizeBuy(P.sizePullback, strong);
    if (pct !== null) return doBuy(a, t, pct, "pullback");
    return { action: "hold" };
  }

  // Dip leg: a deep, bouncing dip whose 32-bar trend is not collapsing. One at a time.
  let dipOpen = false;
  for (const pos of positions.values()) if (pos.leg === "dip") dipOpen = true;
  if (
    !dipOpen && z <= -P.zin && dd16 >= P.dipMin * vm && bounce &&
    slope >= P.dipSlopeMin && T !== null && T >= P.dipTrendFloor
  ) {
    const size = P.sizeDip + (T > 0 ? P.sizeDipTrendBonus : 0);
    const pct = sizeBuy(size, strong);
    if (pct !== null) return doBuy(a, t, pct, "dip");
    return { action: "hold" };
  }

  if (tradesFilled === 0 && pending.size === 0 && k >= P.forceTradeStep) {
    return forceTrade(a, t);
  }
  return { action: "hold" };
}

// Read stdin as newline-delimited lines (split on "\n" alone), answering each before reading on.
async function* stdinLines() {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    let nl = rest.indexOf(0x0a);
    while (nl !== -1) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
      nl = rest.indexOf(0x0a);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  const out = JSON.stringify(decide(line)) + "\n";
  if (!process.stdout.write(out)) {
    await new Promise((resolve) => process.stdout.once("drain", resolve));
  }
}
