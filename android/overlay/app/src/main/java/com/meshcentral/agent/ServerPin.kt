package com.meshcentral.agent

object ServerPin {
    private val AUTHORITY = Regex("^([A-Za-z0-9.-]{1,253})(:[0-9]{1,5})?$")

    fun allows(host: String?): Boolean {
        if (ServerPinConfig.HOSTS.isEmpty()) return true
        return host != null && host.lowercase() in ServerPinConfig.HOSTS
    }

    fun allowsLink(link: String?): Boolean {
        if (link == null || !link.startsWith("mc://")) return false
        if (ServerPinConfig.HOSTS.isEmpty()) return true
        val authority = link.removePrefix("mc://").substringBefore(',')
        val match = AUTHORITY.matchEntire(authority) ?: return false
        return allows(match.groupValues[1])
    }
}
