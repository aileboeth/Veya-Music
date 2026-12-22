// 跨平台统一音乐风格/语种/年代分类地图、噪音过滤与本地语种/标签识别
// 所有平台 tagId 与细分/地区榜单 ID 均基于 5 平台（tx / wy / kg / kw / mg）免登录实测可用值

export type BucketDim = 'language' | 'genre' | 'era'

export interface TaxonomyBucket {
  id: string
  dim: BucketDim
  label: string
  /** 探索模式展示给用户的明确理由 */
  exploreLabel: string
  /** 是否允许被探索模式抽中（主流大杂烩如「流行」默认不作为探索目标） */
  explorable: boolean
  /** 用于匹配歌单标签、歌单名、搜索词的关键词（统一小写比对） */
  keywords: string[]
  wyTags: string[]
  txTags: string[]
  kgTags: string[]
  kwTags: string[]
  mgTags: string[]
  /** 细分风格/地区/独立原创榜单 ID（format: `${source}__${bangId}`） */
  boards: string[]
  /** 平台没有专属 tagId 时的歌单搜索补充词 */
  searchTerms?: string[]
}

// ---------- 歌名 / 歌手标准化与相似度工具（供 recSources & recommend 共用） ----------

export const singersOf = (singer: any): string[] =>
  String(singer ?? '')
    .split(/、|&|;|；|\/|,|，|\||\bx\b|\bfeat\.?\b|\bft\.?\b/i)
    .map(s => s.trim())
    .filter(Boolean)

export const mainSinger = (song: any): string => singersOf(song?.singer)[0] ?? ''

/** 去掉括号里的版本后缀与空白，用于跨平台匹配与去重 */
export const cleanTitle = (name: any): string =>
  String(name ?? '')
    .replace(/[（(【\[《〈][^)）\]】》〉]*[)）\]】》〉]/g, '')
    .replace(/\s*[-–—]\s*(?:live|现场|伴奏|remix|dj|翻唱|cover|纯音乐|完整版|铃声|试听).*$/i, '')
    .replace(/[\s·•・'"`~!@#$%^&*_+=:;,.?？！。，、\-–—]+/g, '')
    .toLowerCase()

export const cleanSingerName = (name: any): string =>
  String(name ?? '')
    .replace(/[（(【\[][^)）\]】]*[)）\]】]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()

export const nameKey = (song: any): string =>
  `${cleanTitle(song?.name)}|${cleanSingerName(mainSinger(song))}`

/** 判断两个歌名是否足够接近（避免跨平台匹配误把同歌手的另一首歌配对上） */
export const titleSimilarity = (a: any, b: any): number => {
  const ca = cleanTitle(a)
  const cb = cleanTitle(b)
  if (!ca || !cb) return 0
  if (ca === cb) return 1
  if (ca.length >= 2 && cb.length >= 2 && (ca.includes(cb) || cb.includes(ca))) {
    return Math.min(ca.length, cb.length) / Math.max(ca.length, cb.length)
  }
  // 2-gram Jaccard（兼顾中英文短标题）
  const grams = (s: string) => {
    const set = new Set<string>()
    if (s.length < 2) { set.add(s); return set }
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
    return set
  }
  const ga = grams(ca)
  const gb = grams(cb)
  let inter = 0
  for (const g of ga) if (gb.has(g)) inter++
  return inter / (ga.size + gb.size - inter)
}

export const singersOverlap = (singerA: any, singerB: any): boolean => {
  const a = singersOf(singerA).map(cleanSingerName).filter(Boolean)
  const b = singersOf(singerB).map(cleanSingerName).filter(Boolean)
  if (!a.length || !b.length) return false
  for (const x of a) {
    for (const y of b) {
      if (x === y) return true
      if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) return true
    }
  }
  return false
}

// ---------- 噪音标签与标题过滤 ----------

/** 探索/推荐自动屏蔽的低质/非音乐/土味标签（用户无需手动配置） */
export const NOISE_TAG_RE = /短视频|抖快|抖音|快手|网络歌曲|网络热歌|DJ|热碟|慢摇|串烧|广场舞|喊麦|儿歌|儿童|少儿|宝宝|佛乐|佛经|有声|评书|相声|彩铃|KTV|胎教|助眠白噪音|白噪音|土嗨|鬼畜|社会摇/i

export const isNoiseTag = (text: any): boolean => NOISE_TAG_RE.test(String(text ?? ''))

