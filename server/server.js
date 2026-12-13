/**
 * 和风天气后端代理（零依赖）
 *
 * - 每 5 分钟拉一次和风天气，结果缓存在内存里
 * - 对外提供 GET /api/weather 给前端用
 * - 顺带把 ../prototype 目录当静态站点托管
 *
 * 运行：npm start   （或 node server.js）
 */

import http from "node:http";
import { readFile, stat, mkdir, writeFile, rename } from "node:fs/promises";
import { watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..", "prototype");

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

/** 极简 .env 解析（不引第三方依赖） */
async function loadEnv(force = false) {
  const envPath = path.join(__dirname, ".env");
  try {
    const raw = await readFile(envPath, "utf8");
    const parsed = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      parsed[key] = value;
    }
    for (const [k, v] of Object.entries(parsed)) {
      if (force || !(k in process.env)) process.env[k] = v;
    }
  } catch {
    /* 没有 .env 也没关系，走环境变量 */
  }
}

await loadEnv();

const CONFIG = {
  provider: "qweather", // qweather | juhe
  key: "",
  host: "",
  location: "",
  locationName: "",
  juheKey: "",
  juheCity: "北京",
  port: 3000,
  refreshMs: 5 * 60 * 1000,
  lang: "zh",
  unit: "m",
};

/** 把 process.env 映射到 CONFIG（.env 热更新时也会重新调用） */
function applyEnv() {
  CONFIG.provider = (process.env.WEATHER_PROVIDER || "qweather").toLowerCase();
  CONFIG.key = process.env.QWEATHER_KEY || "";
  CONFIG.host = (process.env.QWEATHER_HOST || "devapi.qweather.com")
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");
  CONFIG.location = process.env.QWEATHER_LOCATION || "101010100";
  CONFIG.locationName = process.env.QWEATHER_LOCATION_NAME || "";
  CONFIG.juheKey = process.env.JUHE_KEY || "";
  CONFIG.juheCity = process.env.JUHE_CITY || "北京";
  CONFIG.port = Number(process.env.PORT || 3000);
  CONFIG.refreshMs = Number(process.env.REFRESH_MS || 5 * 60 * 1000);
  CONFIG.lang = process.env.QWEATHER_LANG || "zh";
  CONFIG.unit = process.env.QWEATHER_UNIT || "m";
}

applyEnv();

/* ------------------------------------------------------------------ */
/* 缓存                                                                */
/* ------------------------------------------------------------------ */

const cache = {
  data: null, // 最近一次成功的天气数据
  fetchedAt: 0, // 成功时间戳（ms）
  error: null, // 最近一次失败原因
  errorAt: 0,
  city: null, // 城市名缓存
};

const ERROR_HINTS = {
  204: "该地区暂无数据",
  400: "请求参数有误（检查 location）",
  401: "API Key 无效或未通过身份验证",
  402: "超过访问次数或余额不足",
  403: "无访问权限（Key 与 Host 不匹配？）",
  404: "接口路径或地区不存在（检查 QWEATHER_HOST 是否正确）",
  429: "请求过于频繁，被限流",
  500: "和风天气服务端错误",
};

/**
 * 和风天气有两套路径：
 *  - 新专属 Host（xxx.re.qweatherapi.com）：/weather/now、/geo/v2/city/lookup
 *  - 老公共 Host（devapi.qweather.com）：/v7/weather/now、/v2/city/lookup
 */
const isNewHost = /qweatherapi\.com$/i.test(CONFIG.host);

const PATHS = {
  // 天气：新旧 Host 都是 /v7/...
  now: "/v7/weather/now",
  daily: "/v7/weather/3d",
  // 地理：新 Host 多一段 /geo，老公共域名是 /v2
  geo: isNewHost ? "/geo/v2/city/lookup" : "/v2/city/lookup",
};

