# Frontend Demo

一个最基础的前端项目：纯 **HTML + CSS + JavaScript**，零依赖、无构建步骤。

## 快速开始

直接用浏览器打开 `index.html` 即可。

如果想用本地服务器（推荐，避免个别浏览器对 `file://` 的限制）：

```bash
# 任选一种
npx serve .
python -m http.server 8000
```

然后访问 <http://localhost:8000>。

## 目录结构

```
frontend-demo/
├── index.html   # 页面结构
├── styles.css   # 样式与主题变量
├── main.js      # 交互逻辑
├── .gitignore
└── README.md
```

## 功能

- 计数器：点击按钮累加，刷新后仍保留（localStorage）
- 深色 / 浅色主题切换，自动跟随系统偏好
- 响应式布局，支持手机与桌面
- 键盘可访问，尊重 `prefers-reduced-motion`

## 部署到 GitHub Pages

1. 打开仓库 **Settings → Pages → Build and deployment**。
2. **Source** 选择 **Deploy from a branch**，分支选 `main`、目录选 `/ (root)`，保存。
3. 等一两分钟，访问 `https://<你的用户名>.github.io/frontend-demo/` 即可看到页面。

## 许可

MIT
