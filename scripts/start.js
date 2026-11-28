// Starts Glide from source. On Linux it runs on X11 (XWayland under Wayland), which Chromium
// must know before main.js runs, and without Chromium's setuid sandbox helper, which a source
// checkout can't have (it must be root-owned). Extra arguments pass through: npm start -- --open
const { spawn } = require('child_process');
const path = require('path');

const electron = require('electron'); // the binary's path when required from Node
const args = [path.join(__dirname, '..')];
if (process.platform === 'linux') args.push('--ozone-platform=x11', '--no-sandbox');
args.push(...process.argv.slice(2));

const child = spawn(electron, args, { stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(signal ? 1 : code));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