/** 调用和风天气接口 */
async function qweatherApi(pathname, params = {}) {
  const url = new URL(`https://${CONFIG.host}${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  // 兼容两种鉴权：新版走 header，老版走 query
  url.searchParams.set("key", CONFIG.key);

  const res = await fetch(url, {
    headers: {
      "X-QW-Api-Key": CONFIG.key,
      Accept: "application/json",
      "User-Agent": "weather-server/1.0",
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const hint = ERROR_HINTS[res.status] || `HTTP ${res.status}`;
    throw new Error(`${hint}（${res.status}）`);
  }

  const json = await res.json();
  if (json.code && json.code !== "200") {
    const hint = ERROR_HINTS[Number(json.code)] || `接口返回 code=${json.code}`;
    throw new Error(hint);
  }
  return json;
}

/** 取城市名（只取一次，失败不影响主流程） */
async function resolveCityName() {
  if (cache.city) return cache.city;
  if (CONFIG.locationName) {
    cache.city = CONFIG.locationName;
    return cache.city;
  }
  try {
    const geo = await qweatherApi(PATHS.geo, {
      location: CONFIG.location,
      lang: CONFIG.lang,
    });
    const first = geo.location?.[0];
    if (first) {
      cache.city = first.name;
      if (first.adm1 && first.adm1 !== first.name) cache.city = `${first.name}`;
    }
  } catch {
    /* 城市名拿不到就算了 */
  }
  return cache.city || "北京";
}

/** 拉一次天气并写入缓存 */
/* ------------------------------------------------------------------ */
/* 聚合数据（juhe.cn）适配                                             */
/* ------------------------------------------------------------------ */

/** 聚合 wid（天气现象代码）→ 和风 icon 代码，前端不用改 */
const JUHE_WID = {
  "00": "100", "01": "101", "02": "104", "03": "300", "04": "302",
  "05": "304", "06": "404", "07": "305", "08": "306", "09": "307",
  "10": "310", "11": "311", "12": "312", "13": "407", "14": "400",
  "15": "401", "16": "402", "17": "403", "18": "501", "19": "313",
  "20": "507", "21": "314", "22": "315", "23": "316", "24": "317",
  "25": "318", "26": "999", "27": "408", "28": "409", "29": "410",
  "30": "504", "31": "503", "32": "508", "53": "502",
};

const widIcon = (v) => JUHE_WID[String(v ?? "").padStart(2, "0")] || "999";

async function juheApi(pathname, params = {}) {
  const url = new URL(`https://apis.juhe.cn${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", CONFIG.juheKey);

  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "weather-server/1.0" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`聚合数据：HTTP ${res.status}`);

  const json = await res.json();
  if (json.error_code && Number(json.error_code) !== 0) {
    throw new Error(`聚合数据：${json.reason || "调用失败"}（error_code=${json.error_code}）`);
  }
  return json;
}

/** 用聚合数据「天气预报」(ID:73) 刷新 */
async function refreshJuhe() {
  const json = await juheApi("/simpleWeather/query", { city: CONFIG.juheCity });
  const result = json.result || {};
  const rt = result.realtime || {};

  const daily = (result.future || []).map((f) => {
    const [min, max] = String(f.temperature || "")
      .replace(/[℃\s]/g, "")
      .split("/")
      .map((x) => Number(x));
    return {
      date: f.date,
      tempMin: Number.isFinite(min) ? min : null,
      tempMax: Number.isFinite(max) ? max : null,
      textDay: f.weather,
      textNight: f.weather,
      iconDay: widIcon(f.wid && typeof f.wid === "object" ? f.wid.day : f.wid),
      sunrise: "",
      sunset: "",
    };
  });

  const temp = Number(rt.temperature);
  const now = new Date();
  cache.data = {
    provider: "juhe",
    city: result.city || CONFIG.juheCity,
    location: result.city || CONFIG.juheCity,
    updateTime: now.toISOString(),
    now: {
      temp,
      feelsLike: temp, // 聚合不提供体感
      text: rt.info,
      icon: widIcon(rt.wid),
      windDir: rt.direct,
      windScale: String(rt.power || "").replace("级", ""),
      humidity: Number(rt.humidity),
      precip: null,
      pressure: null,
      vis: null,
      aqi: rt.aqi ?? null,
      obsTime: now.toISOString(),
    },
    daily,
  };
  cache.fetchedAt = Date.now();
  cache.error = null;
  console.log(
    `[${new Date().toLocaleTimeString("zh-CN")}] 天气已更新（聚合）：${cache.data.city} ${temp}° ${rt.info}`
  );
}

