// Tax tracker: what one payer sent each month, the tax on it, and what is still unpaid, in a Home Screen widget (Scriptable). Not made by monobank.
// It uses the token, cards and transfers that Mono or Mono Week keeps on this iPhone. The payer is chosen on the iPhone.
// The token goes only to monobank. It only reads: no payments, no changes to the account.

const VERSION = "2026-12-22.3"
const API = "https://api.monobank.ua"
const HOME = "https://rickglobal95.github.io/MonoVibe/" // where Update gets a newer version, only when it is tapped
const TOKEN = "mono.token"
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR
const ZONE = "Europe/Kiev", UAH = 980
const REFRESH_MIN = 60
const taxOf = n => (n === 0 ? 0 : n === 1 ? 4500 : 7000) // for a month with one payment, and with two
const PAUSE = 62 * 1000 // monobank answers each kind of request once in 60 seconds
const PAGE_OF = 500 // a fuller answer may be cut off, so the rest is asked for

const C = { bg: "#10161F", ink: "#F4F6FA", dim: "#9AA7B8", track: "#2A3443", card: "#1A2431", on: "#FFD166", more: "#FF7B6B", less: "#5BD68A", spent: "#FF7B6B", came: "#5BD68A" }
const col = (hex, a = 1) => new Color(hex, a)

// ---------- storage, only on this iPhone ----------
const fm = FileManager.local(), at = name => fm.joinPath(fm.libraryDirectory(), name)
const cachePath = at("mono-cache.json"), choicePath = at("mono-cards.json"), rulesPath = at("mono-transfers.json"), namesPath = at("mono-week-names.json"), bookPath = at("tax-tracker.json")
function readFile(path, empty) {
  try { return fm.fileExists(path) ? JSON.parse(fm.readString(path)) : empty } catch (e) { return empty }
}
const readCache = () => readFile(cachePath, { broken: fm.fileExists(cachePath) })
const writeCache = c => { if (!c.broken) fm.writeString(cachePath, JSON.stringify(c)) } // Mono may be writing it right now: then nothing is changed
const readNames = () => readFile(namesPath, {}) // {id of a purchase: [time, shop]}
const readChoice = () => readFile(choicePath, null) // the ids of the cards that count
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

// ---------- the book: kept apart from Mono, so older months stay ----------
// {payer, from: the first month, seen: {id of a payment: [time, UAH, when it was found]}, paid: {month: UAH}, tapped}
const readBook = () => ({ seen: {}, paid: {}, ...readFile(bookPath, {}) })
const writeBook = b => fm.writeString(bookPath, JSON.stringify(b))
const same = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim()
// Money that came to the hryvnia cards, with who sent it.
function came(cache) {
  const list = []
  for (const c of cache.cards || []) if (c.cur === UAH) for (const m of Object.values((((cache.tx || {})[c.id]) || { m: {} }).m))
    for (const [id, t, amount, , mcc, sign, name] of m.x) if (amount > 0 && !sign && name && TRANSFER.has(mcc)) list.push({ id, t: t * 1000, uah: Math.round(amount / 100), name })
  return list
}
function fill(book, cache, now) {
  const first = !book.filled, start = dayStart(book.from)
  let added = first
  for (const x of came(cache)) if (x.t >= start && same(x.name) === same(book.payer) && !book.seen[x.id]) { book.seen[x.id] = [x.t, x.uah, first ? 0 : now]; added = true }
  book.filled = true
  return added
}
function monthsOf(book) {
  const by = {}
  for (const [t, uah] of Object.values(book.seen).sort((a, b) => a[0] - b[0])) (by[firstDay(dayKey(t))] = by[firstDay(dayKey(t))] || []).push(uah)
  return Object.keys(by).sort().map(key => {
    const list = by[key], tax = taxOf(list.length), sum = list.reduce((a, b) => a + b, 0) + tax, paid = Math.min(sum, book.paid[key] || 0)
    return { key, name: monthName(key), list, tax, sum, paid, left: sum - paid }
  })
}
const money = n => String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+$)/g, ".")

// ---------- drawing ----------
const fonts = { bold: s => Font.boldRoundedSystemFont(s), semibold: s => Font.semiboldSystemFont(s), regular: s => Font.systemFont(s) }

