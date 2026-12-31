import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import type { Audit } from './audit.ts'
import type { OutgoingFile } from './requester.ts'
import { messages } from './i18n.ts'
import { qrPng } from './installer-tool.ts'
import { type NewProfile, Pritunl, type ProfileKit, type VpnActivity, type VpnProfile } from './vpn/pritunl.ts'
import { type AccessSignIn, type SignIns, type VpnTool, ZeroTrust } from './vpn/zero-trust.ts'

export const VPN_LINK_REASONS = ['expired_or_lost', 'code_refused', 'new_computer'] as const

export type VpnLinkReason = (typeof VPN_LINK_REASONS)[number]

export type VpnServices = {
  pritunl: Pritunl | null
  zeroTrust: ZeroTrust | null
  downloadUrl: string
  exitIps?: string[]
  newProfileDomains?: string[]
}

export type VpnToolDeps = VpnServices & {
  email: string | null
  otherEmails?: () => Promise<string[]>
  privateChat: boolean
  actor: string
  audit: Audit
  reply: (text: string) => Promise<void>
  replyWithFiles?: (text: string, files: OutgoingFile[]) => Promise<void>
  area?: string | null
  leftCompany?: boolean
  linksToday?: (email: string) => number
  now?: () => Date
}

const LINKS_PER_DAY = 2
const SHOWN = 8
const SIGN_IN_HOURS = 24

