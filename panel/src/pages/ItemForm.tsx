import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { type InventoryDetail, type InventoryList, type ItemFields, type ItemKind, type Person, api, useApi } from '../api.ts'
import { useSubmit } from '../components/modals.tsx'
import { ErrorBar, ItemKindIcon } from '../components/ui.tsx'
import { currency, tagPrefix } from '../config.ts'
import { amount, currencySymbol, decimalSeparator, groupSeparator, money } from '../format.ts'
import { t } from '../i18n.ts'
import { itemPath, itemTitle } from './Inventory.tsx'

const KINDS: ItemKind[] = ['computer', 'phone', 'monitor', 'peripheral', 'furniture', 'chip', 'other']

type Found = { id: number; title: string; source: 'app' | 'manual' | 'import'; missingPurchase: boolean }

type Draft = Record<Exclude<keyof ItemFields, 'kind' | 'priceCents' | 'inItemId'>, string> & { kind: ItemKind; price: string; inItemId: string }

const NUMBER_FIELDS = ['memoryGb', 'storageGb', 'year'] as const

const CARRIERS = ['Vivo', 'Claro', 'TIM', 'Oi', 'Algar']

const EMPTY: Draft = {
  kind: 'computer',
  model: '',
  serial: '',
  tag: '',
  place: '',
  purchasedOn: '',
  price: '',
  supplier: '',
  invoice: '',
  warrantyUntil: '',
  costCenter: '',
  phoneNumber: '',
  carrier: '',
  inItemId: '',
  maker: '',
  cpu: '',
  memoryGb: '',
  storageGb: '',
  os: '',
  year: '',
}

