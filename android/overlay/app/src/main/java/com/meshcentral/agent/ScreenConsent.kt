package com.meshcentral.agent

import android.app.Activity
import android.app.AlertDialog
import android.app.AppOpsManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.Process

object ScreenConsent {
    private const val PROJECT_MEDIA_OP = "android:project_media"

    fun systemWillAsk(context: Context): Boolean {
        val ops = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        return try {
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ops.unsafeCheckOpNoThrow(PROJECT_MEDIA_OP, Process.myUid(), context.packageName)
            } else {
                @Suppress("DEPRECATION")
                ops.checkOpNoThrow(PROJECT_MEDIA_OP, Process.myUid(), context.packageName)
            }
            mode != AppOpsManager.MODE_ALLOWED
        } catch (e: Exception) {
            false
        }
    }
}

class ScreenConsentActivity : Activity() {
    private var dialog: AlertDialog? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setFinishOnTouchOutside(false)
        setResult(RESULT_CANCELED)
        dialog = AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Light_Dialog_Alert)
            .setTitle(R.string.screen_consent_title)
            .setMessage(R.string.screen_consent_message)
            .setCancelable(false)
            .setPositiveButton(R.string.screen_consent_allow) { _, _ -> answer(RESULT_OK) }
            .setNegativeButton(R.string.screen_consent_refuse) { _, _ -> answer(RESULT_CANCELED) }
            .show()
        dialog?.getButton(AlertDialog.BUTTON_POSITIVE)?.filterTouchesWhenObscured = true
        dialog?.getButton(AlertDialog.BUTTON_NEGATIVE)?.filterTouchesWhenObscured = true
    }

    private fun answer(result: Int) {
        setResult(result)
        finish()
    }

    override fun onDestroy() {
        dialog?.dismiss()
        dialog = null
        super.onDestroy()
    }
}
