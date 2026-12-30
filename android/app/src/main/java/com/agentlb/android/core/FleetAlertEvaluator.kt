package com.agentlb.android.core

enum class AlertSeverity {
    CRITICAL,
    WARNING,
}

data class FleetAlert(
    val key: String,
    val title: String,
    val body: String,
    val severity: AlertSeverity,
)

/**
 * Pure fleet health evaluator shared between UI summaries and WorkManager notifications.
 * Produces stable alert keys so background polling notifies once per new problem and
 * re-notifies only if the problem clears and later recurs.
 */
object FleetAlertEvaluator {
    private const val TOKEN_EXPIRY_WARN_MS = 2 * 3600_000L

    fun evaluate(
        status: StatusResponse?,
        agy: AgyAccountsResponse?,
        nowMs: Long = System.currentTimeMillis(),
        serverAlerts: AlertsResponse? = null,
        muse: MuseAccountsResponse? = null,
    ): List<FleetAlert> {
        val alerts = mutableListOf<FleetAlert>()
        val seenKeys = mutableSetOf<String>()
        fun addUnique(alert: FleetAlert) {
            if (seenKeys.add(alert.key)) {
                alerts += alert
            }
        }

        status?.accounts?.forEach { acc ->
            if (acc.disabled) return@forEach
            val providerLabel = when {
                acc.isGrok -> "Grok"
                acc.provider.equals("codex", ignoreCase = true) -> "Codex"
                acc.provider.equals("byok", ignoreCase = true) -> "BYOK"
                acc.provider.equals("anthropic", ignoreCase = true) -> "Claude"
                else -> acc.provider.replaceFirstChar { it.uppercaseChar() }
            }
            val reason = acc.unavailable ?: acc.lastError?.reason

            when {
                acc.deadRefreshToken -> {
                    alerts += FleetAlert(
                        key = "pool:${acc.stableId}:dead_refresh",
                        title = "$providerLabel: wygasły token odświeżania (${acc.name})",
                        body = "Token odświeżania został odrzucony (invalid_grant) — wymagane ponowne logowanie OAuth.",
                        severity = AlertSeverity.CRITICAL,
                    )
                }
                reason == "auth" || reason == "unauthorized" || acc.status == "error" || acc.status == "auth" || acc.needsRelogin -> {
                    alerts += FleetAlert(
                        key = "pool:${acc.stableId}:auth",
                        title = "$providerLabel: błąd autoryzacji (${acc.name})",
                        body = acc.lastError?.error ?: "Konto wymaga sprawdzenia lub ponownego logowania.",
                        severity = AlertSeverity.CRITICAL,
                    )
                }
                reason == "entitlement" || reason == "identity-verification" -> {
                    alerts += FleetAlert(
                        key = "pool:${acc.stableId}:$reason",
                        title = "$providerLabel: blokada konta (${acc.name})",
                        body = acc.lastError?.error ?: "Konto zablokowane ($reason).",
                        severity = AlertSeverity.CRITICAL,
                    )
                }
                reason == "quota" || reason == "exhausted" || reason == "upstream-rejected" -> {
                    alerts += FleetAlert(
                        key = "pool:${acc.stableId}:quota",
                        title = "$providerLabel: wyczerpany limit (${acc.name})",
                        body = "Osiągnięto limit zapytań — oczekiwanie na reset okna.",
                        severity = AlertSeverity.WARNING,
                    )
                }
                acc.type == "oauth" && !acc.hasRefreshToken && acc.expiresAt != null &&
                    acc.expiresAt - nowMs in 0..TOKEN_EXPIRY_WARN_MS -> {
                    alerts += FleetAlert(
                        key = "pool:${acc.stableId}:expiring",
                        title = "$providerLabel: token wkrótce wygaśnie (${acc.name})",
                        body = "Brak refresh tokenu — zaloguj konto ponownie.",
                        severity = AlertSeverity.WARNING,
                    )
                }
            }
        }

        if (agy?.enabled == true) {
            agy.accounts.forEach { acc ->
                if (!acc.enabled) return@forEach
                val diagStatus = acc.effectiveDiagStatus
                when {
                    diagStatus in AgyAccount.RESTRICTED_AGY_STATUSES -> {
                        alerts += FleetAlert(
                            key = "agy:${acc.id}:$diagStatus",
                            title = "AGY: ${agyStatusLabel(diagStatus)} (${acc.displayName})",
                            body = "Konto Google wyłączone z rotacji przez diagnostykę ($diagStatus).",
                            severity = AlertSeverity.CRITICAL,
                        )
                    }
                    acc.health?.requiresReview == true -> {
                        alerts += FleetAlert(
                            key = "agy:${acc.id}:health:${acc.health.reason}",
                            title = "AGY: wymaga uwagi (${acc.displayName})",
                            body = "Powód: ${acc.health.reason ?: "nieznany"}",
                            severity = AlertSeverity.CRITICAL,
                        )
                    }
                    acc.quotaUntil != null && acc.quotaUntil > nowMs -> {
                        alerts += FleetAlert(
                            key = "agy:${acc.id}:quota",
                            title = "AGY: limit wyczerpany (${acc.displayName})",
                            body = acc.quotaMessage ?: "Oczekiwanie na odnowienie limitu Google.",
                            severity = AlertSeverity.WARNING,
                        )
                    }
                }
            }
        }

        if (muse?.enabled == true) {
            muse.accounts.forEach { acc ->
                if (!acc.enabled) return@forEach
                when {
                    acc.state == "login_required" || !acc.hasAnyAuth -> {
                        alerts += FleetAlert(
                            key = "muse:${acc.name}:login_required",
                            title = "Muse: wymagane logowanie (${acc.name})",
                            body = acc.lastError ?: "Sesja Muse wygasła lub nie została zapisana — zaloguj przez API OAuth lub noVNC.",
                            severity = AlertSeverity.CRITICAL,
                        )
                    }
                    acc.state == "awaiting_approval" || acc.awaitingApproval -> {
                        alerts += FleetAlert(
                            key = "muse:${acc.name}:awaiting_approval",
                            title = "Muse: wymaga zatwierdzenia (${acc.name})",
                            body = acc.approvalPrompt?.take(180) ?: "Muse oczekuje na zatwierdzenie akcji w wątku.",
                            severity = AlertSeverity.WARNING,
                        )
                    }
                    acc.state == "token_limited" -> {
                        alerts += FleetAlert(
                            key = "muse:${acc.name}:token_limited",
                            title = "Muse: wyczerpany limit (${acc.name})",
                            body = acc.tokenLimitReason ?: "Osiągnięto limit tokenów Muse — oczekiwanie na reset.",
                            severity = AlertSeverity.WARNING,
                        )
                    }
                    acc.state == "vpn_unavailable" -> {
                        alerts += FleetAlert(
                            key = "muse:${acc.name}:vpn_unavailable",
                            title = "Muse: niedostępne połączenie (${acc.name})",
                            body = acc.egress?.reason ?: "Region wyjściowy ${acc.vpnRegion} jest niedostępny.",
                            severity = AlertSeverity.CRITICAL,
                        )
                    }
                    acc.state == "error" -> {
                        alerts += FleetAlert(
                            key = "muse:${acc.name}:error",
                            title = "Muse: błąd konta (${acc.name})",
                            body = acc.lastError ?: "Ostatnie sprawdzenie lub wysyłka zakończyła się błędem.",
                            severity = AlertSeverity.WARNING,
                        )
                    }
                }
            }
        }

        alerts.forEach { seenKeys.add(it.key) }

        serverAlerts?.alerts?.forEach { rule ->
            if (!rule.firing) return@forEach
            val ruleId = rule.stableRuleId
            val severity = if (rule.severity.equals("critical", ignoreCase = true)) {
                AlertSeverity.CRITICAL
            } else {
                AlertSeverity.WARNING
            }
            addUnique(
                FleetAlert(
                    key = "server:$ruleId",
                    title = serverAlertTitle(ruleId),
                    body = rule.summary.ifBlank { "Aktywna reguła alertu serwera: $ruleId" },
                    severity = severity,
                ),
            )
        }

        return alerts
    }

