# My Tomato · PWA 版（可安装 · 可离线）

这是在 `My_Tomato_V1.2.6_任务管理优化版.html` 外面套的一层 PWA 外壳，**应用代码一行没改**，只多了：
manifest、Service Worker、图标，以及 `index.html` 里的 7 行 head 声明 + 12 行 SW 注册代码。

## 目录结构

**扁平版**：所有文件都放在同一层目录，**没有子文件夹**，方便在 iPad / 手机浏览器里多选一次就上传完。

```
index.html             ← 应用本体（= 单文件版 + PWA 注入）
manifest.webmanifest   ← 应用名 / 图标 / 主题色 / 启动方式
sw.js                  ← 离线缓存（导航/manifest 网络优先，静态资源 stale-while-revalidate）
icon-180.png           ← iOS 桌面图标
icon-192.png           ← Android / Chrome 必需
icon-512.png           ← 启动画面 / 高清
maskable-512.png       ← Android 自适应图标（内容留 80% 安全区）
icon-1024.png          ← 备用高清
README.md
```

共 9 个文件，全部放仓库根目录即可，**不要建任何子文件夹**。

## 三种部署方式（任选其一，必须 HTTPS）

**1. GitHub Pages（最省事）**
新建仓库 → 把这 9 个文件全部传到根目录 → Settings → Pages → Source 选 `main / (root)` →
访问 `https://<用户名>.github.io/<仓库名>/`。

**2. Cloudflare Pages / Netlify / Vercel**
把整个文件夹拖进去，或一次性多选这 9 个文件上传，无需构建命令。

**3. 自己的服务器 / 校园内网**
把文件夹放到任意静态目录，确保是 `https://`（或 `http://localhost`）。
用 Nginx 时建议补一条：`types { application/manifest+json webmanifest; }`，避免 manifest 被当成二进制。

**本地测试**
```bash
cd MyTomato_PWA_扁平版
python3 -m http.server 8080
# 打开 http://localhost:8080/
```
localhost 被视为安全源，Service Worker 可以正常注册（`file://` 打开则不会，代码里已自动跳过）。

## 安装到手机

- **iPhone（Safari）**：打开网址 → 分享 → 「添加到主屏幕」→ 从桌面图标启动，无 Safari 上下栏，全屏独立窗口。
- **Android（Chrome）**：打开网址 → 右上角菜单 → 「安装应用」或「添加到主屏幕」。
- **桌面 Chrome/Edge**：地址栏右侧出现安装图标，点一下就是独立窗口。

## 数据注意事项（重要）

1. **数据跟着「来源」走**。`file://` 打开、`http://localhost:8080`、`https://xxx.github.io/mytomato/` 是三个互不相通的存储空间。
   **第一次换成线上地址前，务必先在旧环境里「设置 → 导出数据」，再到新环境「导入」。**
2. **上线后不要改域名、目录或端口**，否则等于换了一个 localStorage。
3. iOS 上「添加到主屏幕」的网站一般不受“7 天不用清理脚本存储”限制，但 `navigator.storage.persist()` 只是“请求”，系统仍可能回收 —— **建议每周导出一次 JSON**。
4. 微信/QQ/豆包等内置浏览器**不支持安装 PWA**，必须用 Safari / Chrome 打开。

## 更新应用

- 只改内容：直接覆盖 `index.html` 即可。导航请求走**带超时（3 秒）的网络优先**：拿到新版会同时写入离线缓存；服务器报错、超时或断网时回退到缓存版，不会被错误页或旧缓存卡住。
- 改了 manifest：manifest 同样走网络优先，下次打开即生效。改了图标：静态资源走 stale-while-revalidate，先用缓存、后台更新，下次打开是新版。
- 改了 `sw.js` 本身：把 `CACHE = 'mytomato-r4'` 的版本号 +1（如改成 `r5`）再部署；页面检测到新版 Service Worker 时会提示刷新，计时中请等本轮结束再刷新。
- Service Worker 注册失败时页面会提示“离线功能未启用”，在线使用不受影响。

## 已验证 / 未验证

已在 **Chromium（localhost）** 上实测通过 28 项：

- manifest / 4 个图标均 200，字段完整（name、start_url、scope、display=standalone、192+512+maskable）
- Service Worker 注册 → activated → 接管页面；当时缓存键为 `mytomato-r1`（当前为 `mytomato-r4`），预缓存 6 个文件（首页只缓存 `index.html` 一个入口，不再与 `./` 重复）
- **断网后刷新仍能打开**，任务列表、计时页正常渲染，localStorage 数据仍在
- 新建任务、多行内容展开、计时走时均正常
- 只有一个 `theme-color`（未重复注入），iOS 独立模式 meta 齐全
- 全程 0 个 JS 报错

**未验证（如实说明）**：

- 未在 iPhone / Android **真机**上安装测试（安装入口、图标圆角、启动画面、状态栏样式需真机确认）。
- 未在真实 HTTPS 证书环境验证（测试用 localhost，属同一安全等级但域名/证书链不同）。
- 未做 Lighthouse 全项跑分。

## 与单文件版的关系

`../My_Tomato_V1.2.6_任务管理优化版.html` 是**可单文件分发**的版本（发微信/发 U 盘给同学用），
`MyTomato_PWA_扁平版/index.html` 是**部署上线**的版本。两者差异只有 head 里 7 行 PWA 声明 + 末尾 12 行 SW 注册代码 + 图标路径前缀。

以后要改功能，建议改 PWA 版这份 → 再删掉那两段 PWA 代码导出一份单文件版，避免两份逻辑漂移。

## 自动安排（极简计划）

设置页「学习计划（自动安排）」预置四科（数学二、英语二、自动控制原理、政治）与每日配比：默认每天 360 分钟、初试 2027-12-18、期末冲刺期至 2027-01-05（冲刺配比自控 210 / 数学 120 / 英语 30，之后自动切日常配比数学 180 / 英语 90 / 自控 90；政治配比为 0 表示未启用，改成大于 0 即加入）。点「一键生成接下来 14 天计划」会按配比生成灵活计划，跨越冲刺结束日时分段配比；科目与阶段任务自动创建/复用，重复点击不重复生成，也不会覆盖或删除已有计划。首页「今日计划」按科目分组展示，可直接去专注（关联计划结算）、标记完成/跳过；逾期未完成计划可一键顺延到今天（旧计划标记跳过保留历史）。计划设置保存在 `settings.plan` 并随 JSON 备份导出，旧备份无此字段时自动补默认值。

## 回归测试

`tests/run-tests.js` 是无依赖的 Node 回归测试（提取 `index.html` 内嵌脚本，在 vm 中以 DOM/localStorage stub 运行，另含 Service Worker 逻辑测试）：

```bash
node tests/run-tests.js
```

