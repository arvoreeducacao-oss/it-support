const RealDate = Date

let frozenAt: number | null = null

class TravelDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(frozenAt ?? RealDate.now())
    else super(...(args as [number]))
  }

  static now(): number {
    return frozenAt ?? RealDate.now()
  }
}

export function travelTo(at: number): void {
  frozenAt = at
  globalThis.Date = TravelDate as unknown as DateConstructor
}

export function backToNow(): void {
  frozenAt = null
  globalThis.Date = RealDate
}

export function realNow(): number {
  return RealDate.now()
}
