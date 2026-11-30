// Chess'n Math 比赛查询 — 云函数 chessData
// 逻辑与 Chrome 插件版一一对应，只是运行位置换成微信云开发：
//   拉棋手主页 → 解析汇总 + 比赛列表 → 逐场拉成绩表（交叉表）→ 解析逐轮战绩 → 汇总总战绩与对阵数据 → 返回
// 只用 Node 内置模块（https），没有任何 npm 依赖，部署时不需要装包。
// 缓存：同一棋手的数据在函数容器内存里缓存 10 分钟（热复用时重复查询秒回）。
// 注意：云函数默认超时只有 3 秒，首次调用要拉 1 + N 个页面必然超时，
// 必须在云开发控制台把 chessData 的函数超时改到 60 秒（云函数 → chessData → 函数配置 → 超时时间）。
const https = require('https')

// 复用连接（keep-alive）：几十个成绩表页不用每页都重新握手，慢网络下差距明显
const agent = new https.Agent({ keepAlive: true, maxSockets: 10 })

const BASE = 'https://chess-math.org'
const FQE_BASE = 'https://www.fqechecs.qc.ca'
const UA = 'chess-math-miniprogram/1.0 (personal project)'

// ---------- 基础工具 ----------

function httpGetText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA }, timeout: timeoutMs || 15000, agent: agent }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        resolve(httpGetText(new URL(res.headers.location, url).href, timeoutMs))
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error('HTTP ' + res.statusCode + ' ' + url))
        return
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('timeout ' + url)))
    req.on('error', reject)
  })
}

function httpPostText(url, params) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const body = new URLSearchParams(params).toString()
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      agent: agent,
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 15000
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error('HTTP ' + res.statusCode + ' ' + url))
        return
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('timeout ' + url)))
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// 拉页面，失败重试一次（出口网络抖动时不至于整单失败）
async function getWithRetry(url) {
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await httpGetText(url) } catch (e) { lastErr = e }
  }
  throw lastErr
}

// 比赛成绩表页是历史静态页，抓到后在容器内存里缓存：
// 万一一次查询没跑完（60 秒上限），再查一次能接着用已抓好的页，不用从头来。
// 单页超时收紧到 8 秒，避免一两页卡住吃光整次查询的时间预算。
const detailPageCache = {}
async function getDetailPage(url) {
  if (detailPageCache[url]) return detailPageCache[url]
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const html = await httpGetText(url, 8000)
      detailPageCache[url] = html
      return html
    } catch (e) { lastErr = e }
  }
  throw lastErr
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

// 去标签得到纯文本（标签替换成空格，再折叠空白），与浏览器 textContent 近似
function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

// 取一行里 headers 为指定值的单元格纯文本（Drupal Views 的固定写法）
function cellText(rowHtml, headerId) {
  const re = new RegExp('<td[^>]*headers="' + headerId + '"[^>]*>([\\s\\S]*?)</td>')
  const m = String(rowHtml).match(re)
  return m ? stripTags(m[1]) : ''
}

function allRows(html) {
  return String(html).match(/<tr[\s\S]*?<\/tr>/g) || []
}

// ---------- 解析（与插件版 parsePlayerPage / parseSectionPage / extractGames 对应） ----------