/** 歌单级硬噪音标签（不拦截「网络歌曲 / 网络热歌」，避免误杀网易云大量正常华语流行歌单） */
export const HARD_PLAYLIST_NOISE_TAG_RE = /短视频|抖快|抖音|快手|DJ|热碟|慢摇|串烧|广场舞|喊麦|儿歌|儿童|少儿|宝宝|佛乐|佛经|有声|评书|相声|彩铃|KTV|胎教|助眠白噪音|白噪音|土嗨|鬼畜|社会摇/i

export const isHardPlaylistNoiseTag = (text: any): boolean => HARD_PLAYLIST_NOISE_TAG_RE.test(String(text ?? ''))

/** 曲目标题噪音：Live / 伴奏 / DJ / Remix / Mashup / 翻唱 / 串烧 / 整活段子 / 铃声 / 试听 */
export const LIVE_TITLE_RE = /(?:[(（[【]\s*(?:live|现场|演唱会|音乐节|unplugged|声生不息|我是歌手|天赐的声音|跨年|巡演)[^)）\]】]*[)）\]】]|\blive\b|现场版)/i
export const INSTRUMENTAL_TITLE_RE = /(?:伴奏|纯音乐版|消音|卡拉\s*OK|instrumental|karaoke|off\s*vocal|backing\s*track|铃声|试听|片段|和声伴奏)/i
export const REMIX_COVER_TITLE_RE = /(?:[(（[【][^)）\]】]*?(?:(?:\b|\d)dj(?:\b|\d|mix)|remix|mashup|bootleg|\brework\b|\bvip\s*mix\b|\bclub\s*mix\b|\bextended\s*mix\b|\b(?:haocore|hardcore)\s*mix\b|\bhardstyle\b|翻唱|翻自|原唱|\bcover\b|加速|降调|0\.8x|0\.9x|1\.2x|\bsped\s*up\b|\bslowed\b|\breverb\b|串烧|连唱|组曲|网友改编|改编版|热播版|抖音版|烟嗓版|女生版|男生版|戏腔版)[^)）\]】]*[)）\]】]|\bdj版|\bdj\s*remix\b|\bmashup\b|\bremix\b|翻唱|\bcover\b|加速版|降调版|串烧|网友改编)/i
export const NON_MUSIC_TITLE_RE = /发明人[:：]|发明项目[:：]|小品|相声|评书|脱口秀|广播剧|有声书|朗诵|鬼畜|专访|访谈|采访|有话说|对你说晚安|官方歌单|播客|广播节目|片花|预告片|花絮|口播/i

const isMashupConcatTitle = (title: string): boolean => {
  if (!title.includes('+')) return false
  const parts = title.split(/\s*\+\s*/).map(p => p.trim())
  return parts.length >= 3 && parts.every(p => p.length >= 2)
}

export const isNoisyTitle = (
  title: any,
  opts: { allowLive?: boolean, allowInstrumental?: boolean } = {},
): boolean => {
  const s = String(title ?? '').trim()
  if (!s) return true
  if (REMIX_COVER_TITLE_RE.test(s)) return true
  if (NON_MUSIC_TITLE_RE.test(s)) return true
  if (s.includes('。') && s.length > 10) return true
  if (isMashupConcatTitle(s)) return true
  if (!opts.allowInstrumental && INSTRUMENTAL_TITLE_RE.test(s)) return true
  if (!opts.allowLive && LIVE_TITLE_RE.test(s)) return true
  return false
}

/** 噪音歌手：中文 DJ 改混音账号（避免误伤 DJ Snake 等欧美正规制作人）及工作室/群星/伴奏/翻唱账号 */
export const NOISY_SINGER_RE = /(?:(?:^|[\s、&/，,;；|])dj[\s._-]*[\u4e00-\u9fff]|[\u4e00-\u9fff]dj(?:$|[\s、&/，,;；|])|影音工作室|文化传媒|音乐工作室|伴奏|翻唱|华语群星|群星|网络歌手|官方歌单|助眠|播客|盲盒|电台(?:$|[、&/，,;；|])|[\u4e00-\u9fff]\.(?:$|[、&/，,;；|]))/i

export const isNoisySinger = (singer: any): boolean => NOISY_SINGER_RE.test(String(singer ?? ''))

/** 大合唱 / 群星晚会歌曲判定（歌手数 >= maxSingers，默认 5） */
export const isMegaChorus = (song: any, maxSingers = 5): boolean =>
  singersOf(song?.singer).length >= maxSingers

/** 时长明显不是一首歌（不到 1 分钟的片段 / 超过 12 分钟的节目、串烧）；没有时长信息时不判断 */
const isOddLength = (interval: any): boolean => {
  if (!/^\d+(?::\d{1,2}){1,2}$/.test(String(interval ?? ''))) return false
  const sec = String(interval).split(':').reduce((n, p) => n * 60 + Number(p), 0)
  return sec > 0 && (sec < 60 || sec > 720)
}

