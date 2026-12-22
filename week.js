// Mono Week: what you spent each day of this week and where, in a Home Screen widget (Scriptable). Not made by monobank.
// It works by itself or next to Mono. Both use the same token, cards and purchases on this iPhone.
// Run it inside Scriptable to set it up. The token is kept only in this iPhone's Keychain and goes only to monobank.
// It only reads: no payments, no changes to the account.

const VERSION = "2026-12-23.3"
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
const cachePath = at("mono-cache.json"), choicePath = at("mono-cards.json"), ranPath = at("mono-week-ran"), rulesPath = at("mono-transfers.json"), dayPath = at("mono-week-day.json"), namesPath = at("mono-week-names.json"), sharePath = at("mono-week-share"), planPath = at("mono-week-budget.json")
function readFile(path, empty) {
  try { return fm.fileExists(path) ? JSON.parse(fm.readString(path)) : empty } catch (e) { return empty }
}
const readCache = () => readFile(cachePath, { broken: fm.fileExists(cachePath) })
const writeCache = c => { if (!c.broken) fm.writeString(cachePath, JSON.stringify(c)) } // Mono may be writing it right now: then nothing is changed
const editsPath = at("mono-week-cats.json")
// What the user changed. own: [{name, icon}]. always: {shop: category}, one: {id: [time, category]}. off and offOne: the same for what does not count. emoji: {category: emoji}; an own category has it as its icon.
const readEdits = () => ({ own: [], always: {}, one: {}, off: {}, offOne: {}, emoji: {}, ...readFile(editsPath, {}) })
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
// Mono does not keep the shops' names, so this month and the last one are read again if a purchase has none.
const namesFrom = now => dayStart(lastMonth(firstDay(dayKey(now))))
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
  for (const id of Object.keys(names)) if (now - names[id][0] * 1000 > 75 * DAY) delete names[id]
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
  const plan = readPlan()
  if ((cards.some(c => c.cur !== UAH) || (plan.on && !plan.rate)) && (!cache.rates || now - (cache.ratesSeen || 0) > 6 * HOUR) && due(cache.ratesAsked)) {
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
  ["Rent", "key.fill", []],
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
const COLOR = { Groceries: "#C6F24E", Cafes: "#FF8A4C", Transport: "#A48BFF", Home: "#FFD84D", Rent: "#FFE9A8", Bills: "#62CBFF", Installments: "#FF8FC7", Health: "#FF7070", Beauty: "#E3A6FF", Shopping: "#4FE3B4", Fun: "#7FA6FF", Travel: "#7CE7F0", Education: "#D8C49A", Charity: "#FFB3A7", Cash: "#B7D3A8", Transfers: "#C9CDD6", Other: "#AEB3BF" }
const OWN_COLORS = ["#F2B25A", "#5FD0C5", "#D98BFF", "#F5EC8A", "#8EDB7B", "#FF9EAA", "#9FC4FF", "#D3F0A2"], OWN_MOST = OWN_COLORS.length
const SYMBOL = { Other: "ellipsis", Installments: "calendar", ...Object.fromEntries(GROUPS.map(([name, symbol]) => [name, symbol])) }

// The categories to choose from, with the user's own at the end.
const BASE = ["Groceries", "Cafes", "Transport", "Home", "Rent", "Bills", "Installments", "Health", "Beauty", "Shopping", "Fun", "Travel", "Education", "Charity", "Cash", "Transfers"]
const FIRST = { ...SYMBOL }
const isEmoji = s => /[^\x00-\x7F]/.test(s) || /^[0-9#*]\uFE0F?\u20E3$/.test(s)
function categories(edits) {
  Object.assign(SYMBOL, FIRST, edits.emoji)
  edits.own.forEach((o, i) => { SYMBOL[o.name] = o.icon; COLOR[o.name] = OWN_COLORS[i % OWN_MOST] })
  return [...BASE, ...edits.own.map(o => o.name)]
}
const shopKey = name => name.trim().toLowerCase()
function writeEdits(edits, now) {
  for (const id of Object.keys(edits.one)) if (now - edits.one[id][0] > 100 * DAY) delete edits.one[id]
  for (const id of Object.keys(edits.offOne)) if (now - edits.offOne[id] > 100 * DAY) delete edits.offOne[id]
  fm.writeString(editsPath, JSON.stringify(edits))
}
// Puts what was bought into a category, or (off) takes it out of the spending. always: all purchases of this shop, also later ones.
function change(n, { key, cat, buy }, always, { to, off }, now) {
  const edits = readEdits(), k = shopKey(buy), list = n.every.filter(x => shopKey(x.name) === k), here = list.filter(x => n.inside(key, x) && x.group === cat)
  if (to !== undefined) {
    if (always) { edits.always[k] = to; for (const x of list) delete edits.one[x.id] }
    else for (const x of here) edits.one[x.id] = [x.t, to]
  } else if (off) {
    if (always) edits.off[k] = 1
    else for (const x of here) edits.offOne[x.id] = x.t
  } else {
    delete edits.off[k]
    for (const x of always ? list : here) delete edits.offOne[x.id]
  }
  writeEdits(edits, now)
}

// ---------- the budget ----------
// Kept only on this iPhone. usd: the salary, rate: 0 is monobank's. from: the day of the month when a budget month begins. bills: a whole month of them.
// who: the names the salary comes from. limits: {category: a month}. loans: payments in parts, {name, sum, left, next, day}. skip: what is not one.
// rent: what is paid each month before anything else, {name, sum, min, max}. It may be paid from another account, so it is kept aside until a payment is seen here.
const readPlan = () => ({ on: false, usd: 0, rate: 0, from: 10, save: 0, bills: 0, rent: [], who: [], limits: {}, loans: [], skip: [], ...readFile(planPath, {}) })
const writePlan = plan => fm.writeString(planPath, JSON.stringify(plan))
const two = n => String(n).padStart(2, "0"), between = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / DAY)
const monthStart = (key, from) => (Number(key.slice(8)) < from ? lastMonth(firstDay(key)) : firstDay(key)).slice(0, 8) + two(from)
const inMonth = (first, day) => first.slice(0, 8) + two(Math.min(day, Number(addDays(nextMonth(first), -1).slice(8))))
// Every payment that is still planned, the next one first.
function dues(loans) {
  const out = []
  for (const loan of loans) for (let i = 0, m = firstDay(loan.next); i < loan.left; i++, m = nextMonth(m)) out.push({ date: i ? inMonth(m, loan.day) : loan.next, name: loan.name, sum: loan.sum, loan })
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : b.sum - a.sum))
}
// The salary and the rent often come some days before the budget month begins. Then they belong to the one that comes.
const EARLY = 7, soonMonth = (key, from) => monthStart(addDays(key, EARLY), from)
// Transfers that look like the rent: the first of each kind in a budget month.
function rentOf(bought, plan) {
  const out = new Set(), seen = {}
  if (plan.on && plan.rent.length) for (const x of [...bought].sort((a, b) => a.t - b.t)) for (const kind of plan.rent) {
    const sum = (-x.amount - (x.back || 0)) / 100, k = soonMonth(dayKey(x.t), plan.from) + kind.name
    if (!TRANSFER.has(x.mcc) || x.cur !== UAH || out.has(x.id) || seen[k] || sum < kind.min || sum > kind.max) continue
    seen[k] = true
    out.add(x.id)
  }
  return out
}
const near = (a, b) => Math.abs(a - b) <= 1.5
// spent: what counts, every: also what was taken out. days: how many of the days before today were read.
function budgetOf(plan, { today, now, spent, every, all, usd, known, oldest }) {
  const from = monthStart(today, plan.from), next = nextMonth(firstDay(from)).slice(0, 8) + two(plan.from), end = addDays(next, -1), len = between(from, next), begin = dayStart(from)
  const rate = plan.rate || usd || 0, pay = plan.usd * rate, planned = g => (g === "Installments" && plan.loans.length > 0) || (g === "Bills" && plan.bills > 0) || (g === "Rent" && plan.rent.length > 0)
  const finish = dayStart(next), holds = x => (x.month ? x.month === from : x.t >= begin && x.t < finish)
  const by = {}, sum = f => spent.reduce((n, x) => n + (x.t <= now && f(x) ? x.uah : 0), 0)
  for (const x of spent) if (holds(x) && x.t <= now) by[x.group] = (by[x.group] || 0) + x.uah
  const total = sum(holds), fixed = sum(x => holds(x) && planned(x.group))
  // The rent that was not seen here yet, or was paid from another account.
  const unpaid = [...plan.rent]
  for (const x of spent.filter(x => x.group === "Rent" && holds(x))) if (unpaid.length) unpaid.splice(unpaid.indexOf([...unpaid].sort((a, b) => Math.abs(a.sum - x.uah) - Math.abs(b.sum - x.uah))[0]), 1)
  const rentDue = unpaid.reduce((n, x) => n + x.sum, 0)
  // A payment made up to twelve days early or late is the planned one.
  const parts = every.filter(x => x.part && x.t >= dayStart(addDays(from, -12)) && x.t <= now), used = new Set()
  const list = dues(plan.loans).filter(d => {
    if (d.date < addDays(from, -12)) return false
    const paid = parts.find(x => !used.has(x) && near(x.uah, d.sum) && Math.abs(between(dayKey(x.t), d.date)) <= 12)
    if (paid) used.add(paid)
    return !paid && d.date >= addDays(today, -3)
  })
  const fresh = []
  if (plan.loans.length) for (const x of parts) if (x.first && x.t >= begin && !plan.loans.some(l => near(l.sum, x.uah)) && !plan.skip.includes(x.name + Math.round(x.uah)) && !fresh.some(f => f.name === x.name && near(f.sum, x.uah))) fresh.push({ name: x.name, sum: x.uah, day: Number(dayKey(x.t).slice(8)), next: inMonth(nextMonth(firstDay(dayKey(x.t))), Number(dayKey(x.t).slice(8))) })
  const soon = list.filter(d => d.date <= end), loansDue = soon.reduce((n, d) => n + d.sum, 0), billsDue = Math.max(0, plan.bills - (by.Bills || 0)) * (plan.bills > 0 ? 1 : 0)
  // What is usual in a month, from the days before today that were read. One big transfer is not usual.
  const usual = {}, before = Math.max(1, between(oldest, today)), start = dayStart(today)
  for (const x of spent) if (x.t >= dayStart(oldest) && x.t < start && !(x.group === "Transfers" && x.uah > 5000)) usual[x.group] = (usual[x.group] || 0) + x.uah / before * 30.44
  const topay = loansDue + billsDue + rentDue, left = pay - plan.save - total - topay, days = between(today, next), pool = pay - plan.save - fixed - topay
  const pace = Object.entries(usual).reduce((n, [g, v]) => n + (planned(g) ? 0 : v), 0) / 30.44, todayFlex = sum(x => x.t >= start && !planned(x.group))
  // Own salary: from the chosen names, and from the jar if the money was not taken out in cash.
  const came = all.filter(x => x.t <= now && x.amount > 0 && soonMonth(dayKey(x.t), plan.from) === from), who = came.filter(x => !x.own && x.name && plan.who.includes(x.name)).reduce((n, x) => n + x.amount, 0) / 100
  const jar = came.filter(x => x.name && SKIPPED.test(x.name)).reduce((n, x) => n + Math.max(0, x.amount - (x.cash || 0)), 0) / 100
  const months = {}
  for (const d of list) { const k = monthStart(d.date, plan.from); months[k] = (months[k] || 0) + d.sum }
  months[from] = (months[from] || 0) + (by.Installments || 0)
  return {
    from, end, next, len, planned, holds, known, pay, rate, save: plan.save, limits: plan.limits, by, total, fixed, topay, loansDue, billsDue, rentDue, left, days, pool, usual, pace, who, jar, fresh, soon, list,
    ready: known && pay > 0, perDay: Math.max(0, (left + todayFlex) / days), debt: list.reduce((n, d) => n + d.sum, 0), months: Object.entries(months).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    // What was left at the end of each day, without what is planned.
    line: (() => { let n = pool; return [n, ...Array.from({ length: len - days + 1 }, (_, i) => (n -= sum(x => x.t >= dayStart(addDays(from, i)) && x.t < dayStart(addDays(from, i + 1)) && !planned(x.group))))] })(),
  }
}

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
    x.cash = paid ? -paid.amount : 0
    // Sent to Novapay within three days it was taken out in cash, also in parts.
    if (!paid) for (const y of all) if (!y.side && !y.own && y.card === x.card && y.amount <= -100000 && y.t >= x.t && y.t - x.t <= 3 * DAY && /^novapay$/i.test(y.name || "") && x.cash - y.amount <= x.amount * 1.02) { y.own = y.known = true; x.cash -= y.amount }
  }
  return all
}
// at: a day of the week to show, or nothing for this week.
function numbers(cache, choice, now, at, plan = readPlan()) {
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
  const rents = rentOf(bought, plan)
  const edits = readEdits(), cats = categories(edits), every = bought.map(x => {
    const part = TRANSFER.has(x.mcc) && PART.test(nameFor(x)), name = part ? nameFor(x).replace(PART, "").replace(/[\s_-]*monomarket$/i, "") : nameFor(x)
    const k = shopKey(name), chose = (edits.one[x.id] || [])[1] || (k && edits.always[k])
    const group = cats.includes(chose) ? chose : part ? "Installments" : rents.has(x.id) ? "Rent" : groupOf[x.mcc] || "Other"
    return {
      month: plan.on && group === "Rent" ? soonMonth(dayKey(x.t), plan.from) : "", id: x.id, t: x.t, uah: (-x.amount - (x.back || 0)) / 100 * (rate(x.cur) || 0), off: !!(edits.offOne[x.id] || (k && edits.off[k])),
      part, first: part && /^(щомісячний )?платіж/i.test(nameFor(x)), group, name: part ? name.charAt(0).toUpperCase() + name.slice(1) : name,
    }
  })
  const spent = every.filter(x => !x.off)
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
  const listOf = (from, to, all = spent) => {
    const by = {}
    for (const x of all) {
      if (x.t < from || x.t >= to || x.uah < 0.5) continue
      const name = x.name || x.group, key = x.group + name.toLowerCase(), g = by[key] = by[key] || { name, group: x.group, t: 0, n: 0, uah: 0, named: !!x.name, off: x.off }
      if (x.t > g.t) Object.assign(g, { t: x.t, name, group: x.group })
      g.n++
      g.uah += x.uah
    }
    return Object.values(by).sort((a, b) => b.uah - a.uah || b.t - a.t)
  }
  const known = from => (from >= dayStart(month) ? ready : readyOld), first = [at && monday(at), week].find(k => k && k <= week && (k === week || k >= before))
  const b = plan.on ? budgetOf(plan, { today, now, spent, every, all, usd: (cache.rates || {})[840], oldest: readyOld ? before : month, known: known(dayStart(monthStart(today, plan.from))) }) : null
  const days = Array.from({ length: 7 }, (_, i) => {
    const key = addDays(first, i), from = dayStart(key)
    return { fixed: b ? spent.reduce((n, x) => n + (x.t >= from && x.t < dayStart(addDays(key, 1)) && b.planned(x.group) ? x.uah : 0), 0) : 0, key, name: WEEKDAYS[i], list: listOf(from, dayStart(addDays(key, 1))), today: key === today, uah: from > now || !known(from) ? null : Math.max(0, sum(from, dayStart(addDays(key, 1)))) }
  })
  // A week's key is "week" for this one, and w with its Monday for one before.
  const keyOf = k => (k === week ? "week" : "w" + k), start = key => (key === "week" ? week : /^w/.test(key) ? key.slice(1) : key)
  const range = key => (key === "month" ? [dayStart(b ? b.from : month), dayStart(b ? b.next : nextMonth(month))] : [dayStart(start(key)), dayStart(addDays(start(key), /^w/.test(key) ? 7 : 1))])
  const last = addDays(first, 6), older = addDays(first, -7), day = k => Number(k.slice(8)), mon = k => " " + monthName(k).slice(0, 3)
  const whole = {
    key: keyOf(first), week: true, list: listOf(...range(keyOf(first))), uah: known(dayStart(first)) ? sum(...range(keyOf(first))) : null,
    name: first === week ? "This week" : first === addDays(week, -7) ? "Last week" : day(first) + (first.slice(0, 7) === last.slice(0, 7) ? "" : mon(first)) + " – " + day(last) + mon(last),
    older: older >= before && known(dayStart(older)) ? keyOf(older) : null, newer: first === week ? null : keyOf(addDays(first, 7)), back: today,
  }
  if (b) b.view = { key: "month", week: true, month: true, list: listOf(0, Infinity, spent.filter(b.holds)), uah: b.known ? b.total : null, name: day(b.from) + mon(b.from) + " – " + day(b.end) + mon(b.end) }
  const jobs = nextReads(cache, cards, now)
  return { every, b, names: () => incoming(all, now), cats, whole, inside: (key, x) => (b && key === "month" ? b.holds(x) : x.t >= range(key)[0] && x.t < range(key)[1]), find: (key, cat, name) => listOf(...(b && key === "month" ? [0, Infinity] : range(key)), every.filter(x => (key !== "month" || !b || b.holds(x)) && (x.name || x.group) === name && x.group === cat))[0], total, credit, periods: periods.slice(0, 2), days, ready, out: out.length, read: cards.filter(read).length, all: cards.length, left: jobs.filter(j => j[0] === 0 || j[0] === 2).length, checks: jobs.filter(j => j[0] % 1).length, moves: jobs.filter(j => j[0] > 2.3 && j[0] < 3).length }
}
// Who sends money, for choosing where the salary comes from.
function incoming(all, now) {
  const by = {}
  for (const x of all) if (x.amount > 0 && !x.own && x.name && x.t > now - 100 * DAY && isIncome(x.amount, x.mcc, x.sign)) by[x.name] = (by[x.name] || 0) + x.amount / 100
  return Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8)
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
function weekView(root, d, { full, low, narrow }) {
  const v = root.addStack(), clear = col(C.bg, 0.01), refresh = s => { s.backgroundColor = clear; if (!d.refused) onTap(s, "Refresh", "refresh") }
  v.layoutVertically()
  v.setPadding(14, 16, 14, 16)
  const top = v.addStack()
  top.layoutVertically()
  refresh(top)
  hero(top, d, narrow ? 28 : low ? 32 : 36)
  v.addSpacer(7)

  const c = v.addStack(), high = narrow ? 104 : low ? 112 : 124, bh = high - 38, week = d.n.periods[1]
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
  const rh = 24, side = 14, fit = narrow ? 4 : low ? 5 : 6, long = list.length > fit, per = long ? fit - 1 : fit, page = long && (d.day.page || 0) * per < list.length ? d.day.page || 0 : 0
  const go = (n, group) => `day:${day.key}:${n}${group ? ":" + encodeURIComponent(group) : ""}`, label = day.today ? "Today" : day.name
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
  for (const g of list.slice(page * per, page * per + per)) {
    const s = row(v), dot = s.addStack()
    s.size = new Size(full, rh)
    s.backgroundColor = clear
    dot.size = new Size(22, 22)
    dot.cornerRadius = 11
    dot.backgroundColor = col(C.track)
    dot.centerAlignContent()
    symbol(dot, SYMBOL[g.group] || "ellipsis", 12, C.on)
    s.addSpacer(9)
    if (cat) {
      const room = narrow ? 18 : 24
      text(s, g.name.length > room ? g.name.slice(0, room - 1).trim() + "…" : g.name, 13, C.ink, "semibold")
      s.addSpacer(7)
      text(s, g.n > 1 ? "×" + g.n : clock(g.t), 10.5, C.dim)
      s.addSpacer()
      text(s, money(g.uah), 13.5, C.ink, "bold")
      continue
    }
    onTap(s, g.group, go(0, g.group))
    const words = s.addStack(), bar = full - 22 - 9 - 84 - 60 - side, dc = canvas(bar, 7)
    words.size = new Size(84, 0)
    text(words, g.group, 13, C.ink, "semibold")
    words.addSpacer()
    fillRect(dc, 0, 0, Math.max(7, bar * g.uah / list[0].uah), 7, 3.5, C.on)
    s.addImage(dc.getImage()).imageSize = new Size(bar, 7)
    s.addSpacer()
    text(s, money(g.uah), 13.5, C.ink, "bold")
    const arrow = s.addStack()
    arrow.size = new Size(side, rh)
    arrow.centerAlignContent()
    arrow.addSpacer()
    text(arrow, "›", 14, C.dim, "semibold")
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

// ---------- the tall size: a mosaic of categories ----------
const T = { bg: "#0E1604", box: "#1C2A0A", on: "#3A5214", bar: "#6C8C2B", ink: "#FFFFFF", dim: "#B4BFA0", lime: "#C6F24E", red: "#FF8078", dark: "#0A0A0D" }
const GLOW = [["#86B010", 0], ["#4F730A", 0.2], ["#213207", 0.54], ["#0E1604", 1]]
// Big numbers are drawn as pictures: this font has much empty room above and below. Widths and heights are parts of its size.
const DIGITS = "AvenirNextCondensed-Heavy", CAP = 0.708, wide = c => ({ "−": 0.666, "₴": 0.637, ".": 0.3, K: 0.624, M: 0.807 })[c] || 0.56
const parts = s => s.split(/\s/), digitsWidth = s => parts(s).reduce((n, p) => n + [...p].reduce((k, c) => k + wide(c), 0), 0) + (parts(s).length - 1) * 0.15
function digits(parent, s, size, hex) {
  const w = Math.ceil(digitsWidth(s) * size) + 2, h = Math.ceil(CAP * size) + 3, dc = canvas(w, h)
  dc.setFont(new Font(DIGITS, size))
  dc.setTextColor(col(hex))
  dc.setTextAlignedCenter()
  let x = 1
  for (const p of parts(s)) {
    const pw = digitsWidth(p) * size
    dc.drawTextInRect(p, new Rect(x - 20, 1.5 - (1 - CAP) * size, pw + 40, size * 1.5))
    x += pw + 0.15 * size
  }
  parent.addImage(dc.getImage()).imageSize = new Size(w, h)
}
const signed = n => (n === null ? "–" : (Math.round(n) < 0 ? "−" : "") + money(n))
const brief = n => { // 1.44K
  const whole = Math.abs(Math.round(n)), step = 10 ** Math.max(0, String(whole).length - 3), a = Math.round(whole / step) * step
  return a < 1000 ? signed(n) : (n < 0 ? "−" : "") + (a < 1e6 ? a / 1000 + "K" : a / 1e6 + "M")
}
const fitted = (s, w) => w / s.length / 0.6 // the text size with which a word fills this width
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1).trim() + "…" : s)
function symbol(parent, name, size, hex) {
  if (isEmoji(name)) {
    text(parent, name, Math.round(size * 0.82), "#FFFFFF")
    return parent.addSpacer(2)
  }
  const sym = SFSymbol.named(name) || SFSymbol.named("ellipsis")
  sym.applySemiboldWeight()
  const i = parent.addImage(sym.image)
  i.imageSize = new Size(size, size)
  i.tintColor = col(hex)
}
function box(parent, w, h, hex, r, ...pad) {
  const s = parent.addStack()
  s.size = new Size(w, h)
  s.backgroundColor = hex ? col(hex) : col(T.bg, 0.01)
  if (r) s.cornerRadius = r
  s.setPadding(...(pad.length ? pad : [0, 0, 0, 0]))
  return s
}
const id = (...a) => a.map(x => encodeURIComponent(x)).join(":")
// ---------- the mosaic ----------
// Every tile has its name and its sum. nameW: how wide a name is. need: the least width of a tile of this height.
const TWO = 44, nameW = (s, size) => s.length * size * (/[^\x00-\x7F]/.test(s) ? 0.64 : 0.57)
const ofW = t => (t.limit ? nameW("of " + brief(t.limit), 10.5) + 4 : 0)
const need = (t, h) => 18 + (h >= TWO ? Math.max(nameW(t.name, 10), digitsWidth(brief(t.uah)) * 16 + ofW(t)) : nameW(t.name, 10) + 8 + digitsWidth(brief(t.uah)) * 15)
// Shares a length between parts by their weight, but gives each at least what it needs. Null if there is no room.
function divide(length, weights, least) {
  const out = weights.map(() => 0), free = new Set(weights.keys())
  if (least.reduce((a, b) => a + b, 0) > length) return null
  for (;;) {
    const room = length - [...weights.keys()].reduce((n, i) => n + (free.has(i) ? 0 : out[i]), 0), all = [...free].reduce((n, i) => n + weights[i], 0)
    const tight = [...free].filter(i => room * weights[i] / all < least[i])
    if (!tight.length || tight.length === free.size) { for (const i of free) out[i] = tight.length ? least[i] + (room - [...free].reduce((n, k) => n + least[k], 0)) / free.size : room * weights[i] / all; break }
    for (const i of tight) { out[i] = least[i]; free.delete(i) }
  }
  let sum = 0, at = 0
  return out.map(x => { sum += x; const size = Math.round(sum) - at; at += size; return size })
}
// The biggest one or two may stand on the left, the others lie in rows. Of all such pictures the best one is taken:
// sizes close to the sums, no tile too long, and room for the icons. Null if the names do not fit.
function arrange(tiles, w, h) {
  const G = 5, total = tiles.reduce((n, t) => n + t.v, 0), sum = l => l.reduce((n, t) => n + t.v, 0)
  const ways = n => (n === 0 ? [[]] : [1, 2, 3].filter(k => k <= n).flatMap(k => ways(n - k).map(r => [k, ...r])))
  let best = null
  const stack = (list, w) => { // rows of tiles, one above the other
    const heights = divide(h - G * (list.length - 1), list.map(sum), list.map(() => 30))
    if (!heights) return null
    const rows = list.map((r, i) => { const s = divide(w - G * (r.length - 1), r.map(t => t.v), r.map(t => need(t, heights[i]))); return s && r.map((t, k) => ({ t, w: s[k], h: heights[i] })) })
    return rows.every(Boolean) ? rows : null
  }
  for (let left = 0; left <= Math.min(2, tiles.length - 1); left++) for (const way of ways(tiles.length - left)) {
    const side = tiles.slice(0, left), rest = tiles.slice(left), rows = []
    let at = 0
    for (const k of way) rows.push(rest.slice(at, at += k))
    const lw = left ? Math.round(Math.max(...side.map(t => need(t, 60)), (w - G) * sum(side) / total)) : 0
    const a = left ? stack(side.map(t => [t]), lw) : [], b = stack(rows, left ? w - G - lw : w)
    if (!a || !b) continue
    const all = [...a, ...b].flat(), area = all.reduce((n, x) => n + x.w * x.h, 0)
    const cost = all.reduce((n, x) => n + Math.log(x.w * x.h / area / (x.t.v / total)) ** 2 + 0.35 * Math.log(x.w / x.h / 1.5) ** 2 + (nameW(x.t.name, 10) + 38 > x.w && x.t.icon ? 0.12 : 0), 0)
    if (!best || cost < best.cost) best = { cost, a, b, lw }
  }
  return best
}
function mosaic(parent, { a, b, lw }, w, h) {
  const s = parent.addStack()
  s.size = new Size(w, h)
  s.spacing = 5
  for (const [rows, rw] of a.length ? [[a, lw], [b, w - 5 - lw]] : [[b, w]]) {
    const c = s.addStack()
    c.layoutVertically()
    c.size = new Size(rw, h)
    c.spacing = 5
    for (const r of rows) {
      const line = row(c)
      line.spacing = 5
      for (const x of r) tile(line, x.t, x.w, x.h)
    }
  }
}
const dimmed = hex => "#" + [1, 3, 5].map((i, n) => Math.round(parseInt(hex.slice(i, i + 2), 16) * 0.7 + [20, 30, 10][n] * 0.3).toString(16).padStart(2, "0")).join("")
// The part of a limit that is spent has the full colour, the rest is dimmer.
function fillTo(s, hex, part) {
  const g = new LinearGradient(), p = Math.max(0.001, Math.min(0.998, part))
  g.colors = [hex, hex, dimmed(hex), dimmed(hex)].map(x => col(x))
  g.locations = [0, p, p + 0.001, 1]
  g.startPoint = new Point(0, 0.5)
  g.endPoint = new Point(1, 0.5)
  s.backgroundGradient = g
}
function tile(parent, t, w, h) {
  const two = h >= TWO, big = h >= 76, px = big ? 11 : 9, s = box(parent, w, h, t.hex, Math.min(17, h / 3), two ? (big ? 10 : 7) : 0, px, two ? (big ? 11 : 7) : 0, px), room = w - 2 * px, hex = t.white ? T.ink : T.dark, sum = brief(t.uah), sw = digitsWidth(sum)
  onTap(s, `${t.name} ${signed(t.uah)}`, t.tap)
  const over = t.limit && t.uah > t.limit * 1.005 ? "+" + brief(t.uah - t.limit) : ""
  if (t.limit && !over) t.uah >= 0.5 ? fillTo(s, t.hex, t.uah / t.limit) : (s.backgroundColor = col(dimmed(t.hex)))
  const size = two ? Math.min(54, (room - ofW(t)) / sw, (h - (big ? 42 : 31)) / CAP, h * 0.42) : 17, left = two ? room : room - sw * size - 8
  // The icon is there when the name leaves room for it.
  const z = Math.min(two ? (h < 60 ? 12 : 14) : 13, left / nameW(t.name, 1)), y = Math.min(z, (left - 24) / nameW(t.name, 1)), icon = t.icon && y >= 9.5
  const name = p => {
    if (icon) { symbol(p, t.icon, y + 2, hex); p.addSpacer(5) }
    text(p, t.name, Math.max(9, icon ? y : z), hex, "semibold")
    p.addSpacer()
    if (!two || !over || room - nameW(t.name, icon ? y : z) - (icon ? y + 7 : 0) < 14 + over.length * 6.5) return
    const o = p.addStack()
    o.backgroundColor = col(T.dark)
    o.cornerRadius = 7
    o.setPadding(1, 5, 1, 5)
    text(o, over, 10.5, T.red, "semibold")
  }
  if (!two) {
    s.centerAlignContent()
    name(s)
    return digits(s, sum, size, hex)
  }
  s.layoutVertically()
  name(row(s))
  s.addSpacer()
  const low = s.addStack()
  low.layoutHorizontally()
  low.bottomAlignContent()
  digits(low, sum, size, hex)
  if (t.limit) {
    low.addSpacer(4)
    text(low, "of " + brief(t.limit), 10.5, hex, "semibold")
  }
  low.addSpacer()
}
// allow: how much a day the budget has, as a dashed line. What is planned, such as installments, is paler.
function dayPillar(x, most, on, w, h, allow) {
  const dc = canvas(w, h), v = Math.round(x.uah || 0), bh = v ? Math.max(3, v / most * (h - 45)) : 0, fixed = v && x.fixed ? Math.min(bh, x.fixed / most * (h - 45)) : 0
  fillRect(dc, 0, 0, w, h, 12, on ? T.on : T.box)
  if (fixed >= 1) fillRect(dc, 5, h - 25 - bh, w - 10, fixed, 6, on ? "#93A07E" : "#405619")
  if (bh - fixed >= 1) fillRect(dc, 5, h - 25 - bh + fixed + (fixed >= 1 ? 1 : 0), w - 10, bh - fixed - (fixed >= 1 ? 1 : 0), 6, on ? T.ink : T.bar)
  if (allow) {
    for (let i = 1; i < w - 3; i += 7) fillRect(dc, i, h - 26 - allow / most * (h - 45), 4, 2, 1, T.lime)
    if (v) fillRect(dc, 2, h - 25 - bh - 16, w - 4, 15, 0, on ? T.on : T.box)
  }
  if (v) write(dc, v < 100000 ? money(v) : brief(v), 0, h - 25 - bh - 16, w, w < 42 || v > 99999 ? 10 : 11.5, T.ink, "semibold")
  write(dc, x.name[0], 0, h - 21, w, 13, x.today ? T.lime : T.ink, "semibold")
  return dc.getImage()
}
// ---------- the budget in the tall size ----------
// What is left until the next salary, and how much that is a day. A tap opens the whole budget month.
function gauge(v, b, ready, open, full) {
  const s = box(v, full, 50, T.box, 14, 8, 12, 8, 12), w = full - 24, line = row(s), dc = canvas(w, 14)
  s.layoutVertically()
  onTap(s, "Budget", id("day", open ? "week" : "month", 0))
  text(line, b.ready || !ready ? `Left till ${dayOf(b.next)}` : "Waiting for the dollar rate", 12.5, T.ink, "semibold")
  if (ready && b.ready) {
    line.addSpacer(6)
    digits(line, brief(b.left), 17, b.left < 0 ? T.red : T.ink)
    line.addSpacer()
    digits(line, brief(b.perDay), 17, b.left < 0 ? T.red : T.lime)
    line.addSpacer(4)
    text(line, "a day", 12.5, T.ink, "semibold")
  } else line.addSpacer()
  s.addSpacer()
  fillRect(dc, 0, 3, w, 8, 4, T.on)
  if (ready && b.ready) {
    // Spent, still to pay, left, put aside. The mark: where the spending would be if every day took the same.
    const whole = Math.max(b.pay, b.total + b.topay + b.save), parts = [[b.total, T.ink], [b.topay, COLOR.Installments], [Math.max(0, b.left), T.lime], [b.save, COLOR.Bills]].filter(x => x[0] / whole * w >= 1)
    let x = 0
    for (const [n, hex] of parts) { const pw = n / whole * w; fillRect(dc, x, 3, Math.max(1, pw - 2), 8, 4, hex); x += pw }
    const mark = Math.min(w - 5, Math.max(2, (b.fixed + Math.max(0, b.pool) * (b.len - b.days + 1) / b.len) / whole * w))
    fillRect(dc, mark - 2, 0, 7, 14, 3, T.box)
    fillRect(dc, mark, 0, 3, 14, 1.5, T.ink)
  }
  s.addImage(dc.getImage()).imageSize = new Size(w, 14)
  v.addSpacer(9)
}
const dayOf = key => Number(key.slice(8)) + " " + monthName(key).slice(0, 3)
// The budget month: what was left after each day, an even pace, and where the usual pace leads.
function runway(b, w, h) {
  const dc = canvas(w, h), low = h - 24, top = Math.max(1, b.pool), px = i => i / b.len * w, py = n => 12 + (1 - Math.max(0, Math.min(1, n / top))) * (low - 12), n = b.line.length - 1
  const dots = (x1, y1, x2, y2, step, r, hex) => { const k = Math.floor(Math.hypot(x2 - x1, y2 - y1) / step); for (let i = 1; i <= k; i++) fillRect(dc, x1 + (x2 - x1) * i / k - r, y1 + (y2 - y1) * i / k - r, 2 * r, 2 * r, r, hex) }
  fillRect(dc, 0, 0, w, h, 14, T.box)
  const p = new Path()
  p.move(new Point(0, low))
  b.line.forEach((v, i) => p.addLine(new Point(px(i), py(v))))
  p.addLine(new Point(px(n), low))
  p.closeSubpath()
  dc.addPath(p)
  dc.setFillColor(col(T.lime))
  dc.fillPath()
  dots(0, py(top), w, low, 9, 1, "#A9B98C")
  const end = b.left - b.pace * (b.days - 1), out = end < 0 ? Math.min(b.len, n + Math.max(0, b.left) / (b.pace || 1)) : b.len
  dots(px(n), py(b.left), px(out), py(Math.max(0, end)), 8, 1.7, end < 0 ? T.red : T.lime)
  fillRect(dc, px(n) - 7, py(b.left) - 7, 14, 14, 7, T.box)
  fillRect(dc, px(n) - 5, py(b.left) - 5, 10, 10, 5, T.ink)
  const words = end < 0 ? (b.left < 0 ? "nothing left" : "runs out " + dayOf(addDays(b.from, Math.floor(out)))) : brief(end) + " left"
  fillRect(dc, w - 16 - Math.max(116, digitsWidth(words) * 23), 8, Math.max(116, digitsWidth(words) * 23) + 8, 39, 6, T.box) // the dots stay behind the words
  write(dc, "At your usual pace", w - 134, 9, 126, 12, T.ink, "semibold")
  const size = 23, ww = digitsWidth(words) * size
  dc.setFont(new Font(DIGITS, size))
  dc.setTextColor(col(end < 0 ? T.red : T.lime))
  dc.setTextAlignedCenter()
  dc.drawTextInRect(words, new Rect(w - 12 - ww - 20, 26 - (1 - CAP) * size, ww + 40, size * 1.5))
  write(dc, dayOf(b.from), 4, h - 19, 50, 11.5, T.ink, "semibold")
  if (px(n) > 78 && px(n) < w - 78) write(dc, "Today", px(n) - 25, h - 19, 50, 11.5, T.lime, "semibold")
  write(dc, dayOf(b.end), w - 54, h - 19, 50, 11.5, T.ink, "semibold")
  return dc.getImage()
}
// Payments in parts: this budget month, what is still owed, the months to come and the next payments. A tap on them opens the budget in Scriptable.
function loansView(v, b, day, { full, high }) {
  const hex = COLOR.Installments, s = box(v, full, high, hex, 17, 11, 15, 9, 15), w = full - 30, url = `scriptable:///run/${encodeURIComponent(Script.name())}?budget=1`
  s.layoutVertically()
  const top = box(s, w, 57, hex), head = row(top)
  top.layoutVertically()
  onTap(top, "Back", id("day", day.key, 0))
  text(head, "‹", 19, T.dark, "semibold")
  head.addSpacer(8)
  text(head, "Installments", 16, T.dark, "semibold")
  head.addSpacer()
  text(head, brief(b.debt) + " owed", 13, T.dark, "semibold")
  top.addSpacer()
  const sum = top.addStack()
  sum.layoutHorizontally()
  sum.bottomAlignContent()
  digits(sum, money(b.months[0][1]), 38, T.dark)
  sum.addSpacer(7)
  text(sum, "this month", 13, T.dark, "semibold")
  sum.addSpacer()
  s.addSpacer(8)
  const fresh = b.fresh.slice(0, 1), rh = 19
  let rows = 3
  while (rows > fresh.length && high - 20 - 57 - 16 - 30 - rows * rh < 30) rows--
  const bh = Math.max(40, high - 20 - 57 - 8 - (rows ? rows * rh + 9 : 0)), months = b.months.slice(0, 11), dc = canvas(w, bh), peak = Math.max(...months.map(x => x[1])), step = w / Math.max(6, months.length)
  months.forEach(([k, n], i) => {
    const t = Math.max(2, n / peak * (bh - 30)), a = Math.round(n / 100) / 10
    fillRect(dc, i * step, bh - 15 - t, step - 4, t, 5, i ? "#8A4A6B" : T.dark)
    write(dc, String(a), i * step - 2, bh - 15 - t - 13, step, 9.5, T.dark, "semibold")
    write(dc, monthName(k).slice(0, 3), i * step - 2, bh - 13, step, 9.5, T.dark, "semibold")
  })
  const low = s.addStack()
  low.layoutVertically()
  low.url = url
  low.addImage(dc.getImage()).imageSize = new Size(w, bh)
  if (rows) low.addSpacer(9)
  const line = (a, name, sum) => {
    const r = box(low, w, rh, hex), d = box(r, 54, rh, hex)
    r.centerAlignContent()
    d.centerAlignContent()
    text(d, a, 12.5, T.dark, "semibold")
    d.addSpacer()
    text(r, cut(name, 24), 12.5, T.dark, "semibold")
    r.addSpacer()
    digits(r, money(sum), 16, T.dark)
  }
  for (const f of fresh) line("New ›", f.name, f.sum)
  for (const x of b.list.slice(0, rows - fresh.length)) line(dayOf(x.date), x.name, x.sum)
  s.addSpacer()
}
function toggle(parent, words, on, w, h, tap) {
  const s = box(parent, w, h, T.box, 12, 0, 12, 0, 12), dc = canvas(42, 25)
  s.centerAlignContent()
  onTap(s, words, tap)
  text(s, words, 13.5, T.ink, "semibold")
  s.addSpacer()
  fillRect(dc, 0, 0, 42, 25, 12.5, on ? C.less : T.on)
  fillRect(dc, on ? 20 : 3, 3, 19, 19, 9.5, on ? T.dark : T.dim)
  s.addImage(dc.getImage()).imageSize = new Size(42, 25)
}
function tallView(root, d, { full, low, narrow, inner }) {
  const g = new LinearGradient()
  g.colors = GLOW.map(x => col(x[0]))
  g.locations = GLOW.map(x => x[1])
  g.startPoint = new Point(0, 0)
  g.endPoint = new Point(0.75, 1)
  root.backgroundGradient = g
  const v = root.addStack(), n = d.n, st = d.day, credit = Math.round(n.credit || 0)
  v.layoutVertically()
  v.setPadding(14, 16, 14, 16)
  // The balance. A tap here refreshes.
  const top = box(v, full, 66)
  top.layoutVertically()
  if (!d.refused) onTap(top, "Refresh", "refresh")
  const names = row(top)
  text(names, "Balance", 13, "#F0F8DC", "semibold")
  names.addSpacer()
  if (d.note) text(names, d.note[0], 12, d.note[1], "semibold")
  top.addSpacer()
  const big = top.addStack(), total = signed(n.total), beside = credit ? 104 : 0
  big.layoutHorizontally()
  big.bottomAlignContent()
  const size = Math.min(low ? 56 : 62, (full - beside - 8) / (digitsWidth(total) + 0.4))
  digits(big, total, size, T.ink)
  big.addSpacer(4)
  digits(big, "₴", size / 2, T.lime)
  big.addSpacer()
  if (credit) {
    const c = big.addStack()
    c.layoutVertically()
    const a = row(c), b = row(c)
    a.addSpacer()
    text(a, "Credit used", 11.5, T.dim, "semibold")
    b.setPadding(4, 0, 0, 0)
    b.addSpacer()
    digits(b, money(credit), Math.min(23, 100 / digitsWidth(money(credit))), T.red)
    c.size = new Size(beside, 0)
  }
  v.addSpacer(10)

  // A day of the week that is shown, or all of it. A week before opens whole, and with a budget this one too.
  const b = n.b, all = b && st.key === "month" && b.view.uah !== null ? b.view : null, w = all || n.whole, today = n.days.find(x => x.today)
  const day = st.key === w.key && w.uah !== null ? w : n.days.find(x => x.key === st.key && x.uah !== null) || (b && w.uah !== null ? w : today) || w, whole = day === w
  const bought = n.ready && st.buy && day.key === st.key ? n.find(day.key, st.cat, st.buy) : null
  if (bought) return choose(v, d, bought, day, { full, high: inner - 76, low })
  if (b) gauge(v, b, n.ready, !!all, full)

  // The week, with one before and one after. A tap on it shows its categories, and one more leads back to today.
  const nav = box(v, full, 32, T.box, 16), arrow = (sign, title, key) => {
    const s = box(nav, 52, 32)
    s.centerAlignContent()
    s.addSpacer()
    text(s, sign, 21, key ? T.lime : T.on, "semibold")
    s.addSpacer()
    if (key) onTap(s, title, id("day", key, 0))
  }
  nav.centerAlignContent()
  arrow("‹", "The week before", n.ready && !all && w.older)
  nav.addSpacer()
  const pill = nav.addStack()
  pill.centerAlignContent()
  pill.cornerRadius = 13
  const lit = whole && n.ready && !b
  pill.backgroundColor = col(lit ? T.ink : T.box)
  pill.setPadding(6, 14, 6, 14)
  if (n.ready && w.uah !== null) onTap(pill, w.name, id("day", all ? "week" : whole ? w.back : w.key, 0))
  text(pill, w.name, 13, lit ? T.dark : T.ink, "semibold")
  pill.addSpacer(8)
  digits(pill, signed(w.uah), 18, lit ? T.dark : T.ink)
  nav.addSpacer()
  arrow("›", "The week after", n.ready && !all && w.newer)
  v.addSpacer(7)

  // The week gets more room than the mosaic. An open category takes some of it for its list.
  const sums = {}
  for (const g of day.list) sums[g.group] = (sums[g.group] || 0) + g.uah
  // share: the part of a month's limits that belongs to what is shown. A single day has none.
  const share = b && b.ready && whole ? (all ? 1 : 7 / b.len) : 0, limit = g => (share && !b.planned(g) ? (b.limits[g] || 0) * share : 0), loans = share && st.cat === "Installments" && b.list.length > 0
  const open = n.ready && day.key === st.key && (!!sums[st.cat] || !!limit(st.cat) || loans), both = inner - 76 - 32 - 7 - 8 - (b ? 59 : 0), strip = Math.round(both * (b ? (open ? 0.3 : 0.42) : open ? 0.33 : 0.55)), high = both - strip
  // This week: how much a day is left. A week before in the same budget month: an even share.
  const allow = !b || !b.ready ? 0 : n.whole.key === "week" ? b.perDay : n.days[0].key >= b.from ? Math.max(0, b.pool / b.len) : 0
  const bars = row(v), bw = Math.floor((full - 6 * 5) / 7), peak = Math.max(1, allow, ...n.days.map(x => x.uah || 0))
  bars.spacing = (full - 7 * bw) / 6
  if (all) bars.addImage(runway(b, full, strip)).imageSize = new Size(full, strip)
  else for (const x of n.days) {
    const c = box(bars, bw, strip)
    c.addImage(dayPillar(x, peak, n.ready && (x === day || (whole && x.uah !== null)), bw, strip, n.ready ? allow : 0)).imageSize = new Size(bw, strip)
    if (n.ready && x.uah !== null) onTap(c, `${x.name} ${money(x.uah)}`, id("day", x.key, 0))
  }
  v.addSpacer(8)
  const say = words => {
    const s = box(v, full, high, T.box, 17, 14, 16, 14, 16)
    s.layoutVertically()
    lineText(s, words, 14, T.dim, "semibold")
    s.addSpacer()
  }
  if (!n.ready) say(n.out && n.out === n.all ? "monobank gives no purchases now" : "Reading your purchases" + (n.all > 1 ? `, ${n.read} of ${n.all}` : ""))
  else if (loans) loansView(v, b, day, { full, high })
  else if (open) inside(v, d, day, st.cat, sums[st.cat] || 0, { full, high, low, narrow, b: share && !b.planned(st.cat) ? b : null, limit: limit(st.cat) })
  else {
    if (share) for (const g of [...n.cats, "Other"]) if (limit(g) && !sums[g]) sums[g] = 0
    const weight = ([g, uah]) => Math.max(uah, limit(g)), list = Object.entries(sums).sort((a, b) => weight(b) - weight(a)), size = x => Math.pow(x, 0.62)
    if (!list.length) say(day.today ? "Nothing yet" : "Nothing spent")
    else
    // As many categories as fit. The others are one tap away.
    for (let most = Math.min(low ? 8 : 10, list.length); ; most--) {
      const long = list.length > most, per = long ? most - 1 : most, page = long && st.key === day.key && (st.page || 0) * per < list.length ? st.page || 0 : 0, rest = list.slice((page + 1) * per)
      const tiles = list.slice(page * per, page * per + per).map(([name, uah]) => ({ name, uah, limit: limit(name), v: size(Math.max(uah, limit(name))), hex: COLOR[name] || COLOR.Other, icon: SYMBOL[name] || "ellipsis", tap: id("day", day.key, 0, name) }))
      const others = (page ? list.slice(0, per) : rest).reduce((k, x) => k + x[1], 0)
      if (long) tiles.push({ name: rest.length ? rest.length + " more" : "Back", uah: rest.length ? rest.reduce((k, x) => k + x[1], 0) : others, v: 0, hex: T.on, white: true, tap: id("day", day.key, rest.length ? page + 1 : 0) })
      const all = tiles.reduce((k, t) => k + t.v, 0) || 1, best = arrange(tiles.map(t => ({ ...t, v: Math.max(t.v, all * 0.05) })), full, high)
      if (best) { mosaic(v, best, full, high); break }
      if (most < 3) { say(tiles.map(t => `${t.name} ${brief(t.uah)}`).join(", ")); break }
    }
  }
  v.addSpacer()
}
// One category fills the mosaic: what was bought, the biggest first.
function inside(v, d, day, cat, sum, { full, high, low, narrow, b, limit }) {
  const s = box(v, full, high, COLOR[cat] || COLOR.Other, 17, 12, 15, 8, 15), w = full - 30, big = b ? (low ? 36 : 44) : narrow ? 44 : 56, extra = b ? 42 : 0
  s.layoutVertically()
  const line = s.addStack()
  line.spacing = 10
  const top = box(line, w - 50, Math.ceil(35 + CAP * big + 3), COLOR[cat] || COLOR.Other), pic = box(line, 40, 40, "#FFFFFF", 20)
  line.layoutHorizontally()
  line.topAlignContent()
  top.layoutVertically()
  onTap(top, "Back", id("day", day.key, 0))
  pic.backgroundColor = col("#FFFFFF", 0.35)
  pic.centerAlignContent()
  pic.url = `scriptable:///run/${encodeURIComponent(Script.name())}?edit=${encodeURIComponent(cat)}`
  symbol(pic, SYMBOL[cat] || "ellipsis", 23, T.dark)
  const head = box(top, w - 50, 26)
  head.centerAlignContent()
  text(head, "‹", 19, T.dark, "semibold")
  head.addSpacer(8)
  text(head, cat, 17, T.dark, "semibold")
  head.addSpacer()
  top.addSpacer(9)
  const sumRow = row(top), words = signed(sum)
  digits(sumRow, words, Math.min(big, (w - 50 - (limit ? 64 : 0)) / digitsWidth(words)), T.dark)
  if (limit) {
    sumRow.addSpacer(7)
    text(sumRow, "of " + brief(limit), 14, T.dark, "semibold")
  }
  sumRow.addSpacer()
  s.addSpacer(b ? 6 : 11)
  if (b) limitRow(s, b, day, cat, sum, limit, w)
  const list = day.list.filter(g => g.group === cat), rh = 32, fit = Math.floor((high - 20 - 26 - 20 - CAP * big - 3 - extra + (b ? 5 : 0)) / (rh + 1.5)), long = list.length > fit, per = long ? Math.max(1, fit - 1) : fit
  const page = long && (d.day.page || 0) * per < list.length ? d.day.page || 0 : 0, rest = list.slice((page + 1) * per), hex = COLOR[cat] || COLOR.Other
  const rowOf = tap => {
    const l = s.addStack()
    l.size = new Size(w, 1.5)
    l.backgroundColor = col(T.dark, 0.18)
    l.addSpacer()
    const r = box(s, w, rh, hex)
    r.centerAlignContent()
    onTap(r, "Open", tap)
    return r
  }
  for (const g of list.slice(page * per, page * per + per)) {
    const r = rowOf(id("buy", day.key, cat, g.name))
    text(r, cut(g.name, narrow ? 17 : 22), 15, T.dark, "semibold")
    r.addSpacer(7)
    text(r, g.n > 1 ? "×" + g.n : day.month ? dayOf(dayKey(g.t)) : day.week ? dayName(g.t) : clock(g.t), 12, "#3A3A40")
    r.addSpacer()
    digits(r, signed(g.uah), 20, T.dark)
  }
  if (long && fit > 1) {
    const r = rowOf(id("day", day.key, rest.length ? page + 1 : 0, cat))
    text(r, rest.length ? `${rest.length} more` : "Back to the first", 14, T.dark, "semibold")
    r.addSpacer()
    if (rest.length) digits(r, signed(rest.reduce((k, g) => k + g.uah, 0)), 16, T.dark)
  }
  s.addSpacer()
}
// What is left of the limit, and a tap to make it bigger or smaller. The tap carries the new limit, because the script runs twice.
const LIMIT_STEP = 500
function limitRow(s, b, day, cat, sum, limit, w) {
  const now = b.limits[cat] || 0, hex = COLOR[cat] || COLOR.Other, line = box(s, w, 32, hex)
  line.centerAlignContent()
  text(line, limit ? (sum > limit * 1.005 ? `${money(sum - limit)} over` : `${money(limit - sum)} left`) : "No limit", 13, T.dark, "semibold")
  line.addSpacer()
  const button = (sign, title, to) => {
    const c = box(line, 38, 30, T.dark, 10)
    c.centerAlignContent()
    onTap(c, title, id("lim", day.key, cat, to))
    text(c, sign, 18, T.ink, "semibold")
  }
  button("−", "Less", Math.max(0, Math.ceil(now / LIMIT_STEP) * LIMIT_STEP - LIMIT_STEP))
  line.addSpacer(7)
  text(line, now ? brief(now) + " a month" : "a month", 13, T.dark, "semibold")
  line.addSpacer(7)
  button("+", "More", now ? Math.floor(now / LIMIT_STEP) * LIMIT_STEP + LIMIT_STEP : Math.max(1, Math.round((b.usual[cat] || 0) / LIMIT_STEP)) * LIMIT_STEP)
  s.addSpacer(10)
}
const dayName = t => n3(WEEKDAYS[(new Date(dayKey(t) + "T12:00:00Z").getUTCDay() + 6) % 7]), n3 = s => s.slice(0, 3)
// One purchase: another category, for this shop always or only here.
function choose(v, d, g, day, { full, high, low }) {
  const st = d.day, always = g.named && st.always !== false, me = [day.key, st.cat, st.buy], head = box(v, full, 34)
  head.centerAlignContent()
  onTap(head, "Back", id("day", day.key, 0, st.cat))
  text(head, "‹", 21, T.lime, "semibold")
  head.addSpacer(9)
  text(head, cut(g.name, low ? 15 : 18), 19, T.ink, "semibold")
  head.addSpacer(8)
  text(head, g.n > 1 ? "×" + g.n : `${dayName(g.t)} ${clock(g.t)}`, 12, T.dim)
  head.addSpacer()
  digits(head, signed(g.uah), 26, T.red)
  v.addSpacer(8)
  const cells = d.n.cats.length - BASE.length < OWN_MOST ? [...d.n.cats, null] : d.n.cats, sh = low ? 40 : 44, count = Math.ceil(cells.length / 3)
  const h = Math.min(56, Math.floor((high - 34 - 16 - 2 * sh - 7) / count) - 5), w = Math.floor((full - 10) / 3), tallCell = h >= 48
  for (let i = 0; i < count; i++) {
    if (i) v.addSpacer(5)
    const line = row(v)
    line.spacing = 5
    for (const c of cells.slice(i * 3, i * 3 + 3)) {
      const s = box(line, w, h, c ? COLOR[c] : T.box, 12, tallCell ? 8 : 0, 9, tallCell ? 7 : 0, 9), hex = c ? T.dark : T.lime
      if (tallCell) s.layoutVertically(); else s.centerAlignContent()
      if (c) onTap(s, c, id("set", ...me, always ? 1 : 0, c))
      else s.url = `scriptable:///run/${encodeURIComponent(Script.name())}?new=1`
      if (!c || (c === g.group && !g.off)) {
        s.borderWidth = c ? 3 : 1.5
        s.borderColor = col(c ? T.ink : T.bar)
      }
      symbol(s, c ? SYMBOL[c] : "plus", 16, hex)
      s.addSpacer(tallCell ? null : 6)
      text(s, c || "New", Math.min(12.5, fitted(c || "New", tallCell ? w - 18 : w - 42)), hex, "semibold")
      if (!tallCell) s.addSpacer()
    }
    line.addSpacer()
  }
  v.addSpacer(8)
  if (g.named) toggle(v, "Always for " + cut(g.name, low ? 17 : 21), always, full, sh, id("all", ...me, always ? 0 : 1))
  if (g.named) v.addSpacer(7)
  toggle(v, "Don't count as spending", g.off, full, sh, id("off", ...me, always ? 1 : 0, g.off ? 0 : 1))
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
  if (tall) {
    tallView(root, d, { full, low, narrow, inner: (narrow ? 324 : low ? 354 : sw >= 440 && sw < 600 ? 393 : 382) + tall - 28 })
    return root
  }
  if (family === "large") {
    weekView(root, d, { full, low, narrow })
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
async function loadData(family) {
  const token = readToken(), cache = readCache(), action = (config.runsInWidget && args.widgetAction && args.widgetAction.id) || ""
  const before = cache.seen, [what, key, ...more] = action.split(":").map(x => decodeURIComponent(x)), chose = ["day", "buy", "all", "set", "off", "lim"].includes(what), tapped = !!action && !chose
  if (chose) {
    const [cat, buy, always, to] = more, it = { key, cat, buy }
    if (what === "set" || what === "off") {
      change(numbers(cache, readChoice(), Date.now()), it, always === "1", what === "set" ? { to } : { off: to === "1" }, Date.now())
      if (isShared()) try { writeShared(cache, Date.now()) } catch (e) { console.warn(`share: ${e.message}`) }
    }
    if (what === "lim" && Number(buy) >= 0) {
      const plan = readPlan()
      if (Number(buy)) plan.limits[cat] = Number(buy); else delete plan.limits[cat]
      writePlan(plan)
    }
    const next = what === "lim" ? { key, page: 0, cat } : what === "day" ? { key, page: Number(more[0]), cat: more[1] } : what === "buy" ? it : what === "set" ? { key, cat } : { ...it, always: always === "1" }
    fm.writeString(dayPath, JSON.stringify({ ...next, at: Date.now() }))
  }
  // A chosen day is shown at once from what is on this iPhone. The script runs again for the new picture, so that run asks nothing either.
  const day = readFile(dayPath, { at: 0 }), since = Date.now() - day.at
  if (token && !cache.broken && !(chose || (config.runsInWidget && !action && since >= 0 && since < 8000))) {
    await sync(cache, token)
    // No iCloud right now must not stop the widget.
    if (isShared()) try { writeShared(cache, Date.now()) } catch (e) { console.warn(`share: ${e.message}`) }
  }
  const now = Date.now(), old = now - (cache.seen || 0), shown = since >= 0 && since < 10 * MIN ? day : { key: null, page: 0 } // after 10 minutes today is shown again
  const n = numbers(cache, readChoice(), now, family === "extraLargePortrait" && shown.key && !["week", "month"].includes(shown.key) ? shown.key.replace(/^w/, "") : null)
  // A tap runs the script twice, for the tap and for the new picture. Both show the sign.
  if (tapped) { cache.tappedWeek = now; writeCache(cache) }
  const justTapped = config.runsInWidget && now - (cache.tappedWeek || 0) < 20000
  return {
    refused: !!cache.refused, n,
    day: shown,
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
  const w = buildWidget(family, await loadData(family), Date.now())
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
  const n = numbers(cache, readChoice(), now), items = sharedList(cache, now, n), [f, path] = sharedPlace()
  if (!items.length) return 0
  f.writeString(path, JSON.stringify({ made: dayKey(now) + " " + clock(now), shown: { today: n.periods[0].now, week: n.periods[1].now, days: n.days.map(d => [d.key, d.uah]) }, items }, null, 1))
  return items.length
}
function sharedList(cache, now, n) {
  const mine = Object.fromEntries(n.every.map(x => [x.id, x]))
  const month = firstDay(dayKey(now)), months = yearOf(month), from = dayStart(months[months.length - 5]), names = readNames()
  const type = Object.fromEntries((cache.cards || []).map(c => [c.id, c.type])), code = c => (c === UAH ? {} : { currency: c })
  return allMoney(cache, chosen(cache, readChoice()), months).filter(x => x.t >= from && (TRANSFER.has(x.mcc) || x.t >= Math.min(dayStart(month), dayStart(monday(dayKey(now)))))).sort((a, b) => a.t - b.t).map(x => ({
    time: dayKey(x.t) + " " + clock(x.t), amount: x.amount / 100, ...code(x.cur), name: x.name || (names[x.id] || [])[1] || null, group: (mine[x.id] || {}).group || groupOf[x.mcc] || "Other",
    kind: x.own ? "own" : x.sign === CANCELLED ? "cancelled" : isIncome(x.amount, x.mcc, x.sign) ? "income" : "spending", from: type[x.card] || "jar", counted: !x.side && !(mine[x.id] || {}).off,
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
// A category's name and emoji, on a page inside Scriptable. Gives {name, icon}, {delete: true} or null, and a way to say that it is done.
const EMOJI = "🛒 🥐 🍎 🥩 🍫 ☕️ 🍔 🍕 🍣 🍷 🍺 🚕 🚗 ⛽️ 🚆 🚲 🛴 ✈️ 🏖️ 🏨 🏠 🛋️ 🔧 🪴 🧹 💡 📱 💧 🔥 📺 💊 🩺 🦷 🏋️ 🧘 💄 💅 💇 👕 👟 🛍️ 📦 🎁 🎮 🎬 🎵 📚 🎓 🐶 🐱 👶 👪 ❤️ 💸 💳 🏦 🧾 ⭐️".split(" ")
async function categoryPage({ title, lead, name, icon, color, first }) {
  const w = new WebView(), now = isEmoji(icon || "") ? icon : ""
  await w.loadHTML(PAGE(`<style>input[type=text]{width:100%;height:54px;border:0;border-radius:14px;background:#1A2431;color:#fff;font:600 18px -apple-system,system-ui;padding:0 16px}h3{font:600 15px -apple-system,system-ui;color:#9AA7B8;margin:22px 0 9px}
.see{display:flex;align-items:center;gap:14px;background:${color};color:#0A0A0D;border-radius:18px;padding:0 18px;height:76px;font:700 20px -apple-system,system-ui;margin-bottom:18px}.see b{font-size:34px;font-weight:400}.see span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.em{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-top:10px}.em button{height:50px;border:0;border-radius:13px;background:#1A2431;font-size:26px;padding:0}.em .on{box-shadow:0 0 0 3px #FFD166}
.foot{position:sticky;bottom:0;background:linear-gradient(#10161F00,#10161F 22%);padding:26px 0 6px;margin-top:auto}.plain{display:block;width:100%;height:46px;border:0;background:none;font:600 16px -apple-system,system-ui;color:#FF7B6B;margin-top:4px}.plain.y{color:#FFD166}</style>
<h2>${esc(title)}</h2><p class="lead">${esc(lead)}</p><div class="see"><b id="e"></b><span id="t"></span></div>
${name === null ? "" : `<input type="text" id="n" maxlength="14" placeholder="Name" aria-label="Name" autocomplete="off" value="${esc(name)}">`}
<h3>Emoji</h3><input type="text" id="k" placeholder="Any emoji from your keyboard" aria-label="Any emoji from your keyboard" autocomplete="off"><div class="em">${EMOJI.map(x => `<button type="button" data-e="${x}">${x}</button>`).join("")}</div>
${first ? `<button class="plain y" type="button" data-e="">Use the first icon</button>` : ""}${first === false ? `<button class="plain" type="button" data-do="delete">Delete this category</button>` : ""}
<div class="foot"><button class="go" id="s" data-do="save">Save</button></div><script>
(function(){var q=function(x){return document.querySelector(x)},n=q("#n"),k=q("#k"),s=q("#s"),icon=${JSON.stringify(now)},fixed=${JSON.stringify(name === null ? title : "").replace(/</g, "\\u003c")}
function up(){var t=n?n.value.trim():fixed;q("#e").textContent=icon;q("#t").textContent=t||"Name";s.disabled=!t${name === "" ? "||!icon" : ""};s.dataset.v=JSON.stringify({name:t,icon:icon});document.querySelectorAll(".em button").forEach(function(b){b.className=b.dataset.e===icon?"on":""})}
if(n)n.addEventListener("input",up)
k.addEventListener("input",function(){var all=window.Intl&&Intl.Segmenter?Array.from(new Intl.Segmenter().segment(k.value),function(x){return x.segment}):Array.from(k.value),e=all.filter(function(x){return /\\p{Extended_Pictographic}|\\p{Regional_Indicator}|\\u20E3/u.test(x)}).pop();k.value=e||"";if(e){icon=e;k.blur()}up()})
document.addEventListener("click",function(x){var b=x.target.closest("[data-e]");if(b){icon=b.dataset.e;k.value="";up()}})
up()})()
</script>`))
  const tap = w.evaluateJavaScript("mono.next(completion)", true).catch(e => ({ problem: e })), closed = w.present(true).then(() => null)
  const answer = await Promise.race([closed, tap])
  if (!answer) return null
  if (answer.problem) { await closed; throw answer.problem }
  const t = typeof answer === "string" ? JSON.parse(answer) : answer
  return {
    ...(t.do === "delete" ? { delete: true } : JSON.parse(t.v)),
    done: async (head, words) => {
      await w.evaluateJavaScript(`mono.show(${JSON.stringify(`<h2>${esc(head)}</h2><p class="lead">${esc(words)}</p>`).replace(/</g, "\\u003c")}, true); 0`)
      await closed
    },
  }
}
// After a tap on "New" in the widget, the purchase that was open goes to the new category.
async function newCategory(open) {
  const edits = readEdits(), cats = categories(edits), shop = (open && open.buy) || ""
  if (edits.own.length >= OWN_MOST) {
    const a = new Alert()
    a.title = `${OWN_MOST} own categories at most`
    a.message = "Delete one first: run Mono Week in Scriptable and choose Categories."
    a.addAction("OK")
    await a.present()
    return
  }
  const got = await categoryPage({ title: "New category", lead: shop ? "For " + shop : "Choose a name and an emoji.", name: "", icon: "", color: OWN_COLORS[edits.own.length] })
  if (!got) return
  const had = cats.find(c => shopKey(c) === shopKey(got.name)), to = had || got.name.slice(0, 14)
  if (!had) writeEdits({ ...edits, own: [...edits.own, { name: to, icon: got.icon }] }, Date.now())
  if (shop) {
    change(numbers(readCache(), readChoice(), Date.now()), open, open.always !== false, { to }, Date.now())
    fm.writeString(dayPath, JSON.stringify({ key: open.key, page: 0, at: Date.now() }))
  }
  await got.done(to, (had ? "You have it already. " : "Saved. ") + (shop ? `${shop} is there now. Go to your Home Screen and tap the arrow ‹ in the widget.` : "It is in the list when you tap a purchase in the widget."))
}
// Another emoji for any category. An own one can also be renamed or deleted.
async function editCategory(cat) {
  const edits = readEdits(), cats = [...categories(edits), "Other"], own = edits.own.find(o => o.name === cat)
  if (!cats.includes(cat)) return
  const got = await categoryPage({ title: cat, lead: own ? "Another name or emoji." : "Another emoji.", name: own ? cat : null, icon: SYMBOL[cat], color: COLOR[cat], first: !own })
  if (!got) return
  if (got.delete) {
    swap(cat, null)
    return await got.done("Deleted", "Its purchases are back in their first categories. Tap the balance in the widget to see it.")
  }
  if (own) {
    if (got.icon) own.icon = got.icon
  } else if (got.icon) edits.emoji[cat] = got.icon
  else delete edits.emoji[cat]
  writeEdits(edits, Date.now())
  const taken = own && cats.some(c => c !== cat && shopKey(c) === shopKey(got.name)), to = own && !taken ? got.name.slice(0, 14) : cat
  if (to !== cat) swap(cat, to)
  await got.done(to, (taken ? `The name ${got.name} is taken, so it stays ${cat}. ` : "Saved. ") + "Tap the balance in the widget to see it.")
}
// Another name for an own category, or none: then its purchases go back to where they were.
function swap(from, to) {
  const edits = readEdits(), was = edits.own.find(o => o.name === from)
  edits.own = to ? edits.own.map(o => (o === was ? { ...o, name: to } : o)) : edits.own.filter(o => o !== was)
  for (const k of Object.keys(edits.always)) if (edits.always[k] === from) { if (to) edits.always[k] = to; else delete edits.always[k] }
  for (const k of Object.keys(edits.one)) if (edits.one[k][1] === from) { if (to) edits.one[k][1] = to; else delete edits.one[k] }
  writeEdits(edits, Date.now())
}
async function categoriesMenu() {
  for (;;) {
    // The list closes first, then the page opens.
    const edits = readEdits(), table = new UITable(), changed = [edits.always, edits.one, edits.off, edits.offOne].some(x => Object.keys(x).length)
    let next = null
    table.showSeparators = true
    const add = (name, right, go) => {
      const r = new UITableRow(), a = r.addText(name), b = r.addText(right)
      r.height = 52
      a.widthWeight = 72
      b.widthWeight = 28
      a.titleFont = Font.semiboldSystemFont(17)
      b.rightAligned()
      b.titleFont = Font.systemFont(isEmoji(right) && right.length < 9 ? 26 : 14)
      b.titleColor = Color.gray()
      r.onSelect = () => { next = go }
      table.addRow(r)
    }
    add("New category", "+", () => newCategory(null))
    if (changed) add("What I changed", "", changesList)
    for (const c of [...categories(edits), "Other"]) add(c, isEmoji(SYMBOL[c]) ? SYMBOL[c] : "Emoji", () => editCategory(c))
    await table.present()
    if (!next) return
    await next()
  }
}
// What was changed for each shop. A tap takes a change back.
async function changesList() {
  const table = new UITable()
  table.showSeparators = true
  const draw = () => {
    const edits = readEdits(), rows = [], add = (name, what, undo) => rows.push([name, what, undo])
    for (const k of Object.keys(edits.off)) add(k, "Not counted", e => { delete e.off[k] })
    for (const k of Object.keys(edits.always)) add(k, edits.always[k], e => { delete e.always[k] })
    const one = Object.keys(edits.one).length, off = Object.keys(edits.offOne).length
    if (off) add(`Single purchases: ${off}`, "Not counted", e => { e.offOne = {} })
    if (one) add(`Single purchases: ${one}`, "Other category", e => { e.one = {} })
    table.removeAllRows()
    const top = new UITableRow()
    top.height = 76
    const lead = top.addText("What I changed", rows.length ? "Tap a line to take the change back." : "Nothing is changed.")
    lead.titleFont = Font.boldSystemFont(20)
    lead.subtitleFont = Font.systemFont(13)
    table.addRow(top)
    for (const [name, what, undo] of rows) {
      const r = new UITableRow()
      r.height = 52
      r.dismissOnSelect = false
      const a = r.addText(name), b = r.addText(what)
      a.widthWeight = 65
      b.widthWeight = 35
      a.titleFont = Font.semiboldSystemFont(16)
      b.rightAligned()
      b.titleFont = Font.semiboldSystemFont(14)
      b.titleColor = Color.orange()
      r.onSelect = () => {
        const e = readEdits()
        undo(e)
        writeEdits(e, Date.now())
        draw()
      }
      table.addRow(r)
    }
    table.reload()
  }
  draw()
  await table.present()
}
// ---------- the budget, on a page inside Scriptable ----------
// A budget that was prepared on the Mac comes through the user's own iCloud Drive. Once it is taken, it is only on this iPhone.
const PREPARED = "Mono-budget.json"
async function takePrepared() {
  let f, path, words
  try {
    f = FileManager.iCloud()
    path = f.joinPath(f.documentsDirectory(), PREPARED)
    if (!f.fileExists(path)) return
    if (f.downloadFileFromiCloud) await f.downloadFileFromiCloud(path)
    words = JSON.parse(f.readString(path))
  } catch (e) { return console.warn(`budget: ${e.message}`) }
  const a = new Alert()
  a.title = "Use the prepared budget?"
  a.message = `It has your salary, limits and ${(words.loans || []).length} installments. It moves from iCloud Drive to this iPhone.`
  a.addAction("Use it")
  a.addCancelAction("Not now")
  if (await a.present() !== 0) return
  writePlan({ ...readPlan(), ...words, on: true })
  try { f.remove(path) } catch (e) { console.warn(`budget: ${e.message}`) }
}
async function budgetSetup() {
  await takePrepared()
  const cache = readCache(), had = readPlan(), now = Date.now(), today = dayKey(now)
  if (!(cache.rates || {})[840] && !cache.broken) try { cache.rates = await readRates(); cache.ratesSeen = now; writeCache(cache) } catch (e) { console.warn(`rates: ${e.message}`) }
  const n = numbers(cache, readChoice(), now, null, { ...had, on: true }), usd = (cache.rates || {})[840] || 0
  // The page counts by itself. It gets the sums from here, never the token.
  const b = n.b, up = x => Math.round(x / LIMIT_STEP) * LIMIT_STEP, first = !had.on && !Object.keys(had.limits).length, groups = [...n.cats, "Other"].filter(g => !["Installments", "Bills", "Rent"].includes(g))
  const plan = { ...had, on: true, limits: first ? Object.fromEntries(groups.filter(g => up(b.usual[g] || 0)).map(g => [g, up(b.usual[g])])) : had.limits, bills: first && !had.bills ? up(b.usual.Bills || 0) : had.bills }
  // A loan is shown with what is left of it now.
  plan.loans = had.loans.map(l => { const own = dues([l]).filter(d => b.list.some(x => x.loan === l && x.date === d.date)); return { ...l, left: own.length, next: own.length ? own[0].date : l.next } }).filter((l, i) => l.left || between(had.loans[i].next, today) < 400)
  const data = {
    plan, usd, today, usual: b.usual, groups, fresh: b.fresh, was: had.on, names: n.names(), who: Object.fromEntries(n.names()), came: [b.who, b.jar], left: b.days,
    paid: { loans: b.by.Installments || 0, bills: b.by.Bills || 0 }, soon: b.loansDue, icons: Object.fromEntries(groups.map(g => [g, isEmoji(SYMBOL[g] || "") ? SYMBOL[g] : ""])),
  }
  const w = new WebView()
  await w.loadHTML(PAGE(BUDGET(data)))
  const tap = w.evaluateJavaScript("mono.next(completion)", true).catch(e => ({ problem: e })), closed = w.present(true).then(() => null)
  const answer = await Promise.race([closed, tap])
  if (!answer) return
  if (answer.problem) { await closed; throw answer.problem }
  const t = typeof answer === "string" ? JSON.parse(answer) : answer
  if (t.do === "off") writePlan({ ...had, on: false })
  else writePlan(clean(JSON.parse(t.v), had))
  await w.evaluateJavaScript(`mono.show(${JSON.stringify(t.do === "off" ? `<h2>The budget is off</h2><p class="lead">What you typed is kept. Tap the balance in the widget to see it.</p>` : `<h2>Saved</h2><p class="lead">Go to your Home Screen and tap the balance in the widget. The budget is in the tallest size.</p>`).replace(/</g, "\\u003c")}, true); 0`)
  await closed
}
// Only what a budget has, with numbers that can be counted with.
function clean(p, had) {
  const num = (x, most = 1e8) => { const n = Number(x); return isFinite(n) && n > 0 ? Math.min(n, most) : 0 }, day = x => /^\d{4}-\d\d-\d\d$/.test(x) && isFinite(Date.parse(x))
  return {
    on: true, usd: num(p.usd), rate: num(p.rate, 1000), from: Math.min(28, Math.max(1, Math.round(num(p.from)) || 10)), save: num(p.save), bills: num(p.bills), who: (p.who || []).map(String),
    // Seen as the rent: about the same sum, or the range that was known before.
    rent: (p.rent || []).filter(x => num(x.sum)).slice(0, 6).map(x => { const sum = num(x.sum); return { name: String(x.name || "Rent").slice(0, 30), sum, min: Math.min(num(x.min) || sum, sum * 0.88), max: Math.max(num(x.max), sum * 1.12) } }),
    limits: Object.fromEntries(Object.entries(p.limits || {}).map(([g, n]) => [g, num(n)]).filter(x => x[1])), skip: [...had.skip, ...(p.skip || []).map(String)].filter((x, i, a) => a.indexOf(x) === i).slice(-50),
    loans: (p.loans || []).filter(l => num(l.sum) && day(l.next)).map(l => ({ name: String(l.name || "Installment").slice(0, 40), sum: num(l.sum), left: Math.min(120, Math.round(num(l.left))), next: l.next, day: Number(l.day) || Number(l.next.slice(8)) })),
  }
}
const BUDGET = data => `<style>.page{padding-bottom:0}h3{font:600 15px -apple-system,system-ui;color:#9AA7B8;margin:22px 0 9px}.card{padding:0 14px}
.li{display:flex;align-items:center;gap:10px;min-height:54px;padding:7px 0;width:100%;border:0;background:none;color:#F4F6FA;font:inherit;text-align:left}.li+.li,.ed+.li,.li+.ed{border-top:1px solid #2A3443}.li>span{flex:1;min-width:0;overflow-wrap:anywhere}.li small{display:block;color:#9AA7B8;font-size:13px}.li>.st{flex:none}.li b{font-weight:600;white-space:nowrap}
input{border:0;border-radius:10px;background:#2A3443;color:#FFD166;font:600 16px -apple-system,system-ui;height:40px;padding:0 11px;text-align:right;width:104px;min-width:0}.ed{padding:4px 0 14px;display:grid;grid-template-columns:1fr 1fr;gap:9px}.ed label{font-size:13px;color:#9AA7B8}.ed input{width:100%;text-align:left;margin-top:4px;-webkit-appearance:none}.ed .w{grid-column:1/3}
.st{display:flex;align-items:center;gap:7px}.st button{width:38px;height:36px;border:0;border-radius:11px;background:#2A3443;color:#fff;font:600 19px -apple-system,system-ui;padding:0}.st b{min-width:50px;text-align:center}
.plain{height:44px;border:0;background:none;font:600 15px -apple-system,system-ui;color:#FFD166;padding:0;text-align:left}.plain.r{color:#FF7B6B}.tag{background:#FFD166;color:#2A2106;border-radius:7px;font-size:12px;font-weight:700;padding:2px 7px;margin-right:7px}
.foot{position:sticky;bottom:0;background:linear-gradient(#10161F00,#10161F 18%);padding:22px 0 calc(env(safe-area-inset-bottom) + 14px);margin-top:14px}.free{display:flex;justify-content:space-between;align-items:center;background:#1A2431;border-radius:14px;padding:11px 16px;margin-bottom:9px;font-weight:600}.free b{font-size:21px;color:#5BD68A}.free.bad b{color:#FF7B6B}</style>
<h2>Budget</h2><p class="lead" id="lead"></p><div id="all"></div><div class="foot"><div class="free" id="free"></div><button class="go" id="s" data-do="save">Save</button></div><script>
(function(){var D=${JSON.stringify(data).replace(/</g, "\\u003c")},P=D.plan,open=-1,q=function(x){return document.querySelector(x)}
P.skip=[];D.fresh.forEach(function(f){P.loans.unshift({name:f.name,sum:Math.round(f.sum*100)/100,left:"",next:f.next,day:f.day,fresh:1,key:f.name+Math.round(f.sum)})})
function E(s){return String(s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function M(n){n=Math.round(n);return(n<0?"\u2212":"")+String(Math.abs(n)).replace(/\\B(?=(\\d{3})+$)/g,"\u202f")}
function K(n){n=Math.round(n);return n<1000?String(n):(Math.round(n/100)/10)+"K"}
function V(x){var n=parseFloat(String(x).replace(/[\\s\u00a0\u202f]/g,"").replace(",","."));return n>0?n:0}
var MO="Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")
function last(l){var y=+l.next.slice(0,4),m=+l.next.slice(5,7)-1+(+l.left||1)-1;return MO[m%12]+" "+(y+Math.floor(m/12))}
function step(k,n){return'<span class="st"><button type="button" data-k="'+E(k)+'" data-n="-1" aria-label="'+E(k)+' less">\u2212</button><b>'+(n?K(n):"\u2013")+'</b><button type="button" data-k="'+E(k)+'" data-n="1" aria-label="'+E(k)+' more">+</button></span>'}
function due(){ // still to pay in this budget month: known for the loans that were saved, counted for the others
var end=new Date(Date.parse(D.today+"T12:00:00Z")+(D.left-1)*864e5).toISOString().slice(0,10);return P.loans.reduce(function(s,l){return s+(+l.left>0&&l.next&&l.next<=end?V(l.sum):0)},0)}
function sums(){var pay=V(P.usd)*(V(P.rate)||D.usd),loans=D.paid.loans+due(),lim=0;for(var g in P.limits)lim+=P.limits[g];var rent=P.rent.reduce(function(s,x){return s+V(x.sum)},0);return{pay:pay,loans:loans,free:pay-P.save-loans-rent-Math.max(P.bills,P.bills?D.paid.bills:0)-lim}}
function foot(){var x=sums(),f=q("#free");f.className="free"+(x.free<0?" bad":"");f.innerHTML="<span>"+(x.pay?x.free<0?"Too much planned":"Not planned yet":"Type your salary")+"</span><b>"+(x.pay?M(Math.abs(x.free)):"")+"</b>";var p=q("#pay");if(p)p.textContent=x.pay?M(x.pay):"\u2013"
var bad=!x.pay||P.loans.some(function(l){return !l.fresh&&(!(+l.left>=0)||!V(l.sum)||!l.next)});q("#s").disabled=bad;var o=JSON.parse(JSON.stringify(P));o.usd=V(P.usd);o.rent.forEach(function(x){x.sum=V(x.sum)});o.rate=V(P.rate);o.loans=o.loans.filter(function(l){return !l.fresh||+l.left>0});o.loans.forEach(function(l){l.sum=V(l.sum);l.left=+l.left||0;delete l.fresh;delete l.key});q("#s").dataset.v=JSON.stringify(o)}
function draw(){var h="",x=sums()
q("#lead").textContent="From the "+P.from+(P.from%10==1&&P.from!=11?"st":P.from%10==2&&P.from!=12?"nd":P.from%10==3&&P.from!=13?"rd":"th")+" of each month. It is kept only on this iPhone."
h+='<div class="card"><div class="li"><span>Salary, $</span><input id="usd" inputmode="decimal" value="'+E(P.usd||"")+'" aria-label="Salary in dollars"></div><div class="li"><span>Your rate<small>'+(D.usd?"empty: monobank\u2019s, now "+D.usd:"monobank gave no rate yet")+'</small></span><input id="rate" inputmode="decimal" placeholder="'+(D.usd||"")+'" value="'+E(P.rate||"")+'" aria-label="Your rate"></div><div class="li"><span>In hryvnias</span><b id="pay"></b></div><div class="li"><span>It comes around the</span><span class="st"><button type="button" data-k="*from" data-n="-1" aria-label="Earlier">\u2212</button><b>'+P.from+'</b><button type="button" data-k="*from" data-n="1" aria-label="Later">+</button></span></div><div class="li"><span>Put aside</span>'+step("*save",P.save)+'</div></div>'
if(D.names.length){h+='<h3>Who sends your salary</h3><div class="card">'+D.names.map(function(n){var on=P.who.indexOf(n[0])>=0;return'<button type="button" class="li" data-w="'+E(n[0])+'" aria-pressed="'+on+'"><i class="tick'+(on?"":" no")+'" style="font-style:normal">\u2713</i><span>'+E(n[0])+'</span><b>'+K(n[1])+'</b></button>'}).join("")+'</div>'
if(D.was)h+='<p class="lead" style="margin:9px 2px 0;font-size:14px">In mono this budget month: '+K(D.came[0]+D.came[1])+(D.came[1]?', with '+K(D.came[1])+' from \u00abна зп\u00bb':'')+'</p>'}
h+='<h3>Rent</h3><div class="card">'+P.rent.map(function(x,i){return'<div class="li"><input data-r="name" data-i="'+i+'" maxlength="30" placeholder="Name" aria-label="Name" value="'+E(x.name)+'" style="flex:1;text-align:left;color:#F4F6FA"><input data-r="sum" data-i="'+i+'" inputmode="decimal" placeholder="0" aria-label="A month" value="'+E(x.sum)+'"></div>'}).join("")+(P.rent.length<6?'<button type="button" class="li" data-ar style="color:#FFD166;font-weight:600">+ Add rent</button>':"")+'</div><p class="lead" style="margin:9px 2px 0;font-size:14px">Kept aside until it is paid from mono. If you pay it from NovaPay, it stays aside.</p>'
h+='<h3>Installments, '+K(x.loans)+' this month</h3><div class="card">'+P.loans.map(function(l,i){var on=open===i||l.fresh;return'<button type="button" class="li" data-o="'+i+'"><span>'+(l.fresh?'<i class="tag" style="font-style:normal">New</i>':"")+E(l.name||"Installment")+'<small>'+(l.fresh?"How many payments are left?":+l.left?l.left+" left, till "+last(l):"Paid")+'</small></span><b>'+M(V(l.sum))+'</b></button>'+(on?'<div class="ed"><label class="w">Name<input data-f="name" data-i="'+i+'" maxlength="40" value="'+E(l.name)+'"></label><label>Each month<input data-f="sum" data-i="'+i+'" inputmode="decimal" value="'+E(l.sum)+'"></label><label>Payments left<input data-f="left" data-i="'+i+'" inputmode="numeric" value="'+E(l.left)+'"></label><label class="w">Next payment<input data-f="next" data-i="'+i+'" type="date" value="'+E(l.next)+'"></label><button type="button" class="plain r" data-x="'+i+'">'+(l.fresh?"Not an installment":"Remove")+'</button></div>':"")}).join("")+'<button type="button" class="li" data-a style="color:#FFD166;font-weight:600">+ Add an installment</button></div>'
h+='<h3>Limits for a month</h3><div class="card"><div class="li"><span>Bills<small>usually '+K(D.usual.Bills||0)+'</small></span>'+step("*bills",P.bills)+'</div>'+D.groups.slice().sort(function(a,b){return(D.usual[b]||0)-(D.usual[a]||0)}).map(function(g){return'<div class="li"><span>'+(D.icons[g]?D.icons[g]+" ":"")+E(g)+'<small>usually '+K(D.usual[g]||0)+'</small></span>'+step(g,P.limits[g]||0)+'</div>'}).join("")+'</div>'
if(D.was)h+='<button type="button" class="plain r" data-do="off" style="width:100%;text-align:center;margin-top:12px">Turn the budget off</button>'
q("#all").innerHTML=h;foot()}
document.addEventListener("input",function(e){var t=e.target;if(t.id)P[t.id]=t.value;else if(t.dataset.r)P.rent[t.dataset.i][t.dataset.r]=t.value;else{var l=P.loans[t.dataset.i],f=t.dataset.f;l[f]=t.value;if(f==="next")l.day=+t.value.slice(8);}foot()})
document.addEventListener("click",function(e){var b=e.target.closest("button");if(!b)return;var d=b.dataset
if(d.k){var n=+d.n;if(d.k==="*from")P.from=Math.min(28,Math.max(1,P.from+n));else{var one=d.k==="*save"?1000:500,o=d.k==="*save"?P.save:d.k==="*bills"?P.bills:P.limits[d.k]||0,v=Math.max(0,(n>0?Math.floor(o/one)+1:Math.ceil(o/one)-1)*one);if(d.k==="*save")P.save=v;else if(d.k==="*bills")P.bills=v;else if(v)P.limits[d.k]=v;else delete P.limits[d.k]}}
else if(d.w){var i=P.who.indexOf(d.w);if(i<0)P.who.push(d.w);else P.who.splice(i,1)}
else if(d.o)open=open===+d.o?-1:+d.o
else if("ar" in d)P.rent.push({name:P.rent.length?"":"Rent",sum:""})
else if("a" in d){P.loans.push({name:"",sum:"",left:"",next:D.today,day:+D.today.slice(8)});open=P.loans.length-1}
else if(d.x){var l=P.loans.splice(+d.x,1)[0];if(l.key)P.skip.push(l.key);open=-1}
else return;draw()})
draw()})()
</script>`
async function menu() {
  for (;;) {
    const m = new Alert(), refused = !!readCache().refused
    m.title = "Mono Week"
    if (refused) m.message = "monobank doesn't accept the token any more."
    const items = [["Show the widget", "large"], ["Categories", "cats"], ["Budget", "budget"], ["Update", "update"], isShared() ? ["Stop sharing with Claude", "unshare"] : ["Share with Claude", "share"], ["Choose cards", "cards"], ...(refused ? [["New token", "token"]] : [])]
    items.forEach(([label]) => m.addAction(label))
    m.addCancelAction("Close")
    const i = await m.present()
    if (i === -1) return
    const what = items[i][1]
    if (what === "large") { await present(what); continue }
    if (what === "cats") { await categoriesMenu(); continue }
    if (what === "budget") { await budgetSetup(); continue }
    if (what === "share") { await share(); continue }
    if (what === "unshare") { try { stopSharing() } catch (e) { console.warn(e.message) } continue }
    if (what === "update") { if (await update()) return; continue } // the menu of the old version ends here
    return await setup(what)
  }
}

// ---------- run ----------
if (config.runsInWidget) {
  if (isSetUp()) {
    Script.setWidget(buildWidget(config.widgetFamily || "large", await loadData(config.widgetFamily), Date.now()))
    fm.writeString(ranPath, String(Date.now()))
  } else {
    // Forgotten in Mono: then the shops' names go too.
    if (!readToken()) try { stopSharing() } catch (e) { console.warn(e.message) }
    for (const p of [namesPath, dayPath, editsPath, planPath]) if (!readToken() && fm.fileExists(p)) fm.remove(p)
    Script.setWidget(message("Open Scriptable and run Mono Week to set it up"))
  }
} else if (isSetUp() && (args.queryParameters || {}).new) await newCategory(readFile(dayPath, null))
else if (isSetUp() && (args.queryParameters || {}).edit) await editCategory(args.queryParameters.edit)
else if (isSetUp() && (args.queryParameters || {}).budget) await budgetSetup()
else if (tappedSize()) await present(tappedSize())
else if (isSetUp() && fm.fileExists(ranPath)) await menu()
else await setup()
Script.complete()
// END OF MONO WEEK
