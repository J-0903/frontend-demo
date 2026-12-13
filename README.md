# frontend-demo

前端练习仓库，包含三部分：

| 目录 | 内容 |
| --- | --- |
| 根目录 | 最初的静态小页面：原生 HTML + CSS + JS，零依赖 |
| `prototype/` | **学习桌面原型**：9:16 黑底仪表盘，含标注版、静态预览图 |
| `server/` | **零依赖 Node 后端**：和风天气代理 + 备忘录 API，同时托管 `prototype/` |

## 本地运行

```bash
cd server
cp .env.example .env     # 填入 QWEATHER_KEY / QWEATHER_HOST
npm start                # → http://127.0.0.1:3000/
```

页面会自动加载实时天气（每 5 分钟刷新一次），并支持备忘录增删改查。
改动 `prototype/index.html` 后浏览器会自动重载，无需手动刷新。

## 在线预览

- 静态小页面：<https://j-0903.github.io/frontend-demo/>
- 学习桌面原型：<https://j-0903.github.io/frontend-demo/prototype/>

> GitHub Pages 只有静态文件，没有后端，因此线上版天气显示占位、备忘录不可用；完整效果需要本地运行 `server/`。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/weather` | 缓存 5 分钟的天气数据 |
| GET | `/api/health` | 服务诊断 |
| GET | `/api/version` | 页面文件版本（前端自动重载用） |
| GET | `/api/politics` | 时政要闻三条（公开 RSS，无需 Key，每条 ≤20 字） |
| GET | `/api/extras` | 今日黄历 + 最近足球比分 |
| GET/POST | `/api/memos` | 备忘录列表 / 新增 |
| PATCH/DELETE | `/api/memos/:id` | 备忘录修改 / 删除 |

详见 [server/README.md](server/README.md)。
