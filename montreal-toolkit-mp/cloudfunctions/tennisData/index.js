// Tennis Québec 选手查询 — 云函数 tennisData
// 数据源 tq.tournamentsoftware.com（公开、免登录、服务端渲染），逻辑与 Chrome 插件版一一对应：
//   search  按姓名/会员号搜选手 → 候选列表
//   player  档案（基本信息+胜负统计+近况+冠军/决赛）+ 全国排名 + 本年度比赛
//   year    指定年份的比赛（前端逐年补齐，避开单次调用 60 秒上限）
//   h2h     两位选手的交手记录（网站 head-2-head 页）
// 只用 Node 内置模块（https），无 npm 依赖。容器内存缓存 10 分钟。
// 注意：云函数超时必须在控制台改到 60 秒（云函数 → tennisData → 函数配置 → 超时时间）。
const https = require('https')

// 该站边缘节点对 TLS 协商很挑剔（本地实测）: 必须显式 ALPN http/1.1 + 浏览器 UA,
// 且不能传 agent 选项（keep-alive Agent 或 agent:false 都会让握手被断开），用默认连接即可。
const BASE = 'https://tq.tournamentsoftware.com'
const ORG = 'DE68C458-FF0C-4BD0-B058-AB3E54F4D450'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

// ---------- 基础工具 ----------

function httpGetText(url, ajax, timeoutMs, insecure) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': UA }
    if (ajax) headers['X-Requested-With'] = 'XMLHttpRequest'
    const opts = { headers, timeout: timeoutMs || 15000, ALPNProtocols: ['http/1.1'] }
    if (insecure) opts.rejectUnauthorized = false
    const req = https.get(url, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        resolve(httpGetText(new URL(res.headers.location, url).href, ajax, timeoutMs, insecure))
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

// 证书校验类错误：腾讯云运行时的 CA 证书库建不出该站的证书链时会出现
// （实测报错 "unable to get local issuer certificate"）。这是公开只读数据、无任何
// 账号信息，仅在此类错误时才降级为不校验证书重试，其余情况一律走完整校验。
const CERT_ERR = /UNABLE_TO_GET_LOCAL_ISSUER_CERTIFICATE|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_UNTRUSTED|unable to get local issuer certificate/i
function isCertErr(e) { return CERT_ERR.test((e && e.message) || '') || CERT_ERR.test((e && e.code) || '') }

// 2026-11-28 修复：部署后实测搜索超时（30 秒被杀）。原因是该站边缘的 TLS 握手在
// 腾讯云环境里会挂起直到 15 秒 socket 超时，旧逻辑重试两次正好烧满 30 秒，且超时
// 错误不算证书错误、永远走不到降级路径。对策：
//   1) 校验尝试只给 6 秒，失败（证书错误或超时）立刻降级重试（15 秒）；
//   2) 一旦降级成功，模块级记住 tlsDirect，本实例后续请求直接走降级路径，
//      不再为注定失败的握手付 6 秒（player 动作要连发 3-4 个请求，省得最多）。
// 降级只作用于本站（固定 BASE 的公开只读数据），与原证书错误降级的口径一致。
let tlsDirect = false
async function getWithRetry(url, ajax) {
  if (tlsDirect) return httpGetText(url, ajax, 15000, true)
  try { return await httpGetText(url, ajax, 6000) } catch (e) {
    if (isCertErr(e) || /timeout/i.test((e && e.message) || '')) {
      const body = await httpGetText(url, ajax, 15000, true)
      tlsDirect = true
      return body
    }
    throw e
  }
}

const cache = new Map()
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return hit.val
  const val = await fn()
  cache.set(key, { at: Date.now(), val })
  return val
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â', ccedil: 'ç',
  icirc: 'î', idia: 'ï', ocirc: 'ô', ugrave: 'ù', ucirc: 'û', Eacute: 'É' }
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => (name in ENT ? ENT[name] : m))
}
function stripTags(s) { return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim() }
function normName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
}
function allMatches(re, s) { const out = []; let m; while ((m = re.exec(s)) !== null) out.push(m); return out }

