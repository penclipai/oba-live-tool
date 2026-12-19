import type { RecorderRoomTask } from 'shared/electron-api'

type SearchableRoom = Pick<
  RecorderRoomTask,
  'anchor_name' | 'custom_name' | 'platform' | 'title' | 'room_url' | 'room_note'
>

// Keep character offsets intact so the UI can highlight the original spelling.
function normalize(text: string) {
  return text
    .replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[—–~]/g, '-')
    .replace(/[A-Z]/g, c => c.toLowerCase())
}

export function roomSearchTerms(query: string) {
  return [...new Set(normalize(query).split(/\s+/).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  )
}

export interface NoteMatch {
  line: number
  text: string
  normalized: string
}

// null excludes the room, an empty array means only the room metadata matched.
export function matchMonitorRoom(task: SearchableRoom, terms: string[]): NoteMatch[] | null {
  if (!terms.length) return []
  const metadata = normalize(
    [task.anchor_name, task.custom_name, task.platform, task.title, task.room_url].join(' '),
  )
  const required = terms.filter(term => !metadata.includes(term))
  const matches: NoteMatch[] = []
  const lines = task.room_note?.split(/\r\n?|\n/) ?? []
  for (let line = 0; line < lines.length; line++) {
    const start = line
    let text = lines[line].trim()
    if (!text) continue
    if (!text.startsWith('佣金') && lines[line + 1]?.trimStart().startsWith('佣金')) {
      line++
      text += ` · ${lines[line].trim()}`
    }
    const normalized = normalize(text)
    if (
      required.every(term => normalized.includes(term)) &&
      terms.some(term => normalized.includes(term))
    ) {
      matches.push({ line: start, text, normalized })
    }
  }
  return required.length && !matches.length ? null : matches
}
