// Mono Week: what you spent each day of this week and where, in a Home Screen widget (Scriptable). Not made by monobank.
// It works by itself or next to Mono. Both use the same token, cards and purchases on this iPhone.
// Run it inside Scriptable to set it up. The token is kept only in this iPhone's Keychain and goes only to monobank.
// It only reads: no payments, no changes to the account.

const VERSION = "2026-12-22.7"
const API = "https://api.monobank.ua"
const HOME = "https://rickglobal95.github.io/MonoVibe/" // where Update gets a newer version, only when it is tapped
const TOKEN = "mono.token"
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR
const ZONE = "Europe/Kiev", UAH = 980
const REFRESH_MIN = 15
const PAUSE = 62 * 1000 // monobank answers each kind of request once in 60 seconds
const PAGE_OF = 500 // a fuller answer may be cut off, so the rest is asked for

const C = { bg: "#10161F", ink: "#F4F6FA", dim: "#9AA7B8", track: "#2A3443", card: "#1A2431", on: "#FFD166", more: "#FF7B6B", less: "#5BD68A", spent: "#FF7B6B", came: "#5BD68A" }
const col = (hex, a = 1) => new Color(hex, a)

// ---------- storage, only on this iPhone ----------
const fm = FileManager.local(), at = name => fm.joinPath(fm.libraryDirectory(), name)
const cachePath = at("mono-cache.json"), choicePath = at("mono-cards.json"), ranPath = at("mono-week-ran"), rulesPath = at("mono-transfers.json"), dayPath = at("mono-week-day.json"), namesPath = at("mono-week-names.json"), sharePath = at("mono-week-share")
function readFile(path, empty) {
  try { return fm.fileExists(path) ? JSON.parse(fm.readString(path)) : empty } catch (e) { return empty }
}
const readCache = () => readFile(cachePath, { broken: fm.fileExists(cachePath) })
const writeCache = c => { if (!c.broken) fm.writeString(cachePath, JSON.stringify(c)) } // Mono may be writing it right now: then nothing is changed
const readNames = () => readFile(namesPath, {}) // {id of a purchase: [time, shop]}
const readChoice = () => readFile(choicePath, null) // the ids of the cards that count
const writeChoice = ids => fm.writeString(choicePath, JSON.stringify(ids))
const readRules = () => readFile(rulesPath, {}) // {name of a transfer: true if it is own money, false if it counts}
const readToken = () => (Keychain.contains(TOKEN) ? Keychain.get(TOKEN) : null)
// ---------- days in Kyiv ----------
const hourNames = {}
function kyiv(ms) { // [day, hour] of this moment
  const h = Math.floor(ms / HOUR)
  if (!hourNames[h]) {
    const d = new Date(h * HOUR)
    hourNames[h] = [d.toLocaleDateString("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }), Number(d.toLocaleTimeString("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit" }).slice(0, 2)) % 24]
  }
  return hourNames[h]
}
const dayKey = ms => kyiv(ms)[0]
const addDays = (key, n) => new Date(Date.parse(key + "T12:00:00Z") + n * DAY).toISOString().slice(0, 10)
function dayStart(key) {
  const utc = Date.parse(key + "T00:00:00Z")
  for (const h of [2, 3]) { const [k, hour] = kyiv(utc - h * HOUR); if (k === key && hour === 0) return utc - h * HOUR }
  return utc - 2 * HOUR
}
const firstDay = key => key.slice(0, 8) + "01"
const nextMonth = first => firstDay(addDays(first, 31))
const lastMonth = first => firstDay(addDays(first, -1))
const yearOf = month => { const list = [month]; while (list.length < 12) list.unshift(lastMonth(list[0])); return list } // the last 12 months
const monday = key => addDays(key, -((new Date(key + "T12:00:00Z").getUTCDay() + 6) % 7))
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
const monthName = first => MONTHS[Number(first.slice(5, 7)) - 1]
const clock = ms => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: ZONE })

// ---------- monobank ----------
async function ask(path, token) {
  const r = new Request(API + path)
  r.timeoutInterval = 15
  if (token) {
    r.headers = { "X-Token": token }
    r.onRedirect = () => null // the token never follows to another address
  }
  const words = await r.loadString(), status = r.response.statusCode
  if (status === 200) return JSON.parse(words)
  const e = new Error(status === 429 ? "monobank asks to wait a minute" : `monobank answered ${status}`)
  e.wait = status === 429
  e.refused = status === 401 || status === 403
  throw e
}
async function readCards(token) {
  const j = await ask("/personal/client-info", token)
  if (!j || !Array.isArray(j.accounts)) throw new Error("monobank sent no cards")
  return {
    cards: j.accounts.map(a => ({ id: a.id, type: a.type, cur: a.currencyCode, raw: a.balance, own: a.balance - (a.creditLimit || 0), pan: ((a.maskedPan || [])[0] || a.iban || "").slice(-4), iban: a.iban })),
    jars: (j.jars || []).map(x => x.title).filter(t => t && t.trim().length > 1),
    boxes: (j.jars || []).map(x => ({ id: x.id, cur: x.currencyCode, raw: x.balance })),
  }
}
async function readRates() {
  const out = {}
  for (const r of await ask("/bank/currency")) if (r.currencyCodeB === UAH) out[r.currencyCodeA] = r.rateBuy || r.rateCross
  return out
}

