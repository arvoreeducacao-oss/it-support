import crypto from 'node:crypto'
import { HttpError } from './http.ts'

const KEEP_MS = 2 * 60 * 60_000

export type StepStatus = 'running' | 'done' | 'failed'

export type Step = { key: string; title: string; status: StepStatus; output?: string }

export type PendingApproval = { id: string; deviceId: string; deviceName: string; command: string; reason: string; requestedAt: string }

export type Job = {
  id: string
  kind: string
  deviceId: string
  createdBy: string
  status: 'running' | 'waiting' | 'done' | 'failed'
  steps: Step[]
  approval: PendingApproval | null
  answer: string | null
  error: string | null
  startedAt: string
  finishedAt: string | null
}

export type JobControl = {
  job: Job
  step: (key: string, title: string) => Step
  finish: (step: Step, output: string, failed?: boolean) => void
}

export class Jobs {
  private jobs = new Map<string, Job>()

  start(kind: string, deviceId: string, createdBy: string, work: (control: JobControl) => Promise<string | null>): Job {
    this.sweep()
    const job: Job = {
      id: crypto.randomUUID(),
      kind,
      deviceId,
      createdBy,
      status: 'running',
      steps: [],
      approval: null,
      answer: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    this.jobs.set(job.id, job)
    const control: JobControl = {
      job,
      step: (key, title) => {
        const step: Step = { key, title, status: 'running' }
        job.steps.push(step)
        return step
      },
      finish: (step, output, failed = false) => {
        step.status = failed ? 'failed' : 'done'
        step.output = output
      },
    }
    work(control).then(
      (answer) => {
        job.answer = answer
        job.status = 'done'
        job.finishedAt = new Date().toISOString()
      },
      (error) => {
        job.error = error instanceof Error ? error.message : String(error)
        job.status = 'failed'
        job.finishedAt = new Date().toISOString()
      },
    )
    return job
  }

  get(id: string): Job {
    const job = this.jobs.get(id)
    if (!job) throw new HttpError(404, 'job not found')
    return job
  }

  running(deviceId: string): Job | undefined {
    return [...this.jobs.values()].find((job) => job.deviceId === deviceId && (job.status === 'running' || job.status === 'waiting'))
  }

  private sweep(): void {
    const cutoff = Date.now() - KEEP_MS
    for (const [id, job] of this.jobs) {
      if (job.finishedAt && Date.parse(job.finishedAt) < cutoff) this.jobs.delete(id)
    }
  }
}
