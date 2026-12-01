// 從 LeekDuck 活動頁整理「登場寶可夢、可能異色、道具」等事實清單（只取名稱與圖片網址，不複製文章內容）。
// 只用字串比對，不需要額外套件；頁面結構變了就回傳空結果，不影響建置。

// 區段 id → 中文標題
const SECTION_ZH = {
  spawns: '野外出現', 'wild-encounters': '野外出現', 'featured-pokemon': '主打寶可夢',
  raids: '團體戰頭目', 'raid-battles': '團體戰頭目', eggs: '蛋', 'egg-pool': '蛋',
  'field-research-tasks': '田野調查獎勵', 'timed-research': '限時調查獎勵', 'special-research': '特別調查獎勵',
  'collection-challenges': '收集挑戰', research: '調查獎勵', rewards: '獎勵', 'research-rewards': '調查獎勵',
  encounters: '遭遇', 'go-pass': 'GO Pass 獎勵', 'go-pass-rewards': 'GO Pass 獎勵', 'max-battles': '極巨對戰',
  'shadow-raids': '暗影團體戰', 'mega-raids': '超級團體戰', 'team-go-rocket': 'GO 火箭隊', incense: '薰香',
  lures: '誘餌模組', 'photobombs': '拍照驚喜', 'debut': '首次登場', 'debuts': '首次登場',
};

const decode = (s = '') => s
  .replace(/<[^>]*>/g, '')
  .replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&eacute;/g, 'é').replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/\s+/g, ' ').trim();

/**
 * @param {string} html 活動頁 HTML
 * @returns {{ sections: {id: string, title: string, pokemon: {name: string, image: string|null, shiny: boolean}[]}[], items: string[], bonuses: string[] }}
 */