// ---------- reading purchases ----------
// Kept of each: [id, time in seconds, amount, amount in the purchase's currency, kind of shop (MCC), sign, and of a transfer its name].
const OWN = 1, CANCELLED = 2, FROM_FOP = 3
const SHAPE = 3 // what is kept of a purchase. Both months are read again once if they were kept by an older version.
const nameOf = x => (x.description || "").replace(/^від:?\s+/i, "").replace(/\s+/g, " ").trim() || "Transfer"
const shopOf = x => (x.description || "").replace(/^скасування\.?\s*/i, "").replace(/\s+/g, " ").trim()
// Mono does not keep the shops' names, so a month with purchases of this week or this month without a name is read again.
const namesFrom = now => Math.min(dayStart(monday(dayKey(now))), dayStart(firstDay(dayKey(now))))
const nameless = (m, names, now) => m.x.some(x => x[1] * 1000 >= namesFrom(now) && !TRANSFER.has(x[4]) && !(x[0] in names))
function signOf(x, jars, cards) {
  const d = x.description || ""
  if (/^скасування/i.test(d)) return CANCELLED
  if (!TRANSFER.has(x.mcc)) return 0
  const other = x.counterIban && cards.find(c => c.iban === x.counterIban)
  if (other) return x.amount > 0 && other.type === "fop" ? FROM_FOP : OWN
  if (/^(на|з|зі|із) .*(картк|рахун)/i.test(d) && /(чорн|біл|платин|залізн|iron|жовт|дитяч|доларов|євро|валютн|фоп|єпідтримк)/i.test(d)) return x.amount > 0 && /фоп/i.test(d) ? FROM_FOP : OWN
  return jars.some(t => d.includes(t)) && /[«"“]|банк[аиуі]|поповнення|накопичен/i.test(d) ? OWN : 0
}
// A card whose purchases monobank does not give must not hold up the others: after a failure the rest goes first,
// and after 3 failures the card is left out and tried again twice a day.
const TRIES = 3
const failed = (t, k) => ((t && t.bad) || {})[k] || null
const leftOut = (t, k) => !!failed(t, k) && failed(t, k).n >= TRIES
// What to ask for next: [order, when it was last tried, card, the first day of the month]. What the numbers of now need comes first.
function nextReads(cache, cards, now) {
  const month = firstDay(dayKey(now)), before = lastMonth(month), jobs = [], names = readNames()
  for (const c of cards) {
    const t = (cache.tx || {})[c.id] || { m: {} }, cur = t.m[month], old = t.m[before]
    const add = (order, since, k) => {
      const f = failed(t, k)
      if (f && f.n >= TRIES && now - f.at < 12 * HOUR) return
      jobs.push([f && f.n >= TRIES ? 4 : order, f ? f.at : since, c, k])
    }
    if (!cur || cur.hole) add(0, t.at || 0, month)
    else if (t.raw !== c.raw) add(1, t.at || 0, month)
    else if (cur.v !== SHAPE || nameless(cur, names, now)) add(1.5, t.at || 0, month)
    if (!old || old.hole || old.upto < dayStart(month)) add(2, t.at || 0, before)
    else if (old.v !== SHAPE || nameless(old, names, now)) add(2.2, t.at || 0, before)
    if (cur && !cur.hole && t.raw === c.raw && now - cur.upto > 12 * HOUR) add(3, cur.upto, month)
  }
  // Transfers nothing explains yet: perhaps the money went to a jar or a card that was not chosen. Those are read too, only to find out.
  const all = allMoney(cache, cards, yearOf(month)), unknown = all.filter(x => x.name && !x.own && !x.side && !x.ruled && x.t >= dayStart(before))
  if (unknown.length) for (const c of sidesOf(cache, cards)) for (const [k, order, end] of [[month, 2.4, now], [before, 2.6, dayStart(month)]]) {
    const t = (cache.tx || {})[c.id] || { m: {} }, m = t.m[k], f = failed(t, k)
    const newest = unknown.reduce((n, x) => (x.t < end && x.t >= dayStart(k) ? Math.max(n, x.t) : n), 0)
    if (!newest || (m && !m.hole && (m.upto >= Math.min(end, newest + 5 * MIN) || (k === month && t.raw === c.raw)))) continue
    if (!f || f.n < TRIES || now - f.at >= 12 * HOUR) jobs.push([f && f.n >= TRIES ? 4 : order, f ? f.at : t.at || 0, c, k])
  }
  return jobs.sort((a, b) => a[0] - b[0] || a[1] - b[1])
}
async function readMonth(cache, token, card, first, now) {
  const t = (cache.tx = cache.tx || {})[card.id] = cache.tx[card.id] || { m: {} }
  try {
    await readPart(cache, token, card, first, now)
    if (t.bad) delete t.bad[first]
  } catch (e) {
    if (!e.wait) (t.bad = t.bad || {})[first] = { at: now, n: (failed(t, first) || { n: 0 }).n + 1 }
    e.refused = false // only the request for the balance tells whether the token is good
    throw e
  }
}
async function readPart(cache, token, card, first, now) {
  const t = cache.tx[card.id], m = t.m[first] || { x: [], upto: 0, hole: null }
  const start = dayStart(first), end = dayStart(nextMonth(first)), over = now >= end
  // Held amounts can still change for some days, so the newest days are read again each time.
  const names = readNames(), again = nameless(m, names, now) ? Math.min(m.upto - 5 * DAY, namesFrom(now)) : m.upto - 5 * DAY
  const from = m.hole ? m.hole[0] : Math.floor(Math.max(start, m.upto && m.v === SHAPE ? again : 0) / 1000), to = m.hole ? m.hole[1] : Math.floor((over ? end : now) / 1000) - (over ? 1 : 0)
  const list = await ask(`/personal/statement/${encodeURIComponent(card.id)}/${from}/${to}`, token)
  if (!Array.isArray(list)) throw new Error("monobank sent no purchases")
  const oldest = list.reduce((n, x) => Math.min(n, x.time), to), cut = list.length >= PAGE_OF && oldest > from && oldest < to, read = cut ? oldest : from
  const all = new Map(m.x.filter(x => x[1] < read || x[1] > to).map(x => [x[0], x]))
  for (const x of list) all.set(x.id, [x.id, x.time, x.amount, x.operationAmount, x.mcc, signOf(x, cache.jars || [], cache.cards || []), ...(TRANSFER.has(x.mcc) ? [nameOf(x)] : [])])
  m.x = [...all.values()]
  for (const x of list) if (!TRANSFER.has(x.mcc)) names[x.id] = [x.time, shopOf(x)]
  for (const id of Object.keys(names)) if (now - names[id][0] * 1000 > 40 * DAY) delete names[id]
  fm.writeString(namesPath, JSON.stringify(names))
  if (!m.hole) m.upto = over ? end : now
  m.v = SHAPE
  m.hole = cut ? [from, oldest] : null
  delete m.sum
  t.m[first] = m
  t.at = now
  if (over || m.hole) return
  // The newest purchase may reach the balance before the list. Then the list is read once more.
  const last = list.reduce((n, x) => (!n || x.time > n.time ? x : n), null)
  if (!last || last.balance === card.raw || t.tried === card.raw) t.raw = card.raw
  t.tried = card.raw
}
// The other cards and the jars. Their money is not counted.
const sidesOf = (cache, cards) => [...(cache.cards || []).filter(c => !cards.some(x => x.id === c.id)), ...(cache.boxes || [])]
const whole = (m, k) => !m.hole && m.v === SHAPE && m.upto >= dayStart(nextMonth(k)) // a month that is over and was read to its end
// A card gives no purchases from before it was made. So a month is also out if a later one was refused.
const outSince = (t, k, month) => { for (let x = k; x <= month; x = nextMonth(x)) if (leftOut(t, x)) return true; return false }
const chosen = (cache, choice) => (cache.cards || []).filter(c => !choice || choice.includes(c.id))

// One round: the balance, the rates if there is a foreign card, and one month of one card. Each only if monobank allows it already.
// What was read is kept at once. An error leaves the last good numbers as they are.
async function sync(cache, token) {
  const now = Date.now(), due = t => !t || now - t >= PAUSE || t > now
  const step = async (name, job) => {
    cache[name] = Date.now()
    writeCache(cache)
    try { await job(); cache.refused = null; return true } catch (e) {
      console.warn(`${name}: ${e.message}`)
      if (e.refused) cache.refused = Date.now()
      return false
    } finally { writeCache(cache) }
  }
  // A refused token is tried again only once an hour, or after a tap.
  if (cache.refused && now - cache.refused < HOUR && !args.widgetAction) return false
  let ok = true
  if (due(cache.cardsAsked)) ok = await step("cardsAsked", async () => { Object.assign(cache, await readCards(token)); cache.seen = Date.now() })
  if (!ok || cache.refused) return false // no internet or no token: the purchases would fail too
  const cards = chosen(cache, readChoice())
  if (cards.some(c => c.cur !== UAH) && (!cache.rates || now - (cache.ratesSeen || 0) > 6 * HOUR) && due(cache.ratesAsked)) {
    await step("ratesAsked", async () => { cache.rates = await readRates(); cache.ratesSeen = Date.now() })
  }
  const job = nextReads(cache, cards, now)[0]
  if (job && due(cache.monthAsked)) ok = await step("monthAsked", () => readMonth(cache, token, job[2], job[3], now)) && ok
  // Twelve months are kept. Of those before the last one only the transfers, and the sums of the rest.
  const month = firstDay(dayKey(now)), keep = yearOf(month)
  const kept = [...cards, ...sidesOf(cache, cards)]
  for (const [id, t] of Object.entries(cache.tx || {})) {
    if (!kept.some(c => c.id === id)) { delete cache.tx[id]; continue }
    for (const part of [t.m, t.bad || {}]) for (const k of Object.keys(part)) if (!keep.includes(k)) delete part[k]
    for (const [k, m] of Object.entries(t.m)) {
      if (k >= keep[10] || m.sum || !whole(m, k)) continue
      m.sum = [0, 0]
      for (const [, , amount, , mcc, sign] of m.x) if (!TRANSFER.has(mcc)) { if (isIncome(amount, mcc, sign)) m.sum[1] += amount; else m.sum[0] -= amount }
      m.x = m.x.filter(x => TRANSFER.has(x[4]))
    }
  }
  writeCache(cache)
  return ok
}

// ---------- groups of spending, from the kind of shop (MCC) ----------
const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const TRANSFER = new Set([4829, 6012, 6050, 6051, ...span(6536, 6540)])
const GROUPS = [
  ["Groceries", "cart.fill", [5411, 5412, 5422, 5441, 5451, 5462, 5499, 5921]],
  ["Cafes", "cup.and.saucer.fill", span(5811, 5814)],
  ["Transport", "car.fill", [4011, 4111, 4112, 4121, 4131, 4784, 4789, 5013, 5511, 5521, 5531, 5532, 5533, 5541, 5542, 5552, 5571, 5983, ...span(7511, 7549)]],
  ["Home", "house.fill", [780, 1520, 1711, 1731, 1740, 1750, 1761, 1771, 1799, 5021, 5039, 5072, 5074, 5200, 5211, 5231, 5251, 5261, ...span(5712, 5722), 5950, 6513, 7210, 7211, 7216, 7217, 7349, ...span(7622, 7641), 7699]],
  ["Bills", "bolt.fill", [4812, 4813, 4814, 4816, 4821, 4899, 4900, 6300, 9211, 9222, 9311, 9399]],
  ["Health", "cross.case.fill", [4119, 5047, 5122, 5912, 5975, 5976, ...span(8011, 8099)]],
  ["Beauty", "sparkles", [5977, 7230, 7297, 7298]],
  ["Shopping", "bag.fill", [742, 4215, 5045, 5065, 5094, 5111, 5131, 5137, 5139, 5192, 5193, 5262, 5300, 5309, 5310, 5311, 5331, 5399, ...span(5611, 5699), 5732, 5733, 5734, ...span(5931, 5949), ...span(5960, 5973), 5978, 5992, 5993, 5994, 5995, 5999, 7221, 7338, 7395, 9402]],
  ["Fun", "gamecontroller.fill", [5735, ...span(5815, 5818), 7829, 7832, 7833, 7841, ...span(7911, 7999)]],
  ["Travel", "airplane", [...span(3000, 3999), 4411, 4511, 4582, 4722, 7011, 7012, 7032, 7033]],
  ["Education", "graduationcap.fill", [...span(8211, 8299), 8351]],
  ["Charity", "heart.fill", [8398]],
  ["Cash", "banknote.fill", [6010, 6011]],
  ["Transfers", "arrow.left.arrow.right", [...TRANSFER]],
]
const groupOf = {}
GROUPS.forEach(([name, , codes]) => codes.forEach(c => { groupOf[c] = name }))
const SYMBOL = { Other: "ellipsis", Installments: "calendar", ...Object.fromEntries(GROUPS.map(([name, symbol]) => [name, symbol])) }

// ---------- numbers ----------
// Money back from a shop makes the spending smaller. Other money that comes in is income.
const isIncome = (amount, mcc, sign) => amount > 0 && sign !== CANCELLED && ["Other", "Transfers", "Cash"].includes(groupOf[mcc] || "Other")
// Everything that was read, and whether it only moved between own cards and jars. side: from a card that does not count, or a jar.
const SKIPPED = /«на зп»/i // a jar that stays out of the reports, and so does what is paid with the money taken from it
function allMoney(cache, counted, months) {
  const all = [], rules = readRules(), withFop = counted.some(c => c.type === "fop")
  for (const [side, list] of [[false, counted], [true, sidesOf(cache, counted)]]) for (const c of list) for (const k of months) {
    const m = ((cache.tx || {})[c.id] || { m: {} }).m[k]
    if (m) for (const [id, t, amount, inOther, mcc, sign, name] of m.x) {
      if (side && !TRANSFER.has(mcc)) continue
      all.push({ id, side, fop: c.type === "fop", card: c.id, cur: c.cur, t: t * 1000, amount, inOther, mcc, sign, name, own: sign === OWN || (sign === FROM_FOP && withFop) })
    }
  }
  // Money from one's own card or jar to another leaves and arrives within minutes. It is neither spending nor income.
  // Only money from a FOP that does not count stays income.
  const arrived = {}, slot = t => Math.floor(t / (5 * MIN))
  for (const y of all) if (y.amount > 0 && TRANSFER.has(y.mcc)) (arrived[slot(y.t)] = arrived[slot(y.t)] || []).push(y)
  for (const x of all) {
    if (x.amount >= 0 || !TRANSFER.has(x.mcc)) continue
    const i = slot(x.t), y = [i, i + 1, i - 1].flatMap(n => arrived[n] || []).find(y => !y.pair && y.card !== x.card && Math.abs(y.t - x.t) <= 5 * MIN &&
      ((y.cur === x.cur && y.amount === -x.amount) || y.amount === Math.abs(x.inOther) || Math.abs(y.inOther) === -x.amount))
    if (!y) continue
    x.own = y.pair = true
    if (!(x.side && x.fop)) y.own = true
  }
  // What a name was in the last two months, it was before too.
  const recent = dayStart(months[months.length - 2] || months[0]), seen = {}
  for (const x of all) if (x.name && !x.side && x.t >= recent) (seen[x.name] = seen[x.name] || []).push(x.own)
  for (const x of all) if (x.name && !x.side && x.t < recent && seen[x.name]) {
    x.known = true
    if (seen[x.name].every(Boolean)) x.own = true
  }
  for (const x of all) if (x.name && x.name in rules) { x.own = rules[x.name]; x.ruled = x.known = true }
  for (const x of all) if (x.name && SKIPPED.test(x.name)) {
    x.own = x.known = true
    if (x.side || x.amount <= 0) continue
    // Paid from the same card within ten minutes, and nearly the same amount.
    const off = y => Math.abs(y.amount + x.amount), paid = all.filter(y => !y.side && !y.own && y.card === x.card && y.amount < 0 && y.t >= x.t - MIN && y.t - x.t <= 10 * MIN && off(y) <= x.amount * 0.02).sort((a, b) => off(a) - off(b))[0]
    if (paid) paid.own = paid.known = true
  }
  return all
}
function numbers(cache, choice, now) {
  const cards = chosen(cache, choice), rate = cur => (cur === UAH ? 1 : (cache.rates || {})[cur])
  // raw: what can be spent, with the credit that is left. own: the same without the credit limit, so below 0 it is credit in use.
  const sumOf = f => (cards.length && cards.every(c => rate(c.cur) || !c.raw) ? cards.reduce((n, c) => n + f(c) * (rate(c.cur) || 0), 0) / 100 : null)
  const total = sumOf(c => c.raw), credit = sumOf(c => Math.max(0, -c.own))
  const today = dayKey(now), month = firstDay(today), before = lastMonth(month), tx = cache.tx || {}
  const read = c => { const m = tx[c.id] && tx[c.id].m[month]; return !!m && !m.hole }
  const out = cards.filter(c => !read(c) && leftOut(tx[c.id], month)), counted = cards.filter(c => !out.includes(c))
  const has = (k, whole) => counted.length > 0 && counted.every(c => {
    const m = tx[c.id] && tx[c.id].m[k]
    return m && !m.hole && rate(c.cur) && (!whole || m.upto >= dayStart(month))
  })
  const ready = has(month), readyOld = ready && has(before, true)

  const all = allMoney(cache, counted, yearOf(month)).filter(x => !x.side)
  // This counts spending, so money that comes in is left out. Money back from a shop makes the purchase itself smaller, on the day of the purchase.
  const names = readNames(), nameFor = x => (x.name || (names[x.id] || [])[1] || "").replace(/^скасування( списання)?\.?\s*/i, "").trim()
  const bought = all.filter(x => !x.own && x.amount < 0)
  for (const x of all.filter(x => !x.own && x.amount > 0 && !isIncome(x.amount, x.mcc, x.sign)).sort((a, b) => a.t - b.t)) {
    const name = nameFor(x).toLowerCase(), rest = y => -y.amount - (y.back || 0)
    const fits = name ? bought.filter(y => y.cur === x.cur && y.t <= x.t && rest(y) >= x.amount && nameFor(y).toLowerCase() === name).sort((a, b) => b.t - a.t) : []
    const y = fits.find(y => rest(y) === x.amount) || fits[0]
    if (y) y.back = (y.back || 0) + x.amount
  }
  // Payments in parts arrive as transfers. They get a group of their own, and the name of the shop or the thing.
  const PART = /^(щомісячний платіж|погашення наступного платежу|платіж)\s+/i
  const spent = bought.map(x => {
    const part = TRANSFER.has(x.mcc) && PART.test(nameFor(x)), name = part ? nameFor(x).replace(PART, "").replace(/[\s_-]*monomarket$/i, "") : nameFor(x)
    return { t: x.t, uah: (-x.amount - (x.back || 0)) / 100 * (rate(x.cur) || 0), group: part ? "Installments" : groupOf[x.mcc] || "Other", name: part ? name.charAt(0).toUpperCase() + name.slice(1) : name }
  })
  const sum = (from, to) => spent.reduce((n, x) => n + (x.t >= from && x.t < to ? x.uah : 0), 0)

  // The same part of yesterday, last week and last month: until the same time of day.
  const passed = now - dayStart(today), week = monday(today), upTo = key => Math.min(dayStart(key) + passed, dayStart(addDays(key, 1)))
  const same = before.slice(0, 8) + today.slice(8), monthEnd = addDays(month, -1), soon = now + 1
  const periods = [
    ["Today", "yesterday", dayStart(today), dayStart(addDays(today, -1)), upTo(addDays(today, -1))],
    ["Week", "last week", dayStart(week), dayStart(addDays(week, -7)), upTo(addDays(today, -7))],
    [monthName(month), monthName(before), dayStart(month), dayStart(before), same > monthEnd ? dayStart(month) : upTo(same)],
  ].map(([name, than, from, oldFrom, oldTo]) => {
    // In the first days of a month the week began in the last one.
    const known = from >= dayStart(month) ? ready : readyOld, knownOld = oldFrom >= dayStart(month) ? ready : readyOld
    return { name, than, now: known ? sum(from, soon) : null, was: known && knownOld ? sum(oldFrom, oldTo) : null }
  })
  // The purchases of a day by name, the biggest first.
  const listOf = (from, to) => {
    const by = {}
    for (const x of spent) {
      if (x.t < from || x.t >= to || x.uah < 0.5) continue
      const name = x.name || x.group, key = x.group + name.toLowerCase(), g = by[key] = by[key] || { name, group: x.group, t: 0, n: 0, uah: 0 }
      if (x.t > g.t) Object.assign(g, { t: x.t, name, group: x.group })
      g.n++
      g.uah += x.uah
    }
    return Object.values(by).sort((a, b) => b.uah - a.uah || b.t - a.t)
  }
  const days = Array.from({ length: 7 }, (_, i) => {
    const key = addDays(week, i), from = dayStart(key)
    return { key, name: WEEKDAYS[i], list: listOf(from, dayStart(addDays(key, 1))), today: key === today, uah: from > now || !(from >= dayStart(month) ? ready : readyOld) ? null : Math.max(0, sum(from, dayStart(addDays(key, 1)))) }
  })
  const jobs = nextReads(cache, cards, now)
  return { total, credit, periods: periods.slice(0, 2), days, ready, out: out.length, read: cards.filter(read).length, all: cards.length, left: jobs.filter(j => j[0] === 0 || j[0] === 2).length, checks: jobs.filter(j => j[0] % 1).length, moves: jobs.filter(j => j[0] > 2.3 && j[0] < 3).length }
}
const money = n => String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+$)/g, " ")