/** 组合曲目级噪音过滤（标题 + 歌手 + 时长 + 多人群星大合唱） */
export const isNoisySong = (
  song: any,
  opts: { allowLive?: boolean, allowInstrumental?: boolean, maxSingers?: number } = {},
): boolean => {
  if (!song?.name) return true
  if (isNoisyTitle(song.name, opts)) return true
  if (isNoisySinger(song.singer)) return true
  if (isOddLength(song.interval)) return true
  if (isMegaChorus(song, opts.maxSingers ?? 5)) return true
  return false
}

/** 歌单搜索做协同过滤时，避开单歌手「全集/大全/合集/演唱会」歌单，以免退化为同歌手 */
export const SINGLE_ARTIST_DUMP_RE = /(?:全集|大全|所有歌曲|合集|歌曲全收录|完整收录|精选\d+首|个人全记录|演唱会|巡回演唱会|世界巡回|巡演歌单|歌友会|专场歌单)/i
export const isSingleArtistDump = (playlistName: any): boolean => SINGLE_ARTIST_DUMP_RE.test(String(playlistName ?? ''))

// ---------- 3 维正交风格地图（Language × Genre × Era） ----------

export const TAXONOMY_BUCKETS: TaxonomyBucket[] = [
  // ===== Language（语种） =====
  {
    id: 'lang_zh',
    dim: 'language',
    label: '华语',
    exploreLabel: '探索新语种 · 华语',
    explorable: true,
    keywords: ['华语', '国语', '中文', '内地', '港台', '华语流行', 'mandopop'],
    wyTags: ['华语'],
    txTags: ['1'],
    kgTags: ['84'],
    kwTags: ['37-10000'],
    mgTags: ['1000001762'],
    boards: ['tx__5', 'tx__61', 'kg__31308', 'kw__104', 'mg__23189399'],
  },
  {
    id: 'lang_yue',
    dim: 'language',
    label: '粤语',
    exploreLabel: '探索新语种 · 粤语',
    explorable: true,
    keywords: ['粤语', '港乐', '香港', '粤语老歌', 'cantopop'],
    wyTags: ['粤语'],
    txTags: ['146'],
    kgTags: ['19'],
    kwTags: ['13-10000'],
    mgTags: ['1000001763'],
    boards: ['tx__59', 'kg__33165', 'kw__182', 'kw__8'],
  },
  {
    id: 'lang_en',
    dim: 'language',
    label: '欧美',
    exploreLabel: '探索新语种 · 欧美',
    explorable: true,
    keywords: ['欧美', '英语', '英文', 'english', 'billboard', 'uk'],
    wyTags: ['欧美'],
    txTags: ['3'],
    kgTags: ['20'],
    kwTags: ['35-10000'],
    mgTags: ['1000001766'],
    boards: ['wy__2809513713', 'wy__60198', 'wy__180106', 'tx__3', 'kg__33166', 'kw__22', 'mg__19190036'],
  },
  {
    id: 'lang_jp',
    dim: 'language',
    label: '日语',
    exploreLabel: '探索新语种 · 日语',
    explorable: true,
    keywords: ['日语', '日文', '日音', '日本', 'jpop', 'j-pop', 'jrock', 'oricon', 'citypop', 'city pop'],
    wyTags: ['日语'],
    txTags: ['5'],
    kgTags: ['21'],
    kwTags: ['1091-10000'],
    mgTags: ['1000001767'],
    boards: ['wy__5059644681', 'wy__60131', 'tx__17', 'kg__31312', 'kg__46868', 'kw__183'],
  },
  {
    id: 'lang_kr',
    dim: 'language',
    label: '韩语',
    exploreLabel: '探索新语种 · 韩语',
    explorable: true,
    keywords: ['韩语', '韩文', '韩国', 'kpop', 'k-pop', 'melon', 'genie'],
    wyTags: ['韩语'],
    txTags: ['4'],
    kgTags: ['23'],
    kwTags: ['1093-10000'],
    mgTags: ['1000001599'],
    boards: ['wy__745956260', 'tx__16', 'kg__38623', 'kw__265'],
  },
  {
    id: 'lang_minnan',
    dim: 'language',
    label: '闽南语',
    exploreLabel: '探索新语种 · 闽南语',
    explorable: true,
    keywords: ['闽南语', '台语', '台語', '闽南'],
    wyTags: [],
    txTags: ['113'],
    kgTags: ['22'],
    kwTags: [],
    mgTags: [],
    boards: ['kg__60170'],
    searchTerms: ['闽南语经典', '台语独立'],
  },
  {
    id: 'lang_minor',
    dim: 'language',
    label: '小语种',
    exploreLabel: '探索新语种 · 小语种',
    explorable: true,
    keywords: ['小语种', '法语', '香颂', '拉丁', '西班牙语', '西语', '俄语', '泰语', '越南语', '德语', '意大利语', '葡萄牙语', 'latin', 'french', 'chanson'],
    wyTags: ['拉丁', '小语种'],
    txTags: ['6', '149', '3205'],
    kgTags: ['24', '570', '1057'],
    kwTags: ['12-10000'],
    mgTags: ['1003449724'],
    boards: ['wy__27135204', 'wy__6732051320', 'wy__7095271308', 'wy__6732014811', 'kg__36107'],
    searchTerms: ['法语香颂', '拉丁音乐', '西语热歌'],
  },

  // ===== Genre（曲风） =====
  {
    id: 'genre_pop',
    dim: 'genre',
    label: '流行',
    exploreLabel: '探索新风格 · 流行',
    explorable: false, // 主流流行不作为探索目标
    keywords: ['流行', 'pop', '华语流行', '欧美流行'],
    wyTags: ['流行'],
    txTags: ['3152'],
    kgTags: ['9'],
    kwTags: ['393-10000'],
    mgTags: ['1000001672'],
    boards: [],
  },
  {
    id: 'genre_rock',
    dim: 'genre',
    label: '摇滚',
    exploreLabel: '探索新风格 · 摇滚',
    explorable: true,
    keywords: ['摇滚', '英伦', '朋克', 'rock', 'britpop', 'punk', '乐队'],
    wyTags: ['摇滚', '英伦', '朋克'],
    txTags: ['41'],
    kgTags: ['27'],
    kwTags: ['389-10000'],
    mgTags: ['1000001674'],
    boards: ['wy__5059633707', 'kg__59896'],
  },
  {
    id: 'genre_indie',
    dim: 'genre',
    label: '独立原创',
    exploreLabel: '探索小众原创 · 独立原创',
    explorable: true,
    keywords: ['另类/独立', '另类', '独立', '原创', '小众', 'indie', 'alternative', '音乐人', '独立乐队'],
    wyTags: ['另类/独立'],
    txTags: [],
    kgTags: [],
    kwTags: [],
    mgTags: [],
    boards: ['wy__2884035', 'tx__52', 'tx__131', 'kg__30972', 'mg__27553408', 'wy__7775163417'],
    searchTerms: ['独立音乐', '独立乐队', '小众原创'],
  },
  {
    id: 'genre_folk',
    dim: 'genre',
    label: '民谣',
    exploreLabel: '探索新风格 · 民谣',
    explorable: true,
    keywords: ['民谣', '城市民谣', '校园民谣', 'folk', 'acoustic'],
    wyTags: ['民谣'],
    txTags: ['48'],
    kgTags: ['83'],
    kwTags: ['392-10000'],
    mgTags: ['1000001775'],
    boards: ['wy__5059661515', 'kg__51341'],
  },
  {
    id: 'genre_electronic',
    dim: 'genre',
    label: '电子',
    exploreLabel: '探索新风格 · 电子',
    explorable: true,
    keywords: ['电子', '电音', '舞曲', 'edm', 'electronic', 'synthwave', 'house', 'techno', 'trance', 'future bass', 'chillout', 'lo-fi', 'lofi'],
    wyTags: ['电子', '舞曲'],
    txTags: ['45'],
    kgTags: ['33'],
    kwTags: ['391-10000'],
    mgTags: ['1000001682'],
    boards: ['wy__1978921795', 'wy__3812895', 'wy__10520166', 'tx__57', 'kg__33160', 'kw__242'],
  },
  {
    id: 'genre_rap',
    dim: 'genre',
    label: '说唱',
    exploreLabel: '探索新风格 · 说唱',
    explorable: true,
    keywords: ['说唱', '嘻哈', 'hip-hop', 'hiphop', 'rap', 'trap', 'boombap'],
    wyTags: ['说唱'],
    txTags: ['42'],
    kgTags: ['31'],
    kwTags: ['387-10000'],
    mgTags: ['1000001809'],
    boards: ['wy__991319590', 'tx__58', 'kg__44412'],
  },
  {
    id: 'genre_rnb',
    dim: 'genre',
    label: 'R&B',
    exploreLabel: '探索新风格 · R&B / Soul',
    explorable: true,
    keywords: ['r&b/soul', 'r&b', 'rnb', 'soul', '灵魂乐', '节奏布鲁斯', 'neo-soul'],
    wyTags: ['R&B/Soul'],
    txTags: ['43'],
    kgTags: ['30'],
    kwTags: ['394-10000'],
    mgTags: ['1000001808'],
    boards: ['kg__59895'],
  },
  {
    id: 'genre_jazz',
    dim: 'genre',
    label: '爵士',
    exploreLabel: '探索新风格 · 爵士',
    explorable: true,
    keywords: ['爵士', 'bossa nova', 'jazz', 'swing', '波萨诺瓦', '爵士说唱'],
    wyTags: ['爵士', 'Bossa Nova'],
    txTags: ['46'],
    kgTags: ['32'],
    kwTags: ['397-10000'],
    mgTags: ['1000001681'],
    boards: ['kg__59897'],
  },
  {
    id: 'genre_classical',
    dim: 'genre',
    label: '古典',
    exploreLabel: '探索新风格 · 古典',
    explorable: true,
    keywords: ['古典', '交响', '室内乐', 'classical', '巴洛克', '钢琴协奏曲'],
    wyTags: ['古典'],
    txTags: ['47'],
    kgTags: ['28'],
    kwTags: ['390-10000'],
    mgTags: ['1000001783'],
    boards: ['wy__71384707', 'kg__59899'],
  },
  {
    id: 'genre_instrumental',
    dim: 'genre',
    label: '轻音乐',
    exploreLabel: '探索新风格 · 轻音乐',
    explorable: true,
    keywords: ['轻音乐', '纯音乐', '器乐', '钢琴', '吉他', '指弹', 'instrumental', 'ambient', '氛围音乐'],
    wyTags: ['轻音乐', '器乐', '钢琴', '吉他'],
    txTags: ['49', '3204'],
    kgTags: ['34', '682'],
    kwTags: ['173-10000', '577-10000'],
    mgTags: ['1000001807'],
    boards: ['kg__59900', 'kw__283'],
  },
  {
    id: 'genre_gufeng',
    dim: 'genre',
    label: '古风',
    exploreLabel: '探索新风格 · 古风国风',
    explorable: true,
    keywords: ['古风', '国风', '中国风', '民族', '民乐', '戏腔'],
    wyTags: ['古风', '民族'],
    txTags: ['61', '68', '3176'],
    kgTags: ['574', '11', '1108'],
    kwTags: ['127-10000'],
    mgTags: ['1000001675'],
    boards: ['wy__5059642708', 'tx__65', 'kg__33161', 'kw__278', 'mg__83176390'],
  },
  {
    id: 'genre_acg',
    dim: 'genre',
    label: 'ACG',
    exploreLabel: '探索新风格 · ACG / 动漫游戏',
    explorable: true,
    keywords: ['acg', '动漫', '动画', '二次元', '游戏', 'vocaloid', '番剧', 'anime', 'anisong'],
    wyTags: ['ACG', '游戏'],
    txTags: ['3202', '73'],
    kgTags: ['77', '74'],
    kwTags: ['181-10000', '1877-10000'],
    mgTags: ['1000587698'],
    boards: ['wy__71385702', 'wy__3001835560', 'wy__3001795926', 'wy__3001890046', 'tx__72', 'tx__73', 'kg__33162', 'kw__290'],
  },
  {
    id: 'genre_postrock',
    dim: 'genre',
    label: '后摇',
    exploreLabel: '探索新风格 · 后摇',
    explorable: true,
    keywords: ['后摇', 'post-rock', 'postrock', '数摇', 'shoegaze', '盯鞋', '自赏'],
    wyTags: ['后摇'],
    txTags: ['3217'],
    kgTags: ['1079'],
    kwTags: [],
    mgTags: [],
    boards: [],
    searchTerms: ['后摇', 'Post-Rock', '盯鞋自赏'],
  },
  {
    id: 'genre_metal',
    dim: 'genre',
    label: '金属',
    exploreLabel: '探索新风格 · 金属',
    explorable: true,
    keywords: ['金属', '重金属', 'metal', '交响金属', '核', '硬摇滚'],
    wyTags: ['金属'],
    txTags: ['3065'],
    kgTags: ['29'],
    kwTags: [],
    mgTags: [],
    boards: [],
    searchTerms: ['金属摇滚', '旋律金属', '重金属'],
  },
  {
    id: 'genre_blues',
    dim: 'genre',
    label: '蓝调',
    exploreLabel: '探索新风格 · 蓝调',
    explorable: true,
    keywords: ['蓝调', '布鲁斯', 'blues'],
    wyTags: ['蓝调'],
    txTags: ['51'],
    kgTags: ['94'],
    kwTags: [],
    mgTags: ['1000001851'],
    boards: [],
    searchTerms: ['蓝调布鲁斯', '经典蓝调'],
  },
  {
    id: 'genre_country',
    dim: 'genre',
    label: '乡村',
    exploreLabel: '探索新风格 · 乡村',
    explorable: true,
    keywords: ['乡村', 'country', '欧美乡村'],
    wyTags: ['乡村'],
    txTags: ['44'],
    kgTags: ['15'],
    kwTags: ['399-10000'],
    mgTags: ['1000001683'],
    boards: ['kg__59898', 'wy__3112516681'],
  },
  {
    id: 'genre_world',
    dim: 'genre',
    label: '世界音乐',
    exploreLabel: '探索新风格 · 世界音乐',
    explorable: true,
    keywords: ['世界音乐', '雷鬼', 'new age', '新世纪', '凯尔特', 'reggae', 'world music', '弗拉门戈', '异域'],
    wyTags: ['雷鬼', '世界音乐', 'New Age'],
    txTags: ['53', '3066'],
    kgTags: ['92', '650'],
    kwTags: [],
    mgTags: [],
    boards: [],
    searchTerms: ['世界音乐', 'New Age 新世纪', '凯尔特音乐'],
  },
  {
    id: 'genre_ost',
    dim: 'genre',
    label: '影视原声',
    exploreLabel: '探索新风格 · 影视原声',
    explorable: true,
    keywords: ['影视原声', '原声', '配乐', '电影原声', 'ost', 'soundtrack', '日剧', '韩剧', '影视'],
    wyTags: ['影视原声'],
    txTags: ['3201', '95'],
    kgTags: ['79', '680'],
    kwTags: ['180-10000'],
    mgTags: ['1001076080'],
    boards: ['tx__29', 'kg__33163', 'kw__64'],
  },

  // ===== Era（年代，按发行年份；「90后 / 00后 / 怀旧」这类听众标签不算） =====
  {
    id: 'era_70s',
    dim: 'era',
    label: '70年代',
    exploreLabel: '探索年代 · 70年代经典',
    explorable: true,
    keywords: ['70年代', '70s', '七十年代'],
    wyTags: [],
    txTags: ['140'],
    kgTags: ['13'],
    kwTags: ['637-10000'],
    mgTags: [],
    boards: ['kw__26'],
    searchTerms: ['70年代经典', '70后怀旧老歌'],
  },
  {
    id: 'era_80s',
    dim: 'era',
    label: '80年代',
    exploreLabel: '探索年代 · 80年代',
    explorable: true,
    keywords: ['80年代', '80s', '八十年代', 'disco'],
    wyTags: [],
    txTags: ['141'],
    kgTags: ['14'],
    kwTags: ['638-10000'],
    mgTags: ['1000587717'],
    boards: ['kg__49225'],
  },
  {
    id: 'era_90s',
    dim: 'era',
    label: '90年代',
    exploreLabel: '探索年代 · 90年代',
    explorable: true,
    keywords: ['90年代', '90s', '九十年代'],
    wyTags: [],
    txTags: ['142'],
    kgTags: ['76'],
    kwTags: ['639-10000'],
    mgTags: ['1000587718'],
    boards: ['kg__49223'],
  },
  {
    id: 'era_00s',
    dim: 'era',
    label: '00年代',
    exploreLabel: '探索年代 · 00年代',
    explorable: true,
    keywords: ['00年代', '千禧年', '2000s'],
    wyTags: [],
    txTags: ['144'],
    kgTags: ['571'],
    kwTags: ['640-10000'],
    mgTags: ['1000587726'],
    boards: ['kg__49224'],
  },
  // 2010 年以后只用来如实记录口味画像（以前没有这两档，新歌全被漏掉，画像误以为只爱听 00 年代）
  {
    id: 'era_10s',
    dim: 'era',
    label: '10年代',
    exploreLabel: '探索年代 · 10年代',
    explorable: false,
    keywords: ['10年代', '2010s'],
    wyTags: [],
    txTags: [],
    kgTags: [],
    kwTags: [],
    mgTags: [],
    boards: [],
  },
  {
    id: 'era_20s',
    dim: 'era',
    label: '20年代',
    exploreLabel: '探索年代 · 20年代',
    explorable: false,
    keywords: ['20年代', '2020s'],
    wyTags: [],
    txTags: [],
    kgTags: [],
    kwTags: [],
    mgTags: [],
    boards: [],
  },
]

