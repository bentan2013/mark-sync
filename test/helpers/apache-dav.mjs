// 启动本机 Apache httpd（mod_dav）作为真实 WebDAV 服务器，用于测试。
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

export const USER = 'alice';
export const PASS = 'p@ss 中文';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export function apacheAvailable() {
  return existsSync('/usr/sbin/httpd') && existsSync('/usr/libexec/apache2/mod_dav_fs.so') && existsSync('/usr/sbin/htpasswd');
}

export async function startApacheDav() {
  const dir = mkdtempSync(join(tmpdir(), 'mark-sync-dav-'));
  const www = join(dir, 'www');
  mkdirSync(join(www, 'dav'), { recursive: true });
  const port = await freePort();
  execFileSync('/usr/sbin/htpasswd', ['-bc', join(dir, 'htpasswd'), USER, PASS], { stdio: 'ignore' });
  const mods = ['mpm_prefork', 'unixd', 'authn_file', 'authn_core', 'authz_user', 'authz_core', 'auth_basic', 'dav', 'dav_fs', 'mime'];
  const conf = `ServerRoot "/usr"
ServerName 127.0.0.1
Listen 127.0.0.1:${port}
${mods.map((m) => `LoadModule ${m}_module libexec/apache2/mod_${m}.so`).join('\n')}
PidFile "${dir}/httpd.pid"
ErrorLog "${dir}/error.log"
LogLevel warn
StartServers 2
DocumentRoot "${www}"
DAVLockDB "${dir}/DavLock"
<Directory "${www}">
  Dav On
  AuthType Basic
  AuthName "dav"
  AuthUserFile "${dir}/htpasswd"
  Require valid-user
</Directory>
`;
  writeFileSync(join(dir, 'httpd.conf'), conf);
  // httpd 关闭时会向整个进程组发信号，必须放到独立进程组，否则会连带杀死测试进程
  const proc = spawn('/usr/sbin/httpd', ['-f', join(dir, 'httpd.conf'), '-DFOREGROUND'], { stdio: 'ignore', detached: true });
  const url = `http://127.0.0.1:${port}/dav/`;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(url, { method: 'PROPFIND', headers: { Depth: '0' } });
      if (r.status === 401) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
    if (i === 49) {
      proc.kill();
      throw new Error('httpd failed to start: ' + (existsSync(join(dir, 'error.log')) ? readFileSync(join(dir, 'error.log'), 'utf8') : ''));
    }
  }
  return {
    url,
    root: join(www, 'dav'),
    webdav: (dirName = 'mark-sync') => ({ url, username: USER, password: PASS, dir: dirName }),
    async stop() {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
