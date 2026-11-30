// 魁北克急诊查询 — 云函数 erData
// 逻辑与网页版 server.py 一一对应，只是运行位置换成微信云开发：
//   拉 MSSS 每小时 CSV → 解析 → 邮编定位 → 按成人/儿童规则过滤、算距离、排序 → 返回最近 20 家
// 只用 Node 内置模块（https），没有任何 npm 依赖，部署时不需要装包。
// 缓存：函数容器热复用时，数据缓存 10 分钟；冷启动时重新拉取。
// 邮编定位用内置的 FSA 本地表（fsa.js），不依赖任何外部地理编码服务。
// 注意：云函数默认超时只有 3 秒，首次调用（拉数据 + 定位）必然超时，
// 必须在云开发控制台把 erData 的函数超时改到 60 秒（函数配置 → 超时时间）。
const https = require('https')
const HOSPITALS = require('./hospitals.js')

const CSV_URL = 'https://www.msss.gouv.qc.ca/professionnels/statistiques/documents/urgences/Releve_horaire_urgences_7jours_nbpers.csv'
const UA = 'quebec-er-miniprogram/0.1 (personal project)'

// ---------- 基础工具 ----------

function httpGetBuffer(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: headers || {}, timeout: 10000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        resolve(httpGetBuffer(res.headers.location, headers))
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error('HTTP ' + res.statusCode + ' ' + url))
        return
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('timeout', () => req.destroy(new Error('timeout ' + url)))
    req.on('error', reject)
  })
}

async function httpGetJSON(url) {
  const buf = await httpGetBuffer(url, { 'User-Agent': UA })
  return JSON.parse(buf.toString('utf8'))
}

// 官方 CSV 实际是 cp1252 编码：手工解码，避免依赖运行环境的 ICU 支持
const CP1252_HIGH = {
  0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160,
  0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153,
  0x9E: 0x017E, 0x9F: 0x0178
}
function decodeCp1252(buf) {
  const parts = []
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]
    parts.push(String.fromCodePoint(CP1252_HIGH[b] !== undefined ? CP1252_HIGH[b] : b))
  }
  return parts.join('')
}

// 支持引号字段的 CSV 解析（字段里可能带逗号）
function parseCSV(text) {
  const rows = []
  let row = [], field = '', inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else { inQuotes = false }
      } else { field += c }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === ',') {
      row.push(field); field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      rows.push(row); row = []
    } else { field += c }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

function num(v) {
  const s = (v === undefined || v === null) ? '' : String(v).trim()
  if (s === '') return null
  const n = parseFloat(s)
  return isNaN(n) ? null : n
}

// ---------- 数据拉取（带 10 分钟缓存） ----------

const CKAN_URL = 'https://www.donneesquebec.ca/recherche/api/3/action/datastore_search?resource_id=b256f87f-40ec-4c79-bdba-a23e9c50e741&limit=1000'

let erCache = { rows: [], updated: null, fetchedAt: 0 }

// CSV 一行 / CKAN 一条记录 → 统一的行结构（两边字段名一致）
function toRow(d) {
  const permit = String(d['No_permis_installation'] || '').trim()
  if (!permit) return null                     // 跳过区域汇总行
  const occ = num(d['Nombre_de_civieres_occupees'])
  const cap = num(d['Nombre_de_civieres_fonctionnelles'])
  return {
    permit: permit,
    name: String(d['Nom_installation'] || '').trim(),
    region: String(d['Region'] || '').trim(),
    occupancy: (occ !== null && cap) ? Math.round(occ / cap * 100) : null,
    waiting: num(d['Nombre_total_de_patients_en_attente_de_PEC']),
    present: num(d["Nombre_total_de_patients_presents_a_lurgence"]),
    over24: num(d['Nombre_de_patients_sur_civiere_plus_de_24_heures']),
    avg_wait_room: String(d['DMS_ambulatoire_horaire'] || '').trim(),
    updated: String(d['Mise_a_jour'] || '').trim()
  }
}

async function fetchRowsFromCSV() {
  const buf = await httpGetBuffer(CSV_URL, { 'User-Agent': UA })
  const table = parseCSV(decodeCp1252(buf))
  const hdr = table[0].map((h) => h.trim())   // 个别表头带空格/制表符，必须 trim
  const rows = []
  for (let i = 1; i < table.length; i++) {
    const d = {}
    hdr.forEach((h, j) => { d[h] = table[i][j] })
    const r = toRow(d)
    if (r) rows.push(r)
  }
  return rows
}

async function fetchRowsFromCKAN() {
  const res = await httpGetJSON(CKAN_URL)
  const records = (res && res.result && res.result.records) || []
  const rows = []
  for (const rec of records) {
    const r = toRow(rec)
    if (r) rows.push(r)
  }
  return rows
}

