package com.meshcentral.agent

import android.app.ActivityManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.time.Instant
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

object SupportCommands {
    const val HELP = "support-device, support-battery, support-storage, support-memory, support-network, support-apps [filter],\r\n" +
        "  support-open-app-settings <package>, support-lock, support-reboot, support-clear-app-data <package>"

    private val PACKAGE_NAME = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")
    private val REACHABILITY_HOSTS = listOf("google.com", "slack.com", "web.whatsapp.com", "meet.google.com")
    private const val REACHABILITY_TIMEOUT_MS = 3_000
    private const val REACHABILITY_BUDGET_MS = 10_000L
    private const val REBOOT_DELAY_MS = 3_000L

    fun handle(context: Context, cmd: String, args: List<String>): String? = try {
        when (cmd) {
            "support-device" -> device(context)
            "support-battery" -> battery(context)
            "support-storage" -> storage()
            "support-memory" -> memory(context)
            "support-network" -> network(context)
            "support-apps" -> apps(context, args.firstOrNull())
            "support-open-app-settings" -> openAppSettings(context, args.firstOrNull())
            "support-lock" -> lock(context)
            "support-reboot" -> reboot(context)
            "support-clear-app-data" -> clearAppData(context, args.firstOrNull())
            else -> null
        }
    } catch (e: Exception) {
        failure("${e.javaClass.simpleName}: ${e.message ?: "no detail"}")
    }

    private fun device(context: Context): String {
        val r = JSONObject()
        r.put("manufacturer", Build.MANUFACTURER)
        r.put("model", Build.MODEL)
        r.put("androidVersion", Build.VERSION.RELEASE)
        r.put("sdk", Build.VERSION.SDK_INT)
        r.put("securityPatch", Build.VERSION.SECURITY_PATCH)
        r.put("uptimeHours", Math.round(SystemClock.elapsedRealtime() / 360_000.0) / 10.0)
        r.put("supportMode", if (isDeviceOwner(context)) "device owner" else "regular app")
        r.put("managed", ManagedDevice.policies(context))
        return r.toString(2)
    }

