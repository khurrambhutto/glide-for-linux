// The OS bridge. Windows talks to Win32 through koffi; Linux has its own module with the same
// shape (X11 through koffi, plus the bits Linux simply doesn't have stubbed out).
module.exports = process.platform === 'linux' ? require('./native-linux') : require('./native-win32');
