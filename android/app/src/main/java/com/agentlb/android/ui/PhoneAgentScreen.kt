package com.agentlb.android.ui

import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Security
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.Warning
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
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.ClientKeySummary
import com.agentlb.android.core.PhoneAgentCli
import com.agentlb.android.core.PhoneAgentDeployer
import com.agentlb.android.core.PhoneDeployOptions
import com.agentlb.android.core.SHIZUKU_PACKAGE
import com.agentlb.android.core.SHIZUKU_RELEASES_URL
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.TERMUX_API_RELEASES_URL
import com.agentlb.android.core.TERMUX_PACKAGE
import com.agentlb.android.core.TERMUX_RELEASES_URL
import com.agentlb.android.core.TERMUX_RUN_COMMAND_PERMISSION
import com.agentlb.android.core.TermuxLaunchResult
import com.agentlb.android.core.createPhoneClientKey
import com.agentlb.android.core.fetchClientKeys
import com.agentlb.android.core.revealClientKey
import com.agentlb.android.ui.theme.AgentLbColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun PhoneAgentScreen(
    config: ServerConfig,
    api: AgentLbApiClient,
    onBack: () -> Unit,
) {
    key(config.activeProfile, api) {
        PhoneAgentDeployContent(config = config, api = api, onBack = onBack)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PhoneAgentDeployContent(
    config: ServerConfig,
    api: AgentLbApiClient,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()

    var envStatus by remember { mutableStateOf(PhoneAgentDeployer.inspectEnvironment(context)) }
    var existingKeys by remember { mutableStateOf<List<ClientKeySummary>>(emptyList()) }
    var keyNameInput by remember { mutableStateOf(PhoneAgentDeployer.defaultPhoneKeyName(Build.MODEL)) }
    var activeKeyName by remember { mutableStateOf<String?>(null) }
    var activeKeySecret by remember { mutableStateOf<String?>(null) }
    var selectedCli by remember { mutableStateOf(PhoneAgentCli.CLAUDE) }
    var setupStorage by remember { mutableStateOf(true) }
    var setupShizuku by remember { mutableStateOf(false) }
    var enableExternalApps by remember { mutableStateOf(false) }
    var includeKeyInline by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var statusMessage by remember { mutableStateOf<String?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var pendingAutoRunCommand by remember { mutableStateOf<String?>(null) }

    fun refreshLocalEnvironment() {
        envStatus = PhoneAgentDeployer.inspectEnvironment(context)
    }

    fun loadServerKeys() {
        if (busy) return
        busy = true
        errorMessage = null
        scope.launch {
            try {
                existingKeys = api.fetchClientKeys(config)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                errorMessage = if (e is AgentLbApiException && e.httpStatus in listOf(401, 403)) {
                    "Zarządzanie kluczami wymaga klucza administratora w ustawieniach serwera (możesz też wpisać klucz ręcznie w Termux)."
                } else {
                    e.message ?: "Nie udało się pobrać listy kluczy z serwera."
                }
            } finally {
                busy = false
            }
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        refreshLocalEnvironment()
        val pending = pendingAutoRunCommand
        pendingAutoRunCommand = null
        if (granted && pending != null) {
            when (PhoneAgentDeployer.launchTermuxRunCommand(context, pending)) {
                TermuxLaunchResult.STARTED -> {
                    errorMessage = null
                    statusMessage = "Uruchomiono instalator w Termux. Postęp widoczny jest w terminalu."
                }
                else -> {
                    PhoneAgentDeployer.copyCommandToClipboard(
                        context = context,
                        command = pending,
                        sensitive = includeKeyInline && !activeKeySecret.isNullOrBlank(),
                    )
                    PhoneAgentDeployer.launchApp(context, TERMUX_PACKAGE)
                    errorMessage = "Termux zablokował automatyczne uruchomienie (włącz allow-external-apps = true w ~/.termux/termux.properties). Skopiowano komendę do schowka i otwarto Termux — wklej i naciśnij Enter."
                }
            }
        } else if (!granted) {
            errorMessage = "Brak uprawnienia RUN_COMMAND. Użyj przycisku 'Skopiuj komendę i otwórz Termux'."
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                refreshLocalEnvironment()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(Unit) {
        refreshLocalEnvironment()
        loadServerKeys()
    }

    val deployOptions = remember(
        config.baseUrl,
        selectedCli,
        setupStorage,
        setupShizuku,
        enableExternalApps,
    ) {
        PhoneDeployOptions(
            serverUrl = config.baseUrl,
            cli = selectedCli,
            setupStorage = setupStorage,
            setupShizuku = setupShizuku,
            enableExternalApps = enableExternalApps,
        )
    }

    val previewCommand = remember(deployOptions, activeKeySecret, includeKeyInline) {
        runCatching {
            PhoneAgentDeployer.buildTermuxSetupCommand(
                options = deployOptions,
                clientKey = activeKeySecret,
                includeKeyInline = includeKeyInline && !activeKeySecret.isNullOrBlank(),
                maskKey = true,
            )
        }.getOrElse { "Błąd adresu serwera: ${it.message}" }
    }

    fun buildExecutableCommand(): String? = runCatching {
        PhoneAgentDeployer.buildTermuxSetupCommand(
            options = deployOptions,
            clientKey = activeKeySecret,
            includeKeyInline = includeKeyInline && !activeKeySecret.isNullOrBlank(),
            maskKey = false,
        )
    }.onFailure { err ->
        errorMessage = err.message ?: "Nieprawidłowe parametry polecenia."
    }.getOrNull()

    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Wróć")
            }
            Text(
                text = "Agent na telefonie (Termux)",
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.titleLarge,
            )
            IconButton(
                onClick = {
                    refreshLocalEnvironment()
                    loadServerKeys()
                },
                enabled = !busy,
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = "Odśwież status telefonu i klucze")
            }
        }

        if (busy) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            (errorMessage ?: statusMessage)?.let { msg ->
                val isErr = errorMessage != null
                Card(
                    colors = CardDefaults.cardColors(containerColor = AgentLbColors.SurfaceVariant),
                    border = BorderStroke(
                        1.dp,
                        if (isErr) AgentLbColors.ErrorRed else AgentLbColors.HealthyGreen,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { liveRegion = LiveRegionMode.Polite },
                ) {
                    Text(
                        text = msg,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (isErr) AgentLbColors.ErrorRed else AgentLbColors.HealthyGreen,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            }

            // Krok 1: Aplikacje na telefonie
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
                        text = "1. Środowisko Termux na telefonie",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = "Agent CLI działa lokalnie w Termux i łączy się z Twoim Agent LB (${config.baseUrl}).",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )

                    AppStatusRow(
                        title = "Termux (wymagany)",
                        installed = envStatus.termuxInstalled,
                        warning = if (envStatus.termuxFromPlayStore) {
                            "Wersja ze Sklepu Play jest przestarzała — zalecamy GitHub/F-Droid."
                        } else null,
                        actionLabel = if (envStatus.termuxInstalled) "Otwórz" else "Pobierz APK",
                        onAction = {
                            if (envStatus.termuxInstalled) {
                                if (!PhoneAgentDeployer.launchApp(context, TERMUX_PACKAGE)) {
                                    errorMessage = "Nie udało się uruchomić Termux."
                                }
                            } else {
                                PhoneAgentDeployer.openTrustedUrl(context, TERMUX_RELEASES_URL)
                            }
                        },
                    )
                    if (envStatus.termuxFromPlayStore) {
                        TextButton(
                            onClick = { PhoneAgentDeployer.openTrustedUrl(context, TERMUX_RELEASES_URL) },
                        ) {
                            Icon(Icons.Rounded.Download, contentDescription = null)
                            Text("  Pobierz oficjalny Termux z GitHub Releases")
                        }
                    }

                    HorizontalDivider(color = AgentLbColors.Border)

                    AppStatusRow(
                        title = "Termux:API (opcjonalny)",
                        subtitle = "Dostęp agenta do schowka, powiadomień i narzędzi systemu",
                        installed = envStatus.termuxApiInstalled,
                        actionLabel = if (envStatus.termuxApiInstalled) "OK" else "Pobierz",
                        actionEnabled = !envStatus.termuxApiInstalled,
                        onAction = { PhoneAgentDeployer.openTrustedUrl(context, TERMUX_API_RELEASES_URL) },
                    )

                    HorizontalDivider(color = AgentLbColors.Border)

                    AppStatusRow(
                        title = "Shizuku (opcjonalny most ADB)",
                        subtitle = "Pozwala agentowi w Termux zmieniać ustawienia Androida bez PC",
                        installed = envStatus.shizukuInstalled,
                        actionLabel = if (envStatus.shizukuInstalled) "Otwórz" else "Pobierz",
                        onAction = {
                            if (envStatus.shizukuInstalled) {
                                PhoneAgentDeployer.launchApp(context, SHIZUKU_PACKAGE)
                            } else {
                                PhoneAgentDeployer.openTrustedUrl(context, SHIZUKU_RELEASES_URL)
                            }
                        },
                    )
                }
            }

            // Krok 2: Dedykowany klucz klienta telefonu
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
                        text = "2. Dedykowany klucz telefonu",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = "Tworzy osobny klucz klienta z wyłączonym allowCredentialRelay — łatwy do unieważnienia bez ruszania komputerów.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )

                    OutlinedTextField(
                        value = keyNameInput,
                        onValueChange = { keyNameInput = it },
                        label = { Text("Nazwa klucza urządzenia") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )

                    Button(
                        onClick = {
                            val cleanName = keyNameInput.trim()
                            if (cleanName.isEmpty()) {
                                errorMessage = "Podaj nazwę klucza dla telefonu."
                                return@Button
                            }
                            busy = true
                            errorMessage = null
                            statusMessage = null
                            scope.launch {
                                try {
                                    val created = api.createPhoneClientKey(config, cleanName)
                                    activeKeyName = created.name
                                    activeKeySecret = created.key
                                    statusMessage = "Utworzono bezpieczny klucz „${created.name}” (allowCredentialRelay=false)."
                                    existingKeys = runCatching { api.fetchClientKeys(config) }.getOrDefault(existingKeys)
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: Exception) {
                                    errorMessage = e.message ?: "Nie udało się utworzyć klucza telefonu."
                                } finally {
                                    busy = false
                                }
                            }
                        },
                        enabled = !busy && keyNameInput.isNotBlank(),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Rounded.Key, contentDescription = null)
                        Text("  Utwórz / odnów bezpieczny klucz telefonu")
                    }

                    val phoneKeys = remember(existingKeys) {
                        existingKeys.filter { !it.allowCredentialRelay }
                    }
                    if (phoneKeys.isNotEmpty()) {
                        Text(
                            text = "Lub użyj istniejącego klucza (bez relay):",
                            style = MaterialTheme.typography.labelMedium,
                            color = AgentLbColors.TextMuted,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            phoneKeys.take(8).forEach { keyItem ->
                                val selected = activeKeyName == keyItem.name && !activeKeySecret.isNullOrBlank()
                                FilterChip(
                                    selected = selected,
                                    enabled = !busy,
                                    onClick = {
                                        busy = true
                                        errorMessage = null
                                        statusMessage = null
                                        scope.launch {
                                            try {
                                                val secret = api.revealClientKey(config, keyItem.name)
                                                activeKeyName = keyItem.name
                                                activeKeySecret = secret
                                                keyNameInput = keyItem.name
                                                statusMessage = "Załadowano klucz „${keyItem.name}”."
                                            } catch (e: CancellationException) {
                                                throw e
                                            } catch (e: Exception) {
                                                errorMessage = e.message ?: "Nie udało się odczytać klucza."
                                            } finally {
                                                busy = false
                                            }
                                        }
                                    },
                                    label = { Text(keyItem.name) },
                                )
                            }
                        }
                    }

                    if (!activeKeySecret.isNullOrBlank()) {
                        Text(
                            text = "Aktywny klucz: ${activeKeyName ?: keyNameInput} (${PhoneAgentDeployer.maskKeyForPreview(activeKeySecret)})",
                            style = MaterialTheme.typography.labelSmall,
                            color = AgentLbColors.HealthyGreen,
                        )
                    }
                }
            }

            // Krok 3: Opcje wdrożenia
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
                        text = "3. Konfiguracja agenta w Termux",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )

                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        PhoneAgentCli.entries.forEach { cli ->
                            FilterChip(
                                selected = selectedCli == cli,
                                onClick = { selectedCli = cli },
                                label = { Text(cli.label) },
                            )
                        }
                    }
                    Text(
                        text = selectedCli.description,
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )

                    HorizontalDivider(color = AgentLbColors.Border)

                    OptionSwitchRow(
                        title = "Dostęp do pamięci telefonu",
                        subtitle = "Uruchamia termux-setup-storage (dostęp do /sdcard/Download itp.)",
                        checked = setupStorage,
                        onCheckedChange = { setupStorage = it },
                    )
                    OptionSwitchRow(
                        title = "Wsparcie Shizuku (rish)",
                        subtitle = "Sprawdza most Shizuku i podpowiada konfigurację lokalnego ADB",
                        checked = setupShizuku,
                        onCheckedChange = { setupShizuku = it },
                    )
                    OptionSwitchRow(
                        title = "Włącz allow-external-apps w Termux",
                        subtitle = "Pozwala tej aplikacji uruchamiać kolejne aktualizacje w Termux 1 kliknięciem",
                        checked = enableExternalApps,
                        onCheckedChange = { enableExternalApps = it },
                    )
                    OptionSwitchRow(
                        title = "Dołącz klucz telefonu do komendy 1-klik",
                        subtitle = "Przekazuje klucz przez AGENT_LB_API_KEY (maskowany w schowku Android 13+). Wyłącz, aby wpisać klucz ręcznie.",
                        checked = includeKeyInline,
                        onCheckedChange = { includeKeyInline = it },
                    )
                }
            }

            // Krok 4: Wdrożenie
            Card(
                colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
                border = BorderStroke(1.dp, AgentLbColors.AccentBlue),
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
                            imageVector = Icons.Rounded.Terminal,
                            contentDescription = null,
                            tint = AgentLbColors.AccentBlue,
                        )
                        Text(
                            text = "4. Wdróż agenta na tym telefonie",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }

                    Card(
                        colors = CardDefaults.cardColors(containerColor = AgentLbColors.SurfaceVariant),
                        border = BorderStroke(1.dp, AgentLbColors.Border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = previewCommand,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = AgentLbColors.TextPrimary,
                            modifier = Modifier.padding(12.dp),
                        )
                    }

                    Button(
                        onClick = {
                            val cmd = buildExecutableCommand() ?: return@Button
                            val sensitive = includeKeyInline && !activeKeySecret.isNullOrBlank()
                            val copied = PhoneAgentDeployer.copyCommandToClipboard(context, cmd, sensitive)
                            if (!copied) {
                                errorMessage = "Nie udało się skopiować polecenia do schowka."
                                return@Button
                            }
                            if (envStatus.termuxInstalled) {
                                val launched = PhoneAgentDeployer.launchApp(context, TERMUX_PACKAGE)
                                errorMessage = null
                                statusMessage = if (launched) {
                                    "Skopiowano komendę i otwarto Termux. Przytrzymaj ekran -> Wklej -> Enter."
                                } else {
                                    "Skopiowano komendę do schowka. Otwórz Termux, wklej i naciśnij Enter."
                                }
                            } else {
                                errorMessage = null
                                statusMessage = "Skopiowano komendę do schowka. Najpierw zainstaluj Termux (krok 1), a potem wklej komendę."
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null)
                        Text(
                            text = if (envStatus.termuxInstalled) {
                                "  Skopiuj komendę i otwórz Termux"
                            } else {
                                "  Skopiuj komendę wdrożenia"
                            },
                        )
                    }

                    OutlinedButton(
                        onClick = {
                            if (!envStatus.termuxInstalled) {
                                errorMessage = "Najpierw zainstaluj Termux (krok 1)."
                                return@OutlinedButton
                            }
                            val cmd = buildExecutableCommand() ?: return@OutlinedButton
                            when (PhoneAgentDeployer.launchTermuxRunCommand(context, cmd)) {
                                TermuxLaunchResult.STARTED -> {
                                    errorMessage = null
                                    statusMessage = "Wysłano polecenie do Termux (RUN_COMMAND). Jeśli Termux nie otworzył okna, włącz allow-external-apps = true lub użyj przycisku ze schowkiem powyżej."
                                }
                                TermuxLaunchResult.PERMISSION_REQUIRED -> {
                                    pendingAutoRunCommand = cmd
                                    permissionLauncher.launch(TERMUX_RUN_COMMAND_PERMISSION)
                                }
                                TermuxLaunchResult.NOT_INSTALLED -> {
                                    errorMessage = "Termux nie jest zainstalowany."
                                }
                                TermuxLaunchResult.FAILED -> {
                                    PhoneAgentDeployer.copyCommandToClipboard(
                                        context = context,
                                        command = cmd,
                                        sensitive = includeKeyInline && !activeKeySecret.isNullOrBlank(),
                                    )
                                    PhoneAgentDeployer.launchApp(context, TERMUX_PACKAGE)
                                    errorMessage = "Termux odrzucił zdalne uruchomienie (wymaga allow-external-apps = true). Skopiowano komendę do schowka i otwarto Termux."
                                }
                            }
                        },
                        enabled = envStatus.termuxInstalled,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Rounded.PlayArrow, contentDescription = null)
                        Text("  Uruchom bezpośrednio w Termux (RUN_COMMAND)")
                    }
                }
            }

            // Przypomnienie bezpieczeństwa
            Card(
                colors = CardDefaults.cardColors(containerColor = AgentLbColors.SurfaceVariant),
                border = BorderStroke(1.dp, AgentLbColors.WarningAmber),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Security,
                        contentDescription = null,
                        tint = AgentLbColors.WarningAmber,
                    )
                    Text(
                        text = "Bezpieczeństwo: instalator tworzy komendę phone-agent w bezpiecznym trybie z potwierdzaniem akcji (bez trybu YOLO). Po instalacji wpisz w Termux: source ~/.config/agent-lb/phone.env && phone-agent.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextPrimary,
                    )
                }
            }
        }
    }
}

