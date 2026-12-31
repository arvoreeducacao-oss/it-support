'use strict'

const fs = require('node:fs')

const [source, target, mode] = process.argv.slice(2)
const accountsOnly = mode === '--accounts'
const config = JSON.parse(fs.readFileSync(source, 'utf8'))
const backupZipPassword = process.env.MESH_BACKUP_ZIP_PASSWORD

if (accountsOnly) {
  delete config.settings.autoBackup
}

if (config.settings.autoBackup) {
  if (!backupZipPassword) throw new Error('MESH_BACKUP_ZIP_PASSWORD is required: the daily backup holds the server keys and must not leave unencrypted')
  config.settings.autoBackup.zipPassword = backupZipPassword
}

fs.writeFileSync(target, JSON.stringify(config, null, 2), { mode: 0o600 })