function parsePlayerPage(html) {
  const text = stripTags(html)
  const m = text.match(/Tournaments played by\s+(.+?)\s*\[(\d+)\]/) ||
    text.match(/Tournois jou[ée]s par\s+(.+?)\s*\[(\d+)\]/)
  if (!m) return null
  const info = { name: m[1].trim(), id: m[2], rating: null, maxRating: null, gamesYear: null, gamesTotal: null }
  const tournaments = []
  for (const row of allRows(html)) {
    if (row.indexOf('view-max-cote-table-column') >= 0 && row.indexOf('view-parties-table-column') >= 0) {
      info.rating = cellText(row, 'view-cote-table-column')
      info.maxRating = cellText(row, 'view-max-cote-table-column')
      info.gamesYear = cellText(row, 'view-parties50-table-column')
      info.gamesTotal = cellText(row, 'view-parties-table-column')
    }
    if (row.indexOf('view-titre-table-column') >= 0) {
      const a = row.match(/<a[^>]*href="(\/ratings\/tournament\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/)
      if (!a) continue
      tournaments.push({
        date: cellText(row, 'view-datetournoi-table-column'),
        rated: cellText(row, 'view-datemarque-table-column'),
        title: stripTags(a[2]),
        url: BASE + a[1],
        oldRating: cellText(row, 'view-cote-anc-table-column'),
        newRating: cellText(row, 'view-cote-nouv-table-column')
      })
    }
  }
  return { info, tournaments }
}

function parseSectionPage(html) {
  const rows = []
  for (const tr of allRows(html)) {
    // 只认数据行：表头行里是 <th id="view-joueur-id-table-column">，不能算一名棋手
    if (tr.indexOf('<td headers="view-joueur-id-table-column"') < 0) continue
    const nameCell = tr.match(/<td[^>]*headers="view-nothing-1-table-column"[^>]*>([\s\S]*?)<\/td>/)
    let name = ''
    if (nameCell) {
      const a = nameCell[1].match(/<a[^>]*>([\s\S]*?)<\/a>/)
      name = stripTags(a ? a[1] : nameCell[1])
    }
    rows.push({
      rank: parseInt(cellText(tr, 'view-classement-table-column'), 10),
      id: cellText(tr, 'view-joueur-id-table-column'),
      name: name,
      grade: cellText(tr, 'view-scolarite-table-column'),
      oldRating: cellText(tr, 'view-cote-anc-table-column'),
      newRating: cellText(tr, 'view-cote-nouv-table-column'),
      rounds: cellText(tr, 'view-nothing-table-column'),
      total: cellText(tr, 'view-nothing-2-table-column'),
      school: cellText(tr, 'view-ecoles-nom-table-column')
    })
  }
  return rows
}

// 逐轮记录格式："+12" 胜名次12、"-3" 负、"=7" 和、"X" 未赛、"+0" 轮空
function extractGames(sectionRows, playerId) {
  const byRank = new Map(sectionRows.map((r) => [r.rank, r]))
  const me = sectionRows.find((r) => r.id === String(playerId))
  if (!me) return { me: null, games: [] }
  const tokens = (me.rounds || '').replace(/−/g, '-').split(/\s+/).filter(Boolean)
  const games = tokens.map((tok, i) => {
    const mm = tok.match(/^([+\-=])(\d+)$/)
    if (!mm) return { round: i + 1, type: 'skip', raw: tok }
    const result = mm[1] === '+' ? 'W' : (mm[1] === '=' ? 'D' : 'L')
    const oppRank = parseInt(mm[2], 10)
    if (oppRank === 0) return { round: i + 1, type: 'bye', result: result }
    const opp = byRank.get(oppRank)
    return {
      round: i + 1, type: 'game', result: result,
      oppRank: oppRank, oppId: opp ? opp.id : null, oppName: opp ? opp.name : ('#' + oppRank)
    }
  })
  return { me: me, games: games }
}

// ---------- 拉取 + 汇总（带 10 分钟缓存） ----------

const cache = {} // playerId -> { data, fetchedAt }

// 限并发映射：整页抓取时几十个请求一拥而上会被对方站点丢掉一部分，
// 实测 FQE 42 个比赛页全并发时有近半拉不到；限到 5 并发 + 失败重试一次后稳定。
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let idx = 0
  async function worker() {
    while (idx < items.length) {
      const i = idx++
      out[i] = await fn(items[i], i)
    }
  }
  const n = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: n }, worker))
  return out
}

