#!/usr/bin/env node
// 抓取 ScrapedDuck 活動資料 → 正規化 + 中文名 → 輸出 site/data/events.json 與 site/cal/*.ics
//
// 用法：
//   node scripts/build.mjs                 # 線上抓資料
//   node scripts/build.mjs --input x.json  # 用本機檔案（測試用）
//   node scripts/build.mjs --offline       # 不連 PokeAPI，只用快取的中文名
import { readFile, writeFile, mkdir, rm, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTime, typeInfo, icsCalendar, sanitizeId } from './core.mjs';
import { translateEventName, translateBonus } from './zh-text.mjs';
import { parseEventPage, sectionZh, translateItem } from './leekduck-page.mjs';

// GO Pass 等級加成常見句型
function passBonusZh(t) {
  let m;
  const s = String(t).trim().replace(/\.$/, '');
  if ((m = s.match(/^([\d.]+)\s*[×x]\s*XP from increasing Friendship levels?$/i))) return `提升好友等級獲得的經驗值 ${m[1]} 倍`;
  if ((m = s.match(/^([\d.]+)\s*[×x]\s*friendship bonus damage in raids$/i))) return `團體戰好友加成傷害 ${m[1]} 倍`;
  if ((m = s.match(/^([\d.]+)\s*[×x]\s*(Stardust|XP|Candy) (?:from|for) (catching|hatching|evolving|trading|raids|Max Battles)(?: Pokémon)?$/i))) {
    const act = { catching: '捕捉', hatching: '孵化', evolving: '進化', trading: '交換', raids: '團體戰', 'max battles': '極巨對戰' }[m[3].toLowerCase()];
    const what = { stardust: '星星沙子', xp: '經驗值', candy: '糖果' }[m[2].toLowerCase()];
    return `${act}獲得的${what} ${m[1]} 倍`;
  }
  if ((m = s.match(/^Open up to (\d+) Gifts per day$/i))) return `每天最多可打開 ${m[1]} 個禮物`;
  if ((m = s.match(/^Receive up to (\d+) Gifts per day from spinning PokéStop and Gym Photo Discs$/i))) return `每天轉動補給站與道館照片圓盤最多可獲得 ${m[1]} 個禮物`;
  if ((m = s.match(/^Hold (?:up to )?(\d+) more Gifts in your Item Bag$/i))) return `道具包可多放 ${m[1]} 個禮物`;
  if ((m = s.match(/^([\d.]+)\s*[×x]\s*Daily Adventure Incense Duration$/i))) return `每日冒險薰香效果時間 ${m[1]} 倍`;
  if (/^Increased XP and Stardust from hatching Eggs$/i.test(s)) return '孵蛋獲得的經驗值與星星沙子增加';
  return null;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = join(ROOT, 'site');
const DEFAULT_NAMES_CACHE = join(ROOT, 'data', 'zh-names.json');
const SOURCE_URL = 'https://raw.githubusercontent.com/bigfoott/ScrapedDuck/data/events.min.json';
const SPECIES_CSV = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/pokemon_species_names.csv';
const LANG_EN = '9';
const LANG_ZH_HANT = '4';

const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const INPUT = argVal('--input');
const OFFLINE = args.includes('--offline');
const NAMES_CACHE = argVal('--names') ? resolve(argVal('--names')) : DEFAULT_NAMES_CACHE;

// ---------------------------------------------------------------------------
// 中文名
// ---------------------------------------------------------------------------
// 前綴（英文 → 中文），順序很重要：較長的放前面
const PREFIXES = [
  ['Gigantamax', '超極巨化'], ['Dynamax', '極巨化'], ['Mega', '超級'], ['Primal', '原始回歸'],
  ['Shadow', '暗影'], ['Alolan', '阿羅拉'], ['Galarian', '伽勒爾'], ['Hisuian', '洗翠'], ['Paldean', '帕底亞'],
  ['Shiny', '異色'], ['Apex', '頂尖'], ['Dark', '暗黑'], ['Armored', '鎧甲'], ['Origin Forme', '起源形態'],
];

async function loadNames() {
  let cache = { byDex: {}, enToDex: {} };
  if (existsSync(NAMES_CACHE)) {
    try { cache = { ...cache, ...JSON.parse(await readFile(NAMES_CACHE, 'utf8')) }; } catch { /* 損毀就重建 */ }
  }
  if (!OFFLINE && Object.keys(cache.byDex).length < 1000) {
    try {
      const res = await fetch(SPECIES_CSV);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const csv = await res.text();
      // pokemon_species_id,local_language_id,name,genus
      for (const line of csv.split('\n').slice(1)) {
        const [id, lang, name] = line.split(',');
        if (!id || !name) continue;
        if (lang === LANG_ZH_HANT) cache.byDex[id] = name;
        if (lang === LANG_EN) cache.enToDex[name.toLowerCase()] = id;
      }
      await mkdir(dirname(NAMES_CACHE), { recursive: true });
      await writeFile(NAMES_CACHE, JSON.stringify(cache));
      console.log(`中文名對照：${Object.keys(cache.byDex).length} 筆`);
    } catch (e) {
      console.warn(`⚠ 無法下載中文名對照（${e.message}），將使用快取或英文名`);
    }
  }
  return cache;
}

function dexFromImage(url = '') {
  const m = url.match(/pokemon_icon_(\d+)/) || url.match(/\/pm(\d+)[._]/);
  return m ? String(parseInt(m[1], 10)) : null;
}

function makeTranslator(names) {
  const enKeys = Object.keys(names.enToDex).sort((a, b) => b.length - a.length);
  return function translate(enName = '', image = '') {
    let rest = enName.trim();
    let prefix = '';
    let changed = true;
    while (changed) {
      changed = false;
      for (const [en, zh] of PREFIXES) {
        if (rest.toLowerCase().startsWith(en.toLowerCase() + ' ')) {
          prefix += zh;
          rest = rest.slice(en.length + 1);
          changed = true;
        }
      }
    }
    let dex = dexFromImage(image);
    let suffix = '';
    const lower = rest.toLowerCase();
    const base = enKeys.find((k) => lower === k || lower.startsWith(k + ' ') || lower.startsWith(k + '('));
    if (base) {
      dex = dex || names.enToDex[base];
      suffix = rest.slice(base.length).trim();
    }
    const zhBase = dex ? names.byDex[dex] : null;
    if (!zhBase) return { nameZh: null, dex };
    return { nameZh: `${prefix}${zhBase}${suffix ? formSuffixZh(suffix) : ''}`, dex };
  };
}

// 形態／性別後綴：「(Incarnate)」→「（化身形態）」；認不出來就保留原文
const FORMS_ZH = {
  normal: '普通形態', attack: '攻擊形態', defense: '防禦形態', speed: '速度形態',
  origin: '起源形態', altered: '別種形態', incarnate: '化身形態', therian: '靈獸形態',
  land: '陸上形態', sky: '天空形態', aria: '歌聲形態', pirouette: '舞步形態',
  male: '公', female: '母', 'white striped': '白條紋', 'blue striped': '藍條紋', 'red striped': '紅條紋',
};
function formSuffixZh(suffix) {
  const m = suffix.match(/^\((.+?)(?: Formes?)?\)$/i);
  const zh = m && FORMS_ZH[m[1].trim().toLowerCase()];
  return zh ? `（${zh}）` : ` ${suffix}`;
}

// LeekDuck 的通用活動圖：畫的是別的寶可夢或只是預設圖，和個別活動內容不符
const GENERIC_BANNERS = new Set([
  'events-default-img.jpg', 'mega-default.jpg', 'max-battles-kanto.jpg', 'raidhour.jpg',
  'pokemonspotlighthour.jpg', 'cd-default.jpg',
]);
const NAMED_LABEL = {
  'max-mondays': '極巨對戰寶可夢', 'max-battles': '極巨對戰寶可夢', 'raid-hour': '團體戰頭目',
  'raid-day': '團體戰頭目', 'raid-battles': '團體戰頭目', 'pokemon-spotlight-hour': '聚焦寶可夢',
  'community-day': '社群日寶可夢',
};
// LeekDuck 的寶可夢小圖網址（例如 pm767.icon.png、pm27.fALOLA.icon.png）
const FORM_CODE = [['Gigantamax', 'GIGANTAMAX'], ['Mega', 'MEGA'], ['Alolan', 'ALOLA'], ['Galarian', 'GALARIAN'], ['Hisuian', 'HISUIAN'], ['Paldean', 'PALDEA']];
function iconURL(en = '', dex) {
  if (!dex) return null;
  const form = FORM_CODE.find(([p]) => en.split(' ').includes(p));
  return `https://cdn.leekduck.com/assets/img/pokemon_icons/pm${Number(dex)}${form ? '.f' + form[1] : ''}.icon.png`;
}

// ---------------------------------------------------------------------------
// 正規化
// ---------------------------------------------------------------------------
const stripTags = (s = '') => String(s).replace(/<[^>]*>/g, '').replace(/​/g, '').replace(/\s+/g, ' ').trim();

function toMon(p, translate, shinyDefault = false) {
  if (!p || !p.name) return null;
  const { nameZh, dex } = translate(p.name, p.image);
  return {
    name: p.name,
    nameZh,
    dex: dex ? Number(dex) : null,
    image: p.image || null,
    shiny: p.canBeShiny ?? shinyDefault,
  };
}

function normalize(raw, translate) {
  const t = typeInfo(raw.eventType);
  const start = parseTime(raw.start);
  const end = parseTime(raw.end);
  const x = raw.extraData || {};
  let pokemon = [];
  let shinies = [];
  let bonuses = [];
  let pokemonLabel = '登場寶可夢';
  const zhBonus = (b) => translateBonus(b) || b;

  if (x.communityday) {
    const cd = x.communityday;
    const shinyNames = new Set((cd.shinies || []).map((s) => s.name));
    pokemon = (cd.spawns || []).map((p) => toMon(p, translate, shinyNames.has(p.name)));
    shinies = (cd.shinies || []).map((p) => toMon(p, translate, true));
    bonuses = (cd.bonuses || []).map((b) => stripTags(b.text)).filter(Boolean).map(zhBonus);
    pokemonLabel = '社群日寶可夢';
  }
  if (x.spotlight) {
    pokemon = [toMon(x.spotlight, translate)];
    if (x.spotlight.bonus) bonuses = [zhBonus(stripTags(x.spotlight.bonus))];
    pokemonLabel = '聚焦寶可夢';
  }
  if (x.breakthrough) {
    pokemon = [toMon(x.breakthrough, translate)];
    pokemonLabel = '突破獎勵';
  }
  if (x.raidbattles) {
    pokemon = (x.raidbattles.bosses || []).map((p) => toMon(p, translate));
    shinies = (x.raidbattles.shinies || []).map((p) => toMon(p, translate, true));
    pokemonLabel = '團體戰頭目';
  }

  const nameEn = stripTags(raw.name);
  // 翻譯名稱時順便記下名稱裡提到的寶可夢（例如「Dynamax Eevee during Max Monday」裡的伊布）
  const named = [];
  const nameZh = translateEventName(nameEn, (en) => {
    const r = translate(en);
    if (r.nameZh) named.push({ name: en, nameZh: r.nameZh, dex: r.dex ? Number(r.dex) : null, image: iconURL(en, r.dex), shiny: false });
    return r.nameZh;
  });
  // 來源沒有寶可夢清單（極巨星期一、團體戰時間、極巨對戰日…）時，用名稱裡的寶可夢
  if (!pokemon.length && nameZh && named.length) {
    pokemon = named;
    pokemonLabel = NAMED_LABEL[raw.eventType] || '登場寶可夢';
  }
  // 通用圖片（例如極巨星期一共用的關都極巨對戰圖）跟活動內容對不上，就不顯示
  const banner = GENERIC_BANNERS.has(String(raw.image || '').split('/').pop().split('?')[0]) ? '' : (raw.image || '');

  return {
    id: raw.eventID,
    name: nameZh || nameEn,
    nameEn,
    type: raw.eventType || 'event',
    typeZh: t.zh,
    category: t.category,
    heading: raw.heading || '',
    link: raw.link || '',
    image: banner,
    start: raw.start || null,
    end: raw.end || null,
    startMs: start?.ms ?? null,
    endMs: end?.ms ?? null,
    startUTC: start?.isUTC ?? false,
    endUTC: end?.isUTC ?? false,
    pokemonLabel,
    pokemon: pokemon.filter(Boolean),
    shinies: shinies.filter(Boolean),
    bonuses,
    hasSpawns: !!x.generic?.hasSpawns,
    hasFieldResearch: !!x.generic?.hasFieldResearchTasks,
  };
}

// ---------------------------------------------------------------------------
// 目前的蛋池（ScrapedDuck eggs）。抓不到就略過，不影響活動資料。
const EGGS_URL = 'https://raw.githubusercontent.com/bigfoott/ScrapedDuck/data/eggs.min.json';
const EGGS_INPUT = argVal('--eggs');
async function loadEggs() {
  try {
    if (EGGS_INPUT) return JSON.parse(await readFile(resolve(EGGS_INPUT), 'utf8'));
    if (INPUT) return null; // 測試模式沒指定蛋池檔就不抓
    const res = await fetch(EGGS_URL, { headers: { 'User-Agent': 'pogo-calendar (GitHub Actions)' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    console.warn(`⚠ 無法取得蛋池資料（${e.message}），略過`);
    return null;
  }
}
function eggGroups(raw, translate) {
  if (!Array.isArray(raw)) return [];
  const order = ['1 km', '2 km', '5 km', '7 km', '10 km', '12 km'];
  const groups = new Map();
  for (const e of raw) {
    if (!e || !e.name || !e.eggType) continue;
    let { nameZh, dex } = translate(e.name, e.image);
    if (!nameZh) ({ nameZh, dex } = translate(e.name + '.', e.image)); // 例如 Mime Jr → Mime Jr.
    const key = [e.eggType, e.isAdventureSync ? 'sync' : '', e.isGiftExchange ? 'gift' : ''].join('|');
    if (!groups.has(key)) {
      const km = e.eggType.replace(' km', ' 公里');
      const label = `${km}蛋${e.isAdventureSync ? '（冒險同步獎勵）' : ''}${e.isGiftExchange ? '（禮物）' : ''}`;
      groups.set(key, { type: e.eggType, label, sync: !!e.isAdventureSync, gift: !!e.isGiftExchange, pokemon: [] });
    }
    groups.get(key).pokemon.push({
      name: e.name, nameZh: nameZh || null, dex: dex ? Number(dex) : null, image: e.image || null,
      shiny: !!e.canBeShiny, regional: !!e.isRegional,
    });
  }
  return [...groups.values()].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.sync - b.sync || a.gift - b.gift);
}

async function loadSource() {
  if (INPUT) return JSON.parse(await readFile(resolve(INPUT), 'utf8'));
  const res = await fetch(SOURCE_URL, { headers: { 'User-Agent': 'pogo-calendar (GitHub Actions)' } });
  if (!res.ok) throw new Error(`ScrapedDuck HTTP ${res.status}`);
  return res.json();
}

// 來源資料沒有寶可夢清單的活動（GO Pass、一般活動、賽季…），直接讀 LeekDuck 活動頁補上。
// 只抓 60 天內、還沒結束的活動，同時最多 3 個連線；任何錯誤都只略過該活動。
async function enrichFromPages(events, translate, now) {
  const targets = events.filter((e) => !e.pokemon.length && /^https:\/\/leekduck\.com\/events\//.test(e.link || '')
    && e.startMs < now + 60 * 24 * 60 * 60 * 1000 && (e.endMs ?? e.startMs) >= now);
  const zhMon = (p) => {
    let { nameZh, dex } = translate(p.name, p.image || '');
    if (!nameZh) ({ nameZh, dex } = translate(p.name + '.', p.image || ''));
    return { name: p.name, nameZh: nameZh || null, dex: dex ? Number(dex) : null, image: p.image, shiny: !!p.shiny };
  };
  let ok = 0;
  const one = async (e) => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      const res = await fetch(e.link, { signal: ctl.signal, headers: { 'User-Agent': 'pogo-calendar (GitHub Actions; non-commercial fan calendar)' } });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const page = parseEventPage(await res.text());
      const shinySec = page.sections.filter((s) => s.id === 'shiny' || /shiny/i.test(s.title));
      const groups = page.sections.filter((s) => !shinySec.includes(s)).map((s) => ({
        label: sectionZh(s.id, s.title) || '登場寶可夢',
        pokemon: s.pokemon.map(zhMon),
      }));
      // 同名標題合併
      const merged = [];
      for (const g of groups) {
        const same = merged.find((x) => x.label === g.label);
        if (same) g.pokemon.forEach((p) => !same.pokemon.some((q) => q.name === p.name) && same.pokemon.push(p));
        else merged.push(g);
      }
      if (merged.length) {
        e.groups = merged;
        e.pokemon = merged[0].pokemon;
        e.pokemonLabel = merged[0].label;
      }
      shinySec.forEach((s) => s.pokemon.forEach((p) => !e.shinies.some((q) => q.name === p.name) && e.shinies.push({ ...zhMon(p), shiny: true })));
      // GO Pass 等級獎勵：寶可夢放進「獎勵寶可夢」，其餘當道具（去掉數量、不重複）
      // 所有通行證只列滿等（最高等級）的獎勵，道具也只留這一級的
      let topRank = null;
      if (page.ranks?.length) {
        const withRewards = page.ranks.filter((r) => r.rewards.length);
        withRewards.sort((a, b) => b.rank - a.rank);
        // 滿等之後常有「重複領星星沙子／經驗值」的加碼等級，跳過，取真正的滿等獎勵
        const filler = (r) => r.rewards.every((x) => /^(?:[\d,]+\s*[×x]?\s*)?(?:Stardust|XP)(?:\s*[×x]\s*[\d,]+)?$/i.test(x.name.trim()));
        topRank = withRewards.find((r) => !filler(r)) || withRewards[0] || null;
        console.log(`    前幾級：${withRewards.slice(0, 4).map((r) => r.rank + '=' + r.rewards.map((x) => x.name).join('/')).join('；')}`);
        console.log(`    通行證等級：${page.ranks.length} 級，最高 ${Math.max(...page.ranks.map((r) => r.rank))}；採用 ${topRank ? topRank.rank + ' 等：' + topRank.rewards.map((r) => r.name).join('、') : '無'}`);
        if (topRank) { page.rewards = topRank.rewards; page.items = []; }
      }
      if (page.rewards.length) {
        const rewardMons = [];
        const rewardItems = [];
        for (const r of page.rewards) {
          const base = r.name.replace(/\s*[×x]\s*[\d,?]+$/i, '').replace(/^[\d,]+\s*[×x]?\s*/, '').trim();
          const mon = zhMon({ name: base, image: r.image });
          if (mon.nameZh) { if (!rewardMons.some((p) => p.nameZh === mon.nameZh)) rewardMons.push(mon); }
          else if (topRank) { if (!rewardItems.includes(r.name)) rewardItems.push(r.name); }
          else if (base && !rewardItems.includes(base)) rewardItems.push(base);
        }
        if (rewardMons.length) {
          const label = topRank ? `${e.type === 'go-pass' ? 'GO Pass ' : '通行證'}滿等（${topRank.rank} 等）獎勵` : e.type === 'go-pass' ? 'GO Pass 獎勵寶可夢' : '獎勵寶可夢';
          merged.push({ label, pokemon: rewardMons });
          e.groups = merged;
          e.pokemon = merged[0].pokemon;
          e.pokemonLabel = merged[0].label;
        }
        page.items.push(...rewardItems.filter((t) => !page.items.includes(t)));
      }
      // 道具：去掉寶可夢名稱（調查獎勵的遭遇）和只有數量的標籤
      // GO Pass 的「Tier N GO Pass Bonus: …」其實是加成，翻得出來就放進加成
      const passBonus = [];
      const cleaned = [];
      for (const t of page.items) {
        const pb = t.match(/GO Pass Bonus:\s*(.+)$/i);
        if (pb) {
          const zh = translateBonus(pb[1]) || passBonusZh(pb[1]);
          if (zh && !passBonus.includes(zh)) passBonus.push(zh);
          if (!zh) console.log(`    （未翻譯的 GO Pass 加成：${pb[1]}）`);
          continue;
        }
        if (/^[×x]\s*[\d?]+$/i.test(t) || /[×x]\s*\?$/.test(t)) continue;
        if (zhMon({ name: t.replace(/\s*[×x]\s*[\d?]+$/i, '') }).nameZh) continue;
        const xp = t.match(/^([\d,]+)\s*XP$/i);
        const zh = xp ? `經驗值 ×${xp[1]}` : translateItem(t);
        // 只留翻得出來的道具（介面全中文）；英文的限定外觀等略過
        if (zh && !cleaned.includes(zh)) cleaned.push(zh);
      }
      e.items = cleaned;
      // 賽季的蛋池已經由 eggs.json 顯示，不重複
      if (e.type === 'season' && e.groups) {
        e.groups = e.groups.filter((g) => g.label !== '蛋');
        e.pokemon = e.groups[0]?.pokemon || [];
        e.pokemonLabel = e.groups[0]?.label || e.pokemonLabel;
        if (!e.groups.length) delete e.groups;
      }
      if (!e.bonuses.length && page.bonuses.length) e.bonuses = page.bonuses.map((b) => translateBonus(b) || b);
      if (passBonus.length) e.bonuses = [...e.bonuses, ...passBonus.filter((b) => !e.bonuses.includes(b))];
      ok++;
      console.log(`  頁面 ${e.id}：獎勵 ${page.rewards.length}；${merged.map((g) => `${g.label} ${g.pokemon.length}`).join('、') || '無寶可夢'}；異色 ${e.shinies.length}；道具 ${e.items.length}${e.items.length ? '（' + e.items.join('、') + '）' : ''}；加成 ${e.bonuses.length}`);
    } catch (err) {
      console.warn(`  ⚠ 無法讀取活動頁 ${e.id}（${err.message}）`);
    }
  };
  for (let i = 0; i < targets.length; i += 3) await Promise.all(targets.slice(i, i + 3).map(one));
  if (targets.length) console.log(`  活動頁補充：${ok}/${targets.length}`);
}

// 異色小圖：依 LeekDuck 圖示檔名推出異色版網址，建置時逐一確認存在
const isShinyUrl = (u) => /_shiny\.png|\.s\.icon\.png|\/Shiny(?:%20|[ _-])[^/]*$|_r\.png$/i.test(u);
function shinyCandidates(url) {
  if (!url) return [];
  if (isShinyUrl(url)) return [url];
  const out = [];
  let m;
  if ((m = url.match(/^(.*\/pokemon_icon_\d+_\d+)(\.png)(\?.*)?$/))) out.push(`${m[1]}_shiny${m[2]}`);
  if ((m = url.match(/^(.*\/)pokemon_icons(?:_crop)?\/(pm[^/]+?)\.icon\.png(\?.*)?$/))) {
    if (/pokemon_icons_crop\//.test(url)) out.push(`${m[1]}pokemon_icons_crop/${m[2]}.s.icon.png`);
    out.push(`${m[1]}pokemon_icons/${m[2]}.s.icon.png`);
  }
  if ((m = url.match(/^(.*\/poke_capture_[^/]*_)n\.png$/))) out.push(`${m[1]}r.png`);
  if ((m = url.match(/^(.*\/)([^/]+\.png)$/)) && !out.length) out.push(`${m[1]}Shiny%20${m[2]}`);
  return out;
}
async function urlExists(u) {
  for (const method of ['HEAD', 'GET']) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await fetch(u, { method, signal: ctl.signal, headers: { 'User-Agent': 'pogo-calendar (GitHub Actions; non-commercial fan calendar)' } });
      if (method === 'GET') res.body?.cancel?.();
      if (res.ok && /image/i.test(res.headers.get('content-type') || 'image')) return true;
      if (res.status === 404) return false;
    } catch { /* 換 GET 再試 */ } finally { clearTimeout(timer); }
  }
  return false;
}
async function attachShinyImages(mons) {
  const cache = new Map();
  const check = async (url) => {
    if (!cache.has(url)) cache.set(url, (async () => { for (const c of shinyCandidates(url)) if (c === url || await urlExists(c)) return c; return null; })());
    return cache.get(url);
  };
  const list = mons.filter((p) => p && p.image);
  for (let i = 0; i < list.length; i += 8) {
    await Promise.all(list.slice(i, i + 8).map(async (p) => { const u = await check(p.image); if (u) p.shinyImage = u; }));
  }
  const miss = list.filter((p) => !p.shinyImage);
  console.log(`  異色小圖：${list.length} 隻，找到 ${list.length - miss.length}${miss.length ? '；缺 ' + miss.slice(0, 8).map((p) => `${p.nameZh || p.name}（${p.image.split('/').pop()}）`).join('、') : ''}`);
}