    private fun battery(context: Context): String {
        val intent = context.applicationContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            ?: return failure("battery status unavailable")
        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
        val health = intent.getIntExtra(BatteryManager.EXTRA_HEALTH, BatteryManager.BATTERY_HEALTH_UNKNOWN)
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val r = JSONObject()
        r.put("percent", if (scale > 0) level * 100 / scale else -1)
        r.put("status", when (status) {
            BatteryManager.BATTERY_STATUS_CHARGING -> "charging"
            BatteryManager.BATTERY_STATUS_FULL -> "full"
            BatteryManager.BATTERY_STATUS_DISCHARGING -> "discharging"
            BatteryManager.BATTERY_STATUS_NOT_CHARGING -> "not charging"
            else -> "unknown"
        })
        r.put("pluggedInto", when (plugged) {
            BatteryManager.BATTERY_PLUGGED_AC -> "wall charger"
            BatteryManager.BATTERY_PLUGGED_USB -> "usb"
            BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wireless"
            else -> "nothing"
        })
        r.put("health", when (health) {
            BatteryManager.BATTERY_HEALTH_GOOD -> "good"
            BatteryManager.BATTERY_HEALTH_OVERHEAT -> "overheat"
            BatteryManager.BATTERY_HEALTH_DEAD -> "dead"
            BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "over voltage"
            BatteryManager.BATTERY_HEALTH_COLD -> "cold"
            else -> "unknown"
        })
        r.put("temperatureCelsius", intent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) / 10.0)
        r.put("batterySaverOn", power.isPowerSaveMode)
        return r.toString(2)
    }

    private fun storage(): String {
        val stat = StatFs(Environment.getDataDirectory().path)
        val total = stat.blockCountLong * stat.blockSizeLong
        val free = stat.availableBlocksLong * stat.blockSizeLong
        val r = JSONObject()
        r.put("freeGB", gigabytes(free))
        r.put("totalGB", gigabytes(total))
        r.put("freePercent", if (total > 0) free * 100 / total else -1)
        return r.toString(2)
    }

    private fun memory(context: Context): String {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val info = ActivityManager.MemoryInfo()
        manager.getMemoryInfo(info)
        val r = JSONObject()
        r.put("availableGB", gigabytes(info.availMem))
        r.put("totalGB", gigabytes(info.totalMem))
        r.put("systemSaysLowMemory", info.lowMemory)
        return r.toString(2)
    }

    private fun network(context: Context): String {
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val capabilities = manager.activeNetwork?.let { manager.getNetworkCapabilities(it) }
        val r = JSONObject()
        r.put("airplaneMode", Settings.Global.getInt(context.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) == 1)
        if (capabilities == null) {
            r.put("activeNetwork", "none")
        } else {
            val transports = JSONArray()
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) transports.put("wifi")
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) transports.put("mobile data")
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) transports.put("ethernet")
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) transports.put("vpn")
            r.put("activeNetwork", transports)
            r.put("internetValidated", capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))
            r.put("metered", !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
            r.put("downstreamMbps", capabilities.linkDownstreamBandwidthKbps / 1000.0)
        }
        if (capabilities == null) {
            r.put("sites", "skipped: the phone has no network")
            return r.toString(2)
        }
        val pool = Executors.newFixedThreadPool(REACHABILITY_HOSTS.size)
        try {
            val checks = pool.invokeAll(REACHABILITY_HOSTS.map { host -> Callable { reach(host) } }, REACHABILITY_BUDGET_MS, TimeUnit.MILLISECONDS)
            val sites = JSONArray()
            checks.forEachIndexed { i, check ->
                sites.put(
                    if (check.isCancelled) JSONObject().put("site", REACHABILITY_HOSTS[i]).put("reachable", false).put("timedOut", true)
                    else check.get()
                )
            }
            r.put("sites", sites)
        } finally {
            pool.shutdownNow()
        }
        return r.toString(2)
    }

    private fun reach(host: String): JSONObject {
        val r = JSONObject()
        r.put("site", host)
        val address = try {
            InetAddress.getByName(host)
        } catch (e: Exception) {
            r.put("resolves", false)
            return r
        }
        r.put("resolves", true)
        r.put("blockedLocally", address.isAnyLocalAddress || address.isLoopbackAddress)
        val started = SystemClock.elapsedRealtime()
        try {
            Socket().use { it.connect(InetSocketAddress(address, 443), REACHABILITY_TIMEOUT_MS) }
            r.put("reachable", true)
            r.put("milliseconds", SystemClock.elapsedRealtime() - started)
        } catch (e: Exception) {
            r.put("reachable", false)
        }
        return r
    }

    private fun apps(context: Context, filter: String?): String {
        val pm = context.packageManager
        val needle = filter?.lowercase()
        val lines = pm.getInstalledPackages(0)
            .filter { it.applicationInfo != null }
            .filter { needle != null || isUserFacing(it.applicationInfo!!) }
            .map { pkg -> Pair(pm.getApplicationLabel(pkg.applicationInfo!!).toString(), pkg) }
            .filter { (name, pkg) -> needle == null || name.lowercase().contains(needle) || pkg.packageName.lowercase().contains(needle) }
            .sortedBy { (name, _) -> name.lowercase() }
            .map { (name, pkg) ->
                val updated = Instant.ofEpochMilli(pkg.lastUpdateTime).toString().substring(0, 10)
                val disabled = if (pkg.applicationInfo!!.enabled) "" else " | disabled"
                "$name | ${pkg.packageName} | ${pkg.versionName ?: "?"} | updated $updated$disabled"
            }
        if (lines.isEmpty()) return if (needle == null) "no apps installed by the user" else "no app matches \"$filter\""
        return "name | package | version | last update\n" + lines.joinToString("\n")
    }

    private fun isUserFacing(app: ApplicationInfo) =
        (app.flags and ApplicationInfo.FLAG_SYSTEM) == 0 || (app.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0

    private fun openAppSettings(context: Context, packageName: String?): String {
        val target = installedPackage(context, packageName) ?: return failure("unknown or invalid package: ${packageName ?: "(none)"}")
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$target"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        return ok("opened the settings page of $target on the screen")
    }

    private fun lock(context: Context): String {
        if (!isDeviceOwner(context)) return notOwner()
        policy(context).lockNow()
        return ok("screen locked")
    }

    private fun reboot(context: Context): String {
        if (!isDeviceOwner(context)) return notOwner()
        val appContext = context.applicationContext
        Thread {
            Thread.sleep(REBOOT_DELAY_MS)
            runCatching { policy(appContext).reboot(admin(appContext)) }
        }.start()
        return ok("restarting in ${REBOOT_DELAY_MS / 1000} seconds")
    }

    private fun clearAppData(context: Context, packageName: String?): String {
        if (!isDeviceOwner(context)) return notOwner()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return failure("needs Android 9 or newer")
        val target = installedPackage(context, packageName) ?: return failure("unknown or invalid package: ${packageName ?: "(none)"}")
        if (target == context.packageName) return failure("refusing to clear the support app itself")
        val done = CountDownLatch(1)
        var succeeded = false
        val executor = Executors.newSingleThreadExecutor()
        try {
            policy(context).clearApplicationUserData(admin(context), target, executor) { _, success ->
                succeeded = success
                done.countDown()
            }
            if (!done.await(15, TimeUnit.SECONDS)) return failure("the phone did not confirm within 15 s")
        } finally {
            executor.shutdown()
        }
        return if (succeeded) ok("cleared the data of $target") else failure("the phone refused to clear $target")
    }

    private fun installedPackage(context: Context, packageName: String?): String? {
        if (packageName == null || !PACKAGE_NAME.matches(packageName)) return null
        return try {
            context.packageManager.getPackageInfo(packageName, 0)
            packageName
        } catch (e: PackageManager.NameNotFoundException) {
            null
        }
    }

    private fun policy(context: Context) = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager

    private fun admin(context: Context) = ComponentName(context, SupportAdminReceiver::class.java)

    private fun isDeviceOwner(context: Context) = policy(context).isDeviceOwnerApp(context.packageName)

    private fun gigabytes(bytes: Long) = Math.round(bytes / 1e8) / 10.0

    private fun ok(message: String) = JSONObject().put("ok", true).put("result", message).toString(2)

    private fun failure(message: String) = JSONObject().put("ok", false).put("error", message).toString(2)

    private fun notOwner() = failure("this action needs the support app to be the device owner, and it is a regular app on this phone")
}
