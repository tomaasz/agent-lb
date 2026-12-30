package com.agentlb.android.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Group
import androidx.compose.material.icons.rounded.Security
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.VpnKey
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AppUpdateManager
import com.agentlb.android.ui.theme.AgentLbColors
import kotlin.math.roundToInt

@Composable
fun SettingsScreen(
    state: AgentLbUiState,
    onAddServer: () -> Unit,
    onSwitchServer: (profileId: String) -> Unit,
    onDeleteServer: (profileId: String) -> Unit,
    onSaveSettings: (backgroundAlerts: Boolean, pollIntervalSeconds: Int) -> Unit,
    onToggleDrain: () -> Unit,
    onRestartServer: () -> Unit,
    onDisconnectAll: () -> Unit,
    onCheckForUpdates: () -> Unit,
    onDownloadAndInstallUpdate: () -> Unit,
    onInstallDownloadedUpdate: () -> Unit,
    onExportBilling: (format: String, window: String) -> Unit,
    onOpenUsers: () -> Unit,
    onOpenClientGroups: () -> Unit,
    onOpenVault: () -> Unit,
    onOpenPhoneAgent: () -> Unit,
) {
    val context = LocalContext.current
    val isAdmin = state.sessionRole == null || state.sessionRole == "admin"
    var exportWindow by remember { mutableStateOf("24h") }
    var alertsEnabled by remember(state.config.backgroundAlertsEnabled) {
        mutableStateOf(state.config.backgroundAlertsEnabled)
    }
    var pollSlider by remember(state.config.pollIntervalSeconds) {
        mutableFloatStateOf(state.config.pollIntervalSeconds.toFloat())
    }
    var confirmRestart by remember { mutableStateOf(false) }

    if (confirmRestart) {
        AlertDialog(
            onDismissRequest = { confirmRestart = false },
            title = { Text("Zrestartować serwer Agent LB?") },
            text = { Text("Serwer przejdzie w tryb drain, dokończy aktywne żądania i uruchomi się ponownie.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmRestart = false
                        onRestartServer()
                    },
                ) {
                    Text("Restartuj", color = AgentLbColors.ErrorRed)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmRestart = false }) {
                    Text("Anuluj")
                }
            },
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            border = BorderStroke(1.dp, AgentLbColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Serwery Agent LB (${state.config.profiles.size})", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    OutlinedButton(onClick = onAddServer) {
                        Icon(Icons.Rounded.Add, contentDescription = null)
                        Text("Dodaj")
                    }
                }

                state.config.profiles.forEach { profile ->
                    val isActive = profile.id == state.config.activeProfileId
                    Card(
                        colors = CardDefaults.cardColors(containerColor = AgentLbColors.SurfaceVariant),
                        border = BorderStroke(
                            1.dp,
                            if (isActive) AgentLbColors.HealthyGreen else AgentLbColors.Border,
                        ),
                        onClick = { onSwitchServer(profile.id) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(profile.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
                                    if (isActive) {
                                        Icon(
                                            Icons.Rounded.CheckCircle,
                                            contentDescription = "Aktywny",
                                            tint = AgentLbColors.HealthyGreen,
                                        )
                                    }
                                }
                                Text(profile.baseUrl, style = MaterialTheme.typography.bodySmall, color = AgentLbColors.AccentBlue)
                            }
                            IconButton(onClick = { onDeleteServer(profile.id) }) {
                                Icon(
                                    Icons.Rounded.Delete,
                                    contentDescription = "Usuń serwer",
                                    tint = AgentLbColors.ErrorRed,
                                )
                            }
                        }
                    }
                }

                val hc = state.status?.autoHealthCheck
                if (hc != null) {
                    Text(
                        text = "Auto-diagnostyka serwera: ${if (hc.enabled) "Aktywna (co ${hc.intervalSeconds / 60} min)" else "Wyłączona"}",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    val recStats = hc.recoveryStats
                    if (recStats != null) {
                        val summaryText = if (recStats.attempts > 0) {
                            "Auto-naprawa: ${recStats.recovered} odzyskane · ${recStats.failed} błędów · ${recStats.deadRefreshTokens} wygasłych tokenów"
                        } else {
                            "Auto-naprawa: brak zdarzeń od startu serwera"
                        }
                        Text(
                            text = summaryText,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (recStats.deadRefreshTokens > 0) AgentLbColors.WarningAmber else AgentLbColors.TextMuted,
                        )
                    }
                    val lastEv = hc.recoveryHistory.firstOrNull()
                    if (lastEv != null) {
                        val outcomeLabel = when (lastEv.outcome) {
                            "recovered" -> "odzyskano"
                            "dead_refresh_token" -> "wygasły refresh"
                            else -> "błąd"
                        }
                        Text(
                            text = "Ostatnie zdarzenie: ${lastEv.account} (${lastEv.provider}) — $outcomeLabel",
                            style = MaterialTheme.typography.labelSmall,
                            color = AgentLbColors.TextMuted,
                        )
                    }
                }

                val enc = state.status?.storageEncryption
                if (enc != null) {
                    val encText = when {
                        enc.enabled -> "Szyfrowanie konfiguracji: AES-256-GCM (${enc.source ?: "aktywne"}${if (!enc.kekId.isNullOrBlank()) " · KEK ${enc.kekId}" else ""})"
                        !enc.error.isNullOrBlank() -> "Szyfrowanie konfiguracji: błąd (${enc.error})"
                        else -> "Szyfrowanie konfiguracji: wyłączone (plaintext)"
                    }
                    val encColor = when {
                        enc.enabled -> AgentLbColors.HealthyGreen
                        !enc.error.isNullOrBlank() -> AgentLbColors.ErrorRed
                        else -> AgentLbColors.TextMuted
                    }
                    Text(
                        text = encText,
                        style = MaterialTheme.typography.labelSmall,
                        color = encColor,
                    )
                }

                OutlinedButton(
                    onClick = onDisconnectAll,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Wyloguj ze wszystkich serwerów")
                }
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            border = BorderStroke(1.dp, AgentLbColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("Administracja i integracje", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Text(
                    text = "Zarządzaj użytkownikami, rolami i historią logowań oraz importuj konta z 1Password (wymaga klucza administratora).",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )
                if (isAdmin) {
                    OutlinedButton(
                        onClick = onOpenUsers,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Rounded.Group, contentDescription = null)
                        Text("  Użytkownicy i role (RBAC)")
                    }
                    OutlinedButton(
                        onClick = onOpenClientGroups,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Rounded.Security, contentDescription = null)
                        Text("  Grupy klientów i dostęp profili")
                    }
                    OutlinedButton(
                        onClick = onOpenVault,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Rounded.VpnKey, contentDescription = null)
                        Text("  1Password — sejf i import kont")
                    }
                }
                OutlinedButton(
                    onClick = onOpenPhoneAgent,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(Icons.Rounded.Terminal, contentDescription = null)
                    Text("  Agent na tym telefonie (Termux)")
                }
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            border = BorderStroke(1.dp, AgentLbColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("Monitoring, powiadomienia i widget", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Alerty w tle (co 15 min)", style = MaterialTheme.typography.bodyMedium)
                        Text(
                            text = "Powiadamiaj o błędach 401/403, wygasających tokenach, limitach, budżetach USD i alertach serwera AlertEngine",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                    }
                    Switch(checked = alertsEnabled, onCheckedChange = { alertsEnabled = it })
                }

                HorizontalDivider(color = AgentLbColors.Border)

                Text(
                    text = "Odświeżanie na żywo: co ${pollSlider.roundToInt()} s",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Slider(
                    value = pollSlider,
                    onValueChange = { pollSlider = it },
                    valueRange = 5f..60f,
                    steps = 10,
                )

                Button(
                    onClick = { onSaveSettings(alertsEnabled, pollSlider.roundToInt()) },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Zapisz ustawienia")
                }

                Text(
                    text = "Wskazówka: możesz dodać widget „Agent LB” na ekran główny Androida, aby mieć podgląd aktywnych kont i przycisk ↻.",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.TextMuted,
                )
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            border = BorderStroke(1.dp, AgentLbColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("Sterowanie serwerem", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                val draining = state.status?.draining == true
                OutlinedButton(
                    onClick = onToggleDrain,
                    enabled = "server:drain" !in state.busyKeys,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (draining) "Anuluj tryb opróżniania (Drain)" else "Włącz tryb opróżniania (Drain)")
                }
                if (isAdmin) {
                    Button(
                        onClick = { confirmRestart = true },
                        enabled = "server:restart" !in state.busyKeys,
                        colors = ButtonDefaults.buttonColors(containerColor = AgentLbColors.ErrorRed),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Restart serwera Agent LB")
                    }
                }
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            border = BorderStroke(1.dp, AgentLbColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = "Eksport użycia i kosztów (Billing)",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = "Pobierz i udostępnij raport zapytań, tokenów oraz szacowanej alokacji kosztów wg klientów, kont, dostawców i modeli.",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = exportWindow == "24h",
                        onClick = { exportWindow = "24h" },
                        label = { Text("24h") },
                    )
                    FilterChip(
                        selected = exportWindow == "7d",
                        onClick = { exportWindow = "7d" },
                        label = { Text("7d") },
                    )
                }
                val exporting = "analytics:export" in state.busyKeys
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = { onExportBilling("csv", exportWindow) },
                        enabled = !exporting,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(if (exporting) "Eksport…" else "Udostępnij CSV")
                    }
                    OutlinedButton(
                        onClick = { onExportBilling("json", exportWindow) },
                        enabled = !exporting,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(if (exporting) "Eksport…" else "Udostępnij JSON")
                    }
                }
            }
        }

        val upd = state.update
        val available = upd.availableUpdate
        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            border = BorderStroke(
                1.dp,
                if (available != null) AgentLbColors.AccentBlue else AgentLbColors.Border,
            ),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.SystemUpdate,
                        contentDescription = null,
                        tint = AgentLbColors.AccentBlue,
                    )
                    Text(
                        text = "Aktualizacje aplikacji",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                }

                Text(
                    text = "Zainstalowana wersja: v${upd.currentVersion} · GitHub: ${upd.githubRepo}",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )

                if (!upd.statusMessage.isNullOrBlank()) {
                    Text(
                        text = upd.statusMessage,
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.HealthyGreen,
                    )
                }
                if (!upd.errorMessage.isNullOrBlank()) {
                    Text(
                        text = upd.errorMessage,
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.ErrorRed,
                    )
                }

                if (available != null) {
                    HorizontalDivider(color = AgentLbColors.Border)
                    val sizeMb = if (available.apkSizeBytes > 0L) {
                        String.format("%.1f MB", available.apkSizeBytes / (1024.0 * 1024.0))
                    } else {
                        "nieznany rozmiar"
                    }
                    Text(
                        text = "Dostępne wydanie: ${available.title} (${available.tagName})",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        text = "${available.apkName} · $sizeMb · ${if (available.canInAppInstall) "SHA-256 weryfikowany" else "brak pliku .sha256"}",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (available.canInAppInstall) AgentLbColors.AccentBlue else AgentLbColors.WarningAmber,
                    )
                    if (available.releaseNotes.isNotBlank()) {
                        val preview = available.releaseNotes
                            .lineSequence()
                            .take(6)
                            .joinToString("\n")
                            .take(400)
                        Text(
                            text = preview,
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                    }
                    if (upd.isDownloading) {
                        val progress = upd.downloadProgress
                        if (progress != null) {
                            LinearProgressIndicator(
                                progress = { progress.coerceIn(0f, 1f) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Text(
                                text = "Pobieranie: ${(progress * 100).roundToInt()}%",
                                style = MaterialTheme.typography.labelSmall,
                                color = AgentLbColors.TextMuted,
                            )
                        } else {
                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                        }
                    }

                    if (available.canInAppInstall) {
                        Button(
                            onClick = {
                                if (upd.hasVerifiedDownloadForAvailable) {
                                    onInstallDownloadedUpdate()
                                } else {
                                    onDownloadAndInstallUpdate()
                                }
                            },
                            enabled = !upd.isDownloading && !upd.isChecking,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                if (upd.hasVerifiedDownloadForAvailable) {
                                    "Zainstaluj pobrany APK (${available.versionName})"
                                } else {
                                    "Pobierz i zainstaluj (${available.versionName})"
                                },
                            )
                        }
                    }

                    if (AppUpdateManager.isTrustedGitHubUrl(available.htmlUrl)) {
                        OutlinedButton(
                            onClick = {
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(available.htmlUrl)))
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("Otwórz wydanie na GitHub")
                        }
                    }
                }

                OutlinedButton(
                    onClick = onCheckForUpdates,
                    enabled = !upd.isChecking && !upd.isDownloading,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (upd.isChecking) "Sprawdzanie…" else "Sprawdź aktualizacje")
                }

                if (upd.isDebugBuild) {
                    Text(
                        text = "Uwaga: uruchomiona jest wersja debug. Do aktualizacji „w miejscu” bez utraty danych użyj podpisanego wydania Release (z tym samym keystore).",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
            }
        }
    }
}