// ---------- drawing ----------
const fonts = { bold: s => Font.boldRoundedSystemFont(s), semibold: s => Font.semiboldSystemFont(s), regular: s => Font.systemFont(s) }
function canvas(w, h) {
  const dc = new DrawContext()
  dc.size = new Size(w, h)
  dc.opaque = false
  dc.respectScreenScale = true
  return dc
}
function fillRect(dc, x, y, w, h, r, hex) {
  if (w <= 0 || h <= 0) return
  const p = new Path(), k = Math.max(0, Math.min(r, w / 2, h / 2))
  p.addRoundedRect(new Rect(x, y, w, h), k, k)
  dc.addPath(p)
  dc.setFillColor(col(hex))
  dc.fillPath()
}
function write(dc, s, x, y, w, size, hex, weight) {
  dc.setFont(fonts[weight](size))
  dc.setTextColor(col(hex))
  dc.setTextAlignedCenter()
  dc.drawTextInRect(s, new Rect(x, y, w, size * 1.3))
}
// ---------- layout ----------
const short = n => (n < 999500 ? Math.round(n / 1000) + "k" : (n / 1e6).toFixed(1).replace(".0", "") + "M")
function text(parent, s, size, hex, weight = "regular") {
  const t = parent.addText(s)
  t.font = fonts[weight](size)
  t.textColor = col(hex)
  t.lineLimit = 1
  t.minimumScaleFactor = 0.6
  return t
}
function row(parent) {
  const s = parent.addStack()
  s.layoutHorizontally()
  s.centerAlignContent()
  return s
}
function line(parent, draw) {
  const s = row(parent)
  draw(s)
  s.addSpacer()
}
const lineText = (parent, ...a) => line(parent, s => text(s, ...a))
// An amount with a small yellow sign on the same baseline.
function amount(parent, n, size, sign, hex = C.ink) {
  const s = parent.addStack()
  s.layoutHorizontally()
  s.bottomAlignContent()
  text(s, n === null ? "–" : (Math.round(n) < 0 ? "−" : "") + money(n), size, n === null ? C.ink : hex, "bold")
  if (n === null) return
  s.addSpacer(size > 24 ? 5 : 3)
  const u = s.addStack()
  u.setPadding(0, 0, (size - sign) * 0.24, 0)
  text(u, "₴", sign, C.on, "bold")
}
// What can be spent, and smaller, the credit in use: on the same line, or under it in the small widget.
function hero(w, d, size, under) {
  const top = row(w)
  text(top, "Balance", 13, C.dim, "semibold")
  top.addSpacer()
  if (d.note) text(top, d.note[0], 12, d.note[1], "semibold")
  const used = Math.round(d.n.credit || 0), words = (s, big) => {
    text(s, "Credit used", big - 2.5, C.dim, "semibold")
    s.addSpacer(5)
    text(s, money(used), big, C.spent, "bold")
  }
  const s = w.addStack()
  s.layoutHorizontally()
  s.bottomAlignContent()
  amount(s, d.n.total, size, Math.round(size * 0.6))
  s.addSpacer()
  if (!used) return
  if (under) return line(w, r => words(r, 13.5))
  const c = s.addStack()
  c.bottomAlignContent()
  c.setPadding(0, 6, (size - 15) * 0.24, 0) // on the baseline of the balance
  words(c, 15)
}
// Only for older iOS or Scriptable there are no taps inside a widget.
const onTap = (stack, title, id) => { if (stack.setAction) stack.setAction(title, { id }) }
function dayBar(d, most, on, w, h) {
  const dc = canvas(w, h), v = Math.round(d.uah || 0), bw = Math.min(26, w - 8), bh = v ? Math.max(3, v / most * (h - 34)) : 3, y = h - 17 - bh
  fillRect(dc, (w - bw) / 2, y, bw, bh, v ? 4 : 1.5, !v ? (on ? C.dim : C.track) : on ? C.spent : "#A3524A")
  if (v) write(dc, v < 100000 ? money(v) : short(v), 0, y - 14, w, 9.5, C.ink, "semibold")
  write(dc, d.name[0], 0, h - 14.5, w, 10, d.today ? C.on : C.dim, d.today ? "bold" : "regular")
  return dc.getImage()
}
// The week: a bar for each day, and below them what was bought on one of the days. A tap on a bar chooses the day.
function weekView(root, d, { full, low, narrow, tall }) {
  const v = root.addStack(), clear = col(C.bg, 0.01), refresh = s => { s.backgroundColor = clear; if (!d.refused) onTap(s, "Refresh", "refresh") }
  v.layoutVertically()
  v.setPadding(14, 16, 14, 16)
  const top = v.addStack()
  top.layoutVertically()
  refresh(top)
  hero(top, d, (narrow ? 28 : low ? 32 : 36) + (tall ? 4 : 0))
  v.addSpacer(7)

  const c = v.addStack(), high = (narrow ? 104 : low ? 112 : 124) + (tall ? 46 : 0), bh = high - 38, week = d.n.periods[1]
  c.layoutVertically()
  c.size = new Size(full, high)
  c.backgroundColor = col(C.card)
  c.cornerRadius = 13
  c.setPadding(8, 8, 5, 8)
  const head = row(c)
  head.setPadding(0, 2, 0, 2)
  if (!d.refused) onTap(head, "Refresh", "refresh")
  text(head, week.name, 12, C.dim, "semibold")
  head.addSpacer(6)
  text(head, week.now === null ? "–" : money(week.now), 18, week.now === null ? C.ink : C.spent, "bold")
  head.addSpacer()
  c.addSpacer()
  if (!d.n.ready) {
    lineText(c, d.n.out && d.n.out === d.n.all ? "monobank gives no purchases now" : "Reading your purchases" + (d.n.all > 1 ? `, ${d.n.read} of ${d.n.all}` : ""), 13, C.dim)
    c.addSpacer()
    v.addSpacer()
    return
  }
  const days = d.n.days, day = days.find(x => x.key === d.day.key && x.uah !== null) || days.find(x => x.today), most = Math.max(1, ...days.map(x => x.uah || 0))
  const bars = row(c), bw = Math.floor((full - 16 - 6 * 3) / 7)
  bars.spacing = 3
  for (const x of days) {
    const b = bars.addStack(), on = x === day
    b.size = new Size(bw, bh)
    b.cornerRadius = 8
    b.backgroundColor = on ? col(C.track) : col(C.card, 0.01)
    b.addImage(dayBar(x, most, on, bw, bh)).imageSize = new Size(bw, bh)
    if (x.uah !== null) onTap(b, x.name, `day:${x.key}:0`)
  }

  // The day by category. A tap on a category lists what was bought, a tap on the line above goes back.
  const sums = {}
  for (const g of day.list) sums[g.group] = (sums[g.group] || 0) + g.uah
  const cat = sums[d.day.cat] ? d.day.cat : "", list = cat ? day.list.filter(g => g.group === cat) : Object.entries(sums).map(([group, uah]) => ({ group, uah })).sort((a, b) => b.uah - a.uah)
  const base = narrow ? 4 : low ? 5 : 6, rh = tall ? 30 : 24, side = 14, big = tall ? 1 : 0, fit = tall ? Math.floor((base * 24 + tall - 54) / rh) : base, long = list.length > fit, per = long ? fit - 1 : fit, page = long && d.day.page * per < list.length ? d.day.page : 0
  const go = (n, group) => `day:${day.key}:${n}${group ? ":" + group : ""}`, label = day.today ? "Today" : day.name
  const title = row(v)
  title.setPadding(8, 0, 2, 0)
  title.backgroundColor = clear
  if (cat) {
    onTap(title, "Back", go(0))
    text(title, "‹", 15, C.on, "bold")
    title.addSpacer(5)
  } else if (!d.refused) onTap(title, "Refresh", "refresh")
  text(title, label, 12, C.dim, "semibold")
  if (cat) {
    title.addSpacer(7)
    text(title, cat, 12.5, C.ink, "semibold")
  }
  title.addSpacer()
  text(title, money(cat ? sums[cat] : day.uah), 13.5, C.spent, "bold")
  if (!cat && list.length) title.addSpacer(side) // over the sums below, which have an arrow beside them
  if (!list.length) lineText(v, day.today ? "Nothing yet" : "Nothing spent", 13, C.dim)
  const start = g => {
    const s = row(v), dot = s.addStack(), sym = SFSymbol.named(SYMBOL[g.group]) || SFSymbol.named("ellipsis"), r = tall ? 26 : 22
    s.size = new Size(full, rh)
    s.backgroundColor = clear
    dot.size = new Size(r, r)
    dot.cornerRadius = r / 2
    dot.backgroundColor = col(C.track)
    dot.centerAlignContent()
    sym.applySemiboldWeight()
    const i = dot.addImage(sym.image)
    i.imageSize = new Size(12 + big * 2, 12 + big * 2)
    i.tintColor = col(C.on)
    s.addSpacer(9)
    return s
  }
  const purchase = (g, right) => {
    const s = start(g), room = narrow ? 18 : 24
    text(s, g.name.length > room ? g.name.slice(0, room - 1).trim() + "…" : g.name, 13 + big, C.ink, "semibold")
    s.addSpacer(7)
    text(s, g.n > 1 ? "×" + g.n : clock(g.t), 10.5 + big, C.dim)
    s.addSpacer()
    text(s, money(g.uah), 13.5 + big, C.ink, "bold")
    if (right) s.addSpacer(right)
    return s
  }
  for (const g of list.slice(page * per, page * per + per)) {
    if (cat) {
      purchase(g)
      continue
    }
    const s = start(g), name = 84 + big * 6
    onTap(s, g.group, go(0, g.group))
    const words = s.addStack(), bar = full - 22 - big * 4 - 9 - name - 60 - side, dc = canvas(bar, 7)
    words.size = new Size(name, 0)
    text(words, g.group, 13 + big, C.ink, "semibold")
    words.addSpacer()
    fillRect(dc, 0, 0, Math.max(7, bar * g.uah / list[0].uah), 7, 3.5, C.on)
    s.addImage(dc.getImage()).imageSize = new Size(bar, 7)
    s.addSpacer()
    text(s, money(g.uah), 13.5 + big, C.ink, "bold")
    const arrow = s.addStack()
    arrow.size = new Size(side, rh)
    arrow.centerAlignContent()
    arrow.addSpacer()
    text(arrow, "›", 14, C.dim, "semibold")
  }
  // The tall size has room below the categories for the biggest purchases of the day.
  const room = fit - list.length - 1
  if (tall && !cat && list.length && room > 0) {
    const h = row(v)
    h.setPadding(9, 0, 3, 0)
    text(h, "Biggest", 12, C.dim, "semibold")
    h.addSpacer()
    for (const g of day.list.slice(0, room)) onTap(purchase(g, side), g.group, go(0, g.group))
  }
  if (long) {
    const rest = list.slice((page + 1) * per), s = row(v)
    s.size = new Size(full, rh)
    s.backgroundColor = clear
    onTap(s, rest.length ? "More" : "Back to the first", go(rest.length ? page + 1 : 0, cat))
    s.addSpacer(31)
    text(s, rest.length ? `${rest.length} more` : "Back to the first", 12, C.on, "semibold")
    s.addSpacer()
    if (rest.length) text(s, money(rest.reduce((n, g) => n + g.uah, 0)), 12.5, C.dim, "bold")
    if (!cat) s.addSpacer(side)
  }
  v.addSpacer()
}

