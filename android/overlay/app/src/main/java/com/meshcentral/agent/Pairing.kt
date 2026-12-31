package com.meshcentral.agent

import android.widget.Toast
import android.app.AlertDialog

object Pairing {
    fun confirm(activity: MainActivity, pairing: ManagedDevice.PairingCode, done: (paired: Boolean) -> Unit): AlertDialog =
        AlertDialog.Builder(activity)
            .setTitle(R.string.pairing_title)
            .setMessage(activity.getString(R.string.setup_message, pairing.host))
            .setCancelable(false)
            .setPositiveButton(android.R.string.ok) { _, _ -> redeem(activity, pairing, done) }
            .setNeutralButton(android.R.string.cancel) { _, _ -> done(false) }
            .show()

    private fun redeem(activity: MainActivity, pairing: ManagedDevice.PairingCode, done: (paired: Boolean) -> Unit) {
        Toast.makeText(activity, R.string.pairing_code_checking, Toast.LENGTH_SHORT).show()
        ManagedDevice.pair(activity, pairing) { link, refused ->
            activity.runOnUiThread {
                if (link != null) {
                    activity.setMeshServerLink(link)
                    done(true)
                } else {
                    Toast.makeText(activity, if (refused) R.string.pairing_code_refused else R.string.pairing_code_offline, Toast.LENGTH_LONG).show()
                    done(false)
                }
            }
        }
    }
}
