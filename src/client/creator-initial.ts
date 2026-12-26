export function creatorInitial(name: string) {
  const text = name.trim();
  const first = text.match(/[\p{L}\p{N}]/u)?.[0] ?? Array.from(text)[0] ?? "?";
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

export function pastelIndex(id: string) {
  let hash = 0;
  for (const ch of id) hash = Math.imul(hash, 31) + ch.charCodeAt(0);
  return hash & 7;
}
