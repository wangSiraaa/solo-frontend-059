'use strict';

/**
 * 车站退改柜台 · 车次基础目录（本机演示数据，确定性种子）
 *
 * 发车时间不使用墙上时钟，而是相对服务启动时刻的分钟偏移 departInMin，
 * 这样「开车前截止闸门」在任意时刻冷启都有稳定、可复现的判定余量。
 * 票价一律以「分」存储，避免浮点误差。
 */

const CUTOFF_MIN = 30; // 开车前 30 分钟停止退改办理（截止闸门策略）

const CATEGORIES = {
  G: { code: 'G', name: '高铁', short: '高', key: 'g', digit: '1', color: '#b3261e', latencyMs: 620, breadth: '宽筛选·先发慢' },
  D: { code: 'D', name: '动车', short: '动', key: 'd', digit: '2', color: '#0b5cad', latencyMs: 460, breadth: '中宽' },
  Z: { code: 'Z', name: '直达', short: '直', key: 'z', digit: '3', color: '#6a1b9a', latencyMs: 300, breadth: '窄' },
  K: { code: 'K', name: '普快', short: '普', key: 'k', digit: '4', color: '#1b7a3d', latencyMs: 150, breadth: '窄筛选·后发快' },
};

const CATEGORY_ORDER = ['G', 'D', 'Z', 'K'];

// seat: code 席别码, name 席别名, fareFen 票价(分), remaining 锁库余票种子
function seat(code, name, fareFen, remaining) {
  return { code, name, fareFen, remaining };
}

const TRAIN_SEED = [
  // —— 京沪走廊（北京南 ⇄ 上海虹桥）：四类车齐全，互为邻车 ——
  {
    id: 'G101', no: 'G101', type: 'G', corridor: '京沪走廊',
    from: '北京南', to: '上海虹桥', departInMin: 120, durationMin: 368,
    seats: [seat('SW', '商务座', 174800, 6), seat('ZY', '一等座', 93300, 24), seat('ZE', '二等座', 55300, 128)],
  },
  {
    id: 'G103', no: 'G103', type: 'G', corridor: '京沪走廊',
    from: '北京南', to: '上海虹桥', departInMin: 205, durationMin: 352,
    seats: [seat('SW', '商务座', 174800, 3), seat('ZY', '一等座', 93300, 18), seat('ZE', '二等座', 55300, 96)],
  },
  {
    id: 'G105', no: 'G105', type: 'G', corridor: '京沪走廊',
    from: '北京南', to: '上海虹桥', departInMin: 330, durationMin: 375,
    seats: [seat('ZY', '一等座', 93300, 12), seat('ZE', '二等座', 55300, 210)],
  },
  {
    id: 'D311', no: 'D311', type: 'D', corridor: '京沪走廊',
    from: '北京南', to: '上海虹桥', departInMin: 150, durationMin: 558,
    seats: [seat('GR', '高级软卧', 128000, 8), seat('RW', '软卧', 65000, 36), seat('ZE', '二等座', 42900, 150)],
  },
  {
    id: 'D313', no: 'D313', type: 'D', corridor: '京沪走廊',
    from: '北京南', to: '上海虹桥', departInMin: 260, durationMin: 540,
    seats: [seat('RW', '软卧', 65000, 20), seat('YZ', '二等座', 42900, 175)],
  },
  {
    id: 'Z13', no: 'Z13', type: 'Z', corridor: '京沪走廊',
    from: '北京', to: '上海', departInMin: 420, durationMin: 712,
    seats: [seat('RW', '软卧', 49500, 32), seat('YW', '硬卧', 28500, 64), seat('YZ', '硬座', 17750, 240)],
  },
  {
    id: 'Z21', no: 'Z21', type: 'Z', corridor: '京沪走廊',
    from: '北京', to: '上海', departInMin: 560, durationMin: 735,
    seats: [seat('RW', '软卧', 49500, 14), seat('YW', '硬卧', 28500, 88), seat('YZ', '硬座', 17750, 300)],
  },
  {
    id: 'K101', no: 'K101', type: 'K', corridor: '京沪走廊',
    from: '北京', to: '上海', departInMin: 180, durationMin: 845,
    seats: [seat('RW', '软卧', 45600, 12), seat('YW', '硬卧', 26300, 72), seat('YZ', '硬座', 14600, 320), seat('WZ', '无座', 14600, 500)],
  },
  {
    id: 'K103', no: 'K103', type: 'K', corridor: '京沪走廊',
    from: '北京', to: '上海', departInMin: 690, durationMin: 880,
    seats: [seat('YW', '硬卧', 26300, 40), seat('YZ', '硬座', 14600, 260), seat('WZ', '无座', 14600, 480)],
  },

  // —— 京广走廊（北京西 ⇄ 广州南） ——
  {
    id: 'G79', no: 'G79', type: 'G', corridor: '京广走廊',
    from: '北京西', to: '广州南', departInMin: 240, durationMin: 555,
    seats: [seat('SW', '商务座', 272400, 4), seat('ZY', '一等座', 138000, 20), seat('ZE', '二等座', 86200, 140)],
  },
  {
    id: 'G81', no: 'G81', type: 'G', corridor: '京广走廊',
    from: '北京西', to: '广州南', departInMin: 400, durationMin: 570,
    seats: [seat('ZY', '一等座', 138000, 10), seat('ZE', '二等座', 86200, 180)],
  },
  {
    id: 'D921', no: 'D921', type: 'D', corridor: '京广走廊',
    from: '北京西', to: '广州南', departInMin: 300, durationMin: 760,
    seats: [seat('GR', '高级软卧', 156000, 6), seat('RW', '软卧', 78000, 28), seat('YZ', '二等座', 62500, 160)],
  },
  {
    id: 'Z35', no: 'Z35', type: 'Z', corridor: '京广走廊',
    from: '北京西', to: '广州', departInMin: 480, durationMin: 1320,
    seats: [seat('RW', '软卧', 77500, 24), seat('YW', '硬卧', 42600, 96), seat('YZ', '硬座', 24300, 280)],
  },
  {
    id: 'Z97', no: 'Z97', type: 'Z', corridor: '京广走廊',
    from: '北京西', to: '广州东', departInMin: 620, durationMin: 1290,
    seats: [seat('RW', '软卧', 79000, 9), seat('YW', '硬卧', 43800, 60), seat('YZ', '硬座', 25100, 220)],
  },
  {
    id: 'K599', no: 'K599', type: 'K', corridor: '京广走廊',
    from: '北京西', to: '广州', departInMin: 360, durationMin: 1560,
    seats: [seat('YW', '硬卧', 45200, 54), seat('YZ', '硬座', 26300, 300), seat('WZ', '无座', 26300, 600)],
  },
  {
    id: 'K601', no: 'K601', type: 'K', corridor: '京广走廊',
    from: '北京西', to: '广州', departInMin: 760, durationMin: 1500,
    seats: [seat('RW', '软卧', 82000, 16), seat('YW', '硬卧', 44100, 70), seat('YZ', '硬座', 25600, 260)],
  },

  // —— 成渝走廊（成都东 ⇄ 重庆北） ——
  {
    id: 'G8501', no: 'G8501', type: 'G', corridor: '成渝走廊',
    from: '成都东', to: '重庆北', departInMin: 140, durationMin: 92,
    seats: [seat('SW', '商务座', 26400, 8), seat('ZY', '一等座', 10200, 30), seat('ZE', '二等座', 6300, 220)],
  },
  {
    id: 'G8503', no: 'G8503', type: 'G', corridor: '成渝走廊',
    from: '成都东', to: '重庆北', departInMin: 280, durationMin: 98,
    seats: [seat('ZY', '一等座', 10200, 15), seat('ZE', '二等座', 6300, 190)],
  },
  {
    id: 'D5101', no: 'D5101', type: 'D', corridor: '成渝走廊',
    from: '成都东', to: '重庆北', departInMin: 220, durationMin: 118,
    seats: [seat('ZY', '一等座', 9600, 22), seat('YZ', '二等座', 6000, 240)],
  },
  {
    id: 'K9401', no: 'K9401', type: 'K', corridor: '成渝走廊',
    from: '成都西', to: '重庆', departInMin: 520, durationMin: 210,
    seats: [seat('YW', '硬卧', 13200, 48), seat('YZ', '硬座', 4650, 300), seat('WZ', '无座', 4650, 500)],
  },

  // —— 沪杭走廊（上海虹桥 ⇄ 杭州东），补充常用短途 ——
  {
    id: 'G7301', no: 'G7301', type: 'G', corridor: '沪杭走廊',
    from: '上海虹桥', to: '杭州东', departInMin: 100, durationMin: 62,
    seats: [seat('SW', '商务座', 17900, 5), seat('ZY', '一等座', 11700, 26), seat('ZE', '二等座', 7300, 260)],
  },
  {
    id: 'D3201', no: 'D3201', type: 'D', corridor: '沪杭走廊',
    from: '上海南', to: '杭州东', departInMin: 190, durationMin: 95,
    seats: [seat('ZY', '一等座', 9800, 18), seat('YZ', '二等座', 6100, 200)],
  },
  {
    id: 'K7511', no: 'K7511', type: 'K', corridor: '沪杭走廊',
    from: '上海南', to: '杭州', departInMin: 470, durationMin: 150,
    seats: [seat('YW', '硬卧', 6200, 30), seat('YZ', '硬座', 2450, 280), seat('WZ', '无座', 2450, 400)],
  },
];

