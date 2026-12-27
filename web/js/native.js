// Browser builds remain dependency-free. The native shell initializes this bridge before imports.
export const nativeApp = () => globalThis.window?.LinguaNative;
export const nativeReady = () => nativeApp()?.markReady().catch((error) => console.warn('Native ready', error));

// A WebKit networking-process exit can leave a pending local resource load
// without either completion or error. A slow load alone is never a reason to
// restart it. Require the loss of a marker we successfully wrote as well.
export function watchSessionLoss(key, recover, { repeat = false, interval = 2000 } = {}) {
  try { sessionStorage.setItem(key, '1'); } catch { return; }
  let timer, active = true;
  function stop() {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', arm);
    window.removeEventListener('pagehide', stop);
    try { sessionStorage.removeItem(key); } catch { /* storage stopped */ }
  }
  function check() {
    if (!active || document.hidden) return;
    let lost = false;
    try { lost = sessionStorage.getItem(key) === null; } catch { /* no evidence of a disconnect */ }
    if (lost) {
      // A repeat watcher may defer recovery while the caller is protecting an
      // active UI. Keep checking until the caller accepts or completes it.
      if (repeat && recover() === false) { arm(); return; }
      stop(); return;
    }
    if (repeat) arm();
    else stop();
  }
  function arm() {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(check, interval);
  }
  document.addEventListener('visibilitychange', arm);
  window.addEventListener('pagehide', stop);
  arm();
  return stop;
}

export async function saveFile(blob, name, signal) {
  signal?.throwIfAborted();
  if (nativeApp()) return nativeApp().exportFile(blob, name, signal);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = name;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