async function main() {
  const [rawEvents, names, rawEggs] = await Promise.all([loadSource(), loadNames(), loadEggs()]);
  if (!Array.isArray(rawEvents)) throw new Error('來源資料格式錯誤：不是陣列');
  const translate = makeTranslator(names);
  const now = Date.now();
  const keepAfter = now - 3 * 24 * 60 * 60 * 1000; // 已結束超過 3 天的不顯示

  const seen = new Set();
  const events = rawEvents
    .map((r) => normalize(r, translate))
    .filter((e) => e.id && !seen.has(e.id) && seen.add(e.id))
    .filter((e) => e.startMs != null)
    .filter((e) => (e.endMs ?? e.startMs) >= keepAfter)
    .sort((a, b) => a.startMs - b.startMs || (a.endMs ?? 0) - (b.endMs ?? 0));

  if (!INPUT) await enrichFromPages(events, translate, now);

  const types = [...new Set(events.map((e) => e.type))];
  const generatedAt = new Date(now).toISOString();

  await rm(join(SITE, 'cal'), { recursive: true, force: true });
  await mkdir(join(SITE, 'data'), { recursive: true });
  await mkdir(join(SITE, 'cal', 'event'), { recursive: true });
  // 前端也要用同一份核心（時間、ICS）
  await mkdir(join(SITE, 'assets'), { recursive: true });
  await copyFile(join(ROOT, 'scripts', 'core.mjs'), join(SITE, 'assets', 'core.mjs'));

  const eggs = eggGroups(rawEggs, translate);
  if (!INPUT) {
    const mons = [];
    for (const e of events) {
      for (const g of e.groups || []) mons.push(...g.pokemon.filter((p) => p.shiny));
      mons.push(...(e.pokemon || []).filter((p) => p.shiny), ...(e.shinies || []));
    }
    for (const g of eggs) mons.push(...g.pokemon.filter((p) => p.shiny));
    await attachShinyImages([...new Set(mons)]);
  }
  if (eggs.length) {
    await writeFile(join(SITE, 'data', 'eggs.json'), JSON.stringify({ generatedAt, source: 'ScrapedDuck / LeekDuck.com', groups: eggs }));
    const n = eggs.reduce((a, g) => a + g.pokemon.length, 0);
    console.log(`  蛋池：${eggs.length} 組、${n} 隻${eggs.some((g) => g.pokemon.some((p) => !p.nameZh)) ? '（有缺中文名）' : ''}`);
  }
  await writeFile(join(SITE, 'data', 'events.json'), JSON.stringify({
    generatedAt,
    source: 'ScrapedDuck / LeekDuck.com',
    types: types.map((t) => ({ type: t, ...typeInfo(t) })),
    events,
  }));

  const writeCal = (file, name, list, description) =>
    writeFile(join(SITE, 'cal', file), icsCalendar({ name, description, events: list, dtstamp: now }));

  await writeCal('all.ics', 'Pokemon GO 全部活動', events, 'Pokemon GO 活動曆：全部活動（非官方）');
  for (const t of types) {
    const info = typeInfo(t);
    await writeCal(`${sanitizeId(t)}.ics`, `Pokemon GO ${info.zh}`, events.filter((e) => e.type === t), `Pokemon GO 活動曆：${info.zh}（非官方）`);
  }
  for (const e of events) {
    await writeCal(`event/${sanitizeId(e.id)}.ics`, `Pokemon GO ${e.typeZh}`, [e]);
  }

  const missing = new Set();
  events.forEach((e) => [...e.pokemon, ...e.shinies].forEach((p) => !p.nameZh && missing.add(p.name)));
  console.log(`✔ ${events.length} 個活動、${types.length} 種類型 → ${SITE}`);
  if (missing.size) console.log(`  缺中文名：${[...missing].join(', ')}`);
}

main().catch((e) => { console.error('✘ build 失敗：', e); process.exit(1); });
