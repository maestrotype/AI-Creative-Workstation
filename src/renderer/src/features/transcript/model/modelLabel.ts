/** Turn a local model id into a short name a person can read. */
export function modelLabel(id: string, fallback = id): string {
  const raw = (fallback || id).trim();
  const key = `${id} ${raw}`.toLowerCase();
  const qwen = key.match(/qwen\s*([0-9]+(?:\.[0-9]+)?)\s*[-_ ]\s*([0-9]+)\s*b/);
  if (qwen) return `Qwen ${qwen[1]} ${qwen[2]}B`;
  const sized = key.match(/qwen\s*([0-9]+(?:\.[0-9]+)?)\s*b/);
  if (sized) return `Qwen ${sized[1]}B`;
  return raw.replace(/[-_]/g, ' ');
}