@Composable
private fun AppStatusRow(
    title: String,
    installed: Boolean,
    subtitle: String? = null,
    warning: String? = null,
    actionLabel: String,
    actionEnabled: Boolean = true,
    onAction: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = when {
                warning != null -> Icons.Rounded.Warning
                installed -> Icons.Rounded.CheckCircle
                else -> Icons.AutoMirrored.Rounded.OpenInNew
            },
            contentDescription = null,
            tint = when {
                warning != null -> AgentLbColors.WarningAmber
                installed -> AgentLbColors.HealthyGreen
                else -> AgentLbColors.TextMuted
            },
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
            if (subtitle != null) {
                Text(subtitle, style = MaterialTheme.typography.labelSmall, color = AgentLbColors.TextMuted)
            }
            if (warning != null) {
                Text(warning, style = MaterialTheme.typography.labelSmall, color = AgentLbColors.WarningAmber)
            } else {
                Text(
                    text = if (installed) "Zainstalowano" else "Nie zainstalowano",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (installed) AgentLbColors.HealthyGreen else AgentLbColors.TextMuted,
                )
            }
        }
        OutlinedButton(
            onClick = onAction,
            enabled = actionEnabled,
            colors = ButtonDefaults.outlinedButtonColors(),
        ) {
            Text(actionLabel)
        }
    }
}

@Composable
private fun OptionSwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = AgentLbColors.TextMuted)
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}
