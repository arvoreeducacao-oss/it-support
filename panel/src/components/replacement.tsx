import type { Band, Replacement, ScorePart, Specs } from '../api.ts'
import { t } from '../i18n.ts'

export const BANDS: Band[] = ['critical', 'high', 'medium', 'low']

export function BandPill({ replacement }: { replacement: Replacement | null }) {
  if (!replacement) return <span className="nil">{t.common.dash}</span>
  return <span className={`band ${replacement.band}`}>{t.bandScore(t.bands[replacement.band], replacement.score)}</span>
}

export function specLine(specs: Specs | null, withYear = true): string {
  if (!specs) return ''
  return [specs.memoryGb ? t.gb(specs.memoryGb) : null, specs.storageGb ? t.gb(specs.storageGb) : null, withYear && specs.year ? String(specs.year) : null].filter(Boolean).join(' · ')
}

export function partLabel(part: ScorePart): string {
  if (part.kind === 'age') return t.scorePart.age(part.years)
  if (part.kind === 'memory') return t.scorePart.memory(t.gb(part.gb))
  if (part.kind === 'storage') return t.scorePart.storage(t.gb(part.gb))
  if (part.kind === 'os') return t.scorePart.os(part.os)
  return t.complaints[part.complaint]
}

export function reasonsLine(replacement: Replacement | null): string {
  if (!replacement) return ''
  return replacement.parts
    .filter((part) => part.points > 0)
    .map((part) => (part.kind === 'complaint' ? t.complaints[part.complaint].toLowerCase() : part.kind === 'age' ? t.scorePart.ageShort(part.years) : partLabel(part).split(' · ').slice(-1)[0]))
    .join(' · ')
}
