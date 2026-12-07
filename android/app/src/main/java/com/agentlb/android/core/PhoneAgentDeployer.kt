package com.agentlb.android.core

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import androidx.core.content.ContextCompat
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.io.IOException
import java.net.URI

private const val KEYS_PATH = "/agent-lb/api/keys"

internal const val TERMUX_PACKAGE = "com.termux"
internal const val TERMUX_API_PACKAGE = "com.termux.api"
internal const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
internal const val TERMUX_RUN_COMMAND_ACTION = "com.termux.RUN_COMMAND"
internal const val TERMUX_RUN_COMMAND_SERVICE = "com.termux.app.RunCommandService"
internal const val TERMUX_RUN_COMMAND_PERMISSION = "com.termux.permission.RUN_COMMAND"
internal const val TERMUX_BASH_PATH = "/data/data/com.termux/files/usr/bin/bash"

internal const val TERMUX_RELEASES_URL = "https://github.com/termux/termux-app/releases/latest"
internal const val TERMUX_API_RELEASES_URL = "https://github.com/termux/termux-api/releases/latest"
internal const val SHIZUKU_RELEASES_URL = "https://github.com/RikkaApps/Shizuku/releases/latest"

internal enum class PhoneAgentCli(
    val flagValue: String,
    val label: String,
    val description: String,
) {
    CLAUDE("claude", "Claude Code", "Instaluje @anthropic-ai/claude-code i konfiguruje ~/.claude/settings.json"),
    OPENCODE("opencode", "OpenCode", "Instaluje opencode-ai i dodaje providera AgentLB"),
    BOTH("both", "Oba", "Instaluje i konfiguruje Claude Code oraz OpenCode"),
}

internal data class PhoneDeployOptions(
    val serverUrl: String,
    val cli: PhoneAgentCli = PhoneAgentCli.CLAUDE,
    val setupStorage: Boolean = true,
    val setupShizuku: Boolean = false,
    val enableExternalApps: Boolean = false,
)

@Serializable
internal data class ClientKeySummary(
    val name: String,
    val maskedKey: String = "",
    val allowCredentialRelay: Boolean = false,
    val created: String? = null,
)

@Serializable
internal data class CreatedClientKey(
    val name: String,
    val key: String,
    val allowCredentialRelay: Boolean = false,
)

@Serializable
private data class ClientKeysListResponse(
    val ok: Boolean = false,
    val keys: List<ClientKeySummary> = emptyList(),
    val error: String? = null,
)

@Serializable
private data class ClientKeySecretResponse(
    val ok: Boolean = false,
    val name: String? = null,
    val key: String? = null,
    val error: String? = null,
)

internal data class PhoneEnvironmentStatus(
    val termuxInstalled: Boolean,
    val termuxFromPlayStore: Boolean,
    val termuxApiInstalled: Boolean,
    val shizukuInstalled: Boolean,
    val runCommandPermissionGranted: Boolean,
)

internal enum class TermuxLaunchResult {
    STARTED,
    PERMISSION_REQUIRED,
    NOT_INSTALLED,
    FAILED,
}

internal suspend fun AgentLbApiClient.fetchClientKeys(config: ServerConfig): List<ClientKeySummary> {
    val result = json.decodeFromString<ClientKeysListResponse>(executeAdminRequest(config, KEYS_PATH))
    if (!result.ok) throw IOException(result.error ?: "Nie udało się pobrać kluczy klientów.")
    return result.keys
}

/** Creates a dedicated phone client key with allowCredentialRelay explicitly disabled. */
internal suspend fun AgentLbApiClient.createPhoneClientKey(
    config: ServerConfig,
    name: String,
): CreatedClientKey {
    val cleanName = name.trim()
    require(cleanName.isNotEmpty()) { "Podaj nazwę klucza dla telefonu." }
    val raw = executeAdminRequest(
        config = config,
        path = "$KEYS_PATH/create",
        payload = buildJsonObject {
            put("name", JsonPrimitive(cleanName))
            put("allowCredentialRelay", JsonPrimitive(false))
        },
    )
    val result = json.decodeFromString<ClientKeySecretResponse>(raw)
    val key = result.key?.trim().orEmpty()
    if (!result.ok || key.isEmpty()) {
        throw IOException(result.error ?: "Nie udało się utworzyć klucza klienta.")
    }
    return CreatedClientKey(
        name = result.name?.takeIf { it.isNotBlank() } ?: cleanName,
        key = key,
        allowCredentialRelay = false,
    )
}