// ---------- layout ----------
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
// Only for older iOS or Scriptable there are no taps inside a widget.
const onTap = (stack, title, id) => { if (stack.setAction) stack.setAction(title, { id }) }
function icon(parent, name, box, size, hex, back) {
  const s = parent.addStack(), sym = SFSymbol.named(name)
  s.size = new Size(box, box)
  s.cornerRadius = box / 2
  s.backgroundColor = col(back)
  s.centerAlignContent()
  sym.applySemiboldWeight()
  const i = s.addImage(sym.image)
  i.imageSize = new Size(size, size)
  i.tintColor = col(hex)
  return s
}
// What is unpaid, what is paid, and the arrows that ask monobank for new payments.
function head(parent, d, size) {
  const top = parent.addStack()
  top.layoutVertically()
  top.backgroundColor = col(C.bg, 0.01)
  if (!d.refused) onTap(top, "Sync", "sync")
  const a = row(top)
  text(a, "Tax tracker", 12.5, C.on, "semibold")
  a.addSpacer(4)
  text(a, "unpaid", 12.5, C.dim, "semibold")
  a.addSpacer()
  if (d.note) text(a, d.note[0], 12, d.note[1], "semibold")
  a.addSpacer(7)
  icon(a, "arrow.triangle.2.circlepath", 27, 14, C.on, C.track)
  const b = top.addStack()
  b.layoutHorizontally()
  b.bottomAlignContent()
  text(b, money(d.left), size, d.left ? C.spent : C.came, "bold")
  b.addSpacer(5)
  const sign = b.addStack()
  sign.setPadding(0, 0, size * 0.1, 0)
  text(sign, "₴", Math.round(size * 0.55), C.on, "bold")
  b.addSpacer()
  const p = b.addStack()
  p.bottomAlignContent()
  p.setPadding(0, 6, size * 0.14, 0)
  text(p, "Paid", 12, C.dim, "semibold")
  p.addSpacer(5)
  text(p, money(d.paid), 15, C.came, "bold")
}
// A tap marks the month as paid, or takes the mark away. The amount goes with the tap, so running twice changes nothing.
function monthRow(parent, m, { full, high, chip, taxed, words, big }) {
  const s = row(parent), done = !m.left
  s.size = new Size(full, high)
  s.cornerRadius = 13
  s.backgroundColor = col(C.card)
  s.setPadding(0, 11, 0, 12)
  onTap(s, `${m.name}, ${done ? "paid" : "unpaid"}`, `pay:${m.key}:${done ? 0 : m.sum}`)
  if (done) icon(s, "checkmark", 25, 12, C.bg, C.came)
  else {
    const o = s.addStack()
    o.size = new Size(25, 25)
    o.cornerRadius = 12.5
    o.borderWidth = 2
    o.borderColor = col("#56657A")
    o.addSpacer()
  }
  s.addSpacer(11)
  const v = s.addStack()
  v.layoutVertically()
  text(v, m.name, big ? 16 : 14, C.ink, "semibold")
  v.addSpacer(big ? 5 : 3)
  const boxes = row(v), box = (words_, w, hex, back, a) => {
    const b = boxes.addStack()
    b.size = new Size(w, big ? 21 : 18)
    b.cornerRadius = 6
    b.centerAlignContent()
    if (words_) {
      b.backgroundColor = col(back, a)
      text(b, words_, words, hex, "semibold")
      return
    }
    b.borderWidth = 1
    b.borderColor = col(C.track)
    b.addSpacer()
  }
  const [one, ...more] = m.list
  box(money(one), chip, C.ink, C.track, 1)
  boxes.addSpacer(5)
  // A third payment shares the second box.
  box(more.length ? (more.length > 1 ? more.length + "× " : "") + money(more.reduce((a, b) => a + b, 0)) : "", chip, C.ink, C.track, 1)
  boxes.addSpacer(8)
  box("tax " + money(m.tax), taxed, C.on, C.on, 0.12)
  s.addSpacer()
  text(s, money(m.left || m.sum), big ? 19 : 17, done ? C.came : C.spent, "bold")
}
function message(words) {
  const w = new ListWidget()
  w.backgroundColor = col(C.bg)
  w.url = `scriptable:///run/${encodeURIComponent(Script.name())}`
  text(w, words, 14, C.ink, "semibold").lineLimit = 4
  return w
}
function buildWidget(family, d, now) {
  const root = new ListWidget(), w = root.addStack()
  root.backgroundColor = col(C.bg)
  root.setPadding(0, 0, 0, 0)
  root.url = `scriptable:///run/${encodeURIComponent(Script.name())}${d.refused ? "" : "?show=" + family}`
  root.refreshAfterDate = new Date(now + (d.reading ? 1.5 : REFRESH_MIN) * MIN)
  w.layoutVertically()
  w.setPadding(14, 16, 14, 16)
  // Room between the paddings: iPhone SE and mini, the middle sizes, Plus and Max.
  const size = Device.screenSize(), sw = Math.min(size.width, size.height), narrow = sw <= 375, low = sw < 428, big = sw >= 440 && sw < 600
  // The tall size, nearly the whole screen, is the large one with this much more height.
  const tall = family === "extraLargePortrait" ? (narrow ? 174 : low ? 190 : sw >= 440 && sw < 600 ? 216 : 210) : 0
  if (!["small", "medium"].includes(family)) family = "large"
  const sizes = { full: narrow ? 286 : big ? 344 : sw >= 428 && sw < 600 ? 330 : 304, high: narrow ? 42 : low ? 46 : big ? 53 : 50, chip: narrow ? 43 : low ? 47 : 50, taxed: narrow ? 58 : low ? 64 : 68, words: narrow ? 10.5 : 11.5 }
  if (family === "small") {
    const b = w
    b.backgroundColor = col(C.bg, 0.01)
    if (!d.refused) onTap(b, "Sync", "sync")
    text(b, "Tax tracker", 12.5, C.on, "semibold")
    b.addSpacer()
    text(b, "Unpaid", 12, C.dim, "semibold")
    text(b, money(d.left) + " ₴", 25, d.left ? C.spent : C.came, "bold")
    b.addSpacer()
    text(b, "Paid", 12, C.dim, "semibold")
    text(b, money(d.paid), 16, C.came, "bold")
    return root
  }
  head(w, d, family === "medium" || narrow ? 28 : low ? 32 : 36)
  w.addSpacer(family === "medium" ? null : narrow ? 5 : 6)
  // Five months fit, more in the tall size. A paid one makes room first, the oldest of them.
  const space = tall ? 5 * (sizes.high + 4) + tall - 4 : 0, fit = family === "medium" ? 1 : tall ? Math.floor(space / (sizes.high + 4)) : 5, list = [...d.months]
  if (family === "medium" && list.some(m => m.left)) list.splice(0, list.length, list.find(m => m.left)) // the oldest unpaid
  while (list.length > fit) list.splice(Math.max(0, list.findIndex(m => !m.left)), 1)
  if (tall && list.length) {
    sizes.high = Math.min(76, Math.floor(space / list.length) - 5)
    if (big && sizes.high >= 60) Object.assign(sizes, { chip: 57, taxed: 78, words: 13, big: true })
  }
  list.forEach((m, i) => {
    if (i) w.addSpacer(narrow ? 3 : tall ? 5 : 4)
    monthRow(w, m, sizes)
  })
  if (!list.length) text(w, d.reading ? "Reading your payments" : "No payments yet", 13, C.dim)
  if (family === "large") w.addSpacer()
  return root
}