function message(words) {
  const w = new ListWidget()
  w.backgroundColor = col(C.bg)
  w.url = `scriptable:///run/${encodeURIComponent(Script.name())}`
  text(w, words, 14, C.ink, "semibold").lineLimit = 4
  return w
}
function buildWidget(family, d, now) {
  const root = new ListWidget()
  root.backgroundColor = col(C.bg)
  root.setPadding(0, 0, 0, 0)
  root.url = `scriptable:///run/${encodeURIComponent(Script.name())}${d.refused ? "" : "?show=" + family}`
  // Until everything is read, monobank is asked again as soon as it allows.
  root.refreshAfterDate = new Date(now + (d.n.left || d.n.checks ? 1.5 : REFRESH_MIN) * MIN)
  // Room between the paddings: iPhone SE and mini, the middle sizes, Plus and Max.
  const size = Device.screenSize(), sw = Math.min(size.width, size.height), narrow = sw <= 375, low = sw < 428
  const full = narrow ? 286 : sw >= 440 && sw < 600 ? 344 : sw >= 428 && sw < 600 ? 330 : 304
  // The tall size, nearly the whole screen, is the large one with this much more height.
  const tall = family === "extraLargePortrait" ? (narrow ? 174 : low ? 190 : sw >= 440 && sw < 600 ? 216 : 210) : 0
  if (!["small", "medium"].includes(family)) family = "large"
  if (family === "large") {
    weekView(root, d, { full, low, narrow, tall })
    return root
  }
  // The smaller sizes have no room for the days.
  const w = root.addStack()
  w.layoutVertically()
  w.setPadding(14, 16, 14, 16)
  w.backgroundColor = col(C.bg, 0.01) // not seen, but makes the gaps tappable too
  if (!d.refused) onTap(w, "Refresh", "refresh")
  hero(w, d, low ? 24 : 27, family === "small")
  w.addSpacer()
  for (const p of d.n.periods) {
    const s = row(w)
    text(s, p.name, 13, C.dim, "semibold")
    s.addSpacer(4)
    s.addSpacer()
    amount(s, p.now, narrow ? 15 : 17, 12, C.spent)
  }
  return root
}