internal suspend fun AgentLbApiClient.revealClientKey(config: ServerConfig, name: String): String {
    val cleanName = name.trim()
    require(cleanName.isNotEmpty()) { "Podaj nazwę klucza." }
    val raw = executeAdminRequest(
        config = config,
        path = "$KEYS_PATH/reveal",
        payload = buildJsonObject { put("name", JsonPrimitive(cleanName)) },
    )
    val result = json.decodeFromString<ClientKeySecretResponse>(raw)
    val key = result.key?.trim().orEmpty()
    if (!result.ok || key.isEmpty()) {
        throw IOException(result.error ?: "Nie udało się odczytać klucza klienta.")
    }
    return key
}

internal object PhoneAgentDeployer {
    private val TRUSTED_DOWNLOAD_ROUTES = mapOf(
        "github.com" to listOf("/termux/termux-app/", "/termux/termux-api/", "/RikkaApps/Shizuku/"),
        "f-droid.org" to listOf("/packages/com.termux"),
    )

    fun defaultPhoneKeyName(deviceModel: String?): String {
        val cleaned = (deviceModel ?: "")
            .lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
            .take(28)
        return if (cleaned.isEmpty()) "android-phone" else "android-$cleaned"
    }

    fun shellSingleQuote(value: String): String {
        require(value.none { it == '\n' || it == '\r' || it == '\u0000' }) {
            "Wartość zawiera niedozwolone znaki sterujące."
        }
        return "'" + value.replace("'", "'\\''") + "'"
    }

    fun validateServerUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        require(trimmed.isNotEmpty()) { "Podaj adres URL serwera Agent LB." }
        require(trimmed.none { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
            "URL serwera zawiera niedozwolone znaki."
        }
        val colonIdx = trimmed.indexOf(':')
        if (colonIdx > 0) {
            val afterColon = trimmed.substring(colonIdx + 1)
            val isHostPort = afterColon.isNotEmpty() && afterColon[0].isDigit()
            if (!isHostPort) {
                require(
                    trimmed.startsWith("https://", ignoreCase = true) ||
                        trimmed.startsWith("http://", ignoreCase = true),
                ) {
                    "URL serwera musi zaczynać się od https:// lub http://."
                }
            }
        }
        val normalized = AgentLbApiClient.normalizeBaseUrl(trimmed)
        val uri = runCatching { URI(normalized) }.getOrNull()
            ?: throw IllegalArgumentException("Nieprawidłowy adres URL serwera Agent LB.")
        require(uri.scheme.equals("https", ignoreCase = true) || uri.scheme.equals("http", ignoreCase = true)) {
            "URL serwera musi zaczynać się od https:// lub http://."
        }
        require(!uri.host.isNullOrBlank()) { "Brak nazwy hosta w adresie URL." }
        require(uri.userInfo == null) { "URL serwera nie może zawierać danych logowania." }
        return normalized
    }

    fun isTrustedDownloadUrl(rawUrl: String): Boolean {
        if (rawUrl.isBlank() || rawUrl.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
            return false
        }
        return runCatching {
            val uri = URI(rawUrl)
            val host = uri.host?.lowercase() ?: return@runCatching false
            val path = uri.path ?: return@runCatching false
            val allowedPrefixes = TRUSTED_DOWNLOAD_ROUTES[host] ?: return@runCatching false
            uri.scheme.equals("https", ignoreCase = true) &&
                uri.userInfo == null &&
                (uri.port == -1 || uri.port == 443) &&
                !path.contains("..") &&
                allowedPrefixes.any { prefix -> path.startsWith(prefix) }
        }.getOrDefault(false)
    }

    fun maskKeyForPreview(key: String?): String {
        val trimmed = key?.trim().orEmpty()
        if (trimmed.length <= 8) return "tc-••••••••"
        return "${trimmed.take(6)}••••${trimmed.takeLast(4)}"
    }

