import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { GuardStopped, screenTicket } from './passkey.ts'

type Desktop = {
  onScreenSizeChange: ((desktop: Desktop, width: number, height: number) => void) | null
  GrabMouseInput(): void
  GrabKeyInput(): void
  UnGrabKeyInput(): void
  SendCtrlAltDelMsg(): void
  SendCompressionLevel(type: number, level: number, scaling: number, frameTimer: number): void
}

type Redirect = {
  socket: WebSocket | null
  connectstate: number
  latency: { current: number; callback: ((ms: number) => void) | null }
  onStateChanged: ((redirect: Redirect, state: number) => void) | null
  onConsoleMessageChange: ((redirect: Redirect, message: string | null, id: number) => void) | null
  xxOnSocketConnected(): void
  xxOnMessage(event: MessageEvent): void
  xxOnSocketClosed(): void
  xxStateChange(state: number): void
  Stop(): void
}

declare global {
  interface Window {
    urlargs?: Record<string, unknown>
    CreateAgentRemoteDesktop?: (canvas: HTMLCanvasElement) => Desktop
    CreateAgentRedirect?: (server: null, module: Desktop, publicName: null, auth: null, rauth: null, domain: string) => Redirect
  }
}

export type Quality = 'light' | 'normal' | 'sharp'
export type ScreenPhase = 'connecting' | 'waiting' | 'live' | 'ended'
export type ScreenEnd = 'operator' | 'refused' | 'unanswered' | 'device' | 'failed'

export type ScreenState = {
  phase: ScreenPhase
  end: ScreenEnd | null
  startedAt: number
  sharedAt: number | null
  endedAt: number | null
  latency: number | null
  width: number
  height: number
}

const VIEWER_SCRIPTS = ['/meshcentral/agent-redir-ws-0.1.1.js', '/meshcentral/agent-desktop-0.0.2.js']
const JPEG = 1
const QUALITY: Record<Quality, [level: number, scaling: number, frameTimer: number]> = {
  light: [30, 512, 200],
  normal: [50, 1024, 100],
  sharp: [85, 1024, 50],
}
const SOCKET_OPENING = 1
const RELAY_CONNECTED = 3
const DISCONNECTED = 0
const CONSENT_WAITING = 1
const CONSENT_DENIED = 2

let viewerLoading: Promise<void> | null = null

function loadViewer(): Promise<void> {
  window.urlargs ??= {}
  viewerLoading ??= VIEWER_SCRIPTS.reduce(
    (previous, src) =>
      previous.then(
        () =>
          new Promise<void>((resolve, reject) => {
            const script = document.createElement('script')
            script.src = src
            script.async = false
            script.onload = () => resolve()
            script.onerror = () => reject(new Error(`could not load ${src}`))
            document.head.append(script)
          }),
      ),
    Promise.resolve(),
  ).catch((error: unknown) => {
    viewerLoading = null
    throw error
  })
  return viewerLoading
}

function screenSocketUrl(deviceSegment: string, ticket: string | null): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const query = new URLSearchParams({ device: deviceSegment, ...(ticket ? { ticket } : {}) })
  return `${scheme}://${window.location.host}/api/screen?${query}`
}

function fresh(): ScreenState {
  return { phase: 'connecting', end: null, startedAt: Date.now(), sharedAt: null, endedAt: null, latency: null, width: 0, height: 0 }
}