export const VPN_BRIEF = [
  'VPN: the internal tools only open on a VPN. There are two. Everyone who can use Pritunl uses Pritunl, whatever their area, Tech included. Cloudflare One, an app signed in with the work email that reconnects by itself, is only for people whose Pritunl does not work, because its seats are limited and the company does not pay for more. Never call one of them old or new.',
  'Pritunl: a profile per person, the Pritunl Client app on the computer (download at https://client.pritunl.com), and a 6-digit code from an authenticator app. On the computer the profile is imported in the Pritunl Client, never in OpenVPN Connect or any other OpenVPN app. Refused codes before the person has ever connected are a setup mistake, not a failing VPN: the first setup often takes a few tries. When check_vpn shows no accepted sign-in or connection and the person does not say Pritunl worked before, go through what usually goes wrong with Pritunl and redo the code line with send_vpn_link (reason code_refused); never send Cloudflare One for those refusals. They move to Cloudflare One when Pritunl keeps failing: it connects and drops again within seconds or minutes, codes are refused again after the code line was redone, codes keep being refused (more than one refusal in the day) for someone who connected before, or IPv6 goes around the tunnel. What the person tells you counts as much as check_vpn: its log can be late or short, so count every refusal and drop of the day there and add what the person reports. When the person says someone from IT support told them to move to Cloudflare One, send the steps. Do not offer Cloudflare One to anyone whose Pritunl works or who has not tried it yet, in Tech or not.',
  'Cloudflare One seats: nobody here can see in advance whether a seat is free, so never tell a person there is a free seat. A Cloudflare page saying the organization "has used all of its available seats" means Cloudflare One cannot take this person now: do not send the Cloudflare One steps. The way is Pritunl; when Pritunl cannot be fixed here, hand the ticket to the IT team.',
  'A Pritunl profile can ask for a PIN before the 6-digit code; check_vpn says when it does, and the Pritunl Client then shows a Pin field above the code. Profiles here use only the code, so a PIN is almost always one the person typed by mistake. A refusal "Challenge pin" means the PIN was missing or wrong, never a wrong code: do not tell the person to leave the Pin field empty while the profile asks for one, and do not move them to Cloudflare One for it. Redo the code line with send_vpn_link (reason code_refused), which removes the PIN.',
  'A Pritunl profile only goes to the person who asks, in a direct message, never to someone else. send_vpn_link posts it in the message as files: the .ovpn profile, one per VPN server the profile has (importing any one of them is enough), and the QR code of the 6-digit code line. There is no profile link page to send anymore: when someone asks for the VPN link, send the files. The files do not expire, so a person who still has the message can import them again. Never ask anyone to forward the files. When the person has no Pritunl profile yet, send_vpn_link makes it and posts the first-time steps; when it says a profile cannot be made, hand the ticket to the IT team. When someone asks for the VPN of another person, ask that person to message you themselves.',
  'What usually goes wrong with Pritunl: the .ovpn file from the message is imported with Import inside the Pritunl Client, and a double click on it can open it in another OpenVPN app instead; the QR code is scanned from inside Google Authenticator, not with the phone camera; inside the Pritunl Client the profile stays on OpenVPN mode because WireGuard is closed (a setting of the Pritunl Client, not another app); a connected profile shows "Online For"; every drop asks for the code again; when a code is refused, first check the person is on the Pritunl Client and not OpenVPN Connect; after that, a refused code is usually a wrong phone clock or a code the iPhone camera saved in Passwords instead of the authenticator app; a browser opened before the VPN keeps using the home internet until it is fully closed; a profile works on one device at a time, so connecting a phone knocks the computer off.',
  'On Cloudflare One, "404 Not Found" at sign-in means a mistyped team name.',
  'Cloudflare One showing a blocked connection with CF_HAPPY_EYEBALLS_MITM_FAIL, or a browser page saying "Your Internet access is blocked" (ERR_NETWORK_ACCESS_DENIED), means something on the computer or the network intercepts or blocks the traffic, usually an antivirus or firewall with web protection. Ask which antivirus is installed and have the person try another network, such as the phone hotspot, to tell the computer from the network.',
  'Which tools only open on a VPN, at which address and with which VPN changes over time: list_vpn_tools reads it from Cloudflare. Call it whenever a tool does not open, instead of answering from memory.',
  'A Cloudflare Access page titled "Forbidden" that says "You don\'t have permission to view this. Please contact your system administrator." shows up before any sign-in: the tool saw the person arrive through neither VPN, so check_vpn shows no sign-in to that tool. The same page shows "WARP: off" when Cloudflare One is not carrying the browser, and "Your IP address" (click to reveal), which is the VPN exit address only when Pritunl carries it. Get the VPN connected first, then have the person close the browser completely and open the tool again.',
  'When check_vpn shows a Pritunl profile connected right now and a tool still shows that Forbidden page, the VPN is up but the browser is not going through it. First have the person close the browser completely and open the tool again. If it still shows Forbidden, ask them to open the address from the notes that shows the exit address and send the line that starts with ip=. The VPN exit address there means the browser does go through the VPN: ask for a screenshot of the Forbidden page and hand the ticket to the IT team. Any other address means something on the computer sends the browser around the VPN, such as another VPN or proxy app, or a VPN built into the browser: ask which ones are on and have the person turn them off.',
  'A person can have their Slack account, Pritunl profile and Cloudflare One under two company emails, such as an older and a newer one. check_vpn reads both when Slack shows the other account is the same person, and says which email each profile is under. Two emails never stop the VPN from working: never tell the person their email is the cause, and never hand a ticket to the IT team to change an email or merge accounts because of a VPN problem.',
  'A Cloudflare Access page that says "That account does not have access" means the tool refused this sign-in: either a personal account instead of the work email, or a sign-in that did not come through a VPN. check_vpn lists each sign-in to a tool, refused or allowed, and whether it came through the Pritunl VPN.',
  'When Pritunl shows connected but the refused sign-ins came from outside it over IPv6, the computer is sending IPv6 around the Pritunl tunnel (common on Windows with IPv6 at home). Reconnecting or closing the browser does not fix it. Move the person to Cloudflare One, which carries IPv6 too and does not depend on the exit address. If Cloudflare has no free seat, turning off IPv6 on the network adapter and reconnecting Pritunl is the fallback.',
].join('\n')

export function vpnBrief(env: NodeJS.ProcessEnv = process.env): string {
  const notes = env.VPN_NOTES?.trim()
  return notes ? `${VPN_BRIEF}\n${notes}` : VPN_BRIEF
}

function at(value: string): string {
  return value.slice(5, 16)
}

function profileLine(profile: VpnProfile, where: string): string {
  return `- Pritunl profile "${profile.name}" (group ${profile.orgName}${where}): ${profile.disabled ? 'DISABLED' : 'enabled'}, ${profile.connected ? 'connected right now' : 'not connected right now'}${profile.hasPin ? ', asks for a PIN before the code' : ''}`
}

function profileLines(profiles: VpnProfile[], elsewhere: VpnProfile[] = []): string[] {
  const own = profiles.length === 0 ? [elsewhere.length ? '- Pritunl profile under this email: none.' : '- Pritunl profile: none.'] : profiles.map((profile) => profileLine(profile, ''))
  if (elsewhere.length === 0) return own
  return [
    ...own,
    ...elsewhere.map((profile) => profileLine(profile, ', under their other company email')),
    '- The profile under their other company email belongs to this same person; the Pritunl Client shows that email. send_vpn_link never posts its files and never makes a second profile while it exists.',
  ]
}

