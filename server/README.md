# 天气后端（和风天气）

零依赖 Node 服务：定时拉取和风天气，缓存 5 分钟，供前端调用。

## 启动

```bash
cd server
npm start
```

默认地址 <http://127.0.0.1:3000/>，会自动托管 `../prototype` 的前端页面。

## 配置

复制 `.env.example` 为 `.env`，填上 Key：

| 变量 | 说明 |
| --- | --- |
| `QWEATHER_KEY` | 控制台 → 项目管理 → 创建凭据 → **API KEY** |
| `QWEATHER_HOST` | 控制台 → 设置 → **API Host**，形如 `abcdefg.re.qweatherapi.com`；老账号可用 `devapi.qweather.com` |
| `QWEATHER_LOCATION` | 城市 LocationID，北京 `101010100` |
| `QWEATHER_LOCATION_NAME` | 可选，直接写城市名省一次查询 |
| `PORT` | 端口，默认 3000 |
| `REFRESH_MS` | 刷新间隔，默认 `300000`（5 分钟） |

`.env` 改动会被监听，**保存后自动重新加载并刷新，不用重启服务**。

## 接口

### `GET /api/weather`

```json
{
  "ok": true,
  "cachedAt": "2026-12-06T02:31:00.000Z",
  "cacheAgeMs": 1200,
  "refreshMs": 300000,
  "error": null,
  "data": {
    "city": "北京",
    "location": "101010100",
    "now": { "temp": 3, "feelsLike": 1, "text": "晴", "icon": "100", "humidity": 32, "windDir": "西北风", "windScale": "3" },
    "daily": [
      { "date": "2026-12-06", "tempMax": 6, "tempMin": -3, "textDay": "晴", "textNight": "晴" }
    ]
  }
}
```

失败时返回 `503`，`error` 里是中文原因（Key 无效 / 超限 / 未配置等）。

### `GET /api/health`

只返回诊断信息，不触发外部请求。

### 备忘录 `/api/memos`

存储文件：`server/data/memo.json`（首次启动自动创建，原子写入）。结构：

```json
{
  "version": 1,
  "updatedAt": "2026-12-06T03:11:32.636Z",
  "memos": [
    { "id": "m_xxx", "text": "数学错题二刷", "done": false, "createdAt": "...", "updatedAt": "..." }
  ]
}
```

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/memos` | 列出全部，返回 `{ ok, updatedAt, count, memos }` |
| POST | `/api/memos` | 新增，body `{ "text": "内容" }`，返回 201 + `memo` |
| PATCH | `/api/memos/:id` | 修改，body 可含 `text` / `done` |
| DELETE | `/api/memos/:id` | 删除，返回 `{ ok, deleted, count }` |

约定：`text` 必填、自动 trim、最长 200 字；`id` 由服务端生成；列表按新增倒序（新在前）。

## 刷新策略

- 启动时立刻拉一次
- 之后每 5 分钟拉一次（`REFRESH_MS`）
- 前端也会每 5 分钟请求一次 `/api/weather`；若缓存过期，接口会顺手触发一次刷新
- 前端挂了不影响后端；后端挂了前端保留上一次的数字并给出提示

## 注意

- `.env` 已在 `.gitignore` 里，不要提交
- 免费订阅有每日调用额度，5 分钟一次约 288 次/天，`weather/now` + `weather/3d` 合计 576 次，够用
- **接口路径**：天气走 `/v7/weather/now`、`/v7/weather/3d`；城市查询在新 Host（`*.qweatherapi.com`）上是 `/geo/v2/city/lookup`，老公共域名是 `/v2/city/lookup`
- **认证方式**：当前用的是 API KEY（`X-QW-Api-Key` 请求头 + `key` 查询参数双发）。控制台公告：2027-01-01 起 API KEY 方式会受限流约束，届时可切到 JWT（后台代码里预留了位置）

### 时政要闻 `GET /api/politics`

从公开 RSS 抓取时政新闻，产出三条、每条 ≤20 字、适合 14–20 岁阅读，按天缓存。

| 项 | 说明 |
| --- | --- |
| 数据源 | 人民网时政频道 RSS（主）、中新网滚动新闻（备） |
| 是否需要 Key | 否 |
| 条数 | 3 条，同日固定，跨天轮换 |
| 长度 | 每条 8–20 字，优先选能自然断句的完整句，不做硬截断 |
| 过滤 | 跳过含负面词（自杀/暴力/赌博等）与无关词（美甲）的标题 |
| 兼容 | `/api/digest` 仍可用，指向同一份数据 |

```json
{
  "ok": true,
  "date": "2026-12-13",
  "items": [
    { "no": 1, "tag": "时政", "text": "法治力量护航民营经济高质量发展" },
    { "no": 2, "tag": "时政", "text": "听习近平讲作风故事⑦丨114个字的碑文" },
    { "no": 3, "tag": "时政", "text": "文脉华章丨总书记心中“最宝贵的东西”" }
  ]
}
```

### 黄历 / 足球 `GET /api/extras`

用聚合数据的两个接口（各需独立 Key）：

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `almanac` | `v.juhe.cn/laohuangli/d` | 农历、五行、冲煞、宜/忌列表；**已过滤美容/婚丧/农事等与 14–20 岁无关的词**（美甲浴足、理发、开光、祭祀、嫁娶、安葬、破土等），前端取前 4 个展示 |
| `football` | `apis.juhe.cn/fapig/football/query` | 最近一场比分，含联赛名、阶段、状态 |

```json
{
  "ok": true,
  "date": "2026-12-13",
  "almanac": { "yinli": "丙午(马)年冬月初五", "wuxing": "石榴木", "chongsha": "冲兔煞东", "yi": ["房屋清洁"], "ji": ["交易"] },
  "football": { "league": "江苏省城市足球联赛", "date": "2026-10-31", "stage": "决赛", "status": "完赛", "team1": "无锡队", "team2": "常州队", "score1": "2", "score2": "1" }
}
```

按天缓存；某个源失败只影响对应区块，另一边照常返回。
