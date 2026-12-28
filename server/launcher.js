// Talking to Kitlog.exe (tools/release/Launcher.cs), which holds our stdin/stdout. It can show the normal
// Windows folder window; a background Node process cannot (the window would hide behind the browser).
//   server → launcher (stdout line)  KITLOG-PICK <base64 start folder or ->
//   launcher → server (stdin line)   PICKED <base64 folder or -, for cancelled>
//   server → launcher                KITLOG-UPDATE check|install|cancel
//   launcher → server                UPDATE <base64 JSON: { current, phase, version, pct, error }> on every change
//     phase: none | checking | available | download | test | swap  (tools/release/Updater.cs)
// Base64 so that no console code page touches Korean paths. The end of stdin = the launcher is gone.
import readline from 'node:readline';

const enc = (s) => (s ? Buffer.from(s, 'utf8').toString('base64') : '-');

export function connectLauncher({ input, output, onGone }) {
  let open = null; // { promise, done } while the window is up
  let update = null; // last state from the launcher
  const rl = readline.createInterface({ input });
  rl.on('line', (line) => {
    const u = line.match(/UPDATE (\S+)\s*$/);
    if (u) {
      update = JSON.parse(Buffer.from(u[1], 'base64').toString('utf8'));
      return;
    }
    const m = line.match(/PICKED (\S+)\s*$/); // not anchored at the start: .NET may write a byte order mark first
    if (!m || !open) return;
    const { done } = open;
    open = null;
    done(m[1] === '-' ? null : Buffer.from(m[1], 'base64').toString('utf8'));
  });
  rl.on('close', onGone);
  input.on('error', onGone);
  return {
    // → the chosen folder, null = cancelled. Asking again while the window is up waits for the same window.
    pickFolder(start) {
      if (!open) {
        let done;
        const promise = new Promise((res) => (done = res));
        open = { promise, done };
        output.write(`KITLOG-PICK ${enc(start)}\n`);
      }
      return open.promise;
    },
    updateState: () => update,
    // The launcher answers with a new state. Until then show the step it is about to take, so that a
    // screen asking right away does not see the old one.
    update(command) {
      if (!update) return null;
      const busy = !['none', 'available'].includes(update.phase);
      if (command === 'cancel' ? busy : !busy) {
        if (command !== 'cancel') update = { ...update, error: '', pct: 0, phase: command === 'check' ? 'checking' : 'download' };
        output.write(`KITLOG-UPDATE ${command}\n`);
      }
      return update;
    },
  };
}