function pickProfile(profiles: VpnProfile[]): VpnProfile | undefined {
  return profiles.find((profile) => !profile.disabled && profile.connected) ?? profiles.find((profile) => !profile.disabled)
}

function activityLines(activity: VpnActivity | null): string[] {
  if (!activity) return []
  const lines = [`- VPN server log covers since ${activity.since ? at(activity.since) : 'unknown'} (server clock).`]
  const attempts = activity.attempts.slice(-SHOWN)
  if (attempts.length === 0) lines.push('- No sign-in attempt from this person in that time.')
  else {
    const refused = activity.attempts.filter((attempt) => attempt.outcome === 'refused').length
    lines.push(
      `- Sign-in attempts (${activity.attempts.length}, ${refused} refused), latest: ${attempts
        .map((attempt) => `${at(attempt.at)} ${attempt.outcome}${attempt.reason ? ` "${attempt.reason}"` : ''}`)
        .join('; ')}`,
    )
  }
  const events = activity.events.slice(-SHOWN)
  if (events.length) lines.push(`- Connection events, latest: ${events.map((event) => `${at(event.at)} ${event.event}`).join('; ')}`)
  return lines
}

function route(ip: string, exitIps: string[]): string {
  if (!ip) return 'from an unknown address'
  if (exitIps.includes(ip)) return 'through the Pritunl VPN'
  const family = ip.includes(':') ? 'IPv6' : 'IPv4'
  return exitIps.length ? `from outside the Pritunl VPN, over ${family}` : `over ${family}`
}

function outcomeText(label: string, rows: AccessSignIn[], exitIps: string[]): string | null {
  if (rows.length === 0) return null
  const routes = [...new Set(rows.map((row) => route(row.ip, exitIps)))]
  return `${label} ${rows.length}x, latest ${localTime(rows[0].at)}, ${routes.join(' / ')}`
}

function signInLines({ signIns, complete }: SignIns, exitIps: string[]): string[] {
  const partial = complete ? [] : ['- Only the latest sign-ins could be read; older ones in the window may be missing.']
  if (signIns.length === 0) return [`- Sign-ins to the company's tools (Cloudflare Access) in the last ${SIGN_IN_HOURS} h: none.`, ...partial]
  const byApp = new Map<string, AccessSignIn[]>()
  for (const signIn of signIns) byApp.set(signIn.app, [...(byApp.get(signIn.app) ?? []), signIn])
  const apps = [...byApp.entries()]
    .map(([app, rows]) => ({ app, rows: rows.sort((a, b) => b.at.localeCompare(a.at)) }))
    .sort((a, b) => b.rows[0].at.localeCompare(a.rows[0].at))
    .slice(0, SHOWN)
  return [
    `- Sign-ins to the company's tools (Cloudflare Access) in the last ${SIGN_IN_HOURS} h, latest first:`,
    ...apps.map(({ app, rows }) => {
      const outcomes = [
        outcomeText('REFUSED', rows.filter((row) => !row.allowed), exitIps),
        outcomeText('allowed', rows.filter((row) => row.allowed), exitIps),
      ].filter(Boolean)
      return `  - ${app}: ${outcomes.join('; ')}`
    }),
    ...partial,
  ]
}

function ago(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000))
  if (minutes < 1) return 'less than a minute ago'
  if (minutes < 90) return `${minutes} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${localTime(iso)}`
}

function localTime(iso: string): string {
  const { format } = messages()
  const zone = process.env.SUPPORT_TIMEZONE?.trim() || undefined
  return new Intl.DateTimeFormat(format.intl, { timeZone: zone, day: '2-digit', month: '2-digit', ...format.clock }).format(new Date(iso))
}

