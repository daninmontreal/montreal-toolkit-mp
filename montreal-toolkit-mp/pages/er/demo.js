// 内置演示数据：2026-11-17 05:45 官方快照下，示例查询结果（儿童模式全量前 10 条）
// 仅在 config.js 的 DEMO_MODE = true 时使用，字段与后端 /api/hospitals 返回完全一致
const RESULTS = [
  { permit: '51222800', name: 'CHU SAINTE-JUSTINE', kind: 'pediatric', occupancy: 106, waiting: 20, present: 45, avg_wait_room: '4:52', distance_km: 2.7 },
  { permit: '51223279', name: "L'HÔPITAL DE MONTRÉAL POUR ENFANTS", kind: 'pediatric', occupancy: 83, waiting: 49, present: 90, avg_wait_room: '4:34', distance_km: 5.8 },
  { permit: '51248250', name: 'HÔPITAL GÉNÉRAL JUIF', kind: 'general', occupancy: 192, waiting: 29, present: 131, avg_wait_room: '3:22', distance_km: 2.5 },
  { permit: '51248243', name: 'CENTRE HOSPITALIER DE ST. MARY', kind: 'general', occupancy: 155, waiting: 9, present: 44, avg_wait_room: '5:53', distance_km: 3.0 },
  { permit: '12475976', name: 'HÔPITAL DU SACRÉ-COEUR-DE-MONTRÉAL', kind: 'general', occupancy: null, waiting: null, present: null, avg_wait_room: '', distance_km: 5.3 },
  { permit: '51223295', name: 'HÔPITAL ROYAL VICTORIA', kind: 'general', occupancy: 209, waiting: 21, present: 98, avg_wait_room: '7:30', distance_km: 5.5 },
  { permit: '51248219', name: 'HÔPITAL GÉNÉRAL DE MONTRÉAL', kind: 'general', occupancy: 155, waiting: 5, present: 58, avg_wait_room: '4:53', distance_km: 5.5 },
  { permit: '51228500', name: 'HÔPITAL JEAN-TALON', kind: 'general', occupancy: null, waiting: null, present: null, avg_wait_room: '', distance_km: 5.9 },
  { permit: '51228310', name: 'HÔPITAL DE LACHINE', kind: 'general', occupancy: 107, waiting: 3, present: 23, avg_wait_room: '5:46', distance_km: 7.3 },
  { permit: '51228492', name: 'HÔPITAL FLEURY', kind: 'general', occupancy: null, waiting: null, present: null, avg_wait_room: '', distance_km: 7.4 }
]

function demoResponse(mode) {
  let list
  if (mode === 'child') {
    // 与后端同样的规则：儿童专科置顶，组内按距离
    list = RESULTS.slice().sort((a, b) =>
      ((a.kind === 'pediatric' ? 0 : 1) - (b.kind === 'pediatric' ? 0 : 1)) || a.distance_km - b.distance_km)
  } else {
    list = RESULTS.filter(r => r.kind !== 'pediatric')
      .sort((a, b) => a.distance_km - b.distance_km)
  }
  return { updated: '2026-11-17T5:45', count: list.length, results: list }
}

module.exports = { demoResponse }