async function refreshWeather() {
  if (CONFIG.provider === "juhe") {
    if (!CONFIG.juheKey) {
      cache.error = "未配置 JUHE_KEY，请在 server/.env 里填写";
      cache.errorAt = Date.now();
      return;
    }
    try {
      await refreshJuhe();
    } catch (err) {
      cache.error = err.message || String(err);
      cache.errorAt = Date.now();
      console.error(`[${new Date().toLocaleTimeString("zh-CN")}] 天气更新失败：${cache.error}`);
    }
    return;
  }

  if (!CONFIG.key) {
    cache.error = "未配置 QWEATHER_KEY，请在 server/.env 里填写";
    cache.errorAt = Date.now();
    return;
  }

  try {
    const [now, daily, city] = await Promise.all([
      qweatherApi(PATHS.now, {
        location: CONFIG.location,
        lang: CONFIG.lang,
        unit: CONFIG.unit,
      }),
      qweatherApi(PATHS.daily, {
        location: CONFIG.location,
        lang: CONFIG.lang,
        unit: CONFIG.unit,
      }).catch(() => null),
      resolveCityName(),
    ]);

    cache.data = {
      city,
      location: CONFIG.location,
      updateTime: now.updateTime,
      now: {
        temp: Number(now.now?.temp),
        feelsLike: Number(now.now?.feelsLike),
        text: now.now?.text,
        icon: now.now?.icon,
        windDir: now.now?.windDir,
        windScale: now.now?.windScale,
        humidity: Number(now.now?.humidity),
        precip: Number(now.now?.precip),
        pressure: Number(now.now?.pressure),
        vis: Number(now.now?.vis),
        obsTime: now.now?.obsTime,
      },
      daily:
        daily?.daily?.map((d) => ({
          date: d.fxDate,
          tempMax: Number(d.tempMax),
          tempMin: Number(d.tempMin),
          textDay: d.textDay,
          textNight: d.textNight,
          iconDay: d.iconDay,
          sunrise: d.sunrise,
          sunset: d.sunset,
        })) || [],
    };
    cache.fetchedAt = Date.now();
    cache.error = null;
    console.log(
      `[${new Date().toLocaleTimeString("zh-CN")}] 天气已更新：${city} ${cache.data.now.temp}° ${cache.data.now.text}`
    );
  } catch (err) {
    cache.error = err.message || String(err);
    cache.errorAt = Date.now();
    console.error(`[${new Date().toLocaleTimeString("zh-CN")}] 天气更新失败：${cache.error}`);
  }
}

/* ------------------------------------------------------------------ */
/* 备忘录存储（data/memo.json）                                        */
/* ------------------------------------------------------------------ */

const DATA_DIR = path.join(__dirname, "data");
const MEMO_FILE = path.join(DATA_DIR, "memo.json");

/** 空库结构 */
const emptyDb = () => ({
  version: 1,
  updatedAt: new Date().toISOString(),
  memos: [],
});

let memoDb = null;

/** 读取备忘录；文件不存在时自动初始化 */
async function loadMemos() {
  if (memoDb) return memoDb;
  try {
    const raw = await readFile(MEMO_FILE, "utf8");
    const parsed = JSON.parse(raw);
    memoDb = {
      version: Number(parsed.version) || 1,
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      memos: Array.isArray(parsed.memos) ? parsed.memos : [],
    };
  } catch {
    memoDb = emptyDb();
    await saveMemos();
    console.log(`[init] 已创建备忘录存储：${MEMO_FILE}`);
  }
  return memoDb;
}

