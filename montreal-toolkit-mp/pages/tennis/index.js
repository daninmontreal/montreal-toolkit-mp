const config = require('./config.js')

// ===== 云函数调用（tennisData：search / player / year / h2h） =====

function callTennis(data) {
  return new Promise((resolve, reject) => {
    wx.cloud.callFunction({
      name: config.FUNCTION_NAME,
      data: data,
      success: (res) => resolve(res.result || {}),
      fail: (e) => reject(new Error('云函数调用失败：' + (e && e.errMsg ? e.errMsg : '未知错误') +
        '（tennisData 部署了吗？超时改到 60 秒了吗？）'))
    })
  })
}

function catLabel(cat) {
  const m = /Under (\d+)/i.exec(cat || '')
  return (m ? 'U' + m[1] : cat) + (/Doubles/i.test(cat) ? ' 双打' : ' 单打')
}
function scoreText(m) { return (m.scoreOwner || []).map((s) => s[0] + '-' + s[1]).join('  ') }
function badgeOf(m) {
  return m.result === 'W' ? { word: '胜', cls: 'bw' }
    : m.result === 'L' ? { word: '负', cls: 'bl' } : { word: '–', cls: 'bn' }
}
function matchVM(m, withTournament) {
  const b = badgeOf(m)
  return {
    word: b.word, cls: b.cls,
    opp: (m.oppNames || []).join(' / ') || '（对手未知）',
    oppId: m.oppMemberId || '',
    score: scoreText(m),
    meta: [withTournament ? m.tournament : '', m.event, m.round, m.date, m.note].filter(Boolean).join(' · ')
  }
}

