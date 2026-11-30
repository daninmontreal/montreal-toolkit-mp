const config = require('./config.js')

App({
  onLaunch() {
    if (!wx.cloud) {
      console.error('当前微信基础库版本过低，无法使用云开发能力')
      return
    }
    const opts = { traceUser: true }
    if (config.CLOUD_ENV) opts.env = config.CLOUD_ENV
    wx.cloud.init(opts)
  },
  globalData: {}
})
