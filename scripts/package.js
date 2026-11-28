// Builds the renderer and packages Glide for this OS: out/Glide-win32-x64 or out/Glide-linux-x64.
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const LINUX = process.platform === 'linux';

// Runtime dependencies (and theirs), as installed: everything else in node_modules is build-time.
function productionModules() {
  const out = execSync('npm ls --omit=dev --all --parseable', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return new Set(out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(ROOT + path.sep))
    .map((l) => '/' + path.relative(ROOT, l).split(path.sep).join('/')).filter((p) => p.startsWith('/node_modules/')));
}

(async () => {
  const { packager } = await import('@electron/packager');
  console.log('› building renderer');
  execSync('node node_modules/vite/bin/vite.js build --config vite.config.mjs', { cwd: ROOT, stdio: 'inherit' });

  const keepTop = new Set(['dist', 'electron', 'assets', 'node_modules', 'package.json']);
  const modules = productionModules();
  const keepModule = (p) => {
    if (p === '/node_modules') return true;
    for (const m of modules) if (p === m || p.startsWith(m + '/') || m.startsWith(p + '/')) return true;
    return false;
  };

  console.log('› packaging');
  const out = await packager({
    dir: ROOT,
    out: path.join(ROOT, 'out'),
    overwrite: true,
    platform: LINUX ? 'linux' : 'win32',
    arch: 'x64',
    name: 'Glide',
    executableName: LINUX ? 'glide' : 'Glide',
    appVersion: require(path.join(ROOT, 'package.json')).version,
    icon: path.join(ROOT, 'assets', LINUX ? 'icon.png' : 'icon.ico'),
    asar: { unpack: '{**/*.node,**/helper/*.exe}' },
    prune: false,
    ignore: (p) => {
      if (!p) return false;
      const top = p.split('/')[1];
      if (!keepTop.has(top)) return true;
      if (top === 'node_modules') return !keepModule(p);
      if (p.startsWith('/electron/helper/') && LINUX) return true; // the Windows media helper
      return false;
    },
    win32metadata: { CompanyName: 'Leon Lin', FileDescription: 'Glide', ProductName: 'Glide', InternalName: 'Glide' },
  });
  console.log('› done:', out.join(', '));
  const unpacked = path.join(out[0], 'resources', 'app.asar.unpacked');
  console.log('› native modules unpacked:', fs.existsSync(unpacked) ? 'yes' : 'NO');
})().catch((e) => { console.error(e); process.exit(1); });