// ---------- one run ----------
async function loadData() {
  const token = readToken(), cache = readCache(), action = (config.runsInWidget && args.widgetAction && args.widgetAction.id) || ""
  const before = cache.seen, chose = /^day:([\d-]{10}):(\d+)(?::([A-Za-z]+))?$/.exec(action), tapped = !!action && !chose
  if (chose) fm.writeString(dayPath, JSON.stringify({ key: chose[1], page: Number(chose[2]), cat: chose[3], at: Date.now() }))
  // A chosen day is shown at once from what is on this iPhone. The script runs again for the new picture, so that run asks nothing either.
  const day = readFile(dayPath, { at: 0 }), since = Date.now() - day.at
  if (token && !cache.broken && !(chose || (config.runsInWidget && !action && since >= 0 && since < 8000))) {
    await sync(cache, token)
    // No iCloud right now must not stop the widget.
    if (isShared()) try { writeShared(cache, Date.now()) } catch (e) { console.warn(`share: ${e.message}`) }
  }
  const now = Date.now(), old = now - (cache.seen || 0), n = numbers(cache, readChoice(), now)
  // A tap runs the script twice, for the tap and for the new picture. Both show the sign.
  if (tapped) { cache.tappedWeek = now; writeCache(cache) }
  const justTapped = config.runsInWidget && now - (cache.tappedWeek || 0) < 20000
  return {
    refused: !!cache.refused, n,
    day: since >= 0 && since < 10 * MIN ? day : { key: null, page: 0 }, // after 10 minutes today is shown again
    note: cache.refused ? ["New token needed", C.more]
      : !cache.seen ? ["No answer yet", C.dim]
      : old > 2 * HOUR ? [(old > DAY ? dayKey(cache.seen).slice(8) + " " + monthName(dayKey(cache.seen)).slice(0, 3) + " " : "") + clock(cache.seen), C.dim]
        : justTapped && old < 2 * MIN ? ["✓ " + clock(cache.seen), C.less]
          : n.ready && n.out ? [`${n.out} card${n.out > 1 ? "s" : ""} not read`, C.dim]
            : n.ready && n.moves ? ["Checking transfers", C.dim] : null,
    fresh: cache.seen !== before,
  }
}
const isSetUp = () => !!readToken() && !!readChoice()

