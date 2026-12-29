# 字体文件（tour，v5.8.1）

三族全部 OFL 授权、自托管；构建时 Vite 原样拷到 `dist/fonts/`（`public/` 是默认 publicDir）。

| 文件 | 字节 | 来源 | 用途 |
| --- | --- | --- | --- |
| `noto-serif-sc-600-subset.woff2` | 276,784 | Noto Serif SC 600（@expo-google-fonts/noto-serif-sc 0.4.4）→ 本仓字符集子集 | 版面标题（`h1` / `.art-title` / `.page-head h2` / `.whl-masthead h2`） |
| `inter-latin.woff2` | 48,444 | @fontsource-variable/inter 5.2.5，wght 100–900 | 正文西文（latin 片，首屏 preload） |
| `inter-latin-ext.woff2` | 74,328 | 同上 | 正文西文重音字符（š/đ/ł 等，按 unicode-range 懒加载） |
| `jbmono-latin.woff2` | 40,404 | @fontsource-variable/jetbrains-mono 5.2.5，wght 100–800 | 数字（比分/统计/时间码） |
| `jbmono-latin-ext.woff2` | 15,196 | 同上 | 数字层的重音字符（少见） |

`OFL-*.txt` 是对应上游许可证原文，随字体一起分发。

## 分享卡中文字体（Noto Sans SC，仅 Canvas 使用）

- 位置：`public/fonts/noto-sans-sc-v41/`，101 个 woff2 分片，合计 4,500,544 字节（约 4.5MB）。
- 来源：Google Fonts CSS2 API（`family=Noto+Sans+SC:wght@400..700&display=swap`，v41），可变字重 400–700；
  分片文件名沿用 URL 尾部数字（如 `4.woff2`），4 个非数字尾部按文字系统命名为
  `cyrillic.woff2` / `vietnamese.woff2` / `latin-ext.woff2` / `latin.woff2`。
- 许可证：SIL Open Font License 1.1，见 `OFL-NotoSansSC.txt`。
- 样式：`public/fonts/noto-sans-sc.css`，101 条 `@font-face`，family 改名 `WHL Share Sans`（避免与网页字体栈冲突），
  保留原始 `unicode-range` / `font-weight: 400 700` / `font-display: swap`，URL 指向本地 `/fonts/noto-sans-sc-v41/<n>.woff2`。
- 加载方式：**按需**动态注入 `/fonts/noto-sans-sc.css`，由 `src/lib/share.ts` 按分享卡实际文本调用
  `document.fonts.load` 触发所需分片；不随网页首屏加载，网页 `--font-sans` 与正文样式不使用该字体。
- 缓存：`public/_headers` 为 `/fonts/noto-sans-sc-v41/*` 设 `public, max-age=31536000, immutable`
  （并用 `! Cache-Control` 脱离上层 `/*` 的 `no-cache`，否则两值拼接会让 `immutable` 失效）。
- 升级规则：上游出新版本 ⇒ 新建版本号目录（如 `noto-sans-sc-v42/`）+ 新增对应的 `_headers` 规则 + 重新生成
  `noto-sans-sc.css`；**绝不原地覆盖**已发布版本目录里的文件（URL 靠版本号保不可变）。

## 再生成宋体子集

字符集口径：`src` / `worker` / `shared` 源码全文 + `index.html` + 生产 20 支球队名 + `0x20–0x24F`
+ 常用中文标点（`tests`、`migrations` 不扫）。源码注释里的字也会带进来——宁宽勿窄，
标题掉字比多 20KB 难看。

```bash
pip install fonttools brotli
python scripts/build-fonts.py
```

脚本把上游 TTF 缓存到 `scripts/.font-cache/`（已 gitignore）。改版后请更新本表字节数与
`memory/plan-v5.8.1-font-scheme.md` 的数字。

## 两条硬约束

1. 宋体子集只有 **600** 一档：标题规则必须带 `font-synthesis-weight: none`，否则写 700 会被浏览器
   合成假粗（中文会糊）。
2. 子集外的字（生僻人名、罕见标点）会逐字回退到系统宋体（`Songti SC` / `SimSun`）——可见的粗细
   差异，属于可接受降级；若某字长期出现在标题里，把它补进脚本字符集后重跑。