/** 原子写入：先写 .tmp 再 rename，避免写一半损坏 */
async function saveMemos() {
  await mkdir(DATA_DIR, { recursive: true });
  memoDb.updatedAt = new Date().toISOString();
  const tmp = `${MEMO_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(memoDb, null, 2) + "\n", "utf8");
  await rename(tmp, MEMO_FILE);
}

const newMemoId = () =>
  "m_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const cleanText = (v) => (typeof v === "string" ? v.trim().slice(0, 200) : "");

/** 读取 JSON 请求体（限制 100KB） */
async function readJsonBody(req, limit = 100 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
}

/* ------------------------------------------------------------------ */
/* 时政要闻（公开 RSS，无需 Key）                                      */
/* ------------------------------------------------------------------ */

const NEWS_FEEDS = [
  "http://www.people.com.cn/rss/politics.xml",
  "https://www.chinanews.com.cn/rss/scroll-news.xml",
];

/** 简报缓存：按天缓存，同一天内三条固定 */
const digestCache = { date: "", at: 0, data: null, error: null };

const SAFE_BLOCK = [
  "自杀", "死亡", "身亡", "强奸", "色情", "赌博", "毒品", "枪击", "屠杀",
  "战争", "伤亡", "血腥", "暴力", "恐怖袭击", "车祸", "坠亡", "跳楼", "美甲",
];

/** 本地日期（YYYY-MM-DD） */
function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 按字符数截断，尽量停在标点处 */
function cutText(text, max = 20) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  if ([...s].length <= max) return s;
  const head = [...s].slice(0, max).join("");
  const m = head.match(/^[\s\S]*[，。；：、！？]/);
  if (m && [...m[0]].length >= Math.floor(max * 0.6)) {
    return [...m[0]].slice(0, -1).join("");
  }
  // 结尾卡在英文单词中间时，回退到最后一个空格
  if (/[A-Za-z]$/.test(head) && head.includes(" ")) {
    return head.slice(0, head.lastIndexOf(" ")).trim();
  }
  return head;
}

/** 抓一个 RSS 的标题列表 */
async function fetchRssTitles(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 weather-dashboard/1.0", Accept: "application/xml,text/xml,*/*" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();

  const items = [...text.matchAll(/<item[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const titles = [];
  for (const item of items) {
    const m = item.match(/<title>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i);
    if (!m) continue;
    const t = m[1]
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/<[^>]+>/g, "")
      .trim();
    if (t && !titles.includes(t)) titles.push(t);
  }
  return titles;
}

/**
 * 压成 ≤20 字的一行。
 * 返回 { text, natural }，natural=true 表示没有硬截断，读起来是完整的。
 */
function condenseTitle(raw) {
  let t = String(raw || "").replace(/^【[^】]*】\s*/, "").trim();
  t = t.replace(/^原标题[:：]\s*/, "");
  // 去掉「XX | 」栏目前缀和结尾的括号补充
  t = t.replace(/^[^|｜]{2,6}[|｜]\s*/, "");
  t = t.replace(/\s*[（(][^）)]*[)）]\s*$/, "");
  if (!t) return { text: "", natural: false };

  const sentence = t.split(/[。！？]/)[0].trim();
  const fullLen = [...sentence].length;

  // 按逗号/顿号等把短句拼到 20 字以内，保留完整语义
  const parts = sentence.split(/[，、；：]/).map((s) => s.trim()).filter(Boolean);
  let acc = "";
  for (const p of parts) {
    const next = acc ? `${acc}，${p}` : p;
    if ([...next].length > 20) break;
    acc = next;
  }
  if (acc && [...acc].length >= 6) {
    return { text: acc, natural: fullLen <= 20 || [...acc].length === fullLen };
  }
  return { text: cutText(sentence || t, 20), natural: false };
}

/** 生成时政三条 */
async function buildDigest() {
  const today = localDate();
  if (digestCache.data && digestCache.date === today) return digestCache;

  const errors = [];
  const pool = [];

  for (const feed of NEWS_FEEDS) {
    try {
      const titles = await fetchRssTitles(feed);
      for (const raw of titles) {
        if (SAFE_BLOCK.some((w) => raw.includes(w))) continue;
        const { text, natural } = condenseTitle(raw);
        const len = [...text].length;
        if (len < 8 || len > 20) continue;
        pool.push({ text, raw, natural });
      }
      if (pool.length >= 8) break; // 够用就不再抓下一个源
    } catch (err) {
      errors.push(`${feed}: ${err.message}`);
    }
  }

  if (!pool.length) {
    throw new Error(`时政源取数失败${errors.length ? "：" + errors.join("；") : ""}`);
  }

  // 按日期轮换，保证每天三条不同、当天固定
  const seed = [...today].reduce((a, ch) => a * 31 + ch.charCodeAt(0), 7) >>> 0;
  // 优先选没有硬截断的完整句子
  const ordered = [...pool.filter((p) => p.natural), ...pool.filter((p) => !p.natural)];
  const picked = [];
  const used = new Set();
  for (let i = 0; picked.length < 3 && i < ordered.length * 2; i++) {
    const idx = (seed + i * 7) % ordered.length;
    if (used.has(idx)) continue;
    used.add(idx);
    picked.push(ordered[idx]);
  }

  const items = picked.map((p, i) => ({
    no: i + 1,
    tag: "时政",
    text: p.text,
    detail: { title: p.raw },
  }));

  digestCache.date = today;
  digestCache.at = Date.now();
  digestCache.data = items;
  digestCache.error = null;
  return digestCache;
}
/* ------------------------------------------------------------------ */
/* 综合资讯流：时政（中国）/ 游戏 / 足球（全球）                       */
/* ------------------------------------------------------------------ */

const feedCache = { at: 0, data: null };

/** 游戏资讯：Google News 在国内不可达，改用机核 + IGN 中国 */
const GAME_FEEDS = ["https://www.gcores.com/rss", "https://www.ign.com.cn/rss"];

async function fetchGameNews() {
  const titles = [];
  for (const feed of GAME_FEEDS) {
    if (titles.length >= 10) break;
    try {
      titles.push(...(await fetchRssTitles(feed)));
    } catch {
      /* 单个源失败不影响其他 */
    }
  }

  const seen = new Set();
  const items = [];
  const ordered = [...titles].sort((a, b) => {
    const na = condenseTitle(a).natural ? 0 : 1;
    const nb = condenseTitle(b).natural ? 0 : 1;
    return na - nb;
  });
  for (const raw of ordered) {
    if (SAFE_BLOCK.some((w) => raw.includes(w))) continue;
    const { text, natural } = condenseTitle(raw);
    const len = [...text].length;
    if (len < 6 || len > 20) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    items.push({ text, raw, natural });
    if (items.length >= 3) break;
  }
  return items;
}

/** 全球足球：TheSportsDB 当日赛事（免费测试 key=123） */
async function fetchGlobalFootball() {
  const res = await fetch(
    `https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=${localDate()}&s=Soccer`,
    { headers: { Accept: "application/json", "User-Agent": "weather-server/1.0" }, signal: AbortSignal.timeout(12000) }
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const events = (json.events || []).filter((e) => e.strHomeTeam && e.strAwayTeam);
  if (!events.length) return [];

  return events.slice(0, 3).map((e) => {
    const hasScore = e.intHomeScore !== null && e.intHomeScore !== "";
    const score = hasScore ? `${e.intHomeScore}-${e.intAwayScore}` : "vs";
    return {
      text: cutText(`${e.strHomeTeam} ${score} ${e.strAwayTeam}`, 26),
      detail: { league: e.strLeague, time: e.strTime, status: e.strStatus },
    };
  });
}

/** 三路并行，任何一路失败不影响其他 */
async function buildFeed() {
  if (feedCache.data && Date.now() - feedCache.at < 5 * 60 * 1000) return feedCache;

  const [politics, games, football] = await Promise.allSettled([
    buildDigest().then((d) => d.data.map((x) => ({ text: x.text, raw: x.detail?.title }))),
    fetchGameNews(),
    fetchGlobalFootball(),
  ]);

  const take = (r) => (r.status === "fulfilled" ? r.value : []);

  feedCache.at = Date.now();
  feedCache.data = {
    updatedAt: new Date(feedCache.at).toISOString(),
    politics: take(politics),
    games: take(games),
    football: take(football),
    errors: [politics, games, football]
      .map((r, i) => (r.status === "rejected" ? `${["时政", "游戏", "足球"][i]}: ${r.reason?.message}` : null))
      .filter(Boolean),
  };
  return feedCache;
}

/* ------------------------------------------------------------------ */
/* 黄历 + 足球（聚合数据）                                             */
/* ------------------------------------------------------------------ */

const EXTRA = { almanacKey: "", footballKey: "", footballType: "jiangsu" };

function applyExtraEnv() {
  EXTRA.almanacKey = process.env.JUHE_KEY_ALMANAC || "";
  EXTRA.footballKey = process.env.JUHE_KEY_FOOTBALL || "";
  EXTRA.footballType = process.env.JUHE_FOOTBALL_TYPE || "jiangsu";
}

const extraCache = { date: "", at: 0, data: null };

async function juheJson(url) {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "weather-server/1.0" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.error_code && Number(json.error_code) !== 0) {
    throw new Error(`${json.reason || "调用失败"}（${json.error_code}）`);
  }
  return json;
}

/** 黄历里不需要展示的词（目前只去掉「美甲浴足」） */
const ALMANAC_BLOCK = ["美甲浴足"];
/** 老黄历 */
async function fetchAlmanac() {
  if (!EXTRA.almanacKey) throw new Error("未配置 JUHE_KEY_ALMANAC");
  const json = await juheJson(
    `https://v.juhe.cn/laohuangli/d?date=${localDate()}&key=${EXTRA.almanacKey}`
  );
  const r = json.result || {};
  const split = (s) => String(s || "").split(/\s+/).filter(Boolean);
  const pick = (s) => split(s).filter((x) => !ALMANAC_BLOCK.some((w) => x.includes(w)));
  return {
    yinli: r.yinli || "",
    wuxing: r.wuxing || "",
    chongsha: r.chongsha || "",
    yi: pick(r.yi),
    ji: pick(r.ji),
    yiAll: split(r.yi).length,
    jiAll: split(r.ji).length,
  };
}