// ---------- the guided setup: a page inside Scriptable. The token is never handed to the page. ----------
const CSS = `*{box-sizing:border-box;margin:0}
html{background:#10161F;-webkit-text-size-adjust:100%}
body{font:16px/1.4 -apple-system,system-ui,sans-serif;background:#10161F;color:#F4F6FA;-webkit-tap-highlight-color:transparent}
.page{min-height:100vh;min-height:100dvh;max-width:460px;margin:0 auto;padding:calc(env(safe-area-inset-top) + 18px) 24px calc(env(safe-area-inset-bottom) + 22px);display:flex;flex-direction:column}
.bar{display:flex;gap:4px;margin-bottom:26px}.bar i{flex:1;height:6px;border-radius:3px;background:#2A3443}.bar i.done{background:#FFD166}
h2{font:700 29px/1.15 ui-rounded,-apple-system,system-ui;letter-spacing:-.2px;margin-bottom:8px}
.lead{color:#9AA7B8;margin-bottom:22px}.push{flex:1;min-height:18px}
.card{background:#1A2431;border-radius:18px;padding:4px 16px}.card+.card{margin-top:12px}
.step{display:flex;gap:13px;padding:14px 0;align-items:flex-start}.step+.step,.row+.row{border-top:1px solid #2A3443}
.step>b{flex:none;width:24px;height:24px;border-radius:50%;background:#2A3443;display:grid;place-items:center;font-size:13px}
.step>span{flex:1;color:#C3CCD8}.step strong{color:#fff;font-weight:600}.step small{display:block;font-size:14px;color:#9AA7B8;margin-top:2px}
.row{display:flex;align-items:center;gap:12px;padding:14px 0;width:100%;border:0;background:none;color:#F4F6FA;font:inherit;text-align:left}
.row em{font-style:normal;color:#9AA7B8;margin-left:auto;text-align:right}
.tick{flex:none;width:24px;height:24px;border-radius:50%;background:#5BD68A;color:#10161F;display:grid;place-items:center;font:700 14px -apple-system}.tick.no{background:#2A3443;color:#2A3443}
.go,.small{border:0;font:600 17px -apple-system,system-ui;background:#FFD166;color:#2A2106;display:flex;align-items:center;justify-content:center}
.go{width:100%;height:52px;border-radius:16px;flex:none}.small{font-size:15px;height:42px;border-radius:11px;padding:0 18px;margin-top:11px}
.go:disabled{background:#2A3443;color:#748092}
.status{display:flex;align-items:center;gap:11px;margin-top:14px;padding:13px 16px;border-radius:14px;background:#1A2431;color:#9AA7B8}.status.bad{background:#4B2A30;color:#FFC2B9}
.dot{flex:none;width:10px;height:10px;border-radius:50%;background:#FFD166;animation:p 1.4s infinite}@keyframes p{50%{opacity:.25}}@media(prefers-reduced-motion:reduce){.dot{animation:none}}
.sheet{margin-top:10px;border-radius:12px;background:#2A3443;padding:0 14px;font-size:15px}.sheet div{display:flex;justify-content:space-between;gap:12px;padding:10px 0;color:#fff}.sheet div+div{border-top:1px solid #3A4656}
.sheet em{font-style:normal;color:#FFD166;font-weight:600}`
const PAGE = body => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${CSS}</style></head><body><div class="page" id="p">${body}</div><script>
window.mono=(function(){var waiting=null,queue=[],timer=0
function send(a){if(waiting){var w=waiting;waiting=null;w(JSON.stringify(a))}else queue.push(a)}
document.addEventListener("click",function(e){var b=e.target.closest("[data-do]");if(b&&!b.disabled)send({"do":b.dataset.do,v:b.dataset.v})})
return{next:function(done){if(queue.length)done(JSON.stringify(queue.shift()));else waiting=done},
show:function(h,top){document.querySelector("#p").innerHTML=h;if(top)scrollTo(0,0)},
look:function(){clearTimeout(timer);timer=setTimeout(function(){send({"do":"look"})},1500)}}})()
</script></body></html>`
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
const TYPES = { black: "Black", white: "White", platinum: "Platinum", iron: "Iron", fop: "FOP", yellow: "Junior", eAid: "єПідтримка" }
const SIGNS = { 980: "₴", 840: "$", 978: "€", 985: "zł", 826: "£" }
const steps = list => `<div class="card">${list.map((x, i) => `<div class="step"><b>${i + 1}</b><span>${x}</span></div>`).join("")}</div>`
function view(S) {
  const bar = n => `<div class="bar" role="img" aria-label="Step ${n} of 4">${[1, 2, 3, 4].map(i => `<i${i <= n ? ' class="done"' : ""}></i>`).join("")}</div>`
  const head = (n, title, lead) => `${bar(n)}<h2>${title}</h2><p class="lead">${lead}</p>`
  const bad = S.error ? `<div class="status bad" role="alert">${esc(S.error)}</div>` : ""
  const reading = S.left ? `<div class="status"><span class="dot"></span>Reading your purchases. monobank allows one part a minute, ${S.left} to go. The widget goes on by itself if you close this.</div>` : ""
  if (S.stage === "token") return head(1, "Connect monobank", "monobank gives you a personal key, called a token. With it the widget can read your balance and purchases, but not pay or change anything.") + steps([
    `Open monobank's token page<br><button class="small" data-do="open">Open api.monobank.ua</button>`,
    "Tap <strong>Continue in monobank</strong> and confirm in the app<small>Then go back to Safari.</small>",
    "Create a token there and copy it",
    "Come back here and tap <strong>Paste the token</strong><small>If iPhone asks, allow pasting. The token stays in this iPhone's Keychain. Don't send it to anyone.</small>"]) + bad +
    `<div class="push"></div><button class="go" data-do="paste"${S.busy ? " disabled" : ""}>${S.busy ? "Connecting…" : "Paste the token"}</button>`
  if (S.stage === "cards") return head(2, "Which cards count?", "Their sum is your balance, with the credit you can still use. Purchases from these cards are your spending.") +
    `<div class="card">${S.cards.map(c => `<button class="row" data-do="card" data-v="${esc(c.id)}" aria-pressed="${S.use.includes(c.id)}"><span class="tick${S.use.includes(c.id) ? "" : " no"}">✓</span><span>${esc(TYPES[c.type] || c.type)} ${esc(c.pan)}</span><em>${c.raw < 0 ? "−" : ""}${money(c.raw / 100)} ${SIGNS[c.cur] || ""}</em></button>`).join("")}</div>` + bad +
    `<div class="push"></div><button class="go" data-do="use"${S.use.length ? "" : " disabled"}>Next</button>`
  if (S.stage === "widget") return head(3, "Add the widget", "The last step, on your Home Screen.") + steps([
    "Press and hold an empty spot on your Home Screen until the icons shake",
    "Tap <strong>Edit</strong> in the top left corner, then <strong>Add Widget</strong>",
    "Search for <strong>Scriptable</strong> and tap it",
    "Swipe to the largest size, then tap <strong>Add Widget</strong>",
    `Press and hold the new widget, then tap <strong>Edit Widget</strong><small>Set it like this:</small><div class="sheet"><div>Script<em>${esc(Script.name())}</em></div><div>When Interacting<em>Run Script</em></div></div>`,
    "Tap outside that window, wait until the widget appears, then come back here"]) + `<div class="status"><span class="dot"></span>Waiting for your widget</div>` + reading
  return head(4, "All set", "You can close this page.") + `<div class="card"><div class="row"><span class="tick">✓</span>monobank<em>connected</em></div><div class="row"><span class="tick">✓</span>Widget<em>running</em></div></div><div class="card"><div class="row">Tap the widget to refresh it</div></div>` + reading
}
async function setup(stage) {
  const S = { stage, error: null, busy: false, cards: [], use: readChoice() || [], left: 0 }
  const offer = cache => { S.cards = cache.cards || []; if (!S.use.length) S.use = S.cards.filter(c => c.type !== "fop").map(c => c.id) }
  if (!stage) S.stage = !readToken() ? "token" : !readChoice() ? "cards" : "widget"
  const toGo = cache => { const n = numbers(cache, readChoice(), Date.now()); return n.left }
  offer(readCache())
  if (S.stage === "cards" && !S.cards.length) S.stage = "token"
  const w = new WebView(), live = () => S.stage === "widget" || (S.stage === "done" && S.left > 0)
  let shown = view(S), shownStage = S.stage
  const draw = async () => {
    const html = view(S)
    if (html !== shown) await w.evaluateJavaScript(`mono.show(${JSON.stringify(html).replace(/</g, "\\u003c")}, ${S.stage !== shownStage}); 0`)
    shown = html
    shownStage = S.stage
    if (live()) await w.evaluateJavaScript("mono.look(); 0")
  }
  // A problem with the page comes back as {problem}. It is told after the page is closed: an alert cannot show over it.
  const listen = () => w.evaluateJavaScript("mono.next(completion)", true).catch(e => ({ problem: e }))
  await w.loadHTML(PAGE(shown))
  if (live()) await w.evaluateJavaScript("mono.look(); 0")
  let tap = listen() // before the page is presented, so that Scriptable never has to do both at once
  const closed = w.present(true).then(() => null)
  for (;; tap = listen()) {
    const answer = await Promise.race([closed, tap])
    if (!answer) return
    if (answer.problem) { await closed; throw answer.problem }
    const t = typeof answer === "string" ? JSON.parse(answer) : answer
    if (t.do !== "look") S.error = null
    if (t.do === "open") Safari.open(API + "/")
    else if (t.do === "paste") {
      const token = (Pasteboard.pasteString() || "").trim()
      if (!/^[\w-]{20,200}$/.test(token)) S.error = "There is no token in the clipboard yet. Copy it on monobank's page, then tap again."
      else {
        S.busy = true
        await draw()
        try {
          const now = Date.now(), cache = { ...await readCards(token), seen: now, cardsAsked: now }, had = readCache()
          Keychain.set(TOKEN, token)
          // A new token of the same person keeps what was read.
          if (cache.cards.some(c => (had.tx || {})[c.id])) Object.assign(cache, { tx: had.tx, rates: had.rates, ratesSeen: had.ratesSeen, monthAsked: had.monthAsked })
          else S.use = []
          writeCache(cache)
          try { Pasteboard.copyString(" ") } catch (e) {} // so that the token does not stay in the clipboard
          offer(cache)
          S.use = S.use.filter(id => S.cards.some(c => c.id === id))
          S.stage = "cards"
        } catch (e) { S.error = e.refused ? "monobank didn't accept this token. Copy it again." : e.message + ". Try again in a minute." }
        S.busy = false
      }
    } else if (t.do === "card") S.use = S.use.includes(t.v) ? S.use.filter(x => x !== t.v) : [...S.use, t.v]
    else if (t.do === "use" && S.use.length) {
      writeChoice(S.use)
      S.stage = "widget"
    } else if (t.do === "look") {
      const cache = readCache()
      if (!cache.monthAsked || Date.now() - cache.monthAsked >= PAUSE) await sync(cache, readToken())
      S.left = toGo(cache)
      if (S.stage === "widget" && fm.fileExists(ranPath)) S.stage = "done"
    }
    await draw()
  }
}