    fun serverAlertTitle(ruleId: String): String = when (ruleId) {
        "high_error_rate" -> "Serwer: wysoki odsetek błędów"
        "open_circuit_breakers" -> "Serwer: otwarte bezpieczniki kont"
        "pool_quota_high" -> "Serwer: wysokie zużycie limitów puli"
        "ttft_spike" -> "Serwer: wzrost opóźnień TTFT"
        "event_loop_lag" -> "Serwer: przeciążenie pętli zdarzeń"
        "agy_queue_saturation" -> "Serwer: kolejka AGY przeciążona"
        "expiring_oauth_tokens" -> "Serwer: wygasające tokeny OAuth"
        "expiring_client_keys" -> "Serwer: wygasające klucze klientów"
        "client_budget_status" -> "Serwer: przekroczony lub bliski budżet USD"
        "muse_us_vpn_down" -> "Serwer: niedostępny tunel Muse VPN"
        "muse_login_required" -> "Serwer: konta Muse wymagają logowania"
        "muse_pool_exhausted" -> "Serwer: pula Muse wyczerpana"
        else -> "Serwer: alert ($ruleId)"
    }

    fun diffNewAlerts(
        current: List<FleetAlert>,
        previouslySeenKeys: Set<String>,
    ): List<FleetAlert> = current.filter { it.key !in previouslySeenKeys }

    fun agyStatusLabel(status: String?): String = when (status) {
        "available" -> "Sprawne"
        "auth_invalid" -> "Zaloguj konto ponownie"
        "forbidden" -> "Odmowa dostępu Google"
        "validation_required" -> "Wymagana weryfikacja Google"
        "subscription_required" -> "Wymagana subskrypcja"
        "tos_violation" -> "Blokada regulaminowa"
        "configuration_error" -> "Błąd konfiguracji diagnostyki"
        "error" -> "Błąd sprawdzenia"
        null -> "Nieznany"
        else -> status
    }
}
