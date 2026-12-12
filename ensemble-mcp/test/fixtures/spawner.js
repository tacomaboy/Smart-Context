// Test fixture: spawns a sleeping grandchild, prints its pid, then sleeps too.
// `node --test` also picks this file up as a test, so it does nothing unless run with --spawn.
import { spawn } from 'node:child_process';

if (process.argv.includes('--spawn')) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  console.log(child.pid);
  setTimeout(() => {}, 120000);
}
