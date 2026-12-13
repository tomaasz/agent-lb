package com.agentlb.android.core

internal enum class AlertActionKind(val wire: String) {
    DISABLE("disable"),
    PIN("pin"),
    TEST("test"),
}

internal enum class AlertActionTarget(val wire: String) {
    POOL("pool"),
    AGY("agy"),
}

internal data class PlannedAlertAction(
    val kind: AlertActionKind,
    val target: AlertActionTarget,
    val accountId: String,
    val requestCode: Int,
)

private val allowedRoles = setOf("admin", "operator")

internal fun planAlertActions(alertCount: Int, key: String, role: String?): List<PlannedAlertAction> {
    if (alertCount != 1) return emptyList()
    if (role == null || role !in allowedRoles) return emptyList()
    val parts = key.split(':')
    if (parts.size < 3) return emptyList()
    val target = when (parts[0]) {
        "pool" -> AlertActionTarget.POOL
        "agy" -> AlertActionTarget.AGY
        else -> return emptyList()
    }
    val accountId = parts[1]
    if (accountId.isBlank()) return emptyList()
    return AlertActionKind.entries.map { kind ->
        PlannedAlertAction(
            kind = kind,
            target = target,
            accountId = accountId,
            requestCode = alertActionRequestCode(key, kind),
        )
    }
}

internal fun alertActionRequestCode(alertKey: String, kind: AlertActionKind): Int {
    var hash = 17
    val token = "$alertKey|${kind.wire}"
    token.forEach { ch -> hash = 31 * hash + ch.code }
    return hash and 0x7fffffff
}

internal fun alertActionExtras(alertKey: String, kind: AlertActionKind): Map<String, String> {
    val parts = alertKey.split(':')
    return mapOf(
        "action" to kind.wire,
        "kind" to parts.first(),
        "accountId" to parts.getOrElse(1) { "" },
        "alertKey" to alertKey,
    )
}

internal fun disableBody(target: AlertActionTarget): Map<String, Any> = when (target) {
    AlertActionTarget.POOL -> mapOf("disabled" to true)
    AlertActionTarget.AGY -> mapOf("enabled" to false)
}

internal fun poolPinBody(): Map<String, Int> = mapOf("priority" to 0)

internal fun agyPinBody(accountId: String, alreadyPinned: Boolean): String? =
    if (alreadyPinned) null else accountId