function buildTrains(bootAt) {
  return TRAIN_SEED.map((t) => {
    const departAt = bootAt + t.departInMin * 60000;
    const arriveAt = departAt + t.durationMin * 60000;
    return {
      id: t.id,
      no: t.no,
      type: t.type,
      categoryName: CATEGORIES[t.type].name,
      categoryColor: CATEGORIES[t.type].color,
      corridor: t.corridor,
      from: t.from,
      to: t.to,
      departInMin: t.departInMin,
      durationMin: t.durationMin,
      departAt,
      arriveAt,
      departClock: formatClock(departAt),
      arriveClock: formatClock(arriveAt),
      seats: t.seats.map((s) => ({ ...s })),
    };
  });
}

function formatClock(epochMs) {
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function findTrain(trains, id) {
  return trains.find((t) => t.id === id) || null;
}

function findSeat(train, seatCode) {
  if (!train) return null;
  return train.seats.find((s) => s.code === seatCode) || null;
}

/** 同走廊邻车（含全部车型），按发车偏移排序 */
function neighborTrains(trains, trainId) {
  const base = findTrain(trains, trainId);
  if (!base) return [];
  return trains
    .filter((t) => t.corridor === base.corridor && t.id !== base.id)
    .sort((a, b) => a.departInMin - b.departInMin);
}

module.exports = {
  CUTOFF_MIN,
  CATEGORIES,
  CATEGORY_ORDER,
  TRAIN_SEED,
  buildTrains,
  findTrain,
  findSeat,
  neighborTrains,
  formatClock,
};
