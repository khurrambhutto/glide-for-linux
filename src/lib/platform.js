// Which OS the UI is running on (the preload says; the browser mock guesses from the UA).
const p = (typeof window !== 'undefined' && window.glide && window.glide.platform)
  || (typeof navigator !== 'undefined' && /Linux|X11/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) ? 'linux' : 'win32');

export const PLATFORM = p;
export const LINUX = p === 'linux';
