package com.meshcentral.agent

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.util.Log
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

object ManagedDevice {
    fun extraEnrollUrl(context: Context) = "${context.packageName}.ENROLL_URL"
    fun extraEnrollCode(context: Context) = "${context.packageName}.ENROLL_CODE"

    private const val TAG = "SupportManaged"
    private const val PREFS = "managed"
    private const val KEY_URL = "enrollUrl"
    private const val KEY_CODE = "enrollCode"
    private const val ENROLL_PATH = "/android/v1/enroll"
    private const val TIMEOUT_MS = 15_000
    private const val MAX_RESPONSE_BYTES = 8_192
    private val CODE = Regex("^[A-Za-z0-9_-]{32,128}$")
    private val LINK = Regex("^mc://[^,\\s]{1,255},[^,\\s]{1,255},[^,\\s]{1,255}$")
    private val HOST = Regex("^[A-Za-z0-9.-]{1,253}$")
    private val enrolling = AtomicBoolean(false)

    private class CodeRefused(message: String) : IOException(message)

    data class PairingCode(val enrollUrl: String, val code: String, val host: String)

    fun pairingCode(text: String): PairingCode? {
        val uri = runCatching { Uri.parse(text.trim()) }.getOrNull() ?: return null
        if (uri.scheme != "mc" || uri.userInfo != null || uri.query != null || uri.fragment != null) return null
        val host = uri.host ?: return null
        if (!HOST.matches(host) || !ServerPin.allows(host)) return null
        val segments = uri.pathSegments
        if (segments.size != 2 || segments[0] != "pair" || !CODE.matches(segments[1])) return null
        val authority = if (uri.port in 1..65535) "$host:${uri.port}" else host
        return PairingCode("https://$authority$ENROLL_PATH", segments[1], host)
    }

    fun pair(context: Context, pairing: PairingCode, done: (link: String?, refused: Boolean) -> Unit) {
        val appContext = context.applicationContext
        Thread {
            try {
                done(redeem(appContext, pairing.enrollUrl, pairing.code), false)
            } catch (e: CodeRefused) {
                Log.w(TAG, "the support panel refused the pairing code: ${e.message}")
                done(null, true)
            } catch (e: Exception) {
                Log.w(TAG, "pairing failed: ${e.javaClass.simpleName}")
                done(null, false)
            }
        }.start()
    }

    fun isDeviceOwner(context: Context) = policy(context).isDeviceOwnerApp(context.packageName)

    fun adminExtras(intent: Intent?): PersistableBundle? {
        if (intent == null) return null
        return if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE, PersistableBundle::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE)
        }
    }

    fun provisioned(context: Context, extras: PersistableBundle?) {
        applyPolicies(context)
        val url = extras?.getString(extraEnrollUrl(context))
        val code = extras?.getString(extraEnrollCode(context))
        if (url == null || code == null) {
            Log.w(TAG, "provisioned without an enrollment code")
            return
        }
        if (!CODE.matches(code) || enrollUrl(context, url) == null) {
            Log.w(TAG, "provisioned with an enrollment code or address this app does not accept")
            return
        }
        prefs(context).edit().putString(KEY_URL, url).putString(KEY_CODE, code).apply()
    }

    fun applyPolicies(context: Context) {
        if (!isDeviceOwner(context)) return
        runCatching {
            val dpm = policy(context)
            val admin = admin(context)
            dpm.setUninstallBlocked(admin, context.packageName, true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                dpm.setOrganizationName(admin, context.getString(R.string.managed_organization))
                dpm.setShortSupportMessage(admin, context.getString(R.string.managed_short_support))
                dpm.setLongSupportMessage(admin, context.getString(R.string.managed_long_support))
            }
            if (Build.VERSION.SDK_INT >= 33) grant(dpm, admin, context, Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT >= 37) grant(dpm, admin, context, Manifest.permission.ACCESS_LOCAL_NETWORK)
        }.onFailure { Log.w(TAG, "could not apply the device owner policies: ${it.message}") }
    }

    fun policies(context: Context): JSONObject {
        val r = JSONObject()
        if (!isDeviceOwner(context)) return r.put("deviceOwner", false)
        val dpm = policy(context)
        r.put("deviceOwner", true)
        r.put("uninstallBlocked", dpm.isUninstallBlocked(admin(context), context.packageName))
        r.put("enrollmentPending", prefs(context).getString(KEY_CODE, null) != null)
        return r
    }

    fun enroll(context: Context, paired: (String) -> Unit) {
        val prefs = prefs(context)
        val url = prefs.getString(KEY_URL, null) ?: return
        val code = prefs.getString(KEY_CODE, null) ?: return
        if (!enrolling.compareAndSet(false, true)) return
        val appContext = context.applicationContext
        Thread {
            try {
                val link = redeem(appContext, url, code)
                prefs.edit().remove(KEY_URL).remove(KEY_CODE).apply()
                Log.i(TAG, "enrolled with the support panel")
                paired(link)
            } catch (e: CodeRefused) {
                prefs.edit().remove(KEY_URL).remove(KEY_CODE).apply()
                Log.w(TAG, "the support panel refused the enrollment code: ${e.message}")
            } catch (e: Exception) {
                Log.w(TAG, "enrollment failed, will try again when the app opens: ${e.javaClass.simpleName}")
            } finally {
                enrolling.set(false)
            }
        }.start()
    }

    private fun redeem(context: Context, address: String, code: String): String {
        val url = enrollUrl(context, address) ?: throw CodeRefused("unsupported enrollment address")
        val connection = url.openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.doOutput = true
            connection.setRequestProperty("content-type", "application/json")
            connection.outputStream.use { it.write(JSONObject().put("code", code).toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            if (status == 400 || status == 404 || status == 410) throw CodeRefused("status $status")
            if (status != 200) throw IOException("status $status")
            val body = connection.inputStream.use { stream ->
                val bytes = stream.readNBytesCompat(MAX_RESPONSE_BYTES + 1)
                if (bytes.size > MAX_RESPONSE_BYTES) throw IOException("response too large")
                String(bytes, Charsets.UTF_8)
            }
            val link = JSONObject(body).optString("link")
            if (!LINK.matches(link)) throw CodeRefused("the panel answered without a pairing link")
            if (!ServerPin.allowsLink(link)) throw CodeRefused("the panel answered with a server this app does not accept")
            return link
        } finally {
            connection.disconnect()
        }
    }

    private fun java.io.InputStream.readNBytesCompat(limit: Int): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(1024)
        while (out.size() < limit) {
            val read = read(buffer, 0, minOf(buffer.size, limit - out.size()))
            if (read < 0) break
            out.write(buffer, 0, read)
        }
        return out.toByteArray()
    }

    private fun enrollUrl(context: Context, address: String): URL? {
        val url = runCatching { URL(address) }.getOrNull() ?: return null
        val debuggable = (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        if (url.protocol != "https" && !(debuggable && url.protocol == "http")) return null
        if (url.host.isNullOrEmpty() || url.userInfo != null || !ServerPin.allows(url.host)) return null
        return url
    }

    private fun grant(dpm: DevicePolicyManager, admin: ComponentName, context: Context, permission: String) {
        dpm.setPermissionGrantState(admin, context.packageName, permission, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
    }

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun policy(context: Context) = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager

    private fun admin(context: Context) = ComponentName(context, SupportAdminReceiver::class.java)
}