export const BUCKET_MAP = new Map<string, TaxonomyBucket>(TAXONOMY_BUCKETS.map(b => [b.id, b]))
export const LANGUAGE_BUCKETS = TAXONOMY_BUCKETS.filter(b => b.dim === 'language')
export const GENRE_BUCKETS = TAXONOMY_BUCKETS.filter(b => b.dim === 'genre')
export const ERA_BUCKETS = TAXONOMY_BUCKETS.filter(b => b.dim === 'era')
export const EXPLORABLE_BUCKETS = TAXONOMY_BUCKETS.filter(b => b.explorable)

// 精确标签 → bucketId 索引（O(1)）
const EXACT_TAG_INDEX = new Map<string, string[]>()
for (const b of TAXONOMY_BUCKETS) {
  const keys = new Set([b.label, ...b.wyTags, ...b.keywords].map(s => s.trim().toLowerCase()).filter(Boolean))
  for (const k of keys) {
    const arr = EXACT_TAG_INDEX.get(k) ?? []
    if (!arr.includes(b.id)) arr.push(b.id)
    EXACT_TAG_INDEX.set(k, arr)
  }
}

/** 将平台原始标签（如网易云 playlist.tags[]）归一化到标准桶 ID；命中噪音标签返回空 */
export const matchBucketsFromTag = (tag: any): string[] => {
  const raw = String(tag ?? '').trim()
  if (!raw || isNoiseTag(raw)) return []
  const low = raw.toLowerCase()
  const exact = EXACT_TAG_INDEX.get(low)
  if (exact) return exact
  const out: string[] = []
  for (const b of TAXONOMY_BUCKETS) {
    if (b.keywords.some(k => k.length >= 2 && (low.includes(k) || k.includes(low)))) {
      out.push(b.id)
    }
  }
  return out
}

