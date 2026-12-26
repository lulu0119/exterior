export function readProps<T>(fallback: T): T {
  const script = document.querySelector("#props");
  if (!script?.textContent) return fallback;
  try {
    return JSON.parse(script.textContent) as T;
  } catch {
    return fallback;
  }
}
