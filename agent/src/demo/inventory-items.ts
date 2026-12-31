import type { ItemKind } from '../api/inventory.ts'

export type Bought = { months: number; cents: number | null; supplier: string; invoice: string; warrantyMonths?: number }

export type Specs = { maker: string; cpu: string; memoryGb: number; storageGb: number; os: string }

export type ItemSeed = {
  tag: string
  kind: ItemKind
  model?: string
  serial?: string
  holder?: string
  place?: string
  bought?: Bought
  costCenter?: string
  specs?: Specs
  device?: string
  chip?: { number: string; carrier: string; inTag: string }
  termPending?: boolean
}

const DELL = 'Bluebird Computer Supply'
const LENOVO = 'Bluebird Computer Supply'
const HP = 'Harbor Office Systems'
const APPLE = 'Orchard Device Store'
const PHONES = 'Harbor Mobile'
const OFFICE = 'Brightline Office'

const windows = (maker: string, cpu: string, memoryGb: number, storageGb: number, os = 'Windows 11 Pro'): Specs => ({ maker, cpu, memoryGb, storageGb, os })
const mac = (cpu: string, memoryGb: number, storageGb: number): Specs => ({ maker: 'Apple', cpu, memoryGb, storageGb, os: 'macOS 26' })

export const COMPUTERS: ItemSeed[] = [
  { tag: 'NB-0014', kind: 'computer', model: 'Dell Latitude 5440', serial: 'DEMO-5440-0014', holder: 'priya', costCenter: 'Sales', bought: { months: 26, cents: 139_000, supplier: DELL, invoice: 'BCS-2024-0381', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1345U', 16, 512) },
  { tag: 'NB-0021', kind: 'computer', model: 'Lenovo ThinkPad T14 Gen 4', serial: 'DEMO-T14G4-0021', holder: 'kwame', costCenter: 'Engineering', bought: { months: 17, cents: 178_000, supplier: LENOVO, invoice: 'BCS-2025-0127', warrantyMonths: 36 }, specs: windows('Lenovo', 'Core i7-1365U', 32, 1024) },
  { tag: 'NB-0009', kind: 'computer', model: 'HP EliteBook 840 G8', serial: 'DEMO-840G8-0009', holder: 'fatima', costCenter: 'Finance', bought: { months: 50, cents: 125_000, supplier: HP, invoice: 'HOS-2022-0904', warrantyMonths: 36 }, specs: windows('HP', 'Core i5-1145G7', 8, 256) },
  { tag: 'NB-0031', kind: 'computer', model: 'Dell Latitude 7440', serial: 'DEMO-7440-0031', holder: 'lucas', costCenter: 'Sales', bought: { months: 13, cents: 189_000, supplier: DELL, invoice: 'BCS-2025-0466', warrantyMonths: 36 }, specs: windows('Dell', 'Core i7-1365U', 16, 512) },
  { tag: 'DT-0003', kind: 'computer', model: 'Dell OptiPlex 7010', serial: 'DEMO-7010-0003', holder: 'henrik', place: 'Finance, 3rd floor', costCenter: 'Finance', bought: { months: 25, cents: 98_000, supplier: DELL, invoice: 'BCS-2024-0412', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-13500', 16, 512) },
  { tag: 'NB-0017', kind: 'computer', model: 'Lenovo ThinkPad E14 Gen 5', serial: 'DEMO-E14G5-0017', holder: 'isabel', costCenter: 'Support', bought: { months: 23, cents: 104_000, supplier: LENOVO, invoice: 'BCS-2024-0599', warrantyMonths: 24 }, specs: windows('Lenovo', 'Core i5-1335U', 16, 512) },
  { tag: 'NB-0005', kind: 'computer', model: 'HP ProBook 450 G7', serial: 'DEMO-450G7-0005', holder: 'marta', costCenter: 'Operations', bought: { months: 64, cents: 89_000, supplier: HP, invoice: 'HOS-2021-0233', warrantyMonths: 12 }, specs: windows('HP', 'Core i5-10210U', 8, 256, 'Windows 10 Pro') },
  { tag: 'NB-0026', kind: 'computer', model: 'Dell Latitude 5420', serial: 'DEMO-5420-0026', holder: 'chloe', costCenter: 'Operations', bought: { months: 49, cents: 115_000, supplier: DELL, invoice: 'BCS-2022-1012', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1145G7', 8, 256) },
  { tag: 'MB-0002', kind: 'computer', model: 'MacBook Pro 14" (M3 Pro, 2023)', serial: 'DEMO-MBP14-0002', holder: 'elena', costCenter: 'Engineering', bought: { months: 22.5, cents: 239_900, supplier: APPLE, invoice: 'ODS-2024-0077', warrantyMonths: 24 }, specs: mac('Apple M3 Pro', 18, 512) },
  { tag: 'MB-0007', kind: 'computer', model: 'MacBook Air 13" (M2, 2022)', serial: 'DEMO-MBA13-0007', holder: 'zara', costCenter: 'Marketing', bought: { months: 30, cents: 129_900, supplier: APPLE, invoice: 'ODS-2023-0218', warrantyMonths: 36 }, specs: mac('Apple M2', 16, 512) },
  { tag: 'MB-0004', kind: 'computer', model: 'MacBook Pro 16" (M1 Pro, 2021)', serial: 'DEMO-MBP16-0004', holder: 'arjun', costCenter: 'Engineering', bought: { months: 47, cents: 269_900, supplier: APPLE, invoice: 'ODS-2022-0045', warrantyMonths: 36 }, specs: mac('Apple M1 Pro', 16, 1024) },
  { tag: 'MB-0011', kind: 'computer', model: 'MacBook Pro 14" (M4, 2024)', serial: 'DEMO-MBP14-0011', holder: 'jonas', costCenter: 'IT', bought: { months: 11, cents: 179_900, supplier: APPLE, invoice: 'ODS-2025-0190', warrantyMonths: 36 }, specs: mac('Apple M4', 24, 1024) },
  { tag: 'NB-0033', kind: 'computer', model: 'Lenovo ThinkPad E16 Gen 1', serial: 'DEMO-E16G1-0033', place: 'IT room, shelf B', costCenter: 'IT', bought: { months: 1, cents: 109_000, supplier: LENOVO, invoice: 'BCS-2026-0702', warrantyMonths: 36 }, specs: windows('Lenovo', 'Core i5-1335U', 16, 512) },
  { tag: 'NB-0012', kind: 'computer', model: 'Dell Latitude 3420', serial: 'DEMO-3420-0012', place: 'IT room, loaner shelf', costCenter: 'IT', bought: { months: 44, cents: 82_000, supplier: DELL, invoice: 'BCS-2022-1240', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1135G7', 8, 256) },
  { tag: 'NB-0019', kind: 'computer', model: 'Lenovo ThinkPad T490', serial: 'DEMO-T490-0019', holder: 'noah', costCenter: 'Engineering', bought: { months: 70, cents: 132_000, supplier: LENOVO, invoice: 'BCS-2020-0915', warrantyMonths: 36 }, specs: windows('Lenovo', 'Core i5-8265U', 16, 256, 'Windows 10 Pro') },
  { tag: 'NB-0024', kind: 'computer', model: 'Lenovo ThinkPad X1 Carbon Gen 11', serial: 'DEMO-X1C11-0024', holder: 'yuki', costCenter: 'Engineering', bought: { months: 5, cents: 215_000, supplier: LENOVO, invoice: 'BCS-2026-0388', warrantyMonths: 36 }, specs: windows('Lenovo', 'Core i7-1365U', 32, 1024) },
  { tag: 'NB-0028', kind: 'computer', model: 'Dell Latitude 5440', serial: 'DEMO-5440-0028', holder: 'grace', costCenter: 'Finance', bought: { months: 11, cents: 139_000, supplier: DELL, invoice: 'BCS-2025-0820', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1345U', 16, 512) },
  { tag: 'NB-0016', kind: 'computer', model: 'Lenovo ThinkPad E14 Gen 4', serial: 'DEMO-E14G4-0016', holder: 'liam', costCenter: 'Support', bought: { months: 36, cents: 98_000, supplier: LENOVO, invoice: 'BCS-2023-0611', warrantyMonths: 24 }, specs: windows('Lenovo', 'Core i5-1235U', 8, 256) },
  { tag: 'MB-0009', kind: 'computer', model: 'MacBook Air 13" (M2, 2022)', serial: 'DEMO-MBA13-0009', holder: 'ben', costCenter: 'Marketing', bought: { months: 37, cents: 129_900, supplier: APPLE, invoice: 'ODS-2022-0219', warrantyMonths: 36 }, specs: mac('Apple M2', 8, 256) },
  { tag: 'NB-0035', kind: 'computer', model: 'Dell Latitude 5440', serial: 'DEMO-5440-0035', holder: 'daniel', costCenter: 'Sales', bought: { months: 26, cents: 139_000, supplier: DELL, invoice: 'BCS-2024-0381', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1345U', 16, 512) },
  { tag: 'NB-0036', kind: 'computer', model: 'Dell Latitude 5440', serial: 'DEMO-5440-0036', holder: 'sofia', costCenter: 'Sales', bought: { months: 7, cents: 141_000, supplier: DELL, invoice: 'BCS-2026-0102', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1345U', 16, 512) },
  { tag: 'NB-0037', kind: 'computer', model: 'Dell Latitude 5440', serial: 'DEMO-5440-0037', holder: 'amara', costCenter: 'Sales', bought: { months: 12, cents: 139_000, supplier: DELL, invoice: 'BCS-2025-0731', warrantyMonths: 36 }, specs: windows('Dell', 'Core i5-1345U', 16, 512) },
  { tag: 'NB-0011', kind: 'computer', model: 'Lenovo ThinkPad E14 Gen 5', serial: 'DEMO-E14G5-0011', holder: 'aisha', costCenter: 'Support', bought: { months: 9, cents: 104_000, supplier: LENOVO, invoice: 'BCS-2025-1104', warrantyMonths: 24 }, specs: windows('Lenovo', 'Core i5-1335U', 16, 512) },
  { tag: 'NB-0007', kind: 'computer', model: 'Lenovo ThinkPad T14 Gen 3', serial: 'DEMO-T14G3-0007', holder: 'mateo', costCenter: 'IT', bought: { months: 32, cents: 145_000, supplier: LENOVO, invoice: 'BCS-2023-0330', warrantyMonths: 36 }, specs: windows('Lenovo', 'Core i7-1265U', 16, 512) },
  { tag: 'NB-0008', kind: 'computer', model: 'Lenovo ThinkPad T14 Gen 3', serial: 'DEMO-T14G3-0008', holder: 'hana', costCenter: 'IT', bought: { months: 32, cents: 145_000, supplier: LENOVO, invoice: 'BCS-2023-0330', warrantyMonths: 36 }, specs: windows('Lenovo', 'Core i7-1265U', 16, 512) },
  { tag: 'NB-0001', kind: 'computer', model: 'Dell Latitude 7440', serial: 'DEMO-7440-0001', holder: 'tomasz', costCenter: 'IT', bought: { months: 14, cents: 189_000, supplier: DELL, invoice: 'BCS-2025-0466', warrantyMonths: 36 }, specs: windows('Dell', 'Core i7-1365U', 32, 1024) },
  { tag: 'NB-0020', kind: 'computer', model: 'HP ProBook 440 G8', serial: 'DEMO-440G8-0020', holder: 'omar', costCenter: 'Operations', bought: { months: 54, cents: 96_000, supplier: HP, invoice: 'HOS-2022-0310', warrantyMonths: 12 }, specs: windows('HP', 'Core i5-1135G7', 8, 256) },
  { tag: 'NB-0002', kind: 'computer', model: 'HP ProBook 440 G5', serial: 'DEMO-440G5-0002', place: 'IT room, e-waste bin', costCenter: 'IT', bought: { months: 86, cents: 78_000, supplier: HP, invoice: 'HOS-2019-0118', warrantyMonths: 12 }, specs: windows('HP', 'Core i5-8250U', 8, 256, 'Windows 10 Pro') },
]

export const ACCESSORIES: ItemSeed[] = [
  { tag: 'MN-0101', kind: 'monitor', model: 'Dell P2422H 24"', serial: 'DEMO-P2422H-0101', holder: 'kwame', costCenter: 'Engineering', bought: { months: 17, cents: 24_900, supplier: OFFICE, invoice: 'BLO-2025-0042' } },
  { tag: 'MN-0102', kind: 'monitor', model: 'Dell P2422H 24"', serial: 'DEMO-P2422H-0102', holder: 'fatima', costCenter: 'Finance', bought: { months: 29, cents: 24_900, supplier: OFFICE, invoice: 'BLO-2024-0015' } },
  { tag: 'MN-0103', kind: 'monitor', model: 'Dell P2422H 24"', serial: 'DEMO-P2422H-0103', holder: 'henrik', costCenter: 'Finance', bought: { months: 29, cents: 24_900, supplier: OFFICE, invoice: 'BLO-2024-0015' } },
  { tag: 'MN-0104', kind: 'monitor', model: 'Dell P2422H 24"', serial: 'DEMO-P2422H-0104', holder: 'elena', costCenter: 'Engineering', bought: { months: 22, cents: 24_900, supplier: OFFICE, invoice: 'BLO-2024-0081' } },
  { tag: 'MN-0105', kind: 'monitor', model: 'Dell P2422H 24"', serial: 'DEMO-P2422H-0105', holder: 'isabel', costCenter: 'Support', bought: { months: 22, cents: 24_900, supplier: OFFICE, invoice: 'BLO-2024-0081' } },
  { tag: 'MN-0106', kind: 'monitor', model: 'Dell P2422H 24"', serial: 'DEMO-P2422H-0106', holder: 'chloe', costCenter: 'Operations', bought: { months: 29, cents: 24_900, supplier: OFFICE, invoice: 'BLO-2024-0015' } },
  { tag: 'MN-0107', kind: 'monitor', model: 'LG 27UL500 27" 4K', serial: 'DEMO-27UL500-0107', holder: 'zara', costCenter: 'Marketing', bought: { months: 30, cents: 32_900, supplier: OFFICE, invoice: 'BLO-2023-0207' } },
  { tag: 'MN-0108', kind: 'monitor', model: 'LG 27UL500 27" 4K', serial: 'DEMO-27UL500-0108', holder: 'arjun', costCenter: 'Engineering', bought: { months: 30, cents: 32_900, supplier: OFFICE, invoice: 'BLO-2023-0207' } },
  { tag: 'PR-0201', kind: 'peripheral', model: 'Logitech MX Keys', holder: 'kwame', costCenter: 'Engineering', bought: { months: 17, cents: 11_900, supplier: OFFICE, invoice: 'BLO-2025-0042' } },
  { tag: 'PR-0202', kind: 'peripheral', model: 'Logitech MX Master 3S', holder: 'elena', costCenter: 'Engineering', bought: { months: 22, cents: 9_900, supplier: OFFICE, invoice: 'BLO-2024-0081' } },
  { tag: 'PR-0203', kind: 'peripheral', model: 'Jabra Evolve2 65 headset', serial: 'DEMO-EV265-0203', holder: 'isabel', costCenter: 'Support', bought: { months: 22, cents: 22_900, supplier: OFFICE, invoice: 'BLO-2024-0081', warrantyMonths: 24 } },
  { tag: 'PR-0204', kind: 'peripheral', model: 'Jabra Evolve2 65 headset', serial: 'DEMO-EV265-0204', holder: 'aisha', costCenter: 'Support', bought: { months: 9, cents: 22_900, supplier: OFFICE, invoice: 'BLO-2025-1110', warrantyMonths: 24 } },
  { tag: 'PR-0205', kind: 'peripheral', model: 'Jabra Evolve2 65 headset', serial: 'DEMO-EV265-0205', holder: 'liam', costCenter: 'Support', bought: { months: 22, cents: 22_900, supplier: OFFICE, invoice: 'BLO-2024-0081', warrantyMonths: 24 } },
  { tag: 'PR-0206', kind: 'peripheral', model: 'Logitech C920 HD Pro webcam', holder: 'lucas', costCenter: 'Sales', bought: { months: 34, cents: 6_900, supplier: OFFICE, invoice: 'BLO-2023-0102' } },
  { tag: 'PR-0207', kind: 'peripheral', model: 'Dell Dock WD19S', serial: 'DEMO-WD19S-0207', holder: 'fatima', costCenter: 'Finance', bought: { months: 29, cents: 25_900, supplier: DELL, invoice: 'BCS-2024-0055' } },
  { tag: 'PR-0208', kind: 'peripheral', model: 'Dell Dock WD19S', serial: 'DEMO-WD19S-0208', holder: 'priya', costCenter: 'Sales', bought: { months: 26, cents: 25_900, supplier: DELL, invoice: 'BCS-2024-0381' } },
  { tag: 'PR-0209', kind: 'peripheral', model: 'ThinkPad Universal USB-C Dock', serial: 'DEMO-TUD-0209', holder: 'kwame', costCenter: 'Engineering', bought: { months: 17, cents: 21_900, supplier: LENOVO, invoice: 'BCS-2025-0127' } },
  { tag: 'PR-0210', kind: 'peripheral', model: 'Logitech Brio 4K webcam', place: 'IT room, shelf A' },
  { tag: 'FN-0301', kind: 'furniture', model: 'Ergonomic office chair, mesh back', holder: 'marta', place: 'Operations, 2nd floor', costCenter: 'Operations', bought: { months: 40, cents: 48_900, supplier: OFFICE, invoice: 'BLO-2023-0011' } },
  { tag: 'FN-0302', kind: 'furniture', model: 'Height-adjustable desk 160 cm', holder: 'fatima', place: 'Finance, 3rd floor', costCenter: 'Finance' },
  { tag: 'OT-0401', kind: 'other', model: 'Epson EB-W51 projector', serial: 'DEMO-EBW51-0401', place: 'IT room, loaner shelf', costCenter: 'IT', bought: { months: 20, cents: 62_900, supplier: OFFICE, invoice: 'BLO-2024-0140', warrantyMonths: 24 } },
]

export const PHONE_ITEMS: ItemSeed[] = [
  { tag: 'PH-0003', kind: 'phone', model: 'Samsung Galaxy A54 5G', device: 'NW-PH-03', costCenter: 'Sales', bought: { months: 19, cents: 44_900, supplier: PHONES, invoice: 'HMB-2025-0033', warrantyMonths: 24 } },
  { tag: 'PH-0007', kind: 'phone', model: 'Motorola moto g84 5G', device: 'NW-PH-07', costCenter: 'Sales', bought: { months: 7, cents: 29_900, supplier: PHONES, invoice: 'HMB-2026-0012', warrantyMonths: 12 } },
  { tag: 'PH-0001', kind: 'phone', model: 'Samsung Galaxy A35 5G', device: 'NW-PH-01', costCenter: 'Operations', bought: { months: 14, cents: 34_900, supplier: PHONES, invoice: 'HMB-2025-0108', warrantyMonths: 24 } },
  { tag: 'PH-0005', kind: 'phone', model: 'Xiaomi Redmi Note 13', device: 'NW-PH-05', costCenter: 'Support' },
  { tag: 'PH-0009', kind: 'phone', model: 'Samsung Galaxy A15', device: 'NW-PH-09', place: 'IT room, shelf A', costCenter: 'IT', bought: { months: 3, cents: 19_900, supplier: PHONES, invoice: 'HMB-2026-0201', warrantyMonths: 12 } },
]

export const CHIPS: ItemSeed[] = [
  { tag: 'CH-01', kind: 'chip', holder: 'daniel', chip: { number: '+1 555-0142', carrier: 'Acme Mobile', inTag: 'PH-0003' }, costCenter: 'Sales' },
  { tag: 'CH-02', kind: 'chip', holder: 'omar', chip: { number: '+1 555-0177', carrier: 'Acme Mobile', inTag: 'PH-0001' }, costCenter: 'Operations' },
  { tag: 'CH-03', kind: 'chip', chip: { number: '+1 555-0190', carrier: 'Acme Mobile', inTag: 'PH-0009' }, place: 'IT room, shelf A', costCenter: 'IT' },
]
