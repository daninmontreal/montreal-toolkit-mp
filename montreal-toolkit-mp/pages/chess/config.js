// ===== 配置：只需要改这个文件 =====
module.exports = {
  // 云开发环境 ID：留空 '' = 用「当前这个小程序」名下的默认环境。
  // 象棋查询要单独注册一个小程序（新 AppID，见 DEPLOY.md），它名下新建的云环境就是默认环境，留空即可；
  // 只有当这个小程序名下有多个云环境时，才需要把要用的那个环境 ID 填到这里。
  CLOUD_ENV: '',

  // 云函数名（部署在 cloudfunctions/ 里的那个，一般不用改）
  FUNCTION_NAME: 'chessData'
}
