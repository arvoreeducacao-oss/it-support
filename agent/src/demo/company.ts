export const COMPANY_DOMAIN = 'northwind.example'

export type DemoPerson = {
  key: string
  name: string
  area: string
  role: string
  joinedDaysAgo: number
  leaving?: { status: 'leaving' | 'left'; lastDayWorkdays: number }
}

export const PEOPLE: DemoPerson[] = [
  { key: 'jonas', name: 'Jonas Weber', area: 'IT', role: 'IT Manager', joinedDaysAgo: 1910 },
  { key: 'mateo', name: 'Mateo Alvarez', area: 'IT', role: 'IT Support Analyst', joinedDaysAgo: 740 },
  { key: 'hana', name: 'Hana Kobayashi', area: 'IT', role: 'IT Support Analyst', joinedDaysAgo: 415 },
  { key: 'tomasz', name: 'Tomasz Nowak', area: 'IT', role: 'Systems Administrator', joinedDaysAgo: 1260 },
  { key: 'priya', name: 'Priya Raman', area: 'Sales', role: 'Account Executive', joinedDaysAgo: 690 },
  { key: 'amara', name: 'Amara Okafor', area: 'Sales', role: 'Sales Operations Analyst', joinedDaysAgo: 380 },
  { key: 'lucas', name: 'Lucas Moreau', area: 'Sales', role: 'Sales Manager', joinedDaysAgo: 1530 },
  { key: 'sofia', name: 'Sofia Rossi', area: 'Sales', role: 'Sales Development Representative', joinedDaysAgo: 210 },
  { key: 'daniel', name: 'Daniel Kim', area: 'Sales', role: 'Account Executive', joinedDaysAgo: 880 },
  { key: 'fatima', name: 'Fatima Al-Sayed', area: 'Finance', role: 'Financial Controller', joinedDaysAgo: 1720 },
  { key: 'henrik', name: 'Henrik Larsen', area: 'Finance', role: 'Accountant', joinedDaysAgo: 960 },
  { key: 'grace', name: 'Grace Chen', area: 'Finance', role: 'Payroll Specialist', joinedDaysAgo: 330 },
  { key: 'kwame', name: 'Kwame Mensah', area: 'Engineering', role: 'Backend Engineer', joinedDaysAgo: 540 },
  { key: 'elena', name: 'Elena Petrova', area: 'Engineering', role: 'Engineering Manager', joinedDaysAgo: 1395 },
  { key: 'arjun', name: 'Arjun Mehta', area: 'Engineering', role: 'Frontend Engineer', joinedDaysAgo: 1105 },
  { key: 'noah', name: 'Noah Williams', area: 'Engineering', role: 'QA Engineer', joinedDaysAgo: 620 },
  { key: 'yuki', name: 'Yuki Tanaka', area: 'Engineering', role: 'Data Engineer', joinedDaysAgo: 150 },
  { key: 'isabel', name: 'Isabel Navarro', area: 'Support', role: 'Support Lead', joinedDaysAgo: 1180 },
  { key: 'liam', name: "Liam O'Brien", area: 'Support', role: 'Support Specialist', joinedDaysAgo: 805, leaving: { status: 'leaving', lastDayWorkdays: 4 } },
  { key: 'aisha', name: 'Aisha Bello', area: 'Support', role: 'Support Specialist', joinedDaysAgo: 275 },
  { key: 'marta', name: 'Marta Kowalska', area: 'Operations', role: 'Office Manager', joinedDaysAgo: 2050 },
  { key: 'omar', name: 'Omar Haddad', area: 'Operations', role: 'Logistics Coordinator', joinedDaysAgo: 455 },
  { key: 'chloe', name: 'Chloe Dubois', area: 'Operations', role: 'Procurement Analyst', joinedDaysAgo: 1010, leaving: { status: 'left', lastDayWorkdays: -9 } },
  { key: 'zara', name: 'Zara Ahmed', area: 'Marketing', role: 'Marketing Lead', joinedDaysAgo: 760 },
  { key: 'ben', name: 'Ben Carter', area: 'Marketing', role: 'Content Designer', joinedDaysAgo: 95 },
]

export type OperatorKey = 'jonas' | 'mateo' | 'hana' | 'tomasz'

export const OPERATORS: { key: OperatorKey; role: 'operator' | 'admin' }[] = [
  { key: 'jonas', role: 'admin' },
  { key: 'mateo', role: 'operator' },
  { key: 'hana', role: 'operator' },
  { key: 'tomasz', role: 'operator' },
]

export const ADMIN: OperatorKey = 'jonas'

export function person(key: string): DemoPerson {
  const found = PEOPLE.find((candidate) => candidate.key === key)
  if (!found) throw new Error(`no demo person ${key}`)
  return found
}

export function emailOf(key: string): string {
  const words = person(key)
    .name.toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^a-z]/g, ''))
  return `${words[0]}.${words[words.length - 1]}@${COMPANY_DOMAIN}`
}

export function slackIdOf(key: string): string {
  const index = PEOPLE.findIndex((candidate) => candidate.key === key)
  if (index < 0) throw new Error(`no demo person ${key}`)
  return `U0NW${(index + 1).toString(36).toUpperCase().padStart(4, '0')}`
}