async function loadPlayer(playerId) {
  const hit = cache[playerId]
  if (hit && Date.now() - hit.fetchedAt < 10 * 60 * 1000) return hit.data

  const parsed = parsePlayerPage(await getWithRetry(BASE + '/ratings/id/' + playerId))
  if (!parsed) return null
  const info = parsed.info

  const enriched = await mapLimit(parsed.tournaments, 8, async (t) => {
    let games = [], me = null, field = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const rows = parseSectionPage(await getDetailPage(t.url))
        field = rows.length || null
        const ex = extractGames(rows, info.id)
        me = ex.me
        games = ex.games
        break
      } catch (e) { /* 拉不到就重试一次，再失败留空，不拖垮整次查询 */ }
    }
    return Object.assign({}, t, {
      games: games,
      myRank: me ? me.rank : null,
      myTotal: me ? me.total : '',
      school: me ? me.school : '',
      field: field
    })
  })

  const totals = { W: 0, D: 0, L: 0, games: 0, points: 0 }
  const h2h = {}
  enriched.forEach((t) => {
    t.games.forEach((g) => {
      if (g.type !== 'game') return
      totals.games++
      totals[g.result]++
      totals.points += g.result === 'W' ? 1 : (g.result === 'D' ? 0.5 : 0)
      if (!g.oppId) return
      if (!h2h[g.oppId]) h2h[g.oppId] = { id: g.oppId, name: g.oppName, W: 0, D: 0, L: 0, meetings: [] }
      const rec = h2h[g.oppId]
      rec[g.result]++
      rec.meetings.push({ date: t.date, title: t.title, round: g.round, result: g.result })
    })
  })
  const frequent = Object.values(h2h)
    .map((r) => Object.assign({}, r, { count: r.W + r.D + r.L }))
    .filter((r) => r.count >= 2)
    .sort((a, b) => b.count - a.count)

  const data = { info: info, tournaments: enriched, totals: totals, h2h: h2h, frequent: frequent }
  cache[playerId] = { data: data, fetchedAt: Date.now() }
  return data
}

// ---------- FQE（与插件版 fqeCandidates / fqeProfile / fqeTournaments / parseFqeTournament 对应） ----------

function tdTexts(rowHtml) {
  const out = []
  const re = /<td[^>]*>([\s\S]*?)<\/td>/g
  let m
  while ((m = re.exec(rowHtml))) out.push(stripTags(m[1]))
  return out
}

function tdRaws(rowHtml) {
  const out = []
  const re = /<td[^>]*>([\s\S]*?)<\/td>/g
  let m
  while ((m = re.exec(rowHtml))) out.push(m[1])
  return out
}

function normTokens(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
}

function sameName(a, b) {
  const ta = normTokens(a).sort().join(' ')
  const tb = normTokens(b).sort().join(' ')
  return ta !== '' && ta === tb
}

async function fqeCandidates(nom, prenom) {
  const html = await httpPostText(FQE_BASE + '/membres/list-membres.php?c=Qui&s=1&lpp=30',
    { Matricule: '0', Name: nom, FName: prenom, Page: '1' })
  const out = []
  // 注意：这个列表片段是坏 HTML —— 数据行只有 </tr> 没有 <tr> 开标签（浏览器会自动修复，
  // 正则不行），所以按 </tr> 切块逐块找，而不是匹配 <tr>...</tr>
  for (const row of String(html).split(/<\/tr>/i)) {
    const a = row.match(/<a[^>]*href="[^"]*index\.php\?Id=(\d+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!a) continue
    const tds = tdTexts(row)
    out.push({
      matricule: a[1],
      name: stripTags(a[2]),
      region: tds.length > 2 ? tds[2] : '',
      expiry: tds.length > 3 ? tds[3] : ''
    })
  }
  return out
}

// 姓名两种顺序都试，只留全名精确匹配的（与插件版 fqeFindByName 对应）
async function fqeFindByName(fullName) {
  const toks = String(fullName || '').trim().split(/\s+/).filter(Boolean)
  if (toks.length < 2) return []
  const tries = [
    [toks[0], toks[toks.length - 1]],
    [toks[toks.length - 1], toks[0]]
  ]
  const seen = new Map()
  for (const [nom, prenom] of tries) {
    let cands = []
    try { cands = await fqeCandidates(nom, prenom) } catch (e) {}
    cands.forEach((c) => { if (sameName(c.name.replace(',', ' '), fullName)) seen.set(c.matricule, c) })
    if (seen.size) break
  }
  return Array.from(seen.values())
}

