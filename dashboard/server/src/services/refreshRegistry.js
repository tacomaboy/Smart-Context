const refreshers = [];

export function registerRefresher(fn) {
  refreshers.push(fn);
}

export async function refreshAll() {
  await Promise.all(refreshers.map((fn) => fn()));
}