/** 从歌单名 / 搜索历史中提取风格、语种、年代桶（忽略噪音与过短误判） */
export const matchBucketsFromText = (text: any): string[] => {
  const raw = String(text ?? '').trim()
  if (!raw || isNoiseTag(raw)) return []
  const low = raw.toLowerCase()
  const out = new Set<string>()
  for (const b of TAXONOMY_BUCKETS) {
    for (const kw of b.keywords) {
      if (kw.length < 2) continue
      // 纯英文短词要求单词边界，防止 "pop" 误伤 "popular"、"uk" 误伤普通英文单词
      if (/^[a-z0-9&-]+$/i.test(kw)) {
        if (kw.length <= 2) continue
        const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, 'i').test(low)) {
          out.add(b.id)
          break
        }
      } else if (low.includes(kw)) {
        out.add(b.id)
        break
      }
    }
  }
  return [...out]
}

// ---------- 本地零延迟语种检测 ----------

const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff]/
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/
const CJK_RE = /[\u4e00-\u9fff]/
const LATIN_RE = /[a-zA-Z]/
const MINOR_SCRIPT_RE = /[\u0400-\u04ff\u0e00-\u0e7f\u0600-\u06ff\u0900-\u097f]/
const EUROPEAN_DIACRITIC_RE = /[àâçéèêëîïôùûüÿñáíóúãõäöüßœæ¡¿]/i
const CANTO_CHAR_RE = /[冇佢喺嘅嘢睇咗啲咁唔畀咪邊點細乜靚瞓搵啩]/
const CANTO_CUE_RE = /粤语|粵語|港乐|港樂|cantonese/i
const MINNAN_CUE_RE = /闽南语|閩南語|台语|臺語|台語/i

