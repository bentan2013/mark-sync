# Mark Sync

[English](README.md) | **简体中文**

一个轻量的 Chrome 扩展：网页划词高亮、批注，并通过**你自己的 WebDAV 服务器做本地优先同步**。不需要注册账号，不依赖任何云服务，也没有任何追踪。数据保存在你的浏览器里，以及你自己掌控的服务器上的普通 JSON 文件中。

## 功能

- **划词高亮**：选中文字后弹出小工具栏，可选 4 种颜色、写批注、复制。
- **原地编辑**：点击已有高亮，可改颜色、编辑批注或删除。有批注的高亮带虚线下划线，鼠标悬停即可查看批注。
- **精准还原**：刷新页面后高亮回到原位，动态渲染的页面（单页应用、懒加载内容）也能还原。
- **侧边栏大纲**：列出当前网页的所有标记，点击即可滚动定位；也可改色、编辑批注、删除，或一键复制为 Markdown。
- **资料库**：按标题、网址、标记内容、批注搜索所有标记过的网页，并按颜色筛选；支持导出 JSON / Markdown、导入 JSON。
- **多台电脑 WebDAV 同步**：自动双向同步。在一台电脑上删除的标记会正确同步到其他电脑，不会被别的电脑上的旧数据“复活”。
- **不打扰**：没有弹窗或新手引导提醒。高亮用 CSS Custom Highlight API 绘制，不修改网页 DOM；工具栏放在 Shadow DOM 里，与网页样式互相隔离。

## 安装（开发者模式加载）

1. 克隆或下载本仓库。
2. 打开 `chrome://extensions`，打开右上角的「开发者模式」。
3. 点「加载已解压的扩展程序」，选择 **`extension/`** 目录。
4. 首次安装会自动打开设置页：填写 WebDAV 地址、用户名、密码和远程目录，然后点「测试连接」→「保存」。
5. 已经打开的网页不用刷新就能使用。如需在本地 `file://` 页面使用，请在扩展详情里打开「允许访问文件网址」。

更新代码后，在 `chrome://extensions` 里点扩展卡片上的刷新按钮即可。

需要 Chrome 105 及以上版本（CSS Custom Highlight API），侧边栏功能需要 Chrome 114 及以上版本。

## 使用

| 操作 | 方法 |
|---|---|
| 高亮 | 选中文字 → 点颜色 |
| 高亮并写批注 | 选中文字 → 点 ✎（<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Enter</kbd> 保存，<kbd>Esc</kbd> 取消） |
| 改色 / 编辑 / 删除 | 点击已有高亮 |
| 快捷高亮 | <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> 用上次的颜色高亮选区（可在 `chrome://extensions/shortcuts` 修改） |
| 本页大纲 | 点击工具栏上的扩展图标，打开侧边栏 |
| 搜索全部标记 | 侧边栏 → 「资料库」 |

## 同步机制

- **本地优先**：所有修改立即写入 `chrome.storage.local`，约 1.5 秒后自动上传；离线时的修改会先排队，恢复联网后再上传。
- **拉取时机**：
  - 打开有标记的网页时；
  - 每 N 分钟（默认 10 分钟）全量同步一次，用 `PROPFIND` 列出远端文件，只下载 ETag 有变化的文件；
  - 点「立即同步」时。
- **存储格式**：`<远程目录>/pages/<域名>__<路径>__<哈希>.json`，每个网页一个格式化、可直接阅读的 JSON 文件。
- **冲突处理**：
  - 逐条高亮分别合并，以最后一次修改为准。
  - 删除操作会留下一条删除记录（`{id, deleted: true, updatedAt}`），因此其他电脑上的旧数据不会把它“复活”。
  - 上传时带 `If-Match`，两台电脑同时保存同一个文件也不会互相覆盖；遇到 `412` 时会重新下载、合并后再重试。
- **兼容性**：使用标准 WebDAV 方法（`PROPFIND`、`GET`、`PUT`、`MKCOL`、`DELETE`），自动化测试针对 Apache `mod_dav`。其他常见服务的地址示例：
  - Nextcloud：`https://<主机>/remote.php/dav/files/<用户名>/`；
  - 坚果云：`https://dav.jianguoyun.com/dav/`，密码请使用「第三方应用管理」里生成的应用密码。

单个网页文件示例：

```json
{
  "schema": "mark-sync/page@1",
  "key": "https://example.com/article",
  "url": "https://example.com/article?id=42",
  "title": "示例文章",
  "createdAt": 1765269990000,
  "updatedAt": 1765270000000,
  "highlights": [
    {
      "id": "6f1c2e4a-8b1d-4c3e-9a57-2d0f5b7e9c11",
      "color": "green",
      "note": "核心观点",
      "text": "数据首先保存在用户自己的设备上",
      "anchor": { "exact": "数据首先保存在用户自己的设备上", "prefix": "…", "suffix": "…", "start": 120, "end": 151 },
      "createdAt": 1765269990000,
      "updatedAt": 1765270000000
    },
    { "id": "b2e7…", "deleted": true, "createdAt": 1765260000000, "updatedAt": 1765268000000 }
  ]
}
```

## 隐私

- 除了你自己配置的 WebDAV 服务器，扩展不会向任何地方发送数据。
- WebDAV 账号密码只保存在你本机的 `chrome.storage.local` 里。
- 没有统计分析，不加载远程代码，也不使用第三方服务。

## 开发

纯 JavaScript（Manifest V3、ES 模块），没有构建步骤，也没有运行时依赖。

```
extension/
  manifest.json
  background.js        后台 Service Worker：存储、同步调度、消息处理
  content/anchor.js    文本引用 + 位置锚定
  content/main.js      划词工具栏、高亮渲染、DOM 变化后重新定位
  lib/                 存储、合并模型、WebDAV 客户端、同步引擎
  sidepanel/ library/ options/ ui/
test/                  单元测试、双设备同步测试、端到端测试
```

```bash
npm test          # 单元测试 + 双设备同步测试（内存 WebDAV；本机有 Apache mod_dav 时也会跑一遍）
npm run test:e2e  # 端到端测试：用两个真实浏览器
```

- 如果本机有 `/usr/sbin/httpd` 及 `mod_dav_fs`（macOS 自带），同步测试会针对真实的 Apache `mod_dav` 服务器再跑一遍；否则跳过这部分用例。
- 端到端测试需要 [puppeteer](https://pptr.dev) 及其自带的 Chrome for Testing，因为正式版 Chrome 已不支持 `--load-extension`。可以用 `npm install --no-save puppeteer` 安装，或用 `PUPPETEER_DIR` 指向已有的安装目录。设置 `E2E_SHOTS=<目录>` 可以保存截图，设置 `HEADFUL=1` 可以显示浏览器窗口。
- 需要重新生成图标时，运行 `npm run icons`。

## 许可证

[MIT](LICENSE)