// ---------- one run ----------
async function loadData() {
  const token = readToken(), cache = readCache(), book = readBook(), action = (config.runsInWidget && args.widgetAction && args.widgetAction.id) || ""
  const pay = /^pay:([\d-]{10}):(\d+)$/.exec(action), tapped = action === "sync"
  if (pay) { book.paid[pay[1]] = Number(pay[2]); writeBook(book) }
  // Payments that came but were not read yet.
  const waiting = () => nextReads(cache, chosen(cache, readChoice()), Date.now()).some(j => j[0] <= 1)
  if (token && !cache.broken && !pay && (tapped || config.runsInApp || Date.now() - (cache.seen || 0) > 30 * MIN || waiting())) await sync(cache, token)
  const now = Date.now(), old = now - (cache.seen || 0), added = fill(book, cache, now)
  if (tapped) book.tapped = now
  if (added || tapped) writeBook(book)
  const months = monthsOf(book), reading = !cache.broken && waiting(), total = k => months.reduce((n, m) => n + m[k], 0)
  const fresh = Object.values(book.seen).filter(x => now - x[2] < 12 * HOUR && x[2] >= (book.tapped || 0) - HOUR).reduce((n, x) => n + x[1], 0)
  const time = (old > DAY ? dayKey(cache.seen || 0).slice(8) + " " + monthName(dayKey(cache.seen || 0)).slice(0, 3) + " " : "") + clock(cache.seen || 0)
  return {
    refused: !!cache.refused, months, reading, left: total("left"), paid: total("paid"),
    note: cache.refused ? ["New token needed", C.more]
      : !cache.seen ? ["No answer yet", C.dim]
        : fresh ? ["+" + money(fresh), C.less]
          : reading ? ["Reading", C.dim]
            : config.runsInWidget && now - (book.tapped || 0) < 20000 && old < 2 * MIN ? ["✓ " + time, C.less] : [time, C.dim],
  }
}
const isReady = () => !!readToken() && !!readChoice() // set up in Mono
const isSetUp = () => isReady() && !!readBook().from