// 宽松姓名搜索（小程序「按名字查」用）：姓/名两种顺序都试，单个词时姓、名都试；
// 候选不做精确过滤、交给用户在列表里挑，但要求候选姓名至少包含一个搜索词
// （防服务器在空条件时返回未过滤的全量名单）；精确全名匹配排最前，最多 30 条。
async function fqeSearchLoose(name) {
  const raw = String(name || '').trim().split(/\s+/).filter(Boolean)
  if (!raw.length) return []
  const tries = []
  if (raw.length === 1) {
    tries.push([raw[0], ''])
    tries.push(['', raw[0]])
  } else {
    tries.push([raw[0], raw.slice(1).join(' ')])
    tries.push([raw[raw.length - 1], raw.slice(0, -1).join(' ')])
  }
  const wanted = new Set(normTokens(name))
  const seen = new Map()
  for (const [nom, prenom] of tries) {
    let cands = []
    try { cands = await fqeCandidates(nom, prenom) } catch (e) {}
    cands.forEach((c) => {
      if (seen.has(c.matricule)) return
      const toks = normTokens(c.name.replace(',', ' '))
      if (!toks.some((t) => wanted.has(t))) return
      seen.set(c.matricule, c)
    })
  }
  const all = Array.from(seen.values())
  const exact = all.filter((c) => sameName(c.name.replace(',', ' '), name))
  const rest = all.filter((c) => !sameName(c.name.replace(',', ' '), name))
  return exact.concat(rest).slice(0, 30)
}

function parseFqeProfile(html, matricule) {
  const text = stripTags(html)
  const grab = (re) => { const m = text.match(re); return m ? m[1].trim() : '' }
  let pname = ''
  const pi = text.indexOf('Profil Joueur')
  if (pi >= 0) {
    const mm = text.slice(Math.max(0, pi - 80), pi).match(/([A-ZÀ-Þ][A-ZÀ-Þ' .-]*,\s*[A-Za-zÀ-ÿ' .-]+?)\s*$/)
    if (mm) pname = mm[1].trim()
  }
  const p = {
    matricule: String(matricule),
    name: pname,
    rank: grab(/Rang\s+(\d+)/),
    expiration: grab(/Expiration\s+(\d{4}\/\d{2}\/\d{2})/),
    age: grab(/Âge\s+([A-Za-zÀ-ÿ]+)/),
    fce: grab(/# FCE\s+(\d+)/),
    fide: grab(/# FIDE\s+(\d+)/),
    lente: '', lenteN: '', rapide: '', rapideN: '', blitz: '', blitzN: '', region: '',
    maxRapide: '', maxRapidePerf: '', maxLente: '', maxLentePerf: ''
  }
  for (const row of allRows(html)) {
    const tds = tdTexts(row)
    if (tds.length === 7 && /^\d+$/.test(tds[0]) && /^\d+$/.test(tds[2])) {
      p.lente = tds[0]; p.lenteN = tds[1]
      p.rapide = tds[2]; p.rapideN = tds[3]
      p.blitz = tds[4]; p.blitzN = tds[5]
      p.region = tds[6]
    }
    const th = row.match(/<th[^>]*>([\s\S]*?)<\/th>/)
    if (th && stripTags(th[1]) === 'Maximum atteint' && tds.length >= 4) {
      p.maxRapide = tds[2]; p.maxRapidePerf = tds[3]
    }
  }
  return p
}

async function fqeTournaments(matricule) {
  const all = []
  for (let page = 1; page <= 8; page++) {
    const html = await httpPostText(FQE_BASE + '/membres/list-tournois.php?c=Cote&s=-1&lpp=25',
      { Matricule: String(matricule), Page: String(page) })
    let rows = 0
    for (const row of allRows(html)) {
      const a = row.match(/<a[^>]*href="[^"]*tournois\.php\?t=(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/)
      if (!a) continue
      const tds = tdTexts(row)
      if (tds.length < 10) continue
      const dates = tds[9].match(/\d{4}\/\d{2}\/\d{2}/g) || []
      all.push({
        tid: a[1],
        title: stripTags(a[2]),
        avant: tds[1],
        apres: tds[2],
        ville: tds[3],
        type: tds[7],
        nbJrs: tds[8],
        termine: dates[0] || '',
        coteLe: dates[1] || ''
      })
      rows++
    }
    if (!rows) break
  }
  return all
}

function parseFqeTournament(html, matricule) {
  const tables = String(html).match(/<table[\s\S]*?<\/table>/g) || []
  let found = null
  for (const tb of tables) {
    const th = tb.match(/<th[^>]*>([\s\S]*?)<\/th>/)
    const section = th ? stripTags(th[1]) : ''
    if (!/^Section/.test(section)) continue
    const rows = []
    for (const tr of allRows(tb)) {
      const raws = tdRaws(tr)
      if (raws.length < 8) continue
      const a = raws[1].match(/<a[^>]*href="[^"]*index\.php\?Id=(\d+)"[^>]*>([\s\S]*?)<\/a>/)
      if (!a) continue
      const texts = raws.map(stripTags)
      const rounds = []
      for (let i = 6; i < texts.length - 1; i++) rounds.push(texts[i])
      rows.push({
        rank: parseInt(texts[0], 10),
        id: a[1],
        name: stripTags(a[2]),
        av: texts[2],
        prf: texts[3],
        ap: texts[4],
        rounds: rounds,
        total: texts[texts.length - 1]
      })
    }
    const me = rows.find((r) => r.id === String(matricule))
    if (me) found = { section: section, rows: rows, me: me }
  }
  return found
}

function fqeGamesFromSection(parsed) {
  if (!parsed) return []
  const byRank = new Map(parsed.rows.map((r) => [r.rank, r]))
  return parsed.me.rounds.map((tok, i) => {
    const mm = String(tok).replace(/−/g, '-').match(/^([+\-=])(\d+)$/)
    if (!mm) return { round: i + 1, type: 'skip', raw: tok }
    const result = mm[1] === '+' ? 'W' : (mm[1] === '=' ? 'D' : 'L')
    const oppRank = parseInt(mm[2], 10)
    if (oppRank === 0) return { round: i + 1, type: 'bye', result: result }
    const opp = byRank.get(oppRank)
    return {
      round: i + 1, type: 'game', result: result,
      oppRank: oppRank, oppId: opp ? opp.id : null,
      oppName: opp ? opp.name : ('#' + oppRank), oppAv: opp ? opp.av : ''
    }
  })
}

const fqeCache = {} // matricule -> { data, fetchedAt }

// 只拉主页 + 比赛清单（快，秒回）；逐场成绩表由 enrichFqeList 另行补齐。
// 查无此人（空壳页）返回 null。
async function loadFqeHead(matricule) {
  const profile = parseFqeProfile(await getWithRetry(FQE_BASE + '/membres/index.php?Id=' + matricule), matricule)
  // 不存在的会员号：网站会回一个占位空壳页（无姓名、Rang 0、Expiration 1900/01/01），
  // rank 是字符串 "0"，用 !rank 判断会被骗过 — 没有姓名才算查无此人。
  if (!profile.name) return null
  const list = await fqeTournaments(matricule)
  return { profile: profile, list: list }
}

// 给清单里的比赛逐场补上成绩表（逐轮战绩、名次、组别、表现分）
async function enrichFqeList(matricule, list) {
  return mapLimit(list, 8, async (t) => {
    let detail = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        detail = parseFqeTournament(await getDetailPage(FQE_BASE + '/tournois/tournois.php?t=' + t.tid + '&m=' + matricule), matricule)
        break
      } catch (e) { /* 拉不到就重试一次，再失败留空 */ }
    }
    if (!detail) return Object.assign({}, t, { games: [], myRank: null, myTotal: '', section: '', perf: '' })
    return Object.assign({}, t, {
      games: fqeGamesFromSection(detail),
      myRank: detail.me.rank,
      myTotal: detail.me.total,
      section: detail.section,
      perf: detail.me.prf
    })
  })
}

