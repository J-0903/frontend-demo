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

### 综合资讯流 `GET /api/feed`

三路数据并行抓取，任何一路失败不影响其他，整体缓存 5 分钟：

| 频道 | 来源 | 说明 |
| --- | --- | --- |
| `politics` 时政 | 人民网时政 RSS（中新网备用） | 只取中国时政，每条 ≤20 字 |
| `games` 游戏 | 机核 + IGN 中国 RSS | Google News 在国内不可达，改用这两个源 |
| `football` 足球 | TheSportsDB（`eventsday.php?s=Soccer`，免费 key `123`） | 全球当日赛事、比分 |

```json
{
  "ok": true,
  "updatedAt": "2026-12-13T03:45:00.000Z",
  "politics": [{ "text": "法治力量护航民营经济高质量发展", "raw": "..." }],
  "games": [{ "text": "高朋满座，核周报 12.12", "raw": "..." }],
  "football": [{ "text": "Bodø/Glimt vs Sarpsborg 08", "detail": { "league": "Norwegian Eliteserien" } }]
}
```

前端轮播规则（在 `prototype/index.html` 里改常量即可）：

- 5 分钟一个周期，**只在每轮前 1 分钟显示**（`SHOW_MS`）
- 显示期间每 20 秒切换频道：时政 → 游戏 → 足球（`SLIDE_MS`）
- 数据每 5 分钟刷新一次
- 导出静态图（`#shot`）时固定显示时政，方便出图
