# 蒙特利尔工具箱 — 微信小程序

把四个蒙特利尔 / 魁北克日常生活工具合在一个小程序里，底部四个 tab 切换：

| Tab | 功能 | 后端 |
|---|---|---|
| **急诊查询** | 魁北克急诊实时占用情况，按当前位置或邮编距离排序，成人 / 儿童模式 | 云函数 `erData` |
| **FQE 棋手** | 按会员号或姓名查魁北克象棋协会（FQE）棋手：等级分、比赛记录、交手记录、对阵表 | 云函数 `chessData` |
| **罚单本** | 蒙特利尔市罚单本地管理：存单号（打字或扫罚单条形码）+ 车牌或违章日期，一键复制去官网缴费 | 无 — 只存手机本地 |
| **网球查询** | 按姓名或会员号查 Tennis Québec 选手：全国排名、职业生涯战绩、逐场比赛、交手记录 | 云函数 `tennisData` |

> 非官方个人项目。所有数据来自下方公开数据源，版权归其运营方；以源站为准。

## 数据来源

- **急诊：** 魁北克 MSSS 每小时开放数据，经 Données Québec 的 CKAN DataStore 镜像读取。邮编定位完全离线：`cloudfunctions/erData/fsa.js` 内置全国约 1,650 个 FSA（邮编前三位）的代表点（数据来源 GeoNames，CC BY 4.0），不调用任何地理编码服务。
- **象棋：** FQE 官网公开会员页（fqechecs.qc.ca）。象棋 tab 只做 FQE 是有意为之 — chess-math.org（CMA）从腾讯云出口不可达。
- **网球：** Tennis Québec 公开赛事站（tq.tournamentsoftware.com）。该站 TLS 证书链在腾讯云出口校验失败，`tennisData` 仅在证书链错误时降级为不校验证书重试，且只用于这个公开只读数据源。
- **罚单：** 官网查询有 invisible reCAPTCHA，小程序内代查不可行；本 tab 是本地记录工具，带 9 位单号的 Luhn 校验、一键复制官网链接和一键拨打市政法院电话。

## 部署步骤

需要你自己的小程序账号 — AppID 和云环境都是按账号分配的。

1. 在 mp.weixin.qq.com 注册小程序，记下你的 **AppID**。
2. 用微信开发者工具导入本文件夹，把 `project.config.json` 里的 AppID 改成你的（公开版里是占位值 `touristappid`）。
3. 开通云开发并新建一个云环境（代码默认用你的默认环境；要指定环境改根目录 `config.js` 的 `CLOUD_ENV`）。
4. 部署 `cloudfunctions/` 里的三个云函数（逐个右键 → 上传并部署：云端安装依赖），然后到云开发控制台把每个函数的**超时时间改到 60 秒** — 象棋和网球云函数每次查询要抓取并解析多个页面。
5. 编译预览。急诊 tab 不部署也能看：把 `pages/er/config.js` 的 `DEMO_MODE` 改为 `true`，显示内置示例快照。

注意事项：

- 一个 AppID 只能对应一套代码包 — 这正是四个工具合并在一个项目里的原因。
- 正式提交审核前，在后台「用户隐私保护指引」里声明位置信息收集（急诊 tab 用 `wx.getLocation`）；个人主体小程序不能选医疗类目。
- 本公开版已脱敏：没有预置选手、没有默认查询、象棋/网球 tab 没有演示快照，打开是空界面加一句提示。

## 项目结构

```
pages/er/        急诊 tab（自带 config.js 和演示快照）
pages/chess/     FQE 象棋 tab
pages/tickets/   罚单本（纯本地）
pages/tennis/    TQ 网球 tab
cloudfunctions/erData/      MSSS 数据 + 内置 FSA 表
cloudfunctions/chessData/   FQE 档案 / 比赛 / 姓名搜索
cloudfunctions/tennisData/  TQ 搜索 / 档案 / 排名 / 交手记录
```

## 隐私

本小程序没有账号、没有统计、没有自有服务器。查询经云函数发往上面列出的公开源站。罚单记录只存在手机本地（`wx.storage`），不出设备。位置信息仅用于按距离给急诊排序。
