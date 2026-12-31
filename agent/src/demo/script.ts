import { backToNow, travelTo } from './clock.ts'

type Beat = { at: number; order: number; run: () => unknown }

const settle = () => new Promise((resolve) => setImmediate(resolve))

export class Script {
  private beats: Beat[] = []

  constructor(private readonly latest: number) {}

  at(time: number, run: () => unknown): void {
    this.beats.push({ at: Math.min(time, this.latest), order: this.beats.length, run })
  }

  async play(): Promise<void> {
    const beats = [...this.beats].sort((a, b) => a.at - b.at || a.order - b.order)
    try {
      for (const beat of beats) {
        travelTo(beat.at)
        await beat.run()
        await settle()
      }
    } finally {
      backToNow()
    }
  }
}