function wholeNumber(text: string): number | null | undefined {
  const clean = text.trim()
  if (!clean) return null
  return /^\d{1,5}$/.test(clean) ? Number(clean) : undefined
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const NOISE = new RegExp(`${escaped(currencySymbol)}|\\s`, 'g')
const GROUP = escaped(groupSeparator)
const DECIMAL = escaped(decimalSeparator)
const AMOUNT = new RegExp(`^\\d{1,3}(${GROUP}\\d{3})*(${DECIMAL}\\d{1,2})?$|^\\d+(${DECIMAL}\\d{1,2})?$`)
const PRICE_EXAMPLE = 824_000

export function centsFrom(text: string): number | null | undefined {
  const clean = text.replace(NOISE, '')
  if (!clean) return null
  if (!AMOUNT.test(clean)) return undefined
  const [whole, cents = ''] = clean.split(groupSeparator).join('').split(decimalSeparator)
  return Number(whole) * 100 + Number(cents.padEnd(2, '0'))
}

function priceText(cents: number | null): string {
  if (cents === null) return ''
  return amount(cents)
}

function nextTag(list: InventoryList | undefined): string {
  const numbers = (list?.items ?? []).flatMap((item) => {
    const match = new RegExp(`^${tagPrefix}-(\\d+)$`).exec(item.tag ?? '')
    return match ? [Number(match[1])] : []
  })
  return `${tagPrefix}-${String((numbers.length ? Math.max(...numbers) : 0) + 1).padStart(4, '0')}`
}

function fields(draft: Draft, priceCents: number | null): ItemFields {
  const text = (value: string) => value.trim() || null
  return {
    kind: draft.kind,
    model: text(draft.model),
    serial: text(draft.serial),
    tag: text(draft.tag),
    place: text(draft.place),
    purchasedOn: text(draft.purchasedOn),
    priceCents,
    supplier: text(draft.supplier),
    invoice: text(draft.invoice),
    warrantyUntil: text(draft.warrantyUntil),
    costCenter: text(draft.costCenter),
    phoneNumber: draft.kind === 'chip' ? text(draft.phoneNumber) : null,
    carrier: draft.kind === 'chip' ? text(draft.carrier) : null,
    inItemId: draft.kind === 'chip' && draft.inItemId ? Number(draft.inItemId) : null,
    ...(draft.kind === 'computer'
      ? {
          maker: text(draft.maker),
          cpu: text(draft.cpu),
          os: text(draft.os),
          memoryGb: wholeNumber(draft.memoryGb) ?? null,
          storageGb: wholeNumber(draft.storageGb) ?? null,
          year: wholeNumber(draft.year) ?? null,
        }
      : {}),
  }
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}

export function ItemForm() {
  const { id } = useParams()
  const editing = Boolean(id)
  const navigate = useNavigate()
  const list = useApi<InventoryList>('/api/inventory')
  const detail = useApi<InventoryDetail>(editing ? `/api/inventory/${encodeURIComponent(id!)}` : null)
  const people = useApi<Person[]>(editing ? null : '/api/people')
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [personId, setPersonId] = useState('')
  const [found, setFound] = useState<Found | null>(null)
  const { busy, error, run } = useSubmit()

  useEffect(() => {
    if (!editing && list.data) setDraft((current) => (current.tag ? current : { ...current, tag: nextTag(list.data) }))
  }, [editing, list.data])

  useEffect(() => {
    const item = detail.data?.item
    if (!item) return
    setDraft({
      kind: item.kind,
      model: item.model ?? '',
      serial: item.serial ?? '',
      tag: item.tag ?? '',
      place: item.place ?? '',
      purchasedOn: item.purchase.on ?? '',
      price: priceText(item.purchase.priceCents),
      supplier: item.purchase.supplier ?? '',
      invoice: item.purchase.invoice ?? '',
      warrantyUntil: item.warranty?.until ?? '',
      costCenter: item.purchase.costCenter ?? '',
      phoneNumber: item.chip?.number ?? '',
      carrier: item.chip?.carrier ?? '',
      inItemId: item.chip?.inItem ? String(item.chip.inItem.id) : '',
      maker: item.specs?.maker ?? '',
      cpu: item.specs?.cpu ?? '',
      memoryGb: item.specs?.memoryGb ? String(item.specs.memoryGb) : '',
      storageGb: item.specs?.storageGb ? String(item.specs.storageGb) : '',
      os: item.specs?.os ?? '',
      year: item.specs?.year ? String(item.specs.year) : '',
    })
  }, [detail.data])

  const set = (key: keyof Draft) => (event: { target: { value: string } }) => setDraft((current) => ({ ...current, [key]: event.target.value }))

  const checkSerial = async () => {
    const serial = draft.serial.trim()
    if (!serial) return setFound(null)
    try {
      const { item } = await api.get<{ item: Found | null }>(`/api/inventory/lookup?serial=${encodeURIComponent(serial)}`)
      const other = item && String(item.id) !== id ? item : null
      setFound(other)
      if (!editing && other?.source === 'app') {
        const { item: existing } = await api.get<InventoryDetail>(`/api/inventory/${other.id}`)
        setDraft((current) => ({
          ...current,
          kind: existing.kind,
          tag: existing.tag ?? current.tag,
          model: current.model || existing.model || '',
          place: current.place || existing.place || '',
        }))
      }
    } catch {
      setFound(null)
    }
  }

  const priceCents = centsFrom(draft.price)
  const completesApp = !editing && found?.source === 'app'
  const badNumbers = draft.kind === 'computer' ? NUMBER_FIELDS.filter((key) => wholeNumber(draft[key]) === undefined) : []
  const blocked = priceCents === undefined || badNumbers.length > 0 || (found !== null && !completesApp)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (blocked) return
    run(async () => {
      const body = fields(draft, priceCents ?? null)
      if (editing) {
        await api.put(`/api/inventory/${id}`, body)
        navigate(itemPath(Number(id)))
      } else if (completesApp && found) {
        await api.put(`/api/inventory/${found.id}`, body)
        navigate(itemPath(found.id))
      } else {
        const created = await api.post<{ id: number }>('/api/inventory', { ...body, personId: personId ? Number(personId) : null })
        navigate(itemPath(created.id))
      }
    })
  }

  const name = detail.data ? itemTitle(detail.data.item) : ''
  const chip = draft.kind === 'chip'
  const phones = (list.data?.items ?? []).filter((item) => item.kind === 'phone' && item.state !== 'disposed')
  const back = editing ? itemPath(Number(id)) : '/inventory'

  return (
    <div className="page-item-form">
      <div className="crumb">
        <Link to="/inventory">{t.nav.inventory}</Link> / {editing ? <Link to={back}>{detail.data?.item.tag ?? name}</Link> : t.itemForm.crumbNew}
        {editing && ` / ${t.itemForm.crumbEdit}`}
      </div>
      <form className="narrow" onSubmit={submit}>
        <div className="ph" style={{ marginBottom: 18 }}>
          <div>
            <h1>{editing ? t.itemForm.editTitle(name) : t.itemForm.newTitle}</h1>
            <p>{editing ? t.itemForm.editLead : t.itemForm.newLead}</p>
          </div>
        </div>

        <ErrorBar message={detail.error && t.common.failed(detail.error)} />

        <div className="item-kinds" role="radiogroup" aria-label={t.item.kind}>
          {KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={draft.kind === kind}
              className={`k${draft.kind === kind ? ' on' : ''}`}
              onClick={() => setDraft((current) => ({ ...current, kind }))}
            >
              <ItemKindIcon kind={kind} size={20} />
              {t.itemKind[kind]}
            </button>
          ))}
        </div>

        <section className="card blk">
          <div className="card-h">
            <h2>{t.itemForm.what}</h2>
          </div>
          <div className="fs">
            {chip ? (
              <>
                <Field id="item-phone-number" label={t.itemForm.phoneNumber} hint={t.itemForm.phoneNumberHint}>
                  <input id="item-phone-number" className="input mono" inputMode="tel" value={draft.phoneNumber} maxLength={30} onChange={set('phoneNumber')} />
                </Field>
                <Field id="item-carrier" label={t.itemForm.carrier}>
                  <input id="item-carrier" className="input" list="item-carriers" value={draft.carrier} maxLength={40} onChange={set('carrier')} />
                  <datalist id="item-carriers">
                    {CARRIERS.map((carrier) => (
                      <option key={carrier} value={carrier} />
                    ))}
                  </datalist>
                </Field>
                <Field id="item-in-item" label={t.itemForm.inItem}>
                  <select id="item-in-item" className="input" value={draft.inItemId} onChange={set('inItemId')}>
                    <option value="">{t.itemForm.inItemNone}</option>
                    {phones.map((phone) => (
                      <option key={phone.id} value={phone.id}>
                        {[itemTitle(phone), phone.tag, phone.person?.name].filter(Boolean).join(' · ')}
                      </option>
                    ))}
                  </select>
                </Field>
              </>
            ) : (
              <Field id="item-model" label={t.itemForm.model}>
                <input id="item-model" className="input" value={draft.model} maxLength={120} onChange={set('model')} />
              </Field>
            )}
            <Field id="item-serial" label={chip ? t.itemForm.iccid : t.itemForm.serial} hint={chip ? t.itemForm.iccidHint : t.itemForm.serialHint}>
              <input id="item-serial" className="input mono" value={draft.serial} maxLength={80} onChange={set('serial')} onBlur={checkSerial} />
            </Field>
            {found && (
              <div className={`found full${completesApp ? '' : ' taken'}`} role="status">
                <span className="x">{completesApp ? t.itemForm.serialApp(found.title) : t.itemForm.serialTaken(found.title)}</span>
                <Link className="btn sm" to={itemPath(found.id)}>
                  {t.itemForm.openTaken}
                </Link>
              </div>
            )}
            <Field id="item-tag" label={t.itemForm.tag} hint={editing || completesApp ? undefined : t.itemForm.tagHint}>
              <input id="item-tag" className="input mono" value={draft.tag} maxLength={40} onChange={set('tag')} />
            </Field>
            <Field id="item-place" label={t.itemForm.place} hint={t.itemForm.placeHint}>
              <input id="item-place" className="input" value={draft.place} maxLength={80} onChange={set('place')} />
            </Field>
          </div>
        </section>

        {draft.kind === 'computer' && (
          <section className="card blk">
            <div className="card-h">
              <h2>{t.itemForm.specs}</h2>
              <span className="c">{t.itemForm.specsHint}</span>
            </div>
            <div className="fs">
              <Field id="item-maker" label={t.itemForm.maker}>
                <input id="item-maker" className="input" value={draft.maker} maxLength={40} onChange={set('maker')} />
              </Field>
              <Field id="item-cpu" label={t.itemForm.cpu}>
                <input id="item-cpu" className="input" value={draft.cpu} maxLength={80} onChange={set('cpu')} />
              </Field>
              <Field id="item-memory" label={t.itemForm.memory} hint={badNumbers.includes('memoryGb') ? t.itemForm.numberBad : undefined}>
                <input id="item-memory" className="input" inputMode="numeric" value={draft.memoryGb} onChange={set('memoryGb')} aria-invalid={badNumbers.includes('memoryGb')} />
              </Field>
              <Field id="item-storage" label={t.itemForm.storage} hint={badNumbers.includes('storageGb') ? t.itemForm.numberBad : undefined}>
                <input id="item-storage" className="input" inputMode="numeric" value={draft.storageGb} onChange={set('storageGb')} aria-invalid={badNumbers.includes('storageGb')} />
              </Field>
              <Field id="item-os" label={t.itemForm.os}>
                <input id="item-os" className="input" value={draft.os} maxLength={60} onChange={set('os')} />
              </Field>
              <Field id="item-year" label={t.itemForm.year} hint={badNumbers.includes('year') ? t.itemForm.numberBad : undefined}>
                <input id="item-year" className="input" inputMode="numeric" value={draft.year} onChange={set('year')} aria-invalid={badNumbers.includes('year')} />
              </Field>
            </div>
          </section>
        )}

        <section className="card blk" hidden={chip}>
          <div className="card-h">
            <h2>{t.itemForm.purchase}</h2>
            <span className="c">{t.itemForm.purchaseLater}</span>
          </div>
          <div className="fs">
            <Field id="item-date" label={t.itemForm.purchasedOn}>
              <input id="item-date" className="input" type="date" value={draft.purchasedOn} onChange={set('purchasedOn')} />
            </Field>
            <Field id="item-price" label={t.itemForm.price} hint={priceCents === undefined ? t.itemForm.priceBad(amount(PRICE_EXAMPLE)) : t.itemForm.priceHint(money(PRICE_EXAMPLE), currency)}>
              <input id="item-price" className="input" inputMode="decimal" value={draft.price} onChange={set('price')} aria-invalid={priceCents === undefined} />
            </Field>
            <Field id="item-supplier" label={t.itemForm.supplier}>
              <input id="item-supplier" className="input" value={draft.supplier} maxLength={120} onChange={set('supplier')} />
            </Field>
            <Field id="item-cost-center" label={t.itemForm.costCenter}>
              <input id="item-cost-center" className="input" value={draft.costCenter} maxLength={80} onChange={set('costCenter')} />
            </Field>
            <Field id="item-invoice" label={t.itemForm.invoice}>
              <input id="item-invoice" className="input" value={draft.invoice} maxLength={80} onChange={set('invoice')} />
            </Field>
            <Field id="item-warranty" label={t.itemForm.warrantyUntil} hint={t.itemForm.warrantyHint}>
              <input id="item-warranty" className="input" type="date" value={draft.warrantyUntil} onChange={set('warrantyUntil')} />
            </Field>
          </div>
        </section>

        {!editing && !completesApp && (
          <section className="card blk">
            <div className="card-h">
              <h2>{t.itemForm.holder}</h2>
            </div>
            <div className="fs">
              <div className="full">
                <Field id="item-person" label={t.itemForm.person}>
                  <select id="item-person" className="input" value={personId} onChange={(event) => setPersonId(event.target.value)}>
                    <option value="">{t.itemForm.stock}</option>
                    {(people.data ?? []).map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.area ? `${person.name} · ${person.area}` : person.name}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            </div>
          </section>
        )}

        {error && <div className="error-bar">{error}</div>}

        <div className="form-foot">
          <Link className="btn" to={back}>
            {t.itemForm.cancel}
          </Link>
          <button type="submit" className="btn primary" disabled={busy || blocked}>
            {editing ? t.itemForm.save : completesApp ? t.itemForm.completeApp : t.itemForm.create}
          </button>
        </div>
      </form>
    </div>
  )
}