    /**
     * Builds the Termux bootstrap command. Downloads to a temporary file before invoking bash so
     * interactive prompts (e.g. key input and termux-setup-storage) keep TTY stdin, never puts
     * the API key in URLs or CLI argv, and removes the temporary installer immediately after.
     */
    fun buildTermuxSetupCommand(
        options: PhoneDeployOptions,
        clientKey: String? = null,
        includeKeyInline: Boolean = false,
        maskKey: Boolean = false,
    ): String {
        val baseUrl = validateServerUrl(options.serverUrl)
        val scriptUrl = "$baseUrl/termux-setup.sh"
        val args = mutableListOf(
            "--url",
            shellSingleQuote(baseUrl),
            "--agent",
            options.cli.flagValue,
        )
        if (options.setupStorage) args += "--storage"
        if (options.setupShizuku) args += "--shizuku"
        if (options.enableExternalApps) args += "--enable-external-apps"

        val tmpFile = "\$HOME/.termux-agentlb-setup.sh"
        val downloadPart = "curl -fsSL ${shellSingleQuote(scriptUrl)} -o \"$tmpFile\""
        val envPrefix = if (includeKeyInline && !clientKey.isNullOrBlank()) {
            val cleanKey = clientKey.trim()
            require(cleanKey.none { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
                "Klucz klienta zawiera niedozwolone znaki."
            }
            val displayKey = if (maskKey) maskKeyForPreview(cleanKey) else cleanKey
            "AGENT_LB_API_KEY=${shellSingleQuote(displayKey)} "
        } else {
            ""
        }
        val runPart = "${envPrefix}bash \"$tmpFile\" ${args.joinToString(" ")}"
        val cleanupPart = "rm -f \"$tmpFile\""
        // Leading space keeps the command out of bash history when HISTCONTROL=ignorespace is active.
        val leadingSpace = if (includeKeyInline && !clientKey.isNullOrBlank()) " " else ""
        return "$leadingSpace$downloadPart && $runPart; $cleanupPart"
    }

    fun buildTermuxRunCommandIntent(command: String): Intent = Intent(TERMUX_RUN_COMMAND_ACTION).apply {
        setClassName(TERMUX_PACKAGE, TERMUX_RUN_COMMAND_SERVICE)
        putExtra("com.termux.RUN_COMMAND_PATH", TERMUX_BASH_PATH)
        putExtra("com.termux.RUN_COMMAND_ARGUMENTS", arrayOf("-lc", command))
        putExtra("com.termux.RUN_COMMAND_WORKDIR", "/data/data/com.termux/files/home")
        putExtra("com.termux.RUN_COMMAND_BACKGROUND", false)
        putExtra("com.termux.RUN_COMMAND_SESSION_ACTION", "0")
    }

    fun inspectEnvironment(context: Context): PhoneEnvironmentStatus {
        val pm = context.packageManager
        val termuxInstalled = isPackageInstalled(pm, TERMUX_PACKAGE)
        val termuxInstaller = if (termuxInstalled) installerPackageName(pm, TERMUX_PACKAGE) else null
        val termuxFromPlay = termuxInstaller.equals("com.android.vending", ignoreCase = true)
        val runCmdGranted = ContextCompat.checkSelfPermission(
            context,
            TERMUX_RUN_COMMAND_PERMISSION,
        ) == PackageManager.PERMISSION_GRANTED
        return PhoneEnvironmentStatus(
            termuxInstalled = termuxInstalled,
            termuxFromPlayStore = termuxFromPlay,
            termuxApiInstalled = isPackageInstalled(pm, TERMUX_API_PACKAGE),
            shizukuInstalled = isPackageInstalled(pm, SHIZUKU_PACKAGE),
            runCommandPermissionGranted = runCmdGranted,
        )
    }

    fun copyCommandToClipboard(context: Context, command: String, sensitive: Boolean): Boolean = runCatching {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            ?: return false
        val clip = ClipData.newPlainText("AgentLB Termux Setup", command).apply {
            if (sensitive && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
        }
        clipboard.setPrimaryClip(clip)
        true
    }.getOrDefault(false)

    fun launchApp(context: Context, packageName: String): Boolean = runCatching {
        val intent = context.packageManager.getLaunchIntentForPackage(packageName) ?: return false
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        true
    }.getOrDefault(false)

    fun openTrustedUrl(context: Context, url: String): Boolean {
        if (!isTrustedDownloadUrl(url)) return false
        return runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            true
        }.getOrDefault(false)
    }

    fun launchTermuxRunCommand(context: Context, command: String): TermuxLaunchResult {
        val pm = context.packageManager
        if (!isPackageInstalled(pm, TERMUX_PACKAGE)) return TermuxLaunchResult.NOT_INSTALLED
        val granted = ContextCompat.checkSelfPermission(
            context,
            TERMUX_RUN_COMMAND_PERMISSION,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) return TermuxLaunchResult.PERMISSION_REQUIRED
        val intent = buildTermuxRunCommandIntent(command)
        return runCatching {
            val started = context.startForegroundService(intent)
            if (started != null) TermuxLaunchResult.STARTED else TermuxLaunchResult.FAILED
        }.getOrDefault(TermuxLaunchResult.FAILED)
    }

    private fun isPackageInstalled(pm: PackageManager, pkg: String): Boolean = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkg, 0)
        }
        true
    }.getOrDefault(false)

    private fun installerPackageName(pm: PackageManager, pkg: String): String? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            pm.getInstallSourceInfo(pkg).installingPackageName
        } else {
            @Suppress("DEPRECATION")
            pm.getInstallerPackageName(pkg)
        }
    }.getOrNull()
}
