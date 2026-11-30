const config = require('./config.js')

// ===== 与 Chrome 插件版一一对应的合并/格式化逻辑（数据来自云函数 chessData） =====

function normTokens(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
}

function resultWord(r) { return r === 'W' ? '胜' : (r === 'D' ? '和' : '负') }
function resultClass(r) { return r === 'W' ? 'w' : (r === 'D' ? 'd' : 'l') }

function cadenceText(v) { return (v && v !== '0') ? v : '—' }

function coteText(v, n) {
  return (v && v !== '0') ? v + '（' + (n || '0') + ' 局）' : '—'
}

function formatFqeRatings(p) {
  return 'FQE #' + p.matricule + '：快棋 ' + coteText(p.rapide, p.rapideN) +
    '，慢棋 ' + coteText(p.lente, p.lenteN) + '，闪电 ' + coteText(p.blitz, p.blitzN)
}

function combineTournaments(cmaList, fqeList) {
  const items = []
  ;(cmaList || []).forEach((t) => items.push({
    source: 'CMA', date: t.date, title: t.title,
    rankText: t.myRank ? '第 ' + t.myRank + (t.field ? '/' + t.field : '') + ' 名' : '',
    scoreText: t.myTotal || '',
    oldR: t.oldRating, newR: t.newRating, games: t.games || []
  }))
  ;(fqeList || []).forEach((t) => items.push({
    source: 'FQE', date: (t.termine || '').replace(/\//g, '-'), title: t.title,
    rankText: t.myRank ? (t.section ? t.section + ' ' : '') + '第 ' + t.myRank + ' 名' : '',
    scoreText: t.myTotal || '',
    oldR: t.avant, newR: t.apres, games: t.games || []
  }))
  items.sort((x, y) => (y.date || '').localeCompare(x.date || ''))
  const totals = { W: 0, D: 0, L: 0, games: 0, points: 0 }
  items.forEach((it) => (it.games || []).forEach((g) => {
    if (g.type !== 'game') return
    totals.games++
    totals[g.result]++
    totals.points += g.result === 'W' ? 1 : (g.result === 'D' ? 0.5 : 0)
  }))
  return { items: items, totals: totals }
}

// 对阵合并：同一个人按姓名（词组集合）归一条，CMA 号与 FQE 号都记，交手按日期混排标来源
function buildMergedH2H(cmaList, fqeList) {
  const map = new Map()
  function add(source, t, dateStr) {
    ;(t.games || []).forEach((g) => {
      if (g.type !== 'game' || !g.oppName) return
      const key = normTokens(g.oppName).sort().join(' ')
      if (!key) return
      if (!map.has(key)) map.set(key, { key: key, name: g.oppName, cmaId: null, fqeId: null, W: 0, D: 0, L: 0, meetings: [] })
      const rec = map.get(key)
      if (source === 'CMA' && g.oppId) rec.cmaId = String(g.oppId)
      if (source === 'FQE' && g.oppId) rec.fqeId = String(g.oppId)
      rec[g.result]++
      rec.meetings.push({ date: dateStr, title: t.title, round: g.round, result: g.result, source: source })
    })
  }
  ;(cmaList || []).forEach((t) => add('CMA', t, t.date))
  ;(fqeList || []).forEach((t) => add('FQE', t, (t.termine || '').replace(/\//g, '-')))
  map.forEach((rec) => rec.meetings.sort((a, b) => (b.date || '').localeCompare(a.date || '')))
  return map
}

// 从比赛的逐轮战绩汇总总战绩（分批加载时每批回来重算一次）
function totalsFromGames(tournaments) {
  const t = { W: 0, D: 0, L: 0, games: 0, points: 0 }
  ;(tournaments || []).forEach((x) => {
    ;(x.games || []).forEach((g) => {
      if (g.type !== 'game') return
      t.games++
      t[g.result]++
      t.points += g.result === 'W' ? 1 : (g.result === 'D' ? 0.5 : 0)
    })
  })
  return t
}

// ===== 云函数调用 =====

function callChess(data) {
  return new Promise((resolve, reject) => {
    wx.cloud.callFunction({
      name: config.FUNCTION_NAME,
      data: data,
      success: (res) => resolve(res.result || {}),
      fail: (e) => reject(new Error('云函数调用失败：' + (e && e.errMsg ? e.errMsg : '未知错误') +
        '（chessData 部署了吗？超时改到 60 秒了吗？）'))
    })
  })
}

Page({
  data: {
    playerIdInput: '',
    yearInput: '',
    loading: false,
    status: '',
    statusErr: false,
    candidates: [],
    showCandidates: false,
    showPlayer: false,
    pName: '',
    pMeta: '',
    stats: [],
    fqeNote: '',
    showTourn: false,
    tournHead: '',
    tournRows: [],
    tournMore: 0,
    expandedKey: '',
    oppInput: '',
    h2hCandidates: [],
    h2hHead: '',
    h2hLines: [],
    showOppFqeBtn: false,
    oppFqeText: '',
    showFreq: false,
    freqRows: [],
    freqMore: 0
  },

  _fqe: null,
  _year: '',
  _tournShown: 20, // 比赛列表每批显示场数（分页「显示更多」）
  _freqShown: 30,  // 对阵表每批显示人数
  _merged: new Map(),
  _h2hKey: null,
  _lastErr: '',

  onLoad() {
    this.setData({ status: '输入会员号或姓名开始查询。' })
  },

  onIdInput(e) { this.setData({ playerIdInput: e.detail.value }) },
  onYearInput(e) { this.setData({ yearInput: e.detail.value }) },
  onOppInput(e) { this.setData({ oppInput: e.detail.value }) },

  onQueryTap() { this.runQuery(this.data.playerIdInput) },

  onChip(e) {
    const id = e.currentTarget.dataset.id
    this.setData({ playerIdInput: id })
    this.runQuery(id)
  },

  onYearApply() {
    const y = String(this.data.yearInput || '').trim()
    if (y && !/^\d{4}$/.test(y)) {
      this.setData({ status: '年份填 4 位数字，如 2026；留空 = 全部。', statusErr: true })
      return
    }
    this._year = y
    this._tournShown = 20 // 换了筛选范围，两个列表从第一批重新显示
    this._freqShown = 30
    this.setData({ status: '', statusErr: false, expandedKey: '' })
    this.renderAll()
  },

  onToggleRow(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ expandedKey: this.data.expandedKey === key ? '' : key })
  },

  onMoreTourn() { this._tournShown += 20; this.renderAll() },
  onMoreFreq() { this._freqShown += 30; this.renderAll() },

  // ===== 查询主流程：纯数字 = FQE 会员号；带字母 = 按姓名搜 =====

  async runQuery(raw) {
    const q = String(raw || '').trim()
    if (!q) {
      this.setData({ status: '先输入会员号或姓名。', statusErr: true })
      return
    }
    if (!/^\d+$/.test(q)) {
      await this._searchByName(q)
      return
    }
    const id = q
    this._fqe = null
    this._tournShown = 20
    this._freqShown = 30
    this._h2hKey = null
    this._lastErr = ''
    this._hardErr = ''
    this.setData({
      loading: true, status: '', statusErr: false,
      candidates: [], showCandidates: false,
      fqeNote: '',
      h2hHead: '', h2hLines: [], showOppFqeBtn: false, oppFqeText: '', h2hCandidates: [], expandedKey: ''
    })
    this.renderAll()
    const ok = await this.tryFqe(id)
    if (!ok) {
      const hard = this._hardErr || (/拉不到|调用失败/.test(this._lastErr || '') ? this._lastErr : '')
      this.setData({ status: hard || ('找不到 FQE 会员号 ' + id + '。'), statusErr: true })
    }
    this.setData({ loading: false })
  },

  // 按姓名搜：0 人报错、1 人直接打开、多人出列表让用户点选
  async _searchByName(name) {
    this.setData({
      loading: true, status: '', statusErr: false,
      candidates: [], showCandidates: false
    })
    let res = null
    try {
      res = await callChess({ action: 'fqeNameSearch', name: name })
    } catch (e) { this._noteErr(e.message) }
    this.setData({ loading: false })
    if (!res || res.error || !res.candidates) {
      this.setData({ status: (res && res.error) || this._lastErr || '姓名搜索失败，请稍后再试。', statusErr: true })
      return
    }
    const cands = res.candidates
    if (!cands.length) {
      this.setData({
        status: '找不到叫「' + name + '」的 FQE 会员。FQE 登记名是法语拼写，可以只输姓、或把姓名顺序换一下再试。',
        statusErr: true
      })
      return
    }
    if (cands.length === 1) {
      this.setData({ playerIdInput: cands[0].matricule })
      this.runQuery(cands[0].matricule)
      return
    }
    this.setData({
      candidates: cands.map((c) => ({
        matricule: c.matricule,
        name: c.name,
        sub: [c.region, c.expiry ? '会员至 ' + c.expiry : ''].filter(Boolean).join(' · ')
      })),
      showCandidates: true,
      status: cands.length >= 30
        ? '叫「' + name + '」的会员很多，只显示前 30 位：点一位查看，或加上名（如 Tremblay Alex）缩小范围。'
        : '找到 ' + cands.length + ' 位「' + name + '」，点一位查看：',
      statusErr: false
    })
  },

  onCandidateTap(e) {
    const id = e.currentTarget.dataset.id
    this.setData({ playerIdInput: id, candidates: [], showCandidates: false, status: '' })
    this.runQuery(id)
  },

  // 记录错误；「拉不到 / 调用失败」这类硬错误优先展示，不被「查无此人」盖掉
  _noteErr(msg) {
    this._lastErr = msg || ''
    if (/拉不到|调用失败/.test(this._lastErr)) this._hardErr = this._lastErr
  },

  async tryFqe(id) {
    try {
      const res = await callChess({ action: 'fqe', matricule: id, lite: true })
      if (!res || res.error || !res.profile) { this._noteErr((res && res.error) || ''); return false }
      this._fqe = res
      this.renderAll()
      await this._fillFqeDetails(id)
      return true
    } catch (e) { this._noteErr(e.message); return false }
  },

  // 分批补齐 FQE 逐场成绩表：每 12 场一次云调用，绕开单次调用 60 秒上限；
  // 每批回来就合并、重算总战绩、重渲染，数字会逐步长全。
  async _fillFqeDetails(matricule) {
    const mine = this._fqe
    if (!mine || !mine.tournaments || !mine.tournaments.length) return
    const tids = mine.tournaments.map((t) => t.tid)
    let done = 0
    for (let i = 0; i < tids.length; i += 12) {
      if (this._fqe !== mine) return // 已经换了查询，停手
      let res = null
      try {
        res = await callChess({ action: 'fqeBatch', matricule: matricule, tids: tids.slice(i, i + 12) })
      } catch (e) { res = null }
      if (this._fqe !== mine) return
      if (!res || res.error || !res.details) {
        this.setData({ fqeNote: '比赛记录只加载了一部分（' + done + '/' + tids.length + '），重新查询会接着补。' })
        return
      }
      const byTid = {}
      res.details.forEach((d) => { byTid[String(d.tid)] = d })
      mine.tournaments.forEach((t) => {
        const d = byTid[String(t.tid)]
        if (d) { t.games = d.games; t.myRank = d.myRank; t.myTotal = d.myTotal; t.section = d.section; t.perf = d.perf }
      })
      done += Math.min(12, tids.length - i)
      mine.totals = totalsFromGames(mine.tournaments)
      this.setData({ fqeNote: done < tids.length ? ('比赛记录加载中 ' + done + '/' + tids.length + '…') : '' })
      this.renderAll()
    }
  },

  // ===== 渲染：把 _fqe 加工成界面用的视图模型 =====

  renderAll() {
    const f = this._fqe
    const year = this._year

    const fqeList = f ? (year ? f.tournaments.filter((t) => (t.termine || '').indexOf(year) === 0) : f.tournaments) : []
    this._merged = buildMergedH2H([], fqeList)

    // 顶部总览卡：姓名 + FQE 会员号 + FQE 快棋 / FQE 慢棋 / 总战绩（总战绩不随年份筛选变）
    const stats = []
    if (f) {
      stats.push({ label: 'FQE 快棋', value: cadenceText(f.profile.rapide) })
      stats.push({ label: 'FQE 慢棋', value: cadenceText(f.profile.lente) })
    }
    let W = 0, D = 0, L = 0
    if (f && f.totals) { W += f.totals.W; D += f.totals.D; L += f.totals.L }
    const games = W + D + L
    if (games) {
      stats.push({ label: '总战绩', value: W + ' 胜 ' + D + ' 和 ' + L + ' 负 · 胜率 ' + (Math.round(W / games * 1000) / 10) + '%' })
    }

    // 合并比赛列表（FQE 专用版：只有 FQE 一套）
    const combined = combineTournaments([], fqeList)
    const tt = combined.totals
    const rate = tt.games ? Math.round(tt.points / tt.games * 1000) / 10 : 0
    const tournHead = (year ? '年份 ' + year + '：' : '') +
      '共 ' + combined.items.length + ' 场 · ' + tt.games + ' 局 · ' +
      tt.W + ' 胜 ' + tt.D + ' 和 ' + tt.L + ' 负 · 得分率 ' + rate + '%'
    const tournRows = combined.items.map((t, i) => {
      const oldR = parseInt(t.oldR, 10)
      const newR = parseInt(t.newR, 10)
      let ratingText = ''
      if (!isNaN(oldR) && !isNaN(newR)) {
        const d = newR - oldR
        ratingText = oldR + ' → ' + newR + '（' + (d >= 0 ? '+' : '') + d + '）'
      }
      const subLine = [t.rankText, t.scoreText ? '得分 ' + t.scoreText : '', ratingText].filter(Boolean).join(' · ')
      const rounds = (t.games || []).map((g) => {
        if (g.type === 'game') {
          const extra = t.source === 'FQE'
            ? (g.oppId ? '（FQE ' + g.oppId + (g.oppAv ? ' · 赛前 ' + g.oppAv : '') + '）' : '')
            : (g.oppId ? '（' + g.oppId + '）' : '')
          return { round: g.round, pre: 'R' + g.round, word: resultWord(g.result), cls: resultClass(g.result), rest: g.oppName + extra }
        }
        if (g.type === 'bye') return { round: g.round, pre: 'R' + g.round + ' 轮空', word: '', cls: '', rest: '' }
        return { round: g.round, pre: 'R' + g.round + ' 未赛', word: '', cls: '', rest: '' }
      })
      return {
        key: 't' + i, date: t.date, source: t.source, title: t.title,
        subLine: subLine, rounds: rounds
      }
    })

    // 对阵表：全部对手（不再要求交手 ≥ 2 局），按交手局数从多到少排
    const freqRows = Array.from(this._merged.values())
      .map((r) => Object.assign({}, r, { n: r.W + r.D + r.L }))
      .sort((a, b) => b.n - a.n || b.W - a.W)
      .map((r) => ({
        key: r.key,
        name: r.name,
        idsText: r.fqeId ? 'FQE ' + r.fqeId : '',
        n: r.n,
        record: r.W + ' 胜 – ' + r.D + ' 和 – ' + r.L + ' 负'
      }))

    this.setData({
      showPlayer: !!f,
      pName: f ? f.profile.name : '',
      pMeta: f ? 'FQE ' + f.profile.matricule : '',
      stats: stats,
      showTourn: !!f,
      tournHead: tournHead,
      tournRows: tournRows.slice(0, this._tournShown),
      tournMore: Math.max(0, tournRows.length - this._tournShown),
      showFreq: freqRows.length > 0,
      freqRows: freqRows.slice(0, this._freqShown),
      freqMore: Math.max(0, freqRows.length - this._freqShown)
    })
  },

  // ===== 交手记录 =====

  showMeetings(key) {
    const rec = this._merged.get(key)
    if (!rec) {
      this.setData({ h2hHead: '暂无交手记录。', h2hLines: [], showOppFqeBtn: false, h2hCandidates: [] })
      return
    }
    this._h2hKey = key
    const ids = rec.fqeId ? 'FQE ' + rec.fqeId : ''
    this.setData({
      h2hHead: rec.name + '（' + ids + '）：共交手 ' + (rec.W + rec.D + rec.L) + ' 局，' +
        rec.W + ' 胜 ' + rec.D + ' 和 ' + rec.L + ' 负',
      h2hLines: rec.meetings.map((m, i) => ({
        idx: i, date: m.date, source: m.source, title: m.title,
        round: m.round, word: resultWord(m.result), cls: resultClass(m.result)
      })),
      showOppFqeBtn: true,
      oppFqeText: '',
      h2hCandidates: []
    })
  },

  // 交手记录查询：输会员号直接查；输姓名先在已交手对手里按词组匹配，
  // 找不到再走 FQE 姓名搜索（多人出列表点选），与主页搜索同一套逻辑。
  async onH2H() {
    if (!this._fqe) {
      this.setData({ status: '请先查询一位棋手。', statusErr: true })
      return
    }
    const q = String(this.data.oppInput || '').trim()
    this.setData({ h2hCandidates: [] })
    if (!q) {
      this.setData({ h2hHead: '请输入对手姓名或会员号。', h2hLines: [], showOppFqeBtn: false })
      return
    }
    if (/^\d+$/.test(q)) { this._h2hByMatricule(q); return }
    const toks = normTokens(q)
    const hits = []
    if (toks.length) {
      for (const rec of this._merged.values()) {
        const kt = rec.key.split(' ')
        if (toks.every((t) => kt.includes(t))) hits.push(rec)
      }
    }
    if (hits.length === 1) { this.showMeetings(hits[0].key); return }
    if (hits.length > 1) {
      this.setData({
        h2hHead: '交手过的对手里有 ' + hits.length + ' 位叫这个名字，点选一位',
        h2hLines: [], showOppFqeBtn: false,
        h2hCandidates: hits.map((r, i) => ({
          idx: i, key: r.key, matricule: r.fqeId || '',
          name: r.name,
          sub: (r.fqeId ? 'FQE ' + r.fqeId + ' · ' : '') + '共交手 ' + (r.W + r.D + r.L) + ' 局'
        }))
      })
      return
    }
    this.setData({ h2hHead: '查询中…', h2hLines: [], showOppFqeBtn: false, oppFqeText: '' })
    let res = null
    try { res = await callChess({ action: 'fqeNameSearch', name: q }) } catch (e) {}
    if (!res || res.error || !res.candidates) {
      this.setData({ h2hHead: '姓名搜索失败，请稍后再试。' })
      return
    }
    const cands = res.candidates
    if (!cands.length) {
      this.setData({ h2hHead: '找不到叫「' + q + '」的 FQE 会员。可以只输姓、或把姓名顺序换一下再试。' })
      return
    }
    if (cands.length === 1) { this._h2hByMatricule(cands[0].matricule); return }
    this.setData({
      h2hHead: '找到 ' + cands.length + ' 位「' + q + '」，点选一位',
      h2hCandidates: cands.map((c, i) => ({
        idx: i, key: '', matricule: c.matricule,
        name: c.name,
        sub: ['FQE ' + c.matricule, c.region, c.expiry ? '会员至 ' + c.expiry : ''].filter(Boolean).join(' · ')
      }))
    })
  },

  onH2hCandTap(e) {
    const key = e.currentTarget.dataset.key
    const mat = e.currentTarget.dataset.matricule
    this.setData({ h2hCandidates: [] })
    if (key) { this.showMeetings(key); return }
    if (mat) this._h2hByMatricule(String(mat))
  },

  async _h2hByMatricule(oid) {
    for (const rec of this._merged.values()) {
      if (rec.fqeId === oid) { this.showMeetings(rec.key); return }
    }
    // 已加载的数据里没交手过 — 查一下这个会员号是谁，话说得更清楚
    this.setData({ h2hHead: '查询中…', h2hLines: [], showOppFqeBtn: false, oppFqeText: '' })
    let note = ''
    try {
      const r = await callChess({ action: 'fqeProfile', matricule: oid })
      if (r && r.profile && r.profile.name) note = '（' + r.profile.name + '，FQE 会员）'
    } catch (e) {}
    if (!note) note = '（该会员号不存在）'
    this.setData({ h2hHead: '与会员号 ' + oid + ' ' + note + ' 暂无交手记录。' })
  },

  async onOppFqe() {
    const rec = this._merged.get(this._h2hKey)
    if (!rec) return
    this.setData({ oppFqeText: '查询中…' })
    try {
      if (!rec.fqeId) {
        this.setData({ oppFqeText: '该对手没有 FQE 会员号。' })
        return
      }
      const r = await callChess({ action: 'fqeProfile', matricule: rec.fqeId })
      this.setData({ oppFqeText: (r && r.profile) ? formatFqeRatings(r.profile) : ((r && r.error) || 'FQE 查询失败。') })
    } catch (e) {
      this.setData({ oppFqeText: 'FQE 查询失败。' })
    }
  },

  onFreqTap(e) {
    const key = e.currentTarget.dataset.key
    const rec = this._merged.get(key)
    if (rec && rec.fqeId) this.setData({ oppInput: rec.fqeId })
    this.showMeetings(key)
  }
})