async function getRows() {
  if (erCache.rows.length && Date.now() - erCache.fetchedAt < 10 * 60 * 1000) {
    return erCache
  }
  // 主源：MSSS 官网 CSV。若从云函数出口拉不到（实测腾讯云出口连不上 msss.gouv.qc.ca），
  // 自动兜底 Données Québec 的 CKAN DataStore——同一份数据的官方镜像，字段一致。
  let rows = null
  let mainErr = null
  try {
    rows = await fetchRowsFromCSV()
    if (!rows.length) throw new Error('CSV 解析出 0 行')
  } catch (e) {
    console.error('CSV 拉取失败，改走 CKAN 兜底：', e.message)
    mainErr = e
    rows = null
  }
  if (!rows) {
    try {
      rows = await fetchRowsFromCKAN()
    } catch (e) {
      throw new Error('主源失败（' + (mainErr ? mainErr.message : '') + '）；CKAN 兜底也失败（' + e.message + '）')
    }
    if (!rows.length) throw new Error('CKAN 返回 0 行（主源错误：' + (mainErr ? mainErr.message : '') + '）')
  }
  erCache = { rows: rows, updated: rows.length ? rows[0].updated : null, fetchedAt: Date.now() }
  return erCache
}

// ---------- 邮编定位（本地 FSA 表，零外部依赖） ----------
// 2026-11-28 两步排查的最终方案：
//   1) 有用户邮编报「找不到位置」— geocoder.ca 免费档对腾讯云共享出口 IP 限流、
//      Nominatim 对加拿大邮编覆盖差，在线链路先天不可靠；
//   2) 改为本地表：fsa.js 内置全国 1,650 个 FSA（邮编前三位）的
//      代表点（数据来源 GeoNames，CC BY 4.0），查表即得，不发任何请求。
// 精度说明：定位到 FSA 中心而非具体邮编点，市区误差一般 1 km 上下，
// 对「按距离给急诊排序」的用途足够；换来的是永不限流、永不超时。

const FSA = require('./fsa.js')

function geocodePostal(code) {
  const c = FSA[code.slice(0, 3)]
  return c ? [c[0], c[1]] : null
}

// ---------- 距离 ----------

function haversineKm(a, b) {
  const R = 6371.0
  const rad = (x) => x * Math.PI / 180
  const p1 = rad(a[0]), p2 = rad(b[0])
  const dp = rad(b[0] - a[0]), dl = rad(b[1] - a[1])
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

// ---------- 入口 ----------

exports.main = async (event) => {
  const mode = (event && event.mode) === 'child' ? 'child' : 'adult'
  // 前端传了当前位置坐标（wx.getLocation）就直接用，跳过邮编定位；范围只做合理性检查
  const la = Number(event && event.lat), lo = Number(event && event.lng)
  const hasCoords = isFinite(la) && isFinite(lo) && la >= 40 && la <= 85 && lo >= -145 && lo <= -50
  const code = String((event && event.postal) || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  if (!hasCoords && !/^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(code)) {
    return { error: '邮编格式不对，应为如 H3V 1A9' }
  }
  // 定位与拉数据并行，省首次调用的时间
  let fetchErr = null
  const [origin, data] = await Promise.all([
    hasCoords ? Promise.resolve([la, lo]) : geocodePostal(code),
    getRows().catch((e) => { fetchErr = e; return null })
  ])
  if (!origin) {
    return { error: '找不到这个邮编的位置' }
  }
  if (!data) {
    return { error: '官方数据源暂时拉不到：' + (fetchErr ? fetchErr.message : '') + '，请稍后再试' }
  }
  const out = []
  for (const row of data.rows) {
    const h = HOSPITALS[row.permit]
    if (!h || h.lat === null || h.lat === undefined) continue
    if (mode === 'adult' && h.kind === 'pediatric') continue   // 儿童专科急诊不收成人
    if (mode === 'child' && h.kind === 'specialized') continue // 儿童模式排除心脏/精神专科
    out.push(Object.assign({}, row, {
      kind: h.kind,
      distance_km: Math.round(haversineKm(origin, [h.lat, h.lng]) * 10) / 10
    }))
  }
  if (mode === 'child') {
    // 儿童专科置顶（能力优先于几公里距离），组内按距离排；其余综合医院随后
    out.sort((a, b) => ((a.kind === 'pediatric' ? 0 : 1) - (b.kind === 'pediatric' ? 0 : 1)) ||
      a.distance_km - b.distance_km)
  } else {
    out.sort((a, b) => a.distance_km - b.distance_km)
  }
  return { updated: data.updated, origin: origin, count: out.length, results: out.slice(0, 20) }
}
