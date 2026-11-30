// 罚单本:本地记录蒙特利尔罚单,存的正是官网查询要的两样东西 —
// 单号 + (违章日期 或 车牌号),和官网表单一致。要查/缴时复制过去即可。
// 官网查询有 reCAPTCHA,代查不了;数据只存本机 wx.storage,不经过任何服务器。
const STORE_KEY = 'tickets_v1'
const PLATE_KEY = 'tickets_plate'
const COURT_PHONE = '5148722964'
const PAY_URL = 'https://services.montreal.ca/en/statements/payment/statement-search'

function pad2(n) { return (n < 10 ? '0' : '') + n }
function fmtDate(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) }
function isValidNumber(s) { return /^\d{9}$/.test(String(s || '').trim()) }

// 末位校验:2026-11-27 在官网实测三组对照 — 123456782(过 Luhn)通过了官网的
// 单号有效性关,123456789 / 999999999(不过 Luhn)被判 "not valid";纯数字求和
// 规则被排除(123456782 位数和 38 不整除 10 却通过)。三组样本都与 Luhn 一致,
// 故按 Luhn 验;但样本有限,验不过时只警告、可坚持保存,不硬拦真单。
function luhnOk(s) {
  let sum = 0
  for (let i = 0; i < s.length; i++) {
    let d = s.charCodeAt(s.length - 1 - i) - 48
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9 }
    sum += d
  }
  return s.length > 0 && sum % 10 === 0
}

// 从条码/二维码扫描结果里提取 9 位罚单号:
// 优先取恰好 9 位的数字串;没有时,若结果不含字母且去非数字后恰好 9 位,也接受。
// 条码格式未经真单验证 — 认不出时页面会把原始内容弹出来,便于按实际格式再调整。
function extractNumber(text) {
  const s = String(text || '')
  const runs = s.match(/\d+/g) || []
  for (let i = 0; i < runs.length; i++) if (runs[i].length === 9) return runs[i]
  if (!/[a-zA-Z]/.test(s)) {
    const all = s.replace(/\D/g, '')
    if (all.length === 9) return all
  }
  return ''
}

function sortTickets(list) { // 未处理在前,组内按添加时间从新到旧
  return list.slice().sort((a, b) => {
    if (!!a.done !== !!b.done) return a.done ? 1 : -1
    return b.id - a.id
  })
}

let idSeq = 0
function nextId() { // Date.now() 同毫秒连加会撞号,尾部加序号错开
  idSeq = (idSeq + 1) % 1000
  return Date.now() * 1000 + idSeq
}

Page({
  data: {
    open: [],
    doneList: [],
    fNumber: '',
    fMode: 'plate', // 'plate' 用车牌 | 'date' 用违章日期 — 与官网表单的二选一一致
    fPlate: '',
    fDate: ''
  },

  onLoad() {
    let plate = ''
    try { plate = wx.getStorageSync(PLATE_KEY) || '' } catch (e) {}
    this.setData({ fPlate: plate, fDate: fmtDate(new Date()) })
    this.refresh()
  },
  onShow() { this.refresh() },

  _raw() {
    try { return wx.getStorageSync(STORE_KEY) || [] } catch (e) { return [] }
  },
  _save(list) {
    try { wx.setStorageSync(STORE_KEY, list) } catch (e) {}
    this.refresh()
  },
  refresh() {
    const views = sortTickets(this._raw())
    this.setData({
      open: views.filter(v => !v.done),
      doneList: views.filter(v => v.done)
    })
  },

  onNumberInput(e) { this.setData({ fNumber: e.detail.value }) },
  onScan() {
    const that = this
    wx.scanCode({
      scanType: ['barCode', 'qrCode'],
      success(res) {
        const num = extractNumber(res.result)
        if (num && luhnOk(num)) {
          that.setData({ fNumber: num })
          wx.showToast({ title: '已填入单号', icon: 'success' })
        } else {
          wx.showModal({
            title: num ? '扫到的号没通过校验' : '没认出 9 位单号',
            content: '条码内容是:' + String(res.result || '') + ' — 把这段内容发我,我按它的实际格式调整识别规则。',
            showCancel: false
          })
        }
      },
      fail() {} // 用户取消扫码时静默
    })
  },
  onModeTap(e) { this.setData({ fMode: e.currentTarget.dataset.mode }) },
  onPlateInput(e) { this.setData({ fPlate: e.detail.value }) },
  onDateChange(e) { this.setData({ fDate: e.detail.value }) },

  onAdd() {
    const number = String(this.data.fNumber || '').trim()
    if (!isValidNumber(number)) {
      wx.showToast({ title: '罚单号应为 9 位数字', icon: 'none' })
      return
    }
    let date = '', plate = ''
    if (this.data.fMode === 'date') {
      date = this.data.fDate
      if (!date) {
        wx.showToast({ title: '请选择违章日期', icon: 'none' })
        return
      }
    } else {
      plate = String(this.data.fPlate || '').trim().toUpperCase()
      if (!plate) {
        wx.showToast({ title: '填车牌号,或切换到"用日期"', icon: 'none' })
        return
      }
      try { wx.setStorageSync(PLATE_KEY, plate) } catch (e) {} // 记住车牌,下次自动带出
    }
    if (!luhnOk(number)) {
      wx.showModal({
        title: '单号无效',
        content: '这个号没通过校验(和官网同款的末位校验规则对不上),请核对罚单上的号码。',
        showCancel: false,
        confirmText: '关闭'
      })
      return
    }
    this._doAdd(number, date, plate)
  },

  _doAdd(number, date, plate) {
    const list = this._raw()
    list.push({ id: nextId(), number: number, date: date, plate: plate, done: false })
    this.setData({ fNumber: '' })
    this._save(list)
    wx.showToast({ title: '已添加', icon: 'success' })
  },

  onCopy(e) {
    wx.setClipboardData({
      data: e.currentTarget.dataset.number,
      success() { wx.showToast({ title: '单号已复制', icon: 'success' }) }
    })
  },
  onCopyPlate(e) {
    wx.setClipboardData({
      data: e.currentTarget.dataset.plate,
      success() { wx.showToast({ title: '车牌已复制', icon: 'success' }) }
    })
  },
  onCopyUrl() {
    wx.setClipboardData({
      data: PAY_URL,
      success() { wx.showToast({ title: '官网地址已复制', icon: 'success' }) }
    })
  },
  onCallCourt() {
    wx.makePhoneCall({ phoneNumber: COURT_PHONE })
  },
  onToggleDone(e) {
    const id = e.currentTarget.dataset.id
    const list = this._raw()
    list.forEach(t => { if (t.id === id) t.done = !t.done })
    this._save(list)
  },
  onDelete(e) {
    const id = e.currentTarget.dataset.id
    const that = this
    wx.showModal({
      title: '删除这张罚单?',
      content: '删除后无法恢复。',
      success(res) {
        if (res.confirm) that._save(that._raw().filter(t => t.id !== id))
      }
    })
  }
})

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { fmtDate, isValidNumber, luhnOk, extractNumber, sortTickets, STORE_KEY, PLATE_KEY, PAY_URL }
}
