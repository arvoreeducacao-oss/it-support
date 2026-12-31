export type Requester = { slackId: string; personId: number | null; name: string | null; operator: boolean; slackEmail?: string | null }

export type OutgoingImage = { filename: string; title: string; data: Uint8Array }

export type OutgoingFile = OutgoingImage & { altText?: string }

export type Outbox = {
  reply: (text: string) => Promise<void>
  replyWithImages?: (text: string, images: OutgoingImage[]) => Promise<void>
  replyWithFiles?: (text: string, files: OutgoingFile[]) => Promise<void>
}
