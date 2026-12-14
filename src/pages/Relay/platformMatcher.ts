export interface RelayPlatformMeta {
  name: string
  region: 'domestic' | 'overseas'
  patterns: readonly string[]
  example?: string
}

export const RELAY_PLATFORMS: readonly RelayPlatformMeta[] = [
  {
    name: '抖音直播',
    region: 'domestic',
    patterns: ['douyin.com/'],
    example: 'https://live.douyin.com/123456',
  },
  {
    name: '快手直播',
    region: 'domestic',
    patterns: ['live.kuaishou.com/'],
    example: 'https://live.kuaishou.com/u/xxx',
  },
  {
    name: '虎牙直播',
    region: 'domestic',
    patterns: ['www.huya.com/'],
    example: 'https://www.huya.com/123456',
  },
  {
    name: '斗鱼直播',
    region: 'domestic',
    patterns: ['www.douyu.com/'],
    example: 'https://www.douyu.com/123456',
  },
  { name: 'YY直播', region: 'domestic', patterns: ['www.yy.com/'] },
  {
    name: 'B站直播',
    region: 'domestic',
    patterns: ['live.bilibili.com/'],
    example: 'https://live.bilibili.com/123456',
  },
  {
    name: '小红书直播',
    region: 'domestic',
    patterns: ['xhslink.com/', 'xiaohongshu.com/'],
    example: 'https://www.xiaohongshu.com/...',
  },
  { name: 'Bigo直播', region: 'domestic', patterns: ['www.bigo.tv/', 'slink.bigovideo.tv/'] },
  { name: 'Blued直播', region: 'domestic', patterns: ['app.blued.cn/'] },
  { name: '网易CC直播', region: 'domestic', patterns: ['cc.163.com/'] },
  { name: '千度热播', region: 'domestic', patterns: ['qiandurebo.com/'] },
  { name: '猫耳FM直播', region: 'domestic', patterns: ['fm.missevan.com/'] },
  { name: 'Look直播', region: 'domestic', patterns: ['look.163.com/'] },
  { name: 'TwitCasting', region: 'domestic', patterns: ['twitcasting.tv/'] },
  { name: '百度直播', region: 'domestic', patterns: ['live.baidu.com/'] },
  { name: '微博直播', region: 'domestic', patterns: ['weibo.com/'] },
  { name: '酷狗直播', region: 'domestic', patterns: ['kugou.com/'] },
  { name: 'LiveMe', region: 'overseas', patterns: ['www.liveme.com/'] },
  { name: '花椒直播', region: 'domestic', patterns: ['www.huajiao.com/'] },
  { name: '流星直播', region: 'domestic', patterns: ['7u66.com/'] },
  { name: 'Acfun', region: 'domestic', patterns: ['live.acfun.cn/', 'm.acfun.cn/'] },
  { name: '畅聊直播', region: 'domestic', patterns: ['live.tlclw.com/', 'www.tlclw.com/'] },
  { name: '音播直播', region: 'domestic', patterns: ['ybw1666.com/'] },
  { name: '映客直播', region: 'domestic', patterns: ['www.inke.cn/'] },
  { name: '知乎直播', region: 'domestic', patterns: ['www.zhihu.com/'] },
  { name: '嗨秀直播', region: 'domestic', patterns: ['www.haixiutv.com/'] },
  { name: 'VV星球', region: 'domestic', patterns: ['vvxqiu.com/'] },
  { name: '17Live', region: 'domestic', patterns: ['17.live/'] },
  { name: '浪Live', region: 'domestic', patterns: ['www.lang.live/'] },
  { name: '漂漂直播', region: 'domestic', patterns: ['m.pp.weimipopo.com/'] },
  { name: '六间房直播', region: 'domestic', patterns: ['.6.cn/'] },
  { name: '乐嗨直播', region: 'domestic', patterns: ['lehaitv.com/'] },
  { name: '花猫直播', region: 'domestic', patterns: ['h.catshow168.com/'] },
  {
    name: '淘宝直播',
    region: 'domestic',
    patterns: ['tb.cn'],
    example: 'https://m.tb.cn/...',
  },
  { name: '京东直播', region: 'domestic', patterns: ['3.cn', 'm.jd.com'] },
  { name: '咪咕直播', region: 'domestic', patterns: ['www.miguvideo.com', 'm.miguvideo.com'] },
  { name: '连接直播', region: 'domestic', patterns: ['show.lailianjie.com'] },
  { name: '来秀直播', region: 'domestic', patterns: ['www.imkktv.com'] },
  {
    name: 'TikTok直播',
    region: 'overseas',
    patterns: ['www.tiktok.com/'],
    example: 'https://www.tiktok.com/@user/live',
  },
  { name: 'SOOP', region: 'overseas', patterns: ['sooplive.co.kr/', 'sooplive.com/'] },
  { name: 'PandaTV', region: 'overseas', patterns: ['www.pandalive.co.kr/'] },
  { name: 'WinkTV', region: 'overseas', patterns: ['www.winktv.co.kr/'] },
  { name: 'FlexTV', region: 'overseas', patterns: ['www.flextv.co.kr/', 'www.ttinglive.com/'] },
  { name: 'PopkonTV', region: 'overseas', patterns: ['www.popkontv.com/'] },
  {
    name: 'TwitchTV',
    region: 'overseas',
    patterns: ['www.twitch.tv/'],
    example: 'https://www.twitch.tv/channel',
  },
  { name: 'ShowRoom', region: 'overseas', patterns: ['showroom-live.com/'] },
  { name: 'CHZZK', region: 'overseas', patterns: ['chzzk.naver.com/'] },
  { name: 'Shopee直播', region: 'overseas', patterns: ['live.shopee', 'shp.ee/'] },
  {
    name: 'Youtube',
    region: 'overseas',
    patterns: ['www.youtube.com/', 'youtu.be/'],
    example: 'https://www.youtube.com/watch?v=...',
  },
  { name: 'Faceit', region: 'overseas', patterns: ['faceit.com/'] },
  { name: 'Picarto', region: 'overseas', patterns: ['www.picarto.tv'] },
]

export interface DetectedPlatform {
  kind: 'empty' | 'direct_flv' | 'direct_hls' | 'platform' | 'unsupported'
  label: string
}

export function detectRelayPlatform(rawUrl: string): DetectedPlatform {
  const trimmed = rawUrl.trim()
  if (!trimmed) return { kind: 'empty', label: '' }
  const lower = trimmed.toLowerCase()
  if (lower.includes('.flv')) return { kind: 'direct_flv', label: 'FLV 直链' }
  if (lower.includes('.m3u8')) return { kind: 'direct_hls', label: 'HLS 直链' }
  for (const platform of RELAY_PLATFORMS) {
    if (platform.patterns.some(pattern => lower.includes(pattern))) {
      return { kind: 'platform', label: platform.name }
    }
  }
  return { kind: 'unsupported', label: '暂不支持该链接格式' }
}
