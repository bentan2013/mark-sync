# Mark Sync

**English** | [简体中文](README.zh-CN.md)

A lightweight Chrome extension for highlighting and annotating web pages, with **local-first sync over your own WebDAV server**. No account, no cloud service, no tracking. Your data lives in your browser and in plain JSON files on a server you control.

## Features

- **Highlight on selection**: select text, and a small toolbar appears. Choose from 4 colors, add a note, or copy.
- **Edit in place**: click an existing highlight to change its color, edit its note, or delete it. Hover over a highlight with a note (dotted underline) to read the note.
- **Accurate restore**: highlights come back in the right place after a reload, including on dynamically rendered pages (SPAs, lazy-loaded content).
- **Side panel outline**: lists every highlight on the current page. Click one to scroll to it. You can recolor, edit notes, delete, or copy everything as Markdown.
- **Library**: search all your marked pages by title, URL, highlighted text, or note, and filter by color. Export to JSON or Markdown, or import JSON.
- **WebDAV sync across computers**: automatic two-way sync. A deletion on one machine propagates correctly instead of being brought back by another machine's stale copy.
- **Non-intrusive**: no popups or onboarding nags. Highlights are drawn with the CSS Custom Highlight API, so the page's DOM is never modified, and the toolbar is style-isolated in a Shadow DOM.

## Install (load unpacked)

1. Clone or download this repository.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the **`extension/`** folder.
4. The settings page opens on first install. Enter your WebDAV URL, username, password, and remote folder, then click **测试连接** (Test connection) and **保存** (Save).
5. Pages that are already open work without a reload. To use it on local `file://` pages, enable **Allow access to file URLs** in the extension's details.

After pulling new code, click the reload button on the extension card in `chrome://extensions`.

Requires Chrome 105+ for the CSS Custom Highlight API and Chrome 114+ for the side panel.

> The interface is currently in Chinese. The labels in **bold** below give the English meaning.

## Usage

| Action | How |
|---|---|
| Highlight | Select text, then click a color |
| Highlight with a note | Select text, then click ✎ (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Enter</kbd> saves, <kbd>Esc</kbd> cancels) |
| Edit / recolor / delete | Click an existing highlight |
| Quick highlight | <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> highlights the selection with the last used color (change it at `chrome://extensions/shortcuts`) |
| Page outline | Click the extension icon to open the side panel |
| Search everything | Side panel, then **资料库** (Library) |

## How sync works

- **Local first**: every change is written to `chrome.storage.local` immediately and uploaded about 1.5 s later. Changes made offline are queued and uploaded when you're back online.
- **When it pulls**:
  - when you open a page that has highlights;
  - a full sync every N minutes (default 10), using `PROPFIND` and downloading only files whose ETag changed;
  - whenever you click **立即同步** (Sync now).
- **Storage layout**: `<remote folder>/pages/<host>__<path>__<hash>.json`. Each page is one human-readable JSON file.
- **Conflict resolution**:
  - Each highlight is merged separately, and the most recent edit wins.
  - A deletion leaves a tombstone (`{id, deleted: true, updatedAt}`), so an old copy on another machine cannot resurrect it.
  - Writes use `If-Match`, so two machines saving the same file at the same time can't overwrite each other. On `412 Precondition Failed`, the extension fetches the file again, merges, and retries.
- **Compatibility**: only standard WebDAV methods are used (`PROPFIND`, `GET`, `PUT`, `MKCOL`, `DELETE`). The automated tests run against Apache `mod_dav`. Example URLs for other common servers:
  - Nextcloud: `https://<host>/remote.php/dav/files/<user>/`;
  - Jianguoyun (坚果云): `https://dav.jianguoyun.com/dav/`, using an app password.

Example page file:

```json
{
  "schema": "mark-sync/page@1",
  "key": "https://example.com/article",
  "url": "https://example.com/article?id=42",
  "title": "Example article",
  "createdAt": 1765269990000,
  "updatedAt": 1765270000000,
  "highlights": [
    {
      "id": "6f1c2e4a-8b1d-4c3e-9a57-2d0f5b7e9c11",
      "color": "green",
      "note": "key idea",
      "text": "data lives on the user's own device first",
      "anchor": { "exact": "data lives on the user's own device first", "prefix": "…", "suffix": "…", "start": 120, "end": 161 },
      "createdAt": 1765269990000,
      "updatedAt": 1765270000000
    },
    { "id": "b2e7…", "deleted": true, "createdAt": 1765260000000, "updatedAt": 1765268000000 }
  ]
}
```

## Privacy

- Nothing is sent anywhere except the WebDAV server you configure.
- Your WebDAV credentials are stored in `chrome.storage.local` on your machine.
- There are no analytics, no remote code, and no third-party services.

## Development

Plain JavaScript (Manifest V3, ES modules). No build step and no runtime dependencies.

```
extension/
  manifest.json
  background.js        service worker: storage, sync scheduling, messaging
  content/anchor.js    text-quote + position anchoring
  content/main.js      selection toolbar, rendering, re-anchoring on DOM changes
  lib/                 store, merge model, WebDAV client, sync engine
  sidepanel/ library/ options/ ui/
test/                  unit, two-device sync, and end-to-end tests
```

```bash
npm test          # unit tests + two-device sync tests (in-memory WebDAV, and Apache mod_dav if available)
npm run test:e2e  # end-to-end tests with two real browsers
```

- The sync tests run against a real Apache `mod_dav` server when `/usr/sbin/httpd` with `mod_dav_fs` is available. That is the case on stock macOS. Otherwise those cases are skipped.
- The end-to-end tests need [puppeteer](https://pptr.dev) and its bundled Chrome for Testing, because branded Chrome no longer supports `--load-extension`. Install it with `npm install --no-save puppeteer`, or point `PUPPETEER_DIR` at an existing installation. Set `E2E_SHOTS=<dir>` to save screenshots, or `HEADFUL=1` to watch the browser.
- To regenerate the icons, run `npm run icons`.

## License

[MIT](LICENSE)