export function parseEventPage(html) {
  const out = { sections: [], items: [], bonuses: [], rewards: [], ranks: [], raw: '' };
  if (!html || typeof html !== 'string') return out;
  Object.defineProperty(out, 'raw', { value: html, enumerable: false });
  const start = html.indexOf('page-content');
  const body = start >= 0 ? html.slice(start) : html;

  // 依序找出「區段標題」與「寶可夢項目」
  const marker = /<h2[^>]*class="[^"]*event-section-header[^"]*"[^>]*>|class="pkmn-list-item[^"]*"/g;
  let m;
  let cur = null;
  const marks = [];
  while ((m = marker.exec(body))) marks.push({ i: m.index, tag: m[0] });
  marks.forEach((mk, k) => {
    const end = k + 1 < marks.length ? marks[k + 1].i : Math.min(body.length, mk.i + 3000);
    const chunk = body.slice(mk.i, end);
    if (mk.tag.startsWith('<h2')) {
      const id = (mk.tag.match(/id="([^"]+)"/) || [])[1] || '';
      const title = decode((chunk.match(/^<h2[^>]*>([\s\S]*?)<\/h2>/) || [])[1] || '');
      cur = { id, title, pokemon: [] };
      out.sections.push(cur);
      return;
    }
    const name = decode((chunk.match(/class="pkmn-name"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
    if (!name) return;
    const image = (chunk.match(/<img[^>]+src="([^"]+)"/) || [])[1] || null;
    const shiny = /shiny-icon/.test(chunk.slice(0, 1500));
    if (!cur) { cur = { id: '', title: '', pokemon: [] }; out.sections.push(cur); }
    if (!cur.pokemon.some((p) => p.name === name)) cur.pokemon.push({ name, image, shiny });
  });
  out.sections = out.sections.filter((s) => s.pokemon.length);

  // 加成
  for (const b of body.matchAll(/class="bonus-text"[^>]*>([\s\S]*?)<\/div>/g)) {
    const t = decode(b[1]);
    if (t && !out.bonuses.includes(t)) out.bonuses.push(t);
  }
  // 道具（獎勵標籤、道具名稱）
  for (const r of body.matchAll(/class="(?:reward-label|item-name|reward-text-label)"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/g)) {
    const t = decode(r[1]);
    if (t && t.length <= 60 && !out.items.includes(t)) out.items.push(t);
  }
  // GO Pass 等級獎勵：reward-item 裡有 reward-image 與 reward-name
  for (const r of body.matchAll(/class="reward-item[^"]*"[\s\S]*?class="reward-name"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/g)) {
    const name = decode(r[1]);
    const image = (r[0].match(/<img[^>]+src="([^"]+)"/) || [])[1] || null;
    if (name) out.rewards.push({ name, image });
  }
  // GO Pass 等級：每個 rank-item 有 rank-number 與該等級的獎勵（一般版／豪華版）
  const rankStarts = [...body.matchAll(/class="rank-item[^"]*"/g)].map((x) => x.index);
  rankStarts.forEach((st, k) => {
    const chunk = body.slice(st, k + 1 < rankStarts.length ? rankStarts[k + 1] : st + 6000);
    const num = Number((decode((chunk.match(/class="rank-number"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/) || [])[1] || '').match(/\d+/) || [])[0]);
    if (!num) return;
    const rewards = [];
    for (const r of chunk.matchAll(/class="reward-item[^"]*"[\s\S]*?class="reward-name"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/g)) {
      const name = decode(r[1]);
      const image = (r[0].match(/<img[^>]+src="([^"]+)"/) || [])[1] || null;
      if (name && !rewards.some((x) => x.name === name)) rewards.push({ name, image });
    }
    out.ranks.push({ rank: num, rewards });
  });
  return out;
}

export const sectionZh = (id, title) => SECTION_ZH[id] || SECTION_ZH[String(title || '').toLowerCase().replace(/\s+/g, '-')] || null;

// 常見道具（官方繁中名稱）；認不出來保留英文
const ITEMS = {
  'rare candy': '神奇糖果', 'rare candy xl': '神奇糖果XL', 'star piece': '星星碎片', 'lucky egg': '幸運蛋',
  incense: '薰香', 'lure module': '誘餌模組', 'glacial lure module': '冰河誘餌模組', 'mossy lure module': '苔蘚誘餌模組',
  'magnetic lure module': '磁力誘餌模組', 'rainy lure module': '雨天誘餌模組', 'golden lure module': '金色誘餌模組',
  'raid pass': '團體戰入場券', 'premium battle pass': '付費團體戰入場券', 'remote raid pass': '遠距團體戰入場券',
  'poké ball': '精靈球', 'great ball': '超級球', 'ultra ball': '高級球', 'premier ball': '紀念球',
  'razz berry': '蔓莓果', 'golden razz berry': '金色蔓莓果', 'pinap berry': '鳳梨果', 'silver pinap berry': '銀色鳳梨果', 'nanab berry': '蕉香果',
  stardust: '星星沙子', 'max particles': '極巨粒子', 'mega energy': '超級能量', 'egg incubator': '孵化器', 'super incubator': '超級孵化器',
  'fast tm': '招式學習器（一般招式）', 'charged tm': '招式學習器（特殊招式）', 'elite fast tm': '精英招式學習器（一般招式）', 'elite charged tm': '精英招式學習器（特殊招式）',
  'sinnoh stone': '神奧之石', 'unova stone': '合眾之石', 'max revive': '活力塊', revive: '活力碎片', 'max potion': '全滿藥', 'hyper potion': '厲害傷藥',
  'super potion': '好傷藥', potion: '傷藥', 'xp': '經驗值', 'candy': '糖果', 'candy xl': '糖果XL', poffin: '寶芬', 'star piece box': '星星碎片箱',
};

/** 翻譯道具名稱；「Rare Candy ×3」「3× Star Piece」也能處理 */
export function translateItem(text) {
  const t = String(text || '').trim();
  let m = t.match(/^(.+?)\s*[×x]\s*(\d+)$/i);
  let name = t;
  let qty = '';
  if (m) { name = m[1]; qty = m[2]; } else if ((m = t.match(/^(\d+)\s*[×x]\s*(.+)$/i))) { name = m[2]; qty = m[1]; }
  const zh = ITEMS[name.toLowerCase().replace(/s$/, '')] || ITEMS[name.toLowerCase()];
  return zh ? `${zh}${qty ? ` ×${qty}` : ''}` : null;
}
