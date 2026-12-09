// 颜色定义。content/main.js 里有一份相同的列表（内容脚本不能 import ES module），改动时两处同步。
export const COLORS = [
  { id: 'yellow', name: '黄', solid: '#F5C400', bg: 'rgba(255, 212, 0, 0.42)' },
  { id: 'green', name: '绿', solid: '#34C759', bg: 'rgba(76, 217, 100, 0.34)' },
  { id: 'blue', name: '蓝', solid: '#3B8BEB', bg: 'rgba(64, 156, 255, 0.30)' },
  { id: 'pink', name: '粉', solid: '#F0508A', bg: 'rgba(255, 92, 150, 0.30)' },
];

export const COLOR_IDS = COLORS.map((c) => c.id);
export const DEFAULT_COLOR = 'yellow';

export const SCHEMA = 'mark-sync/page@1';

export const DEFAULT_SETTINGS = {
  webdav: { url: '', username: '', password: '', dir: 'mark-sync' },
  autoSync: true,
  intervalMin: 10,
};

export function colorOf(id) {
  return COLORS.find((c) => c.id === id) || COLORS[0];
}