// ---------- update, only when it is tapped ----------
async function newest() {
  const r = new Request(`${HOME}week.js?t=${Date.now()}`)
  r.timeoutInterval = 15
  r.onRedirect = () => null
  const code = await r.loadString(), version = (code.match(/^const VERSION = "([\d.-]+)"$/m) || [])[1]
  if (r.response.statusCode !== 200 || !version || !code.trimEnd().endsWith("// END OF MONO WE" + "EK")) throw new Error("The new version did not arrive whole.")
  new (Object.getPrototypeOf(async () => {}).constructor)(code) // stops here if it cannot be read as code
  return { code, version }
}
async function update() {
  const a = new Alert()
  a.addAction("OK")
  let done = false
  try {
    const { code, version } = await newest()
    if (version <= VERSION) a.title = "You have the newest version"
    else {
      const path = module.filename
      let place = null
      // iCloud first: Scriptable keeps its scripts there, if iCloud is on.
      for (const kind of ["iCloud", "local"]) { try { const f = FileManager[kind](); if (!place && f.fileExists(path)) place = f } catch (e) {} }
      if (!place) throw new Error("Scriptable did not find this script's file.")
      // Scriptable keeps the script's icon in the first lines.
      const old = place.readString(path), icon = (old.match(/^(\/\/ (Variables used|These must be|icon-color).*\n)+/) || [""])[0]
      place.writeString(path, icon + code)
      if (place.readString(path) !== icon + code) { place.writeString(path, old); throw new Error("The new version could not be saved.") }
      a.title = "Updated"
      a.message = "Tap the widget on your Home Screen to refresh it."
      done = true
    }
  } catch (e) {
    a.title = "Could not update"
    a.message = `${e.message}\n\nMono Week works as before. Check the internet and try again.`
  }
  await a.present()
  return done
}