export function useRemoteScreen(deviceSegment: string | null, { input }: { input: boolean }) {
  const canvas: RefObject<HTMLCanvasElement | null> = useRef(null)
  const session = useRef<{ desktop: Desktop; redirect: Redirect } | null>(null)
  const ending = useRef<ScreenEnd | null>(null)
  const sharing = useRef(false)
  const [state, setState] = useState<ScreenState>(fresh)
  const [attempt, setAttempt] = useState(0)
  const [keyboard, setKeyboardOn] = useState(input)
  const [quality, setQualityLevel] = useState<Quality>('normal')
  const settings = useRef({ keyboard, quality })
  settings.current = { keyboard, quality }

  useEffect(() => {
    if (!deviceSegment) return
    let cancelled = false
    let relayReady = false
    let live = false
    ending.current = null
    sharing.current = false
    setState(fresh())

    const finish = () => {
      setState((current) =>
        current.phase === 'ended'
          ? current
          : { ...current, phase: 'ended', end: ending.current ?? (live ? 'device' : relayReady ? 'unanswered' : 'failed'), endedAt: Date.now() },
      )
    }

    Promise.all([loadViewer(), screenTicket(deviceSegment)])
      .then(([, ticket]) => {
        const target = canvas.current
        if (cancelled || !target || !window.CreateAgentRemoteDesktop || !window.CreateAgentRedirect) return
        const desktop = window.CreateAgentRemoteDesktop(target)
        const redirect = window.CreateAgentRedirect(null, desktop, null, null, null, '/')
        session.current = { desktop, redirect }

        desktop.onScreenSizeChange = (_desktop, width, height) => {
          if (width <= 0 || ending.current) return
          if (live) {
            setState((current) => ({ ...current, width, height }))
            return
          }
          live = true
          sharing.current = input
          if (input) {
            desktop.GrabMouseInput()
            if (settings.current.keyboard) desktop.GrabKeyInput()
          }
          setState((current) => ({ ...current, phase: 'live', sharedAt: current.sharedAt ?? Date.now(), width, height }))
        }
        redirect.onConsoleMessageChange = (_redirect, message, id) => {
          if (id === CONSENT_WAITING) setState((current) => (current.phase === 'connecting' ? { ...current, phase: 'waiting' } : current))
          if (id === CONSENT_DENIED) ending.current ??= /timeout/i.test(message ?? '') ? 'unanswered' : 'refused'
        }
        redirect.onStateChanged = (_redirect, next) => {
          if (next === RELAY_CONNECTED) {
            relayReady = true
            desktop.SendCompressionLevel(JPEG, ...QUALITY[settings.current.quality])
          }
          if (next === DISCONNECTED) {
            sharing.current = false
            finish()
          }
        }
        redirect.latency.callback = (ms) => setState((current) => ({ ...current, latency: ms }))

        const socket = new WebSocket(screenSocketUrl(deviceSegment, ticket))
        socket.binaryType = 'arraybuffer'
        socket.onopen = redirect.xxOnSocketConnected
        socket.onmessage = redirect.xxOnMessage
        socket.onclose = redirect.xxOnSocketClosed
        redirect.connectstate = 0
        redirect.socket = socket
        redirect.xxStateChange(SOCKET_OPENING)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        if (error instanceof GuardStopped) ending.current ??= error.outcome === 'refused' ? 'refused' : error.outcome === 'expired' ? 'unanswered' : 'operator'
        finish()
      })

    return () => {
      cancelled = true
      ending.current ??= 'operator'
      session.current?.redirect.Stop()
      session.current = null
    }
  }, [deviceSegment, attempt, input])

  const stop = useCallback(() => {
    ending.current ??= 'operator'
    session.current?.redirect.Stop()
  }, [])

  const retry = useCallback(() => setAttempt((count) => count + 1), [])

  const ctrlAltDel = useCallback(() => session.current?.desktop.SendCtrlAltDelMsg(), [])

  const setKeyboard = useCallback((on: boolean) => {
    setKeyboardOn(on)
    const desktop = session.current?.desktop
    if (!desktop || !sharing.current) return
    if (on) desktop.GrabKeyInput()
    else desktop.UnGrabKeyInput()
  }, [])

  const setQuality = useCallback((level: Quality) => {
    setQualityLevel(level)
    session.current?.desktop.SendCompressionLevel(JPEG, ...QUALITY[level])
  }, [])

  return { canvas, state, keyboard, quality, stop, retry, ctrlAltDel, setKeyboard, setQuality }
}