/** 足球：全球当日赛事（TheSportsDB，免费 key 123） */
async function fetchFootball() {
  const res = await fetch(
    `https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=${localDate()}&s=Soccer`,
    { headers: { Accept: "application/json", "User-Agent": "weather-server/1.0" }, signal: AbortSignal.timeout(12000) }
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const events = (json.events || []).filter((e) => e.strHomeTeam && e.strAwayTeam);
  if (!events.length) throw new Error("今日无赛事");

  const pick = events[0];
  const hasScore = pick.intHomeScore !== null && pick.intHomeScore !== "";
  return {
    league: pick.strLeague || "全球足球",
    date: pick.dateEvent || localDate(),
    stage: pick.strEvent || "",
    status:
      { NS: "未开始", FT: "完赛", HT: "中场", "1H": "上半场", "2H": "下半场", PST: "延期", CANC: "取消" }[
        pick.strStatus
      ] || (hasScore ? "完赛" : "未开始"),
    team1: pick.strHomeTeam,
    team2: pick.strAwayTeam,
    score1: hasScore ? pick.intHomeScore : "",
    score2: hasScore ? pick.intAwayScore : "",
    total: events.length,
  };
}
/** 黄历 + 足球，按天缓存 */
async function buildExtras() {
  const today = localDate();
  if (extraCache.data && extraCache.date === today) return extraCache;

  const [alm, fb] = await Promise.allSettled([fetchAlmanac(), fetchFootball()]);
  extraCache.date = today;
  extraCache.at = Date.now();
  extraCache.data = {
    almanac: alm.status === "fulfilled" ? alm.value : { error: alm.reason?.message || "取数失败" },
    football: fb.status === "fulfilled" ? fb.value : { error: fb.reason?.message || "取数失败" },
  };
  return extraCache;
}

applyExtraEnv();

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                           */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function serveStatic(res, urlPath) {
  const rel = decodeURIComponent(urlPath === "/" ? "/index.html" : urlPath);
  const filePath = path.resolve(WEB_ROOT, "." + rel);

  // 防目录穿越
  if (!filePath.startsWith(WEB_ROOT)) {
    res.writeHead(403).end("Forbidden");
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("not a file");
    const ext = path.extname(filePath).toLowerCase();
    const data = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "Content-Length": data.length,
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // CORS 预检
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    });
    return res.end();
  }

  /* ---------------- 备忘录 ---------------- */
  if (url.pathname === "/api/memos" || url.pathname.startsWith("/api/memos/")) {
    const db = await loadMemos();
    const id = url.pathname.startsWith("/api/memos/")
      ? decodeURIComponent(url.pathname.slice("/api/memos/".length))
      : null;

    try {
      // 列表
      if (req.method === "GET" && !id) {
        return sendJson(res, 200, {
          ok: true,
          updatedAt: db.updatedAt,
          count: db.memos.length,
          memos: db.memos,
        });
      }

      // 新增
      if (req.method === "POST" && !id) {
        const body = await readJsonBody(req);
        const text = cleanText(body.text);
        if (!text) return sendJson(res, 400, { ok: false, error: "text 不能为空" });
        const now = new Date().toISOString();
        const memo = {
          id: newMemoId(),
          text,
          done: Boolean(body.done),
          createdAt: now,
          updatedAt: now,
        };
        db.memos.unshift(memo);
        await saveMemos();
        return sendJson(res, 201, { ok: true, memo });
      }

      const memo = db.memos.find((m) => m.id === id);
      if (!memo) return sendJson(res, 404, { ok: false, error: "备忘录不存在" });

      // 修改
      if (req.method === "PATCH") {
        const body = await readJsonBody(req);
        if ("text" in body) {
          const text = cleanText(body.text);
          if (!text) return sendJson(res, 400, { ok: false, error: "text 不能为空" });
          memo.text = text;
        }
        if ("done" in body) memo.done = Boolean(body.done);
        memo.updatedAt = new Date().toISOString();
        await saveMemos();
        return sendJson(res, 200, { ok: true, memo });
      }

      // 删除
      if (req.method === "DELETE") {
        db.memos = db.memos.filter((m) => m.id !== id);
        await saveMemos();
        return sendJson(res, 200, { ok: true, deleted: id, count: db.memos.length });
      }

      return sendJson(res, 405, { ok: false, error: `不支持的方法：${req.method}` });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 综合资讯流（时政 / 游戏 / 足球）
  if (url.pathname === "/api/feed") {
    try {
      const f = await buildFeed();
      return sendJson(res, 200, { ok: true, ...f.data });
    } catch (err) {
      return sendJson(res, 503, { ok: false, error: err.message });
    }
  }
  // 黄历 + 足球
  if (url.pathname === "/api/extras") {
    try {
      const data = await buildExtras();
      return sendJson(res, 200, {
        ok: true,
        date: data.date,
        almanac: data.data.almanac,
        football: data.data.football,
      });
    } catch (err) {
      return sendJson(res, 503, { ok: false, error: err.message });
    }
  }
  // 时政要闻（公开 RSS 聚合）
  if (url.pathname === "/api/politics" || url.pathname === "/api/digest") {
    try {
      const data = await buildDigest();
      return sendJson(res, 200, { ok: true, date: data.date, at: new Date(data.at).toISOString(), items: data.data });
    } catch (err) {
      return sendJson(res, 503, { ok: false, error: err.message });
    }
  }
  // 前端自动重载用：返回页面文件的修改时间
  if (url.pathname === "/api/version") {
    try {
      const info = await stat(path.join(WEB_ROOT, "index.html"));
      return sendJson(res, 200, { ok: true, mtime: info.mtimeMs, size: info.size });
    } catch {
      return sendJson(res, 200, { ok: false });
    }
  }
  if (url.pathname === "/api/weather") {
    // 缓存超过刷新周期时，按需补一次
    if (!cache.data || Date.now() - cache.fetchedAt > CONFIG.refreshMs) {
      await refreshWeather();
    }
    const age = cache.fetchedAt ? Date.now() - cache.fetchedAt : null;
    return sendJson(res, cache.data ? 200 : 503, {
      ok: Boolean(cache.data),
      cachedAt: cache.fetchedAt ? new Date(cache.fetchedAt).toISOString() : null,
      cacheAgeMs: age,
      refreshMs: CONFIG.refreshMs,
      error: cache.error,
      data: cache.data,
    });
  }

  if (url.pathname === "/api/health") {    const db = await loadMemos();
    return sendJson(res, 200, {
      ok: true,
      provider: CONFIG.provider,
      keyConfigured: CONFIG.provider === "juhe" ? Boolean(CONFIG.juheKey) : Boolean(CONFIG.key),
      host: CONFIG.host,
      location: CONFIG.location,
      lastSuccess: cache.fetchedAt ? new Date(cache.fetchedAt).toISOString() : null,
      lastError: cache.error,
      uptimeSec: Math.round(process.uptime()),
      memos: { count: db.memos.length, updatedAt: db.updatedAt, file: MEMO_FILE },
    });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end("Method Not Allowed");
    return;
  }

  return serveStatic(res, url.pathname);
});

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