Page({
  data: {
    qInput: '',
    loading: false,
    status: '',
    statusErr: false,
    candidates: [],
    showPlayer: false,
    pName: '',
    pMeta: '',
    rankChips: [],
    statChips: [],
    formDots: [],
    titleLines: [],
    note: '',
    h2hInput: '',
    h2hHead: '',
    h2hNote: '',
    h2hLines: [],
    h2hCandidates: [],
    yearInput: '',
    showList: false,
    listHead: '',
    tournGroups: [],
    tournMore: 0,
    freqRows: [],
    freqMore: 0
  },

  _player: null, // {guid, profile, ranking, years, mainYear}
  _cards: [],
  _year: '',
  _tournShown: 10, // 比赛记录每批显示的赛事数（分页「显示更多」）
  _freqShown: 30,  // 对阵表每批显示人数
  _tournGroupsAll: [],
  _freqRowsAll: [],

  onLoad() { this.setData({ status: '输入选手姓名或会员号开始查询。' }) },

  onQInput(e) { this.setData({ qInput: e.detail.value }) },
  onYearInput(e) { this.setData({ yearInput: e.detail.value }) },
  onH2hInput(e) { this.setData({ h2hInput: e.detail.value }) },
  onQueryTap() { this.runSearch(this.data.qInput) },

  onChip(e) {
    const q = e.currentTarget.dataset.q
    this.setData({ qInput: q })
    this.runSearch(q)
  },

  onCandTap(e) {
    const guid = e.currentTarget.dataset.guid
    const cand = (this.data.candidates || []).find((c) => c.guid === guid)
    if (cand) { this.setData({ candidates: [] }); this.loadPlayer(cand) }
  },

  onYearApply() {
    const y = String(this.data.yearInput || '').trim()
    if (y && !/^\d{4}$/.test(y)) {
      this.setData({ status: '年份填 4 位数字，如 2026；留空 = 全部。', statusErr: true })
      return
    }
    this._year = y
    this._tournShown = 10 // 换了筛选范围，两个列表从第一批重新显示
    this._freqShown = 30
    this.setData({ status: '', statusErr: false })
    this.renderAll()
  },

  onMoreTourn() { this._tournShown += 10; this.applyPaging() },
  onMoreFreq() { this._freqShown += 30; this.applyPaging() },

  // 按当前已展开的批数，把完整列表切成页面要显示的部分
  applyPaging() {
    this.setData({
      tournGroups: this._tournGroupsAll.slice(0, this._tournShown),
      tournMore: Math.max(0, this._tournGroupsAll.length - this._tournShown),
      freqRows: this._freqRowsAll.slice(0, this._freqShown),
      freqMore: Math.max(0, this._freqRowsAll.length - this._freqShown)
    })
  },

  // ===== 搜索 → 选手 =====

  async runSearch(raw) {
    const q = String(raw || '').trim()
    if (!q) return
    this.setData({ loading: true, status: '', statusErr: false, candidates: [] })
    try {
      const res = await callTennis({ action: 'search', q })
      if (!res || res.error) throw new Error((res && res.error) || '搜索失败')
      const cands = res.candidates || []
      if (!cands.length) {
        this.setData({ status: '找不到这位选手 — 换个名字或会员号试试', statusErr: true })
      } else if (cands.length === 1) {
        await this.loadPlayer(cands[0])
      } else {
        this.setData({ status: '找到 ' + cands.length + ' 位同名/近似选手，点选一位', candidates: cands.slice(0, 15) })
      }
    } catch (e) {
      this.setData({ status: e.message, statusErr: true })
    }
    this.setData({ loading: false })
  },

  async loadPlayer(cand) {
    this._tournShown = 10
    this._freqShown = 30
    this.setData({ loading: true, status: '', statusErr: false, h2hHead: '', h2hNote: '', h2hLines: [], h2hCandidates: [] })
    try {
      const res = await callTennis({ action: 'player', guid: cand.guid })
      if (!res || res.error || !res.profile) throw new Error((res && res.error) || '档案加载失败')
      const mine = {
        guid: cand.guid, profile: res.profile, ranking: res.ranking || { week: '', rows: [] },
        years: res.years || [], mainYear: res.mainYear || ''
      }
      this._player = mine
      this._cards = res.cards || []
      this.renderAll()
      // 其余年份逐年补齐（每年来一次云调用，绕开单次超时）
      const rest = mine.years.filter((y) => y !== mine.mainYear)
      for (const y of rest) {
        if (this._player !== mine) return
        this.setData({ note: '正在加载 ' + y + ' 年比赛…' })
        try {
          const yr = await callTennis({ action: 'year', guid: cand.guid, year: y, name: mine.profile.name, memberId: mine.profile.memberId })
          if (this._player !== mine) return
          if (yr && yr.cards && yr.cards.length) { this._cards = this._cards.concat(yr.cards); this.renderAll() }
        } catch (e) { /* 某一年失败不阻塞整体 */ }
      }
      if (this._player === mine) this.setData({ note: '' })
    } catch (e) {
      this.setData({ status: e.message, statusErr: true })
    }
    this.setData({ loading: false })
  },

  // ===== 渲染 =====

  renderAll() {
    const P = this._player
    if (!P) return
    const prof = P.profile
    const yf = this._year

    const rankChips = []
    ;(P.ranking.rows || []).forEach((r) => rankChips.push({ label: catLabel(r.category), value: '#' + r.rank }))
    if (P.ranking.rows && P.ranking.rows.length && P.ranking.rows[0].points) {
      rankChips.push({ label: '积分', value: P.ranking.rows[0].points.toFixed(3) })
    }
    if (P.ranking.week) rankChips.push({ label: '排名周', value: '第 ' + P.ranking.week.split('-')[0] + ' 周' })

    const statChips = []
    const s = prof.singles || {}
    if (s['Carrière']) statChips.push({ label: '生涯单打', value: s['Carrière'].w + ' 胜 ' + s['Carrière'].l + ' 负' })
    if (s['Cette année']) statChips.push({ label: '今年单打', value: s['Cette année'].w + ' 胜 ' + s['Cette année'].l + ' 负' })
    const d = prof.doubles || {}
    if (d['Carrière'] && d['Carrière'].total > 0) {
      statChips.push({ label: '生涯双打', value: d['Carrière'].w + ' 胜 ' + d['Carrière'].l + ' 负' })
    }

    const filtered = []
    this._cards.forEach((card) => {
      card.matches.forEach((m) => {
        const my = (m.date || '').slice(0, 4) || card.yearGroup || ''
        if (!yf || my === yf) filtered.push({ card, m })
      })
    })
    let w = 0, l = 0, wo = 0
    filtered.forEach(({ m }) => {
      if (!m.played) { if (m.result === 'W') wo++; return }
      if (m.result === 'W') w++; else if (m.result === 'L') l++
    })
    const played = filtered.filter(({ m }) => m.played).length
    const listHead = '共 ' + played + ' 场 · ' + w + ' 胜 ' + l + ' 负' +
      (wo ? '（另有 ' + wo + ' 场弃权胜，不计入）' : '') + (yf ? '（' + yf + ' 年）' : '（全部年份）')

    const tournGroups = []
    this._cards.forEach((card, ci) => {
      const ms = filtered.filter(({ card: c }) => c === card).map(({ m }, mi) => {
        const vm = matchVM(m, false); vm.idx = ci + '-' + mi; return vm
      })
      if (!ms.length) return
      tournGroups.push({
        key: 'g' + ci,
        title: card.title,
        meta: [card.venue, card.start + (card.end && card.end !== card.start ? ' ~ ' + card.end : ''), (card.tags || []).join(' · ')].filter(Boolean).join(' · '),
        matches: ms
      })
    })

    const freq = {}
    filtered.forEach(({ m }) => {
      if (!m.oppNames || !m.oppNames.length || !m.played) return
      const k = m.oppNames.join(' / ')
      freq[k] = freq[k] || { name: k, id: m.oppMemberId || '', n: 0, w: 0, l: 0 }
      freq[k].n++
      if (m.result === 'W') freq[k].w++; else if (m.result === 'L') freq[k].l++
      if (!freq[k].id && m.oppMemberId) freq[k].id = m.oppMemberId
    })
    // 对阵表：全部对手（不再要求交手 ≥ 2 次），按交手次数从多到少排
    const freqRows = Object.values(freq)
      .sort((a, b) => b.n - a.n || b.w - a.w)
      .map((f) => ({ name: f.name, id: f.id, n: f.n, record: f.w + ' 胜 ' + f.l + ' 负' }))

    this._tournGroupsAll = tournGroups
    this._freqRowsAll = freqRows

    this.setData({
      showPlayer: true,
      pName: prof.name,
      pMeta: '会员号 ' + prof.memberId + (prof.club ? ' · ' + prof.club : '') +
        (prof.validUntil ? ' · 会员有效期至 ' + prof.validUntil : ''),
      rankChips, statChips,
      formDots: (prof.form || []).map((f, i) => ({ idx: i, res: f.res, cls: f.res === 'W' ? 'fw' : 'fl' })),
      titleLines: (prof.titles || []).map((t, i) => ({
        idx: i, text: t.year + ' · ' + t.tournament + (t.event ? '（' + t.event + '）' : '')
      })),
      showList: true, listHead,
      tournGroups: tournGroups.slice(0, this._tournShown),
      tournMore: Math.max(0, tournGroups.length - this._tournShown),
      freqRows: freqRows.slice(0, this._freqShown),
      freqMore: Math.max(0, freqRows.length - this._freqShown)
    })
  },

  // ===== 交手记录 =====

  onOppTap(e) {
    const id = e.currentTarget.dataset.id
    const name = e.currentTarget.dataset.name
    if (id) this.openH2H(id, name)
    else if (name) this.h2hByName(name)
  },

  onFreqTap(e) { this.onOppTap(e) },

  onH2hCandTap(e) {
    const guid = e.currentTarget.dataset.guid
    const cand = (this.data.h2hCandidates || []).find((c) => c.guid === guid)
    if (cand) { this.setData({ h2hCandidates: [] }); this.openH2H(cand.memberId, cand.name) }
  },

  onH2HTap() {
    const q = String(this.data.h2hInput || '').trim()
    if (!q || !this._player) return
    if (/^\d+$/.test(q)) this.openH2H(q, '')
    else this.h2hByName(q)
  },

  async h2hByName(name) {
    if (!this._player) return
    this.setData({ h2hCandidates: [], h2hHead: '搜索对手中…', h2hLines: [], h2hNote: '' })
    try {
      const res = await callTennis({ action: 'search', q: name })
      if (!res || res.error) throw new Error((res && res.error) || '搜索失败')
      const cands = (res.candidates || []).filter((c) => c.memberId && c.memberId !== this._player.profile.memberId)
      if (!cands.length) this.setData({ h2hHead: '找不到这位对手' })
      else if (cands.length === 1) this.openH2H(cands[0].memberId, cands[0].name)
      else this.setData({ h2hHead: '找到多位同名选手，点选一位', h2hCandidates: cands.slice(0, 15) })
    } catch (e) {
      this.setData({ h2hHead: '搜索对手失败：' + e.message })
    }
  },

  async openH2H(oppId, oppName) {
    const P = this._player
    if (!P || !oppId) return
    this.setData({ h2hCandidates: [], h2hHead: '加载交手记录中…', h2hLines: [], h2hNote: '' })
    try {
      const res = await callTennis({ action: 'h2h', t1: P.profile.memberId, t2: oppId, name: P.profile.name })
      if (!res || res.error) throw new Error((res && res.error) || '交手记录加载失败')
      const meetings = res.meetings || []
      let w = 0, l = 0
      meetings.forEach((m) => { if (!m.played) return; if (m.result === 'W') w++; else if (m.result === 'L') l++ })
      const opp = oppName || (meetings.length ? (meetings[0].oppNames || []).join(' / ') : '') || '对手'
      this.setData({
        h2hHead: P.profile.name + ' vs ' + opp + '：' + w + ' 胜 ' + l + ' 负',
        h2hNote: res.scoreText ? '网站统计 ' + res.scoreText + '（仅计排名赛，可能与逐场列表口径不同）' : (meetings.length ? '' : '没有查到交手记录'),
        h2hLines: meetings.map((m, i) => { const vm = matchVM(m, true); vm.idx = i; return vm })
      })
    } catch (e) {
      this.setData({ h2hHead: '交手记录加载失败：' + e.message })
    }
  }
})
