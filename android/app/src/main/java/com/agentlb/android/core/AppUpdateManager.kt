package com.agentlb.android.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

@Serializable
data class GitHubReleaseDto(
    @SerialName("tag_name") val tagName: String = "",
    val name: String? = null,
    val body: String? = null,
    val draft: Boolean = false,
    val prerelease: Boolean = false,
    @SerialName("html_url") val htmlUrl: String = "",
    @SerialName("published_at") val publishedAt: String? = null,
    val assets: List<GitHubAssetDto> = emptyList(),
)

@Serializable
data class GitHubAssetDto(
    val name: String = "",
    val size: Long = 0L,
    @SerialName("browser_download_url") val browserDownloadUrl: String = "",
)

data class SemVer(
    val major: Int,
    val minor: Int,
    val patch: Int,
    val preRelease: String? = null,
) : Comparable<SemVer> {
    override fun compareTo(other: SemVer): Int {
        if (major != other.major) return major.compareTo(other.major)
        if (minor != other.minor) return minor.compareTo(other.minor)
        if (patch != other.patch) return patch.compareTo(other.patch)
        return when {
            preRelease == null && other.preRelease == null -> 0
            preRelease == null -> 1 // stable > pre-release/debug
            other.preRelease == null -> -1
            else -> preRelease.compareTo(other.preRelease, ignoreCase = true)
        }
    }

    override fun toString(): String =
        if (preRelease.isNullOrBlank()) "$major.$minor.$patch" else "$major.$minor.$patch-$preRelease"
}

data class AppUpdateInfo(
    val tagName: String,
    val versionName: String,
    val title: String,
    val releaseNotes: String,
    val htmlUrl: String,
    val publishedAt: String?,
    val apkName: String,
    val apkUrl: String,
    val apkSizeBytes: Long,
    val sha256Url: String?,
    val isDebugApk: Boolean,
) {
    val canInAppInstall: Boolean
        get() = !sha256Url.isNullOrBlank() &&
            AppUpdateManager.isTrustedGitHubUrl(apkUrl) &&
            AppUpdateManager.isTrustedGitHubUrl(sha256Url)
}