// 典型以粤语作品为主的代表歌手（减少与华语混淆，同时保留陈奕迅/张学友等双语歌手仅在带粤语线索或标签时细分）
const CANTO_ARTISTS = new Set([
  'beyond', '黄家驹', '陈慧娴', '林子祥', '卢冠廷', '容祖儿', '谢安琪', '杨千嬅',
  '古巨基', '郑中基', '许冠杰', '草蜢', '达明一派', '林家谦', 'mc张天赋', '张天赋',
  '陈蕾', 'dear jane', 'rubberband', '张敬轩', '卫兰', '侧田', '李克勤', '梅艳芳',
  '陈百强', '关淑怡', '彭羚', '郑秀文', '梁汉文', '苏永康', '许志安', '周柏豪',
  '连诗雅', 'aga', '泳儿', '谭咏麟', '张国荣', '陈慧琳', '梁咏琪', '薛凯琪', '洪卓立',
  '林峯', '吴雨霏', '谢霆锋', 'twins', '卢巧音', '王菀之', '麦浚龙', '关智斌',
])
const MINNAN_ARTISTS = new Set(['茄子蛋', '江蕙', '翁立友', '萧煌奇', '施文彬', '蔡小虎', '詹雅雯', '伍佰&china blue'])
const JP_ARTISTS = new Set([
  '米津玄师', '米津玄師', '久石让', '久石譲', '坂本龙一', '坂本龍一', '椎名林檎', '泽野弘之', '澤野弘之',
  '藤井风', '藤井風', '菅田将晖', '菅田将暉', '星野源', '玉置浩二', '山下达郎', '山下達郎', '中森明菜',
  '中岛美嘉', '中島美嘉', '中岛美雪', '仓木麻衣', '倉木麻衣', '手嶌葵', '羊文学', '东京事变', '東京事変',
  '秦基博', '平井坚', '平井堅', '福山雅治', '小田和正', '尾崎丰', '尾崎豊', '大冢爱', '大塚愛', '清水翔太',
  '松田圣子', '松田聖子', '山口百惠', '山口百恵', '桑田佳祐', '高桥优', '高橋優', '优里', '優里', '绿黄色社会',
  '緑黄色社会', '滨崎步', '宇多田光', '安室奈美惠', '安室奈美恵', 'yoasobi', 'radwimps', 'aimer', 'lisa',
  'king gnu', 'vaundy', 'ado', 'milet', 'one ok rock', 'official髭男dism', 'mrs. green apple', 'yorushika',
  'kenshi yonezu', 'fujii kaze', 'hikaru utada', 'ryuichi sakamoto', 'joe hisaishi', 'daoko', 'eve', 'reol',
])