// ---------- the first start: who pays, and from which month ----------
async function say(title, message, ...actions) {
  const a = new Alert()
  a.title = title
  if (message) a.message = message
  ;(actions.length ? actions : ["OK"]).forEach(x => a.addAction(x))
  if (actions.length) a.addCancelAction("Cancel")
  return await a.present()
}
const shortName = s => {
  const x = s.replace(/товариство з обмеженою відповідальністю/i, "ТОВ").replace(/фізична особа[ -]*підприємець/i, "ФОП")
  return x.length > 30 ? x.slice(0, 29).trim() + "…" : x
}
async function choosePayer(list) {
  const by = {}
  for (const x of list) {
    const g = by[same(x.name)] = by[same(x.name)] || { name: x.name, n: 0, t: 0, months: new Set() }
    g.n++
    g.t = Math.max(g.t, x.t)
    g.months.add(firstDay(dayKey(x.t)))
  }
  // Only dialogs with buttons: a list that closes while the next dialog opens can leave the script waiting forever.
  const all = Object.values(by).sort((a, b) => b.months.size - a.months.size || b.t - a.t), SOME = 6
  for (let at = 0; ; at = at + SOME < all.length ? at + SOME : 0) {
    const page = all.slice(at, at + SOME), extra = [...(all.length > SOME ? ["Others"] : []), "Update"]
    const i = await say("Who pays you?", "Those who paid in the most months come first. The choice stays on this iPhone.", ...page.map(g => `${shortName(g.name)} (${g.n})`), ...extra)
    if (i === -1) return null
    if (i < page.length) return page[i].name
    if (extra[i - page.length] === "Update") { await update(); return null }
  }
}
async function setup() {
  if (!isReady()) return await say("Set up Mono first", "Tax tracker uses Mono's token and cards. Set up Mono or Mono Week, then run Tax tracker again.")
  const cache = readCache()
  if (!cache.broken) await sync(cache, readToken())
  const list = came(cache)
  if (!list.length) return await say("Nothing to choose from yet", "Mono hasn't read your transfers. Try again in a few minutes.")
  const payer = await choosePayer(list)
  if (!payer) return
  const months = [...new Set(list.filter(x => same(x.name) === same(payer)).map(x => firstDay(dayKey(x.t))))].sort()
  const i = months.length > 1 ? await say("Count from which month?", "", ...months.map(k => `${monthName(k)} ${k.slice(0, 4)}`)) : 0
  if (i === -1) return
  const old = readBook(), kept = same(old.payer) === same(payer) ? old.paid : {}
  writeBook({ payer, from: months[i], seen: {}, paid: kept })
  await say("Ready", "Now add the widget: hold an empty place on your Home Screen, tap Edit, then Add Widget, and choose Scriptable. Take the large size. Then tap the new widget and choose Tax tracker.\n\nTap a month in the widget to mark it paid.")
  await present("large")
}

// ---------- update, only when it is tapped ----------
async function newest() {
  const r = new Request(`${HOME}tax.js?t=${Date.now()}`)
  r.timeoutInterval = 15
  r.onRedirect = () => null
  const code = await r.loadString(), version = (code.match(/^const VERSION = "([\d.-]+)"$/m) || [])[1]
  if (r.response.statusCode !== 200 || !version || !code.trimEnd().endsWith("// END OF TAX TRACK" + "ER")) throw new Error("The new version did not arrive whole.")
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
    a.message = `${e.message}\n\nTax tracker works as before. Check the internet and try again.`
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
async function menu() {
  for (;;) {
    const m = new Alert()
    m.title = "Tax tracker"
    if (readCache().refused) m.message = "monobank doesn't accept the token any more. Give Mono a new one."
    const items = ["Show the widget", "Update", "Change the payer or month"]
    items.forEach(x => m.addAction(x))
    m.addCancelAction("Close")
    const i = await m.present()
    if (i === -1) return
    if (i === 0) { await present("large"); continue }
    if (i === 1) { if (await update()) return; continue } // the menu of the old version ends here
    return await setup()
  }
}

// ---------- run ----------
if (config.runsInWidget) Script.setWidget(isSetUp() ? buildWidget(config.widgetFamily || "large", await loadData(), Date.now()) : message("Open Scriptable and run Tax tracker to set it up"))
else if (tappedSize()) await present(tappedSize())
else if (isSetUp()) await menu()
else await setup()
Script.complete()
// END OF TAX TRACKER
