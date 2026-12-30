package com.agentlb.android.core

import java.text.SimpleDateFormat
import java.time.Instant
import java.util.Date
import java.util.Locale

private val MUSE_NUM_REGEX = Regex("""^muse-(\d+)$""", RegexOption.IGNORE_CASE)
private val TUAN89_EMAIL_REGEX = Regex("""@(?:tuan89\.site|shoptoolgiare\.com)$""", RegexOption.IGNORE_CASE)
private val TMAIL_EMAIL_REGEX = Regex("""@(?:wapium\.com|tmailgo\.com|tmail\.pk)$""", RegexOption.IGNORE_CASE)
private const val COOKIELESS_VM_FRESH_MS = 42L * 3_600_000L

/**
 * Formats Muse account title matching dashboard (`#N` for `muse-N`, custom `label` if set).
 */
fun formatMuseDisplayName(account: MuseAccount): String {
    val name = account.name.trim()
    val label = account.label?.trim().orEmpty()
    if (label.isNotEmpty() && label != name) return label
    val match = MUSE_NUM_REGEX.matchEntire(name)
    if (match != null) return "#${match.groupValues[1]}"
    return name.ifEmpty { label.ifEmpty { "muse" } }
}

fun formatMuseAccountShortName(rawName: String?): String {
    val name = rawName?.trim().orEmpty()
    if (name.isEmpty()) return "muse"
    val match = MUSE_NUM_REGEX.matchEntire(name)
    return if (match != null) "#${match.groupValues[1]}" else name
}

/**
 * Sorts Muse accounts numerically (`muse-1`, `muse-2`, ..., `muse-10`) then alphabetically.
 */
fun sortMuseAccounts(accounts: List<MuseAccount>): List<MuseAccount> =
    accounts.sortedWith { a, b ->
        val am = MUSE_NUM_REGEX.matchEntire(a.name.trim())
        val bm = MUSE_NUM_REGEX.matchEntire(b.name.trim())
        when {
            am != null && bm != null -> {
                val an = am.groupValues[1].toLongOrNull() ?: Long.MAX_VALUE
                val bn = bm.groupValues[1].toLongOrNull() ?: Long.MAX_VALUE
                val cmp = an.compareTo(bn)
                if (cmp != 0) cmp else a.name.compareTo(b.name, ignoreCase = true)
            }
            am != null -> -1
            bm != null -> 1
            else -> a.name.compareTo(b.name, ignoreCase = true)
        }
    }

/**
 * Matches server/dashboard logic for Meta's newer `/api/hatch/token` rollout where no separate
 * `hatch_vml` cookie is issued: if a fresh check or healthy reply succeeded within 42 hours,
 * suppress the false "Brak tokenu VM" warning.
 */
fun hasFreshCookielessVmCheck(account: MuseAccount, nowMs: Long = System.currentTimeMillis()): Boolean {
    if (!account.vmAuthExpiresAt.isNullOrBlank() || account.state == "login_required") return false
    val usageCheckAt = account.lastUsageCheck
        ?.takeIf { it.result == "read" || it.result == "no_reading" }
        ?.at
    val candidates = listOfNotNull(
        account.connectorsCheckedAt,
        usageCheckAt,
        if (account.lastError.isNullOrBlank()) account.lastReplyAt else null,
        if (account.lastError.isNullOrBlank() && (account.state == "healthy" || account.state == "awaiting_approval")) {
            account.lastActivityAt
        } else {
            null
        },
    )
    val latestMs = candidates.mapNotNull { iso ->
        runCatching { Instant.parse(iso).toEpochMilli() }.getOrNull()
    }.maxOrNull() ?: return false
    return (nowMs - latestMs) < COOKIELESS_VM_FRESH_MS
}

/**
 * Counts enabled Muse web accounts eligible for 24/7 server-side OTP auto-renewal.
 */
fun countMuseRenewCandidates(data: MuseAccountsResponse?, nowMs: Long = System.currentTimeMillis()): Int {
    val accounts = data?.accounts ?: return 0
    return accounts.count { acc ->
        isMuseAutoRenewCandidate(acc, nowMs)
    }
}

fun isMuseAutoRenewCandidate(account: MuseAccount, nowMs: Long = System.currentTimeMillis()): Boolean {
    if (!account.enabled || account.transport == "http-api") return false
    if (account.state == "vpn_unavailable" || account.egress?.ok == false) return false
    val email = account.email?.trim().orEmpty()
    val isTuan89 = TUAN89_EMAIL_REGEX.containsMatchIn(email)
    val isTmail = TMAIL_EMAIL_REGEX.containsMatchIn(email)
    if (!isTuan89 && !isTmail) return false
    if (!isTuan89 && !account.hasPassword) return false
    val vmDue = account.vmAuthExpiringSoon && !hasFreshCookielessVmCheck(account, nowMs)
    return account.state == "login_required" || !account.hasSession || vmDue
}

fun isMuseBridgeRenewBusy(data: MuseAccountsResponse?): Boolean =
    data?.bridgeBusy == true && data.bridgeBusyOp in setOf("renew", "renew-expired", "auto-renew")

fun formatMuseBusyPill(data: MuseAccountsResponse?): String? {
    if (data == null || !data.bridgeBusy) return null
    val opLabel = when (data.bridgeBusyOp) {
        "auto-renew", "renew", "renew-expired" -> "Odnawianie"
        "check-drive" -> "Sprawdzanie GD"
        "check-all" -> "Sprawdzanie wszystkich"
        "periodic-check" -> "Sprawdzanie w tle"
        else -> "Sprawdzanie"
    }
    val target = data.bridgeBusyAccount?.takeIf { it.isNotBlank() }
        ?.let { ": ${formatMuseAccountShortName(it)}" }
        .orEmpty()
    val extras = buildList {
        if (data.bridgeBusySource == "client-key") add("akta-trans")
        if (data.bridgeManualQueued) add("czeka ręczne")
    }
    val extraSuffix = if (extras.isNotEmpty()) " (${extras.joinToString(" · ")})" else ""
    return "⏳ $opLabel$target$extraSuffix"
}

fun formatMuseUsageCheckLine(check: MuseUsageCheck?): Pair<String, Boolean>? {
    if (check == null) return null
    val resultText = when (check.result) {
        "read" -> "odczytano"
        "no_reading" -> "brak odczytu"
        "login_required" -> "wymaga logowania"
        "vpn_unavailable" -> "niedostępny VPN"
        "muse_unavailable" -> "Muse niedostępne (503)"
        else -> return null
    }
    val prefix = if (check.automatic) "Auto-sprawdzenie" else "Ostatnie sprawdzenie"
    val ts = formatShortDateTime(check.at)
    val line = buildString {
        append(prefix)
        if (!ts.isNullOrBlank()) append(" $ts")
        append(" · ")
        append(resultText)
    }
    return line to (check.result != "read")
}

fun formatShortDateTime(isoTimestamp: String?): String? {
    if (isoTimestamp.isNullOrBlank()) return null
    val epochMs = runCatching { Instant.parse(isoTimestamp).toEpochMilli() }.getOrNull() ?: return null
    return SimpleDateFormat("dd.MM HH:mm", Locale.getDefault()).format(Date(epochMs))
}