export const detectSongLanguage = (song: any): string | null => {
  if (!song) return null
  const name = String(song.name ?? '')
  const singer = String(song.singer ?? '')
  const album = String(song.albumName ?? '')
  const combined = `${name} ${singer} ${album}`

  if (KANA_RE.test(combined)) return 'lang_jp'
  if (HANGUL_RE.test(combined)) return 'lang_kr'
  if (MINOR_SCRIPT_RE.test(combined)) return 'lang_minor'
  if (CANTO_CUE_RE.test(combined)) return 'lang_yue'
  if (MINNAN_CUE_RE.test(combined)) return 'lang_minnan'

  const singers = singersOf(singer).map(s => s.toLowerCase())
  if (singers.some(s => JP_ARTISTS.has(s))) return 'lang_jp'
  if (singers.some(s => MINNAN_ARTISTS.has(s))) return 'lang_minnan'

  if (CJK_RE.test(name) || CJK_RE.test(singer)) {
    if (CANTO_CHAR_RE.test(name) || singers.some(s => CANTO_ARTISTS.has(s))) return 'lang_yue'
    return 'lang_zh'
  }
  if (EUROPEAN_DIACRITIC_RE.test(name)) return 'lang_minor'
  if (LATIN_RE.test(name) || LATIN_RE.test(singer)) return 'lang_en'
  return null
}