function fqeTotals(enriched) {
  const totals = { W: 0, D: 0, L: 0, games: 0, points: 0 }
  enriched.forEach((t) => {
    t.games.forEach((g) => {
      if (g.type !== 'game') return
      totals.games++
      totals[g.result]++
      totals.points += g.result === 'W' ? 1 : (g.result === 'D' ? 0.5 : 0)
    })
  })
  return totals
}

async function loadFqe(matricule) {
  const hit = fqeCache[matricule]
  if (hit && Date.now() - hit.fetchedAt < 10 * 60 * 1000) return hit.data

  const head = await loadFqeHead(matricule)
  if (!head) return null
  const enriched = await enrichFqeList(matricule, head.list)
  const data = { profile: head.profile, tournaments: enriched, totals: fqeTotals(enriched) }
  fqeCache[matricule] = { data: data, fetchedAt: Date.now() }
  return data
}

// ---------- 入口 ----------

exports.main = async (event) => {
  const action = (event && event.action) || 'cma'

  if (action === 'fqeSearch') {
    const name = String((event && event.name) || '').trim()
    if (!name) return { error: '缺少姓名' }
    try {
      return { matches: await fqeFindByName(name) }
    } catch (e) {
      return { error: 'FQE 姓名搜索失败：' + e.message + '，请稍后再试' }
    }
  }

  if (action === 'fqeNameSearch') {
    const name = String((event && event.name) || '').trim()
    if (!name) return { error: '缺少姓名' }
    try {
      return { candidates: await fqeSearchLoose(name) }
    } catch (e) {
      return { error: 'FQE 姓名搜索失败：' + e.message + '，请稍后再试' }
    }
  }

  if (action === 'fqeProfile') {
    const matricule = String((event && event.matricule) || '').trim()
    if (!/^\d+$/.test(matricule)) return { error: 'FQE 会员号只能是数字' }
    try {
      const profile = parseFqeProfile(await getWithRetry(FQE_BASE + '/membres/index.php?Id=' + matricule), matricule)
      if (!profile.name) return { error: '找不到 FQE 会员号 ' + matricule }
      return { profile: profile }
    } catch (e) {
      return { error: 'fqechecs.qc.ca 暂时拉不到：' + e.message + '，请稍后再试' }
    }
  }

  if (action === 'fqe') {
    const matricule = String((event && event.matricule) || '').trim()
    if (!/^\d+$/.test(matricule)) return { error: 'FQE 会员号只能是数字' }
    // lite：只回主页 + 清单（成绩表还没抓），前端再用 fqeBatch 分批补齐 —
    // 比赛多的人（几十场）一次抓完会撞云函数 60 秒上限，必须拆开。
    if (event.lite) {
      let head = null
      try {
        head = await loadFqeHead(matricule)
      } catch (e) {
        return { error: 'fqechecs.qc.ca 暂时拉不到：' + e.message + '，请稍后再试' }
      }
      if (!head) return { error: '找不到 FQE 会员号 ' + matricule }
      return {
        profile: head.profile,
        tournaments: head.list.map((t) => Object.assign({}, t, { games: [], myRank: null, myTotal: '', section: '', perf: '' })),
        totals: { W: 0, D: 0, L: 0, games: 0, points: 0 }
      }
    }
    let data = null
    try {
      data = await loadFqe(matricule)
    } catch (e) {
      return { error: 'fqechecs.qc.ca 暂时拉不到：' + e.message + '，请稍后再试' }
    }
    if (!data) return { error: '找不到 FQE 会员号 ' + matricule }
    return data
  }

  if (action === 'fqeBatch') {
    const matricule = String((event && event.matricule) || '').trim()
    if (!/^\d+$/.test(matricule)) return { error: 'FQE 会员号只能是数字' }
    const tids = (Array.isArray(event.tids) ? event.tids : []).map(String).filter((s) => /^\d+$/.test(s)).slice(0, 16)
    if (!tids.length) return { error: '缺少比赛编号' }
    try {
      const enriched = await enrichFqeList(matricule, tids.map((tid) => ({ tid: tid })))
      return {
        details: enriched.map((t) => ({
          tid: t.tid, games: t.games, myRank: t.myRank, myTotal: t.myTotal, section: t.section, perf: t.perf
        }))
      }
    } catch (e) {
      return { error: 'fqechecs.qc.ca 暂时拉不到：' + e.message + '，请稍后再试' }
    }
  }

  // 默认 action=cma：按 Chess'n Math ID 查
  if (action === 'cmaInfo') {
    const pid = String((event && event.playerId) || '').trim()
    if (!/^\d+$/.test(pid)) return { error: '棋手 ID 只能是数字' }
    try {
      const parsed = parsePlayerPage(await getWithRetry(BASE + '/ratings/id/' + pid))
      if (!parsed) return { error: '找不到 ID 为 ' + pid + ' 的棋手' }
      return { info: parsed.info }
    } catch (e) {
      return { error: 'chess-math.org 暂时拉不到：' + e.message + '，请稍后再试' }
    }
  }

  const playerId = String((event && event.playerId) || '').trim()
  if (!/^\d+$/.test(playerId)) {
    return { error: '棋手 ID 只能是数字' }
  }
  let data = null
  try {
    data = await loadPlayer(playerId)
  } catch (e) {
    return { error: 'chess-math.org 暂时拉不到：' + e.message + '，请稍后再试' }
  }
  if (!data) {
    return { error: '找不到 ID 为 ' + playerId + ' 的棋手' }
  }
  return data
}
