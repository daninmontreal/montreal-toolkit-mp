const config = require('./config.js')
const demo = require('./demo.js')

function occClass(v) {
  if (v === null || v === undefined) return 'n'
  return v < 75 ? 'g' : v <= 100 ? 'y' : v <= 150 ? 'o' : 'r'
}

// 把接口返回的一条记录加工成界面直接能用的字段
function decorate(r) {
  return Object.assign({}, r, {
    occClass: occClass(r.occupancy),
    occText: (r.occupancy === null || r.occupancy === undefined) ? '—' : r.occupancy + '%',
    waitingText: (r.waiting === null || r.waiting === undefined) ? '—' : Math.round(r.waiting),
    presentText: (r.present === null || r.present === undefined) ? '—' : Math.round(r.present),
    avgText: r.avg_wait_room ? r.avg_wait_room : '—'
  })
}

Page({
  data: {
    postal: '',
    mode: 'adult',
    list: [],
    meta: '',
    err: '',
    loading: false,
    originText: ''
  },

  timer: null,
  // 当前排序原点：{type:'geo', lat, lng} 或 {type:'postal', code}；null = 还没查过
  _origin: null,

  onLoad() {
    // 默认按当前位置查；拿不到定位（拒绝/失败）就提示改用邮编
    this._locate(false)
  },

  onLocateTap() {
    this._locate(true)
  },

  // 取当前位置并以它为原点查询。manual=true 是用户主动点的，失败要给出提示
  _locate(manual) {
    if (config.DEMO_MODE) {
      this._origin = { type: 'geo', lat: 45.5019, lng: -73.5674 }
      this.setData({ originText: '当前位置', err: '' })
      this._query(false)
      return
    }
    let done = false
    const fail = (e) => {
      if (done) return
      done = true
      if (this.data.list.length && !manual) return // 已有结果时静默，不打扰
      const msg = (e && e.errMsg) || ''
      this.setData({
        err: /deny|auth/i.test(msg)
          ? '定位被拒绝：可在小程序右上角「··· → 设置」里打开位置权限，或直接输入邮编查询'
          : '获取当前位置失败，可以输入邮编查询'
      })
    }
    try {
      wx.getLocation({
        type: 'wgs84',
        success: (res) => {
          done = true
          this._origin = { type: 'geo', lat: res.latitude, lng: res.longitude }
          this.setData({ originText: '当前位置', err: '' })
          this._query(false)
        },
        fail
      })
    } catch (e) {
      fail(e)
    }
  },

  onPostalInput(e) {
    this.setData({ postal: e.detail.value.toUpperCase() })
  },

  setMode(e) {
    const m = e.currentTarget.dataset.mode
    if (m === this.data.mode) return
    this.setData({ mode: m })
    if (this._origin) this._query(false)
    else if (this.data.postal.trim()) this.search()
  },

  // 「查询」按钮 / 键盘确认：以输入的邮编为原点
  search() {
    const code = this.data.postal.trim()
    if (!code) {
      if (this._origin && this._origin.type === 'geo') { this._query(false); return }
      this.setData({ err: '先输入邮编，或点「用当前位置」' })
      return
    }
    const norm = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
    this._origin = { type: 'postal', code: norm }
    this.setData({ originText: '邮编 ' + (norm.length === 6 ? norm.slice(0, 3) + ' ' + norm.slice(3) : norm) })
    this._query(false)
  },

  _query(silent) {
    if (!this._origin) return
    this.setData({ err: '', loading: silent === true ? this.data.loading : true })

    if (config.DEMO_MODE) {
      const d = demo.demoResponse(this.data.mode)
      this.applyResult(d, true)
      this.startAutoRefresh()
      return
    }

    const data = { mode: this.data.mode }
    if (this._origin.type === 'geo') {
      data.lat = this._origin.lat
      data.lng = this._origin.lng
    } else {
      data.postal = this._origin.code
    }

    wx.cloud.callFunction({
      name: config.FUNCTION_NAME,
      data,
      success: (res) => {
        const d = res.result || {}
        if (d.error) {
          this.setData({ err: d.error, loading: false })
        } else {
          this.applyResult(d, false)
          this.startAutoRefresh()
        }
      },
      fail: (e) => {
        console.error('callFunction fail:', e)
        this.setData({
          err: '云函数调用失败：' + (e && e.errMsg ? e.errMsg : JSON.stringify(e)),
          loading: false
        })
      },
      complete: () => wx.stopPullDownRefresh()
    })
  },

  applyResult(d, isDemo) {
    this.setData({
      list: (d.results || []).map(decorate),
      meta: (isDemo ? '演示数据 · ' : '') +
        '数据更新于 ' + String(d.updated || '').replace('T', ' ') +
        ' · 共 ' + d.count + ' 家，按距离显示最近 ' + (d.results || []).length + ' 家',
      err: '',
      loading: false
    })
  },

  // 自动刷新：定位模式下顺带更新一次坐标（人可能在移动），失败就沿用旧坐标
  _refresh() {
    if (this._origin && this._origin.type === 'geo' && !config.DEMO_MODE) {
      try {
        wx.getLocation({
          type: 'wgs84',
          success: (res) => {
            this._origin = { type: 'geo', lat: res.latitude, lng: res.longitude }
            this._query(true)
          },
          fail: () => this._query(true)
        })
        return
      } catch (e) { /* 落到普通刷新 */ }
    }
    this._query(true)
  },

  startAutoRefresh() {
    this.stopAutoRefresh()
    this.timer = setInterval(() => this._refresh(), 5 * 60 * 1000)
  },

  stopAutoRefresh() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  },

  onPullDownRefresh() {
    if (this._origin) this._refresh()
    else this._locate(false)
  },

  onHide() {
    this.stopAutoRefresh()
  },

  onUnload() {
    this.stopAutoRefresh()
  }
})