// ---------- 白嫖 QQ GetSimilarSongs 附带元数据的映射 ----------

const TX_LANG_MAP: Record<number, string> = {
  0: 'lang_zh',
  1: 'lang_yue',
  2: 'lang_minor',
  3: 'lang_jp',
  4: 'lang_kr',
  5: 'lang_en',
  6: 'lang_minor',
  9: 'lang_minor',
}

const TX_GENRE_MAP: Record<number, string> = {
  1: 'genre_pop',
  2: 'genre_rock',
  3: 'genre_folk',
  4: 'genre_acg',
  5: 'genre_rnb',
  6: 'genre_rap',
  7: 'genre_electronic',
  8: 'genre_jazz',
  9: 'genre_classical',
  10: 'genre_country',
  11: 'genre_blues',
  14: 'genre_instrumental',
  15: 'genre_ost',
  20: 'genre_indie',
  30: 'genre_gufeng',
  33: 'genre_metal',
  36: 'genre_rock',
  37: 'genre_acg',
  50: 'genre_indie',
}

export const mapTxMetaToBuckets = (meta: { language?: number, genre?: number, time_public?: string } | null | undefined): string[] => {
  if (!meta) return []
  const out: string[] = []
  if (typeof meta.language === 'number' && TX_LANG_MAP[meta.language]) out.push(TX_LANG_MAP[meta.language])
  if (typeof meta.genre === 'number' && TX_GENRE_MAP[meta.genre]) out.push(TX_GENRE_MAP[meta.genre])
  if (typeof meta.time_public === 'string') {
    const y = parseInt(meta.time_public.slice(0, 4), 10)
    if (y >= 1970 && y <= 1979) out.push('era_70s')
    else if (y >= 1980 && y <= 1989) out.push('era_80s')
    else if (y >= 1990 && y <= 1999) out.push('era_90s')
    else if (y >= 2000 && y <= 2009) out.push('era_00s')
    else if (y >= 2010 && y <= 2019) out.push('era_10s')
    else if (y >= 2020 && y <= 2029) out.push('era_20s')
  }
  return out
}