export function vpnTools(deps: VpnToolDeps): ToolSet {
  const { pritunl, zeroTrust } = deps
  if (!pritunl && !zeroTrust) return {}
  const email = deps.email?.trim().toLowerCase() || null
  const sent = new Set<string>()
  const noEmail = 'Slack has no work email for this person, so their VPN cannot be looked up.'
  const domains = (deps.newProfileDomains ?? []).map((domain) => domain.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
  const newProfileRefusal = (address: string): string | null => {
    if (!pritunl?.canCreateProfiles()) return 'new profiles are made only by the IT team here.'
    if (deps.leftCompany) return 'the IT panel says this person left the company.'
    if (!domains.includes(address.split('@')[1] ?? '')) return 'their email is not a company email, so only the IT team can make one.'
    return null
  }
  let siblings: Promise<string[]> | null = null
  const otherEmails = (): Promise<string[]> => {
    if (!email || !deps.otherEmails) return Promise.resolve([])
    siblings ??= deps
      .otherEmails()
      .then((found) =>
        [...new Set(found.map((address) => address.trim().toLowerCase()))].filter((address) => address !== email && domains.includes(address.split('@')[1] ?? '')),
      )
      .catch((error) => {
        console.error('other company emails failed', error instanceof Error ? error.message : error)
        return []
      })
    return siblings
  }
  const profilesElsewhere = async (others: string[]): Promise<VpnProfile[]> => {
    if (!pritunl) return []
    const found = await Promise.all(others.map((address) => pritunl.profilesOf(address).catch(() => [] as VpnProfile[])))
    return found.flat()
  }
  const postProfile = async (profile: VpnProfile, text: string): Promise<string | null> => {
    if (!pritunl || !deps.replyWithFiles) return 'files cannot be posted in this conversation'
    let kit: ProfileKit
    try {
      kit = await pritunl.newProfileKit(profile)
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    const { qrTitle } = messages().vpn
    let qr: Uint8Array
    try {
      qr = await qrPng(kit.otpUri)
    } catch {
      return 'the QR code could not be drawn'
    }
    const files: OutgoingFile[] = [
      ...kit.files.map((file) => ({ filename: file.filename, title: file.filename, data: file.data })),
      { filename: 'vpn-code.png', title: qrTitle, altText: qrTitle, data: qr },
    ]
    try {
      await deps.replyWithFiles(text, files)
    } catch (error) {
      console.error('vpn profile upload failed', error instanceof Error ? error.message : error)
      return 'Slack refused the upload'
    }
    sent.add('link')
    return null
  }

  const tools: ToolSet = {
    check_vpn: tool({
      description:
        "Read this person's VPN state: their area in the IT panel, their Pritunl profile, their recent sign-ins and drops on the VPN server, the servers, their computers on Cloudflare One, and their recent sign-ins to the company's tools, refused or allowed and whether each came through the VPN. Read only.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!email) return noEmail
        if (!deps.privateChat) return 'VPN details only go in a direct message.'
        const others = await otherEmails()
        const lines = [
          `VPN check for ${email}${others.length ? `, and for ${others.join(', ')}, their other company email in Slack` : ''}, now ${localTime((deps.now?.() ?? new Date()).toISOString())}. Only this person's data.`,
        ]
        lines.push(deps.area?.trim() ? `- Area in the IT panel: ${deps.area.trim()}.` : '- Area in the IT panel: unknown.')
        if (pritunl) {
          try {
            const profiles = await pritunl.profilesOf(email)
            const elsewhere = await profilesElsewhere(others)
            lines.push(...profileLines(profiles, elsewhere))
            const active = pickProfile([...profiles, ...elsewhere])
            if (active) lines.push(...activityLines(await pritunl.activity(active)))
            const servers = await pritunl.servers()
            lines.push(`- Pritunl servers: ${servers.map((server) => `${server.name} ${server.online ? 'online' : 'OFFLINE'} (${server.usersOnline} connected)`).join(', ')}`)
          } catch (error) {
            lines.push(`- Pritunl could not be read: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (zeroTrust) {
          try {
            const elsewhere = await Promise.all(others.map((address) => zeroTrust.devicesOf(address).catch(() => [])))
            const devices = [...(await zeroTrust.devicesOf(email)), ...elsewhere.flat()]
            const live = await Promise.all(devices.map((device) => zeroTrust.liveStatus(device.id).catch(() => null)))
            lines.push(
              devices.length
                ? `- Cloudflare One on: ${devices
                    .map((device, index) => {
                      const now = live[index]
                      const state = now ? `${now.status} right now${now.mode ? ` (${now.mode})` : ''}` : 'no live status in the last 10 minutes'
                      return `${device.name} (${device.type}, app ${device.clientVersion ?? '?'}): ${state}, last seen ${device.lastSeenAt ? ago(device.lastSeenAt, deps.now?.() ?? new Date()) : '?'}`
                    })
                    .join('; ')}`
                : '- Cloudflare app: on no computer of this person.',
            )
          } catch (error) {
            lines.push(`- Cloudflare could not be read: ${error instanceof Error ? error.message : String(error)}`)
          }
          try {
            const now = deps.now?.() ?? new Date()
            const since = new Date(now.getTime() - SIGN_IN_HOURS * 60 * 60_000)
            const elsewhere = await Promise.all(others.map((address) => zeroTrust.signInsOf(address, since).catch((): SignIns => ({ signIns: [], complete: false }))))
            const found = [await zeroTrust.signInsOf(email, since), ...elsewhere]
            const signIns: SignIns = { signIns: found.flatMap((item) => item.signIns), complete: found.every((item) => item.complete) }
            lines.push(...signInLines(signIns, deps.exitIps ?? []))
          } catch (error) {
            lines.push(`- Sign-ins to the tools could not be read: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        await deps.audit.record({ operator: deps.actor, pc: 'VPN', action: 'vpn check', detail: email })
        return lines.join('\n')
      },
    }),
  }

  if (pritunl) {
    tools.send_vpn_link = tool({
      description:
        "Post this person's own Pritunl profile in this direct message as files, the .ovpn profile and the QR code of the 6-digit code line, with the steps. The reason picks the steps: code_refused also redoes the 6-digit code line and removes a PIN the profile asks for. When the person has no profile yet and can have one, it makes the profile first and posts the first-time steps.",
      inputSchema: z.object({ reason: z.enum(VPN_LINK_REASONS) }),
      execute: async ({ reason }) => {
        if (!email) return noEmail
        if (!deps.privateChat) return 'VPN profiles only go in a direct message.'
        if (!deps.replyWithFiles) return 'Files cannot be posted in this conversation, so the VPN profile was not sent.'
        if (sent.has('link')) return 'Already posted in this answer.'
        if ((deps.linksToday?.(email) ?? 0) >= LINKS_PER_DAY) {
          return `This person already got ${LINKS_PER_DAY} VPN profiles in the last 24 hours, the daily limit.`
        }
        let profiles: VpnProfile[]
        try {
          profiles = await pritunl.profilesOf(email)
        } catch (error) {
          return `Pritunl could not be read (${error instanceof Error ? error.message : String(error)}).`
        }
        if (profiles.length === 0) {
          let elsewhere: VpnProfile[]
          try {
            elsewhere = await profilesElsewhere(await otherEmails())
          } catch (error) {
            return `Pritunl could not be read (${error instanceof Error ? error.message : String(error)}).`
          }
          if (elsewhere.length) {
            return `This person has no Pritunl profile under ${email}, but has one under their other company email (${elsewhere.map((profile) => profile.name).join(', ')}${elsewhere.some((profile) => profile.connected) ? ', connected right now' : ''}). Nothing was made or posted: that profile is theirs and works as it is. If they need its files again, hand the ticket to the IT team.`
          }
          const refusal = newProfileRefusal(email)
          if (refusal) return `This person has no Pritunl profile, and ${refusal}`
          let created: NewProfile
          try {
            created = await pritunl.createProfile(email)
          } catch (error) {
            return `This person has no Pritunl profile, and making one failed (${error instanceof Error ? error.message : String(error)}).`
          }
          if (created.created) {
            await deps.audit.record({ operator: deps.actor, pc: 'VPN', action: 'vpn profile created', detail: `${email} · ${created.profile.orgName}` })
          }
          const failed = await postProfile(created.profile, messages().vpn.firstProfile())
          if (failed) return `Made the Pritunl profile, but its files could not be posted (${failed}).`
          await deps.audit.record({ operator: deps.actor, pc: 'VPN', action: 'vpn link sent', detail: `${email} · first_profile` })
          return 'Made a Pritunl profile for this person and posted its files and the first-time steps here.'
        }
        const profile = profiles.find((item) => !item.disabled)
        if (!profile) return 'Their Pritunl profile is disabled, on purpose by IT.'
        let pinRemoved = false
        if (reason === 'code_refused' && profile.hasPin) {
          try {
            await pritunl.removePin(profile)
          } catch (error) {
            return `The PIN of their Pritunl profile could not be removed (${error instanceof Error ? error.message : String(error)}), so nothing was posted.`
          }
          pinRemoved = true
          await deps.audit.record({ operator: deps.actor, pc: 'VPN', action: 'vpn pin removed', detail: email })
        }
        const failed = await postProfile(profile, messages().vpn.profile(reason))
        if (failed) return `${pinRemoved ? 'Removed the PIN of their Pritunl profile, but the' : 'The'} VPN profile files could not be posted (${failed}).`
        await deps.audit.record({ operator: deps.actor, pc: 'VPN', action: 'vpn link sent', detail: `${email} · ${reason}` })
        return pinRemoved
          ? 'Removed the PIN their Pritunl profile asked for, so the Pin field stays empty now, and posted the profile files and their steps here.'
          : 'Posted the profile files and their steps here.'
      },
    })
  }

  if (zeroTrust) {
    tools.list_vpn_tools = tool({
      description:
        "List the company's tools that only open on a VPN, read now from Cloudflare: each tool's name and address, and what opens it: Cloudflare One, Pritunl with a sign-in with the work email, or Pritunl with no sign-in. Read only.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!deps.privateChat) return 'The list of internal tools only goes in a direct message.'
        let found: VpnTool[]
        try {
          found = await zeroTrust.vpnTools(deps.exitIps ?? [])
        } catch (error) {
          return `The tools behind the VPN could not be read: ${error instanceof Error ? error.message : String(error)}`
        }
        if (found.length === 0) return 'Cloudflare lists no tool that only opens on a VPN.'
        return [
          'Tools that only open on a VPN, from Cloudflare right now:',
          ...found.map((item) => {
            const ways = [
              item.cloudflareOne ? 'Cloudflare One' : null,
              item.pritunl === 'sign-in' ? 'Pritunl, then a sign-in with the work email' : item.pritunl === 'no sign-in' ? 'Pritunl, with no sign-in' : null,
            ].filter(Boolean)
            return `- ${item.name}, ${item.address}: ${ways.join(' or ')}${item.somePeopleOnly ? '; only for some named people' : ''}`
          }),
        ].join('\n')
      },
    })

    tools.send_cloudflare_setup = tool({
      description:
        'Post the steps to install and sign in to Cloudflare One in this conversation.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!email) return noEmail
        if (sent.has('cloudflare')) return 'Already posted in this answer.'
        try {
          const seats = await zeroTrust.seats(email)
          if (!seats.hasSeat && seats.limit !== null && seats.used >= seats.limit) {
            return `Cloudflare has no free seat (${seats.used} of ${seats.limit}), so the steps were not sent.`
          }
        } catch (error) {
          console.error('cloudflare seats failed', error instanceof Error ? error.message : error)
        }
        sent.add('cloudflare')
        await deps.reply(messages().vpn.cloudflare(zeroTrust.team, deps.downloadUrl))
        await deps.audit.record({ operator: deps.actor, pc: 'VPN', action: 'cloudflare steps sent', detail: email })
        return 'Posted the Cloudflare steps here. Whether a seat is free only shows when the person signs in.'
      },
    })
  }

  return tools
}

const CLOUDFLARE_CLIENT_DOWNLOAD = 'https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/'

export function vpnServicesFromEnv(env: NodeJS.ProcessEnv = process.env): VpnServices {
  const pritunl =
    env.VPN_PRITUNL_URL && env.VPN_PRITUNL_USER && env.VPN_PRITUNL_PASSWORD
      ? new Pritunl({
          url: env.VPN_PRITUNL_URL,
          username: env.VPN_PRITUNL_USER,
          password: env.VPN_PRITUNL_PASSWORD,
          newProfileOrg: env.VPN_PRITUNL_NEW_PROFILE_ORG || undefined,
        })
      : null
  const limit = Number(env.CLOUDFLARE_SEAT_LIMIT)
  const zeroTrust =
    env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_TEAM
      ? new ZeroTrust({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN, team: env.CLOUDFLARE_TEAM, seatLimit: Number.isFinite(limit) && limit > 0 ? limit : null })
      : null
  const exitIps = (env.VPN_EXIT_IPS ?? '')
    .split(',')
    .map((ip) => ip.trim())
    .filter(Boolean)
  const newProfileDomains = (env.VPN_NEW_PROFILE_DOMAINS ?? '')
    .split(',')
    .map((domain) => domain.trim())
    .filter(Boolean)
  return { pritunl, zeroTrust, downloadUrl: env.CLOUDFLARE_CLIENT_DOWNLOAD_URL || CLOUDFLARE_CLIENT_DOWNLOAD, exitIps, newProfileDomains }
}