class AppUpdateManager(
    private val githubRepo: String,
    private val currentVersion: String,
    private val isDebugBuild: Boolean,
    private val httpClient: OkHttpClient = defaultClient(),
) {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    suspend fun checkForUpdate(): AppUpdateInfo? = withContext(Dispatchers.IO) {
        require(REPO_REGEX.matches(githubRepo)) { "Nieprawidłowe repozytorium GitHub" }
        val apiUrl = "https://api.github.com/repos/$githubRepo/releases?per_page=30"
        val bodyText = executeTrustedGetString(
            url = apiUrl,
            acceptHeader = "application/vnd.github+json",
            maxBytes = MAX_METADATA_BYTES,
        )
        val releases = json.decodeFromString<List<GitHubReleaseDto>>(bodyText)
        selectBestUpdate(releases, currentVersion, isDebugBuild)
    }

    suspend fun downloadVerifiedApk(
        update: AppUpdateInfo,
        updatesDir: File,
        onProgress: (Float?) -> Unit = {},
    ): File = withContext(Dispatchers.IO) {
        val shaUrl = update.sha256Url
            ?: throw SecurityException("Wydanie nie zawiera pliku sumy kontrolnej .sha256 — instalacja zablokowana")
        if (!isTrustedGitHubUrl(update.apkUrl) || !isTrustedGitHubUrl(shaUrl)) {
            throw SecurityException("Niebezpieczny adres pobierania aktualizacji")
        }

        val shaText = executeTrustedGetString(
            url = shaUrl,
            acceptHeader = "application/octet-stream",
            maxBytes = 16 * 1024L,
        )
        val expectedSha256 = parseSha256Text(shaText, update.apkName)
            ?: throw SecurityException("Nieprawidłowy format pliku .sha256 dla ${update.apkName}")

        if (!updatesDir.exists() && !updatesDir.mkdirs()) {
            throw IOException("Nie można utworzyć katalogu aktualizacji")
        }
        cleanupUpdatesDir(updatesDir)

        val tempFile = File(updatesDir, "agent-lb-update.apk.tmp")
        val targetFile = File(updatesDir, "agent-lb-update.apk")

        try {
            val computedSha256 = downloadFileAndComputeSha256(
                url = update.apkUrl,
                destFile = tempFile,
                expectedSizeHint = update.apkSizeBytes,
                onProgress = onProgress,
            )
            val expectedBytes = hexToBytes(expectedSha256)
            val actualBytes = hexToBytes(computedSha256)
            if (!MessageDigest.isEqual(expectedBytes, actualBytes)) {
                throw SecurityException("Niezgodność sumy SHA-256 — pobrany plik APK został odrzucony")
            }
            if (targetFile.exists()) targetFile.delete()
            if (!tempFile.renameTo(targetFile)) {
                tempFile.copyTo(targetFile, overwrite = true)
                tempFile.delete()
            }
            targetFile
        } catch (e: Exception) {
            runCatching { tempFile.delete() }
            runCatching { targetFile.delete() }
            throw e
        }
    }

    private fun cleanupUpdatesDir(updatesDir: File) {
        updatesDir.listFiles()?.forEach { file ->
            if (file.isFile && (file.name.endsWith(".apk") || file.name.endsWith(".tmp"))) {
                runCatching { file.delete() }
            }
        }
    }

    private fun executeTrustedGetString(
        url: String,
        acceptHeader: String,
        maxBytes: Long,
    ): String {
        executeWithTrustedRedirects(url, acceptHeader).use { response ->
            if (!response.isSuccessful) {
                throw IOException("GitHub HTTP ${response.code}")
            }
            val body = response.body ?: throw IOException("Pusta odpowiedź z GitHuba")
            val contentLength = body.contentLength()
            if (contentLength > maxBytes) {
                throw IOException("Odpowiedź przekracza dozwolony limit rozmiaru")
            }
            body.byteStream().use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0L
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > maxBytes) {
                        throw IOException("Odpowiedź przekracza dozwolony limit rozmiaru")
                    }
                    out.write(buf, 0, read)
                }
                return out.toString(Charsets.UTF_8.name())
            }
        }
    }

    private suspend fun downloadFileAndComputeSha256(
        url: String,
        destFile: File,
        expectedSizeHint: Long,
        onProgress: (Float?) -> Unit,
    ): String {
        executeWithTrustedRedirects(url, "application/octet-stream").use { response ->
            if (!response.isSuccessful) {
                throw IOException("Błąd pobierania APK (HTTP ${response.code})")
            }
            val body = response.body ?: throw IOException("Pusta odpowiedź przy pobieraniu APK")
            val declaredLength = body.contentLength().takeIf { it > 0L }
                ?: expectedSizeHint.takeIf { it > 0L }
                ?: -1L
            if (declaredLength > MAX_APK_BYTES) {
                throw SecurityException("Plik APK przekracza maksymalny limit rozmiaru (${MAX_APK_BYTES / (1024 * 1024)} MB)")
            }

            val digest = MessageDigest.getInstance("SHA-256")
            var totalRead = 0L
            var lastReportedPct = -1

            onProgress(if (declaredLength > 0L) 0f else null)

            body.byteStream().use { input ->
                FileOutputStream(destFile).use { output ->
                    val buffer = ByteArray(16 * 1024)
                    while (true) {
                        coroutineContext.ensureActive()
                        val read = input.read(buffer)
                        if (read <= 0) break
                        totalRead += read
                        if (totalRead > MAX_APK_BYTES) {
                            throw SecurityException("Plik APK przekracza maksymalny limit rozmiaru")
                        }
                        digest.update(buffer, 0, read)
                        output.write(buffer, 0, read)

                        if (declaredLength > 0L) {
                            val fraction = (totalRead.toDouble() / declaredLength.toDouble())
                                .coerceIn(0.0, 1.0)
                                .toFloat()
                            val pct = (fraction * 100).toInt()
                            if (pct != lastReportedPct) {
                                lastReportedPct = pct
                                onProgress(fraction)
                            }
                        }
                    }
                    output.fd.sync()
                }
            }

            if (totalRead <= 0L) {
                throw IOException("Pobrany plik APK jest pusty")
            }
            onProgress(1f)
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
    }

    private fun executeWithTrustedRedirects(
        initialUrl: String,
        acceptHeader: String,
        maxRedirects: Int = 5,
    ): Response {
        var currentUrl = initialUrl
        var redirects = 0

        while (true) {
            if (!isTrustedGitHubUrl(currentUrl)) {
                throw SecurityException("Zablokowano niezaufany adres: $currentUrl")
            }
            val parsedUrl = currentUrl.toHttpUrlOrNull()
                ?: throw SecurityException("Nieprawidłowy adres URL: $currentUrl")
            val requestBuilder = Request.Builder()
                .url(parsedUrl)
                .header("Accept", acceptHeader)
                .header("User-Agent", "AgentLB-Android/$currentVersion")
                .get()
            if (parsedUrl.host.equals("api.github.com", ignoreCase = true)) {
                requestBuilder.header("X-GitHub-Api-Version", "2022-11-28")
            }
            val request = requestBuilder.build()

            val response = httpClient.newCall(request).execute()
            if (response.code in REDIRECT_CODES) {
                val location = response.header("Location")
                response.close()
                if (location.isNullOrBlank()) {
                    throw IOException("Przekierowanie bez nagłówka Location")
                }
                if (redirects >= maxRedirects) {
                    throw IOException("Zbyt wiele przekierowań podczas pobierania")
                }
                val resolved = currentUrl.toHttpUrlOrNull()?.resolve(location)?.toString()
                    ?: throw SecurityException("Nieprawidłowy adres przekierowania")
                currentUrl = resolved
                redirects += 1
                continue
            }
            return response
        }
    }

    companion object {
        const val MAX_APK_BYTES: Long = 150L * 1024L * 1024L
        private const val MAX_METADATA_BYTES: Long = 2L * 1024L * 1024L
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
        private val REPO_REGEX = Regex("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
        private val SEMVER_REGEX = Regex("^(?:android-)?[vV]?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([A-Za-z0-9._-]+))?$")
        private val SHA256_LINE_REGEX = Regex("^([0-9a-fA-F]{64})(?:\\s+\\*?(.+))?$")

        private val TRUSTED_HOSTS = setOf(
            "api.github.com",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com",
        )

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()

        fun isTrustedGitHubUrl(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank()) return false
            val parsed = rawUrl.trim().toHttpUrlOrNull() ?: return false
            if (!parsed.isHttps) return false
            if (parsed.port != 443) return false
            if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return false
            return parsed.host.lowercase() in TRUSTED_HOSTS
        }

        fun parseVersion(raw: String?): SemVer? {
            if (raw.isNullOrBlank()) return null
            val match = SEMVER_REGEX.matchEntire(raw.trim()) ?: return null
            val major = match.groupValues[1].toIntOrNull() ?: return null
            val minor = match.groupValues[2].toIntOrNull() ?: return null
            val patch = match.groupValues[3].toIntOrNull() ?: return null
            val pre = match.groupValues[4].takeIf { it.isNotBlank() }
            return SemVer(major, minor, patch, pre)
        }

        fun isNewerVersion(current: String, candidate: String): Boolean {
            val cur = parseVersion(current) ?: return false
            val cand = parseVersion(candidate) ?: return false
            return cand > cur
        }

        fun parseSha256Text(rawText: String, expectedFileName: String? = null): String? {
            val lines = rawText.lineSequence()
                .map { it.trim() }
                .filter { it.isNotEmpty() && !it.startsWith("#") }
                .toList()
            for (line in lines) {
                val match = SHA256_LINE_REGEX.matchEntire(line) ?: continue
                val hash = match.groupValues[1].lowercase()
                val rawFileRef = match.groupValues[2].trim()
                if (expectedFileName != null && rawFileRef.isNotEmpty()) {
                    val basename = rawFileRef.substringAfterLast('/').substringAfterLast('\\')
                    if (!basename.equals(expectedFileName, ignoreCase = true)) {
                        continue
                    }
                }
                return hash
            }
            return null
        }

        fun selectBestUpdate(
            releases: List<GitHubReleaseDto>,
            currentVersion: String,
            isDebugBuild: Boolean,
        ): AppUpdateInfo? {
            val currentSemVer = parseVersion(currentVersion) ?: return null

            val candidates = releases.mapNotNull { release ->
                if (release.draft || release.prerelease) return@mapNotNull null
                val releaseSemVer = parseVersion(release.tagName) ?: return@mapNotNull null
                if (releaseSemVer <= currentSemVer) return@mapNotNull null

                val apkAssets = release.assets.filter { asset ->
                    asset.name.endsWith(".apk", ignoreCase = true) &&
                        isTrustedGitHubUrl(asset.browserDownloadUrl)
                }
                if (apkAssets.isEmpty()) return@mapNotNull null

                val releaseApks = apkAssets.filterNot { it.name.contains("debug", ignoreCase = true) }
                val debugApks = apkAssets.filter { it.name.contains("debug", ignoreCase = true) }

                val chosenApk = if (!isDebugBuild) {
                    // Release build must never downgrade/install a debug APK
                    releaseApks.firstOrNull() ?: return@mapNotNull null
                } else {
                    // Debug build prefers signed release APK (side-by-side upgrade) or falls back to debug APK
                    releaseApks.firstOrNull() ?: debugApks.firstOrNull() ?: return@mapNotNull null
                }
                val isDebugAsset = chosenApk.name.contains("debug", ignoreCase = true)
                val effectiveSemVer = if (isDebugAsset && releaseSemVer.preRelease == null) {
                    releaseSemVer.copy(preRelease = "debug")
                } else {
                    releaseSemVer
                }
                if (effectiveSemVer <= currentSemVer) return@mapNotNull null

                val shaAsset = release.assets.firstOrNull { asset ->
                    asset.name.equals("${chosenApk.name}.sha256", ignoreCase = true) &&
                        isTrustedGitHubUrl(asset.browserDownloadUrl)
                }

                val safeHtmlUrl = release.htmlUrl.takeIf { isTrustedGitHubUrl(it) }.orEmpty()
                effectiveSemVer to AppUpdateInfo(
                    tagName = release.tagName,
                    versionName = releaseSemVer.toString(),
                    title = release.name?.takeIf { it.isNotBlank() } ?: release.tagName,
                    releaseNotes = release.body.orEmpty().trim(),
                    htmlUrl = safeHtmlUrl,
                    publishedAt = release.publishedAt,
                    apkName = chosenApk.name,
                    apkUrl = chosenApk.browserDownloadUrl,
                    apkSizeBytes = chosenApk.size,
                    sha256Url = shaAsset?.browserDownloadUrl,
                    isDebugApk = isDebugAsset,
                )
            }

            return candidates.maxByOrNull { it.first }?.second
        }

        private fun hexToBytes(hex: String): ByteArray {
            val clean = hex.trim()
            require(clean.length == 64) { "Invalid SHA-256 hex length" }
            return ByteArray(32) { i ->
                clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
            }
        }
    }
}