// ---------- 搜索 ----------

function parseSearch(html) {
  const out = []; const seen = new Set()
  for (const chunk of String(html).split('<li class="list__item">').slice(1)) {
    const gm = chunk.match(/\/player-profile\/([0-9A-Fa-f-]{36})/)
    if (!gm || seen.has(gm[1])) continue
    seen.add(gm[1])
    const nameM = chunk.match(/media__title">[\s\S]*?nav-link__value">([^<]+)</)
    const midM = chunk.match(/media__title-aside">\((\d+)\)/)
    const clubM = chunk.match(/media__subheading">[\s\S]*?nav-link__value">([^<]+)</)
    out.push({
      guid: gm[1],
      name: nameM ? decodeEntities(nameM[1]).trim() : '',
      memberId: midM ? midM[1] : '',
      club: clubM ? decodeEntities(clubM[1]).trim() : ''
    })
  }
  return out
}

// ---------- 档案 ----------

function statsSlice(html, id) {
  const start = html.indexOf('id="' + id + '"')
  if (start < 0) return ''
  const next = html.indexOf('id="tabStats', start + 10)
  return html.slice(start, next > start ? next : start + 6000)
}
function parseStatsModule(slice) {
  const out = {}
  for (const m of allMatches(/list__label">([^<]+)<\/dt>[\s\S]*?list__value-start">\s*(\d+)\s*\/\s*(\d+)\s*\((\d+)\)/g, slice)) {
    out[stripTags(m[1])] = { w: +m[2], l: +m[3], total: +m[4] }
  }
  return out
}
function parseProfile(html) {
  const p = { name: '', memberId: '', club: '', validUntil: '', singles: {}, doubles: {}, form: [], titles: [] }
  const nameM = html.match(/media__title--large">[\s\S]*?nav-link__value">([^<]+)</)
  p.name = nameM ? decodeEntities(nameM[1]).trim() : ''
  const midM = html.match(/media__title-aside">\((\d+)\)/)
  p.memberId = midM ? midM[1] : ''
  const subStart = html.indexOf('id="mediaContentSubinfo"')
  if (subStart >= 0) {
    const clubM = html.slice(subStart, subStart + 1200).match(/nav-link__value">([^<]+)</)
    if (clubM) p.club = decodeEntities(clubM[1]).trim()
  }
  const vM = html.match(/title="Valid until ([0-9-]+)"/)
  p.validUntil = vM ? vM[1] : ''
  p.singles = parseStatsModule(statsSlice(html, 'tabStatsSingles'))
  p.doubles = parseStatsModule(statsSlice(html, 'tabStatsDoubles'))
  const totalSlice = statsSlice(html, 'tabStatsTotal')
  if (!Object.keys(p.singles).length) p.singles = parseStatsModule(totalSlice)
  // 近况：Total 模块 Historique 行里的 W/L 标签（网站顺序）
  const hIdx = totalSlice.indexOf('Historique')
  if (hIdx >= 0) {
    const seg = totalSlice.slice(hIdx, hIdx + 2500)
    for (const m of allMatches(/match__status" title="([^"]+)"[^>]*>\s*([WL])\s*</g, seg)) {
      p.form.push({ res: m[2], date: m[1] })
    }
  }
  // 冠军/决赛：Titres/Finales 模块，按年份分组
  const tIdx = html.indexOf('Titres/Finales')
  if (tIdx >= 0) {
    const seg = html.slice(tIdx, tIdx + 9000)
    const tokenRe = /list__label--loud">(\d{4})<|\/sport\/tournament\.aspx\?id=[0-9A-Fa-f-]+[^"]*" class="nav-link"><span class="nav-link__value">([^<]+)|\/sport\/event\.aspx\?id=[^"]*" class="nav-link"><span class="nav-link__value">([^<]+)/g
    let year = '', cur = null
    for (const m of allMatches(tokenRe, seg)) {
      if (m[1]) { year = m[1]; cur = null }
      else if (m[2]) { cur = { year, tournament: decodeEntities(m[2]).trim(), event: '' }; p.titles.push(cur) }
      else if (m[3] && cur) cur.event = decodeEntities(m[3]).trim()
    }
  }
  return p
}

// ---------- 全国排名 ----------

function parseRanking(html) {
  const out = { week: '', rows: [] }
  const wm = html.match(/Canada National Ranking[\s\S]{0,400}?(\d{1,2})-(\d{4})/)
  if (wm) out.week = wm[1] + '-' + wm[2]
  for (const tr of allMatches(/<tr>([\s\S]*?)<\/tr>/g, html)) {
    const cells = allMatches(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g, tr[1]).map((c) => stripTags(c[1]))
    if (cells.length >= 3 && /Under \d+/i.test(cells[0]) && /^\d+$/.test(cells[1])) {
      out.rows.push({
        category: cells[0],
        rank: parseInt(cells[1], 10),
        points: parseFloat(cells[2].replace(/\s/g, '').replace(',', '.'))
      })
    }
  }
  return out
}

// ---------- 比赛解析 ----------

// 解析一场比赛的主体（双方、胜方、比分、日期、场地、对手会员号）
function parseMatchBody(seg, ownerName, ownerMemberId) {
  const m = { round: '', rows: [], sets: [], date: '', venue: '', note: '' }
  const rowParts = seg.split('<div class="match__row ').slice(1)
  for (const part of rowParts) {
    const head = part.slice(0, 60)
    const bodyEnd = part.indexOf('match__result')
    const body = bodyEnd >= 0 ? part.slice(0, bodyEnd) : part
    const names = allMatches(/nav-link__value">([^<]+)<\/span><\/a>/g, body).map((x) => decodeEntities(x[1]).trim()).filter(Boolean)
    const tagM = body.match(/match__status">([^<]*)</)
    m.rows.push({ names, won: /^\s*has-won/.test(head), tag: tagM ? stripTags(tagM[1]) : '' })
  }
  for (const setPart of seg.split('<ul class="points">').slice(1)) {
    const cells = allMatches(/points__cell[^"]*">\s*(\d+)/g, setPart.split('</ul>')[0]).map((x) => parseInt(x[1], 10))
    if (cells.length >= 2) m.sets.push([cells[0], cells[1]])
  }
  const foot = allMatches(/match__footer-list-item">[\s\S]*?nav-link__value">([^<]+)</g, seg).map((x) => stripTags(x[1]))
  const dm = (foot[0] || '').match(/\d{4}-\d{2}-\d{2}/)
  m.date = dm ? dm[0] : ''
  m.venue = foot[1] || ''
  const hM = seg.match(/T1P1MemberID=(\d+)(?:&amp;|&)T2P1MemberID=(\d+)/)
  if (hM) m.oppMemberId = hM[1] === ownerMemberId ? hM[2] : (hM[2] === ownerMemberId ? hM[1] : (hM[1] || hM[2]))
  // 归属与结果（以 has-won 为准）
  const on = normName(ownerName)
  m.ownerRow = m.rows.findIndex((r) => r.names.some((n) => normName(n) === on))
  m.played = m.sets.length > 0 // 无比分 = 弃权/轮空，官方胜负统计不计入（已核对一致）
  if (m.ownerRow >= 0) {
    m.result = m.rows[m.ownerRow].won ? 'W' : (m.rows.some((r) => r.won) ? 'L' : 'N')
    const oppRow = m.rows[m.ownerRow === 0 ? 1 : 0]
    m.oppNames = oppRow ? oppRow.names : []
    const tag = m.rows[m.ownerRow].tag
    if (tag && tag !== 'W' && tag !== 'V') m.note = tag
    if (!m.played && m.result === 'W') m.note = (m.note ? m.note + ' · ' : '') + '对方弃权'
    if (!m.played && m.result === 'L') m.note = (m.note ? m.note + ' · ' : '') + '弃权'
  } else {
    m.result = 'N'; m.oppNames = []
  }
  m.scoreOwner = m.sets.map((s) => (m.ownerRow === 1 ? [s[1], s[0]] : s))
  return m
}

function parseTournamentCards(html, ownerName, ownerMemberId, yearGroup) {
  const cards = []
  for (const chunk of String(html).split(/<div\s+class="module module--card">/).slice(1)) {
    const titleM = chunk.match(/<h4 class="media__title[^"]*">[\s\S]*?nav-link__value">([^<]+)</)
    if (!titleM) continue
    const t = {
      id: (chunk.match(/\/sport\/tournament\?id=([0-9A-Fa-f-]+)/) || [])[1] || '',
      title: decodeEntities(titleM[1]).trim(),
      venue: '', start: '', end: '', tags: [], yearGroup, matches: []
    }
    for (const sm of allMatches(/<small class="media__subheading([^"]*)">([\s\S]*?)<\/small>/g, chunk)) {
      if (sm[1].indexOf('muted') >= 0) continue
      const vm = sm[2].match(/nav-link__value">([^<]+)</)
      if (vm) { t.venue = decodeEntities(vm[1]).trim(); break }
    }
    const times = allMatches(/<time datetime="([^"]+)"/g, chunk).map((x) => x[1].slice(0, 10))
    if (times.length) { t.start = times[0]; t.end = times[times.length - 1] }
    t.tags = allMatches(/<span class="tag tag--soft">\s*([^<]+?)\s*<\/span>/g, chunk.slice(0, chunk.indexOf('module-divider'))).map((x) => decodeEntities(x[1]).trim())
    // 按出现顺序扫：组别分隔（h4）/ 签表分隔（h5）/ 比赛（li）
    const tokenRe = /<h4 class="module-divider">[\s\S]*?module-divider__body">([^<]+)|<h5 class="module-divider">[\s\S]*?module-divider__body">([\s\S]*?)<\/span>|<li class="match-group__item">/g
    const tokens = []
    let tm
    while ((tm = tokenRe.exec(chunk)) !== null) {
      tokens.push({ at: tm.index, end: tokenRe.lastIndex, h4: tm[1], h5: tm[2], isMatch: tm[0].startsWith('<li') })
    }
    let event = '', draw = ''
    tokens.forEach((tok, i) => {
      if (tok.h4) { event = stripTags(tok.h4).replace(/^Évènement\s*:\s*/i, ''); draw = ''; return }
      if (tok.h5) { draw = stripTags(tok.h5); return }
      const segEnd = i + 1 < tokens.length ? tokens[i + 1].at : chunk.length
      const seg = chunk.slice(tok.end, segEnd)
      const mm = parseMatchBody(seg, ownerName, ownerMemberId)
      if (!mm.rows.length) return // 空占位（轮空槽位）
      const roundM = seg.match(/match__header-title-item">[\s\S]*?nav-link__value">([^<]+)</)
      mm.round = roundM ? decodeEntities(roundM[1]).trim() : ''
      mm.event = event; mm.draw = draw; mm.tournament = t.title
      t.matches.push(mm)
    })
    if (t.matches.length) cards.push(t)
  }
  return cards
}

function yearTabsOf(html) {
  const years = new Set()
  for (const m of allMatches(/data-tabid="(\d{4})"/g, html)) years.add(m[1])
  return Array.from(years).sort().reverse()
}

// ---------- 交手记录 ----------

function parseH2H(html, ownerName, ownerMemberId) {
  const out = { scoreText: '', meetings: [] }
  const sM = html.match(/comparison-average__value--sub">([^<]+)</)
  if (sM) out.scoreText = stripTags(sM[1])
  const scopeStart = html.indexOf('id="tab_matchescontent"')
  const scope = scopeStart >= 0 ? html.slice(scopeStart) : html
  for (const seg of scope.split('<div class="match">').slice(1)) {
    const mm = parseMatchBody(seg, ownerName, ownerMemberId)
    if (!mm.rows.length) continue
    const heads = allMatches(/match__header-title-item">[\s\S]*?nav-link__value">([^<]+)</g, seg).map((x) => decodeEntities(x[1]).trim())
    mm.tournament = heads[0] || ''
    mm.event = heads[1] || ''
    mm.round = heads[2] || heads[1] || ''
    out.meetings.push(mm)
  }
  return out
}

// ---------- 动作 ----------

async function doSearch(q) {
  return cached('search:' + q, 10 * 60 * 1000, async () => {
    const html = await getWithRetry(BASE + '/find/player/DoSearch?Query=' + encodeURIComponent(q) + '&Page=1&SportID=0', true)
    return parseSearch(html)
  })
}

async function doPlayer(guid) {
  return cached('player:' + guid, 10 * 60 * 1000, async () => {
    const profHtml = await getWithRetry(BASE + '/player-profile/' + guid)
    const profile = parseProfile(profHtml)
    if (!profile.name) return { error: '找不到这位选手（档案解析失败）' }
    const [rankHtml, tournHtml] = await Promise.all([
      getWithRetry(BASE + '/player-profile/' + guid + '/ranking').catch(() => ''),
      getWithRetry(BASE + '/player-profile/' + guid + '/tournaments')
    ])
    const ranking = rankHtml ? parseRanking(rankHtml) : { week: '', rows: [] }
    const years = yearTabsOf(tournHtml)
    const mainYear = years.length ? years[0] : String(new Date().getFullYear())
    const cards = parseTournamentCards(tournHtml, profile.name, profile.memberId, mainYear)
    return { profile, ranking, years, mainYear, cards }
  })
}

async function doYear(guid, year, name, memberId) {
  return cached('year:' + guid + ':' + year, 10 * 60 * 1000, async () => {
    const html = await getWithRetry(BASE + '/player-profile/' + guid + '/tournaments/' + year + '/TournamentsForYear', true)
    return parseTournamentCards(html, name, memberId, year)
  })
}

async function doH2H(t1, t2, name) {
  return cached('h2h:' + t1 + ':' + t2, 10 * 60 * 1000, async () => {
    const url = BASE + '/head-2-head?OrganizationCode=' + ORG + '&T1P1MemberID=' + t1 + '&T2P1MemberID=' + t2
    const html = await getWithRetry(url)
    return parseH2H(html, name, t1)
  })
}

exports.main = async (event) => {
  const action = (event && event.action) || ''
  try {
    if (action === 'search') {
      const q = String((event && event.q) || '').trim()
      if (q.length < 3 && !/^\d+$/.test(q)) return { error: '请输入至少 3 个字符的姓名，或会员号' }
      return { candidates: await doSearch(q) }
    }
    if (action === 'player') {
      const guid = String((event && event.guid) || '').trim()
      if (!/^[0-9A-Fa-f-]{36}$/.test(guid)) return { error: '选手 ID 格式不对' }
      return await doPlayer(guid)
    }
    if (action === 'year') {
      const guid = String((event && event.guid) || '').trim()
      const year = String((event && event.year) || '').trim()
      const name = String((event && event.name) || '')
      const memberId = String((event && event.memberId) || '')
      if (!/^[0-9A-Fa-f-]{36}$/.test(guid) || !/^\d{4}$/.test(year)) return { error: '参数不对' }
      return { cards: await doYear(guid, year, name, memberId) }
    }
    if (action === 'h2h') {
      const t1 = String((event && event.t1) || '').trim()
      const t2 = String((event && event.t2) || '').trim()
      const name = String((event && event.name) || '')
      if (!/^\d+$/.test(t1) || !/^\d+$/.test(t2)) return { error: '会员号只能是数字' }
      return await doH2H(t1, t2, name)
    }
    return { error: '未知 action: ' + action }
  } catch (e) {
    return { error: 'tq.tournamentsoftware.com 暂时拉不到：' + e.message + '，请稍后再试' }
  }
}

// 供本地测试
exports._parse = { parseSearch, parseProfile, parseRanking, parseTournamentCards, parseH2H, yearTabsOf }
exports._test = { getWithRetry, isCertErr }