server.listen(CONFIG.port, async () => {
  const db = await loadMemos();
  console.log("");
  console.log("  天气后端已启动");
  console.log(`  页面      http://127.0.0.1:${CONFIG.port}/`);
  console.log(`  天气接口  http://127.0.0.1:${CONFIG.port}/api/weather`);
  console.log(`  备忘录    http://127.0.0.1:${CONFIG.port}/api/memos   （当前 ${db.memos.length} 条）`);
  console.log(`  存储文件  ${MEMO_FILE}`);
  console.log(`  城市      ${CONFIG.location}`);
  console.log(`  数据源    ${CONFIG.provider === "juhe" ? "聚合数据 (juhe.cn)" : "和风天气"}`);
  console.log(`  API Host  ${CONFIG.provider === "juhe" ? "apis.juhe.cn" : CONFIG.host}`);
  console.log(`  刷新间隔  ${Math.round(CONFIG.refreshMs / 60000)} 分钟`);
  console.log(`  API Key   ${CONFIG.key ? "已配置" : "⚠ 未配置（在 server/.env 里填 QWEATHER_KEY）"}`);
  console.log("");
});

// 启动即拉一次，之后定时刷新
refreshWeather();
const timer = setInterval(refreshWeather, CONFIG.refreshMs);
timer.unref?.();

// .env 热更新：改完 Key 不用重启服务
try {
  let debounce = null;
  watch(path.join(__dirname, ".env"), { persistent: false }, () => {
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
      await loadEnv(true);
      applyEnv();
      cache.city = null; // 地点变了，城市名缓存作废
      console.log(`[${new Date().toLocaleTimeString("zh-CN")}] .env 已变更，重新加载并刷新天气`);
      await refreshWeather();
    }, 400);
  });
} catch {
  /* 文件不存在时忽略 */
}

process.on("SIGINT", () => {
  clearInterval(timer);
  server.close(() => process.exit(0));
});