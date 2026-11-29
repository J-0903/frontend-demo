// 一个简单的前端示例：计数器 + 深色模式，状态保存在 localStorage 中。

const STORAGE_KEYS = {
  count: "frontend-demo:count",
  theme: "frontend-demo:theme",
};

const countEl = document.getElementById("count");
const counterBtn = document.getElementById("counter");
const themeBtn = document.getElementById("theme-toggle");
const themeIcon = themeBtn.querySelector(".theme-icon");
const yearEl = document.getElementById("year");

/** 读取 localStorage，解析失败时回退到默认值 */
function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 写入 localStorage，失败时静默忽略（隐私模式等场景） */
function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

// ---------- 计数器 ----------
let count = Number(read(STORAGE_KEYS.count, 0)) || 0;

function renderCount() {
  countEl.textContent = String(count);
}

counterBtn.addEventListener("click", () => {
  count += 1;
  renderCount();
  write(STORAGE_KEYS.count, count);
});

renderCount();

// ---------- 主题 ----------
function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = theme;
  themeIcon.textContent = isDark ? "☀️" : "🌙";
  themeBtn.setAttribute("aria-label", isDark ? "切换浅色模式" : "切换深色模式");
}

const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
applyTheme(read(STORAGE_KEYS.theme, prefersDark ? "dark" : "light"));

themeBtn.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  write(STORAGE_KEYS.theme, next);
});

// ---------- 页脚年份 ----------
yearEl.textContent = String(new Date().getFullYear());
