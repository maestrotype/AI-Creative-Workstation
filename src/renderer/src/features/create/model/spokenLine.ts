const STAGE_DIRECTION = /Персонаж естественно произносит реплику:[\s\S]*$/i;
const SPEECH_TAIL = /((?:говорит|скажет|произносит|says))\s*(?:[-–—:]|\s*["«])\s*/i;

/** The clip is voiced from the Реплика field, or from a line written after «говорит —». */
export function resolveVideoSpeech(
  prompt: string,
  spokenLine: string,
): { visual: string; line: string } {
  const visualBase = (prompt || '').replace(STAGE_DIRECTION, '').trim();
  const explicit = spokenLine.trim();
  if (explicit) {
    return { visual: visualBase, line: explicit };
  }
  const match = SPEECH_TAIL.exec(visualBase);
  if (!match) {
    return { visual: visualBase, line: '' };
  }
  const line = visualBase
    .slice(match.index + match[0].length)
    .trim()
    .replace(/^["«]+/, '')
    .replace(/["»]+$/, '')
    .trim();
  if (line.length < 2) {
    return { visual: visualBase, line: '' };
  }
  const visual = visualBase.slice(0, match.index + match[1].length).trim();
  return { visual: visual || 'Персонаж в кадре', line };
}