// ---------- inside the app ----------
// Opened by a tap on the widget: no menu, only the fresh widget.
const tappedSize = () => config.runsInApp && isSetUp() && ["small", "medium", "large", "extraLargePortrait"].find(x => x === (args.queryParameters || {}).show)
async function present(family) {
  const w = buildWidget(family, await loadData(), Date.now())
  await (family === "small" ? w.presentSmall() : family === "medium" ? w.presentMedium() : family === "extraLargePortrait" && w.presentExtraLargePortrait ? w.presentExtraLargePortrait() : w.presentLarge())
}
// A file for Claude on the user's Mac, through their own iCloud Drive. Off until it is turned on here, then renewed after each sync.
// It has purchases and transfers with names. It never has the token, card numbers, IBANs or the balance.
const SHARED = "Mono-export.json"
function sharedPlace() {
  const f = FileManager.iCloud()
  return [f, f.joinPath(f.documentsDirectory(), SHARED)]
}
const isShared = () => fm.fileExists(sharePath)
function stopSharing() {
  if (!isShared()) return
  const [f, path] = sharedPlace()
  if (f.fileExists(path)) f.remove(path)
  fm.remove(sharePath)
}
function writeShared(cache, now) {
  const items = sharedList(cache, now), [f, path] = sharedPlace(), n = numbers(cache, readChoice(), now)
  if (!items.length) return 0
  f.writeString(path, JSON.stringify({ made: dayKey(now) + " " + clock(now), shown: { today: n.periods[0].now, week: n.periods[1].now, days: n.days.map(d => [d.key, d.uah]) }, items }, null, 1))
  return items.length
}
function sharedList(cache, now) {
  const month = firstDay(dayKey(now)), months = yearOf(month), from = dayStart(months[months.length - 5]), names = readNames()
  const type = Object.fromEntries((cache.cards || []).map(c => [c.id, c.type])), code = c => (c === UAH ? {} : { currency: c })
  return allMoney(cache, chosen(cache, readChoice()), months).filter(x => x.t >= from && (TRANSFER.has(x.mcc) || x.t >= Math.min(dayStart(month), namesFrom(now)))).sort((a, b) => a.t - b.t).map(x => ({
    time: dayKey(x.t) + " " + clock(x.t), amount: x.amount / 100, ...code(x.cur), name: x.name || (names[x.id] || [])[1] || null, group: groupOf[x.mcc] || "Other",
    kind: x.own ? "own" : x.sign === CANCELLED ? "cancelled" : isIncome(x.amount, x.mcc, x.sign) ? "income" : "spending", from: type[x.card] || "jar", counted: !x.side,
  }))
}
async function share() {
  const say = async (title, message, yes) => {
    const a = new Alert()
    a.title = title
    a.message = message
    if (yes) { a.addAction(yes); a.addCancelAction("Cancel") } else a.addAction("OK")
    return await a.present()
  }
  if (await say("Share with Claude?", "After each sync, your operations are saved to a file in your iCloud Drive: this month's purchases and the transfers of five months, with names and amounts. Claude can read it on your Mac.\n\nYour token, card numbers and balance are not in it. You can stop here at any time.", "Share") !== 0) return
  try {
    const cache = readCache()
    if (cache.broken) throw new Error("Mono is busy. Try again.")
    const n = writeShared(cache, Date.now())
    fm.writeString(sharePath, "1")
    await say("Sharing is on", n ? `${n} operations now. The file renews by itself.` : "The file appears after the next sync.")
  } catch (e) { await say("Could not share", `${e.message}\n\nCheck that iCloud Drive is on for Scriptable.`) }
}
async function menu() {
  for (;;) {
    const m = new Alert(), refused = !!readCache().refused
    m.title = "Mono Week"
    if (refused) m.message = "monobank doesn't accept the token any more."
    const items = [["Show the widget", "large"], ["Update", "update"], isShared() ? ["Stop sharing with Claude", "unshare"] : ["Share with Claude", "share"], ["Choose cards", "cards"], ...(refused ? [["New token", "token"]] : [])]
    items.forEach(([label]) => m.addAction(label))
    m.addCancelAction("Close")
    const i = await m.present()
    if (i === -1) return
    const what = items[i][1]
    if (what === "large") { await present(what); continue }
    if (what === "share") { await share(); continue }
    if (what === "unshare") { try { stopSharing() } catch (e) { console.warn(e.message) } continue }
    if (what === "update") { if (await update()) return; continue } // the menu of the old version ends here
    return await setup(what)
  }
}

// ---------- run ----------
if (config.runsInWidget) {
  if (isSetUp()) {
    Script.setWidget(buildWidget(config.widgetFamily || "large", await loadData(), Date.now()))
    fm.writeString(ranPath, String(Date.now()))
  } else {
    // Forgotten in Mono: then the shops' names go too.
    if (!readToken()) try { stopSharing() } catch (e) { console.warn(e.message) }
    for (const p of [namesPath, dayPath]) if (!readToken() && fm.fileExists(p)) fm.remove(p)
    Script.setWidget(message("Open Scriptable and run Mono Week to set it up"))
  }
} else if (tappedSize()) await present(tappedSize())
else if (isSetUp() && fm.fileExists(ranPath)) await menu()
else await setup()
Script.complete()
// END OF MONO WEEK
