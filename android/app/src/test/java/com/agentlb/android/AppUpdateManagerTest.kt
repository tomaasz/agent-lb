package com.agentlb.android

import com.agentlb.android.core.AppUpdateManager
import com.agentlb.android.core.GitHubAssetDto
import com.agentlb.android.core.GitHubReleaseDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdateManagerTest {

    @Test
    fun parseVersionAndCompareSemVer() {
        assertTrue(AppUpdateManager.isNewerVersion("1.1.0", "android-v1.2.0"))
        assertTrue(AppUpdateManager.isNewerVersion("1.2.0-debug", "android-v1.2.0"))
        assertTrue(AppUpdateManager.isNewerVersion("1.2.0", "v1.2.1"))
        assertTrue(AppUpdateManager.isNewerVersion("1.2.9", "android-v2.0.0"))

        assertFalse(AppUpdateManager.isNewerVersion("1.2.0", "android-v1.2.0"))
        assertFalse(AppUpdateManager.isNewerVersion("1.2.0", "android-v1.1.9"))
        assertFalse(AppUpdateManager.isNewerVersion("1.2.0", "android-v1.2.0-debug"))
        assertFalse(AppUpdateManager.isNewerVersion("1.2.0", "not-a-version"))
    }

    @Test
    fun trustedGitHubUrlValidationBlocksUntrustedHostsAndSchemes() {
        assertTrue(AppUpdateManager.isTrustedGitHubUrl("https://api.github.com/repos/tomaasz/agent-lb/releases"))
        assertTrue(AppUpdateManager.isTrustedGitHubUrl("https://github.com/tomaasz/agent-lb/releases/download/android-v1.2.0/app-release.apk"))
        assertTrue(AppUpdateManager.isTrustedGitHubUrl("https://objects.githubusercontent.com/github-production-release-asset/123"))
        assertTrue(AppUpdateManager.isTrustedGitHubUrl("https://release-assets.githubusercontent.com/file.apk"))

        assertFalse(AppUpdateManager.isTrustedGitHubUrl("http://github.com/tomaasz/agent-lb/releases/download/v1/app.apk"))
        assertFalse(AppUpdateManager.isTrustedGitHubUrl("https://github.com:8443/tomaasz/agent-lb/releases"))
        assertFalse(AppUpdateManager.isTrustedGitHubUrl("https://user:pass@github.com/tomaasz/agent-lb"))
        assertFalse(AppUpdateManager.isTrustedGitHubUrl("https://github.com.evil.example/app-release.apk"))
        assertFalse(AppUpdateManager.isTrustedGitHubUrl("javascript:alert(1)"))
        assertFalse(AppUpdateManager.isTrustedGitHubUrl(null))
    }

    @Test
    fun parseSha256TextHandlesStandardAndPathPrefixedFormats() {
        val sampleHash = "a".repeat(64)
        assertEquals(
            sampleHash,
            AppUpdateManager.parseSha256Text("$sampleHash  app-release.apk\n", "app-release.apk"),
        )
        assertEquals(
            sampleHash,
            AppUpdateManager.parseSha256Text("${sampleHash.uppercase()} *app/build/outputs/apk/release/app-release.apk", "app-release.apk"),
        )
        assertEquals(
            sampleHash,
            AppUpdateManager.parseSha256Text(sampleHash, "app-release.apk"),
        )
        assertNull(
            AppUpdateManager.parseSha256Text("$sampleHash  other.apk", "app-release.apk"),
        )
        assertNull(
            AppUpdateManager.parseSha256Text("not-a-valid-sha256  app-release.apk", "app-release.apk"),
        )
    }

    @Test
    fun selectBestUpdateSkipsServerReleasesAndRespectsBuildFlavor() {
        val releases = listOf(
            // Server-only release without APK should be ignored
            GitHubReleaseDto(
                tagName = "v2.9.0",
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/v2.9.0",
                assets = emptyList(),
            ),
            // Draft release should be ignored
            GitHubReleaseDto(
                tagName = "android-v1.9.0",
                draft = true,
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/android-v1.9.0",
                assets = listOf(
                    GitHubAssetDto("app-release.apk", 10_000_000L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.9.0/app-release.apk"),
                    GitHubAssetDto("app-release.apk.sha256", 90L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.9.0/app-release.apk.sha256"),
                ),
            ),
            // Newer release with only debug APK
            GitHubReleaseDto(
                tagName = "android-v1.4.0",
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/android-v1.4.0",
                assets = listOf(
                    GitHubAssetDto("app-debug.apk", 18_000_000L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.4.0/app-debug.apk"),
                    GitHubAssetDto("app-debug.apk.sha256", 90L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.4.0/app-debug.apk.sha256"),
                ),
            ),
            // Signed release APK
            GitHubReleaseDto(
                tagName = "android-v1.3.0",
                name = "Agent LB Android 1.3.0",
                body = "Nowa wersja",
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/android-v1.3.0",
                assets = listOf(
                    GitHubAssetDto("app-release.apk", 9_500_000L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.3.0/app-release.apk"),
                    GitHubAssetDto("app-release.apk.sha256", 90L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.3.0/app-release.apk.sha256"),
                ),
            ),
        )

        // Release build must skip android-v1.4.0 (debug-only) and pick android-v1.3.0
        val forRelease = AppUpdateManager.selectBestUpdate(releases, "1.2.0", isDebugBuild = false)
        assertNotNull(forRelease)
        assertEquals("android-v1.3.0", forRelease?.tagName)
        assertEquals("app-release.apk", forRelease?.apkName)
        assertTrue(forRelease?.canInAppInstall == true)
        assertFalse(forRelease?.isDebugApk == true)

        // Debug build can pick android-v1.4.0 debug fallback
        val forDebug = AppUpdateManager.selectBestUpdate(releases, "1.2.0-debug", isDebugBuild = true)
        assertNotNull(forDebug)
        assertEquals("android-v1.4.0", forDebug?.tagName)
        assertEquals("app-debug.apk", forDebug?.apkName)
        assertTrue(forDebug?.isDebugApk == true)
    }

    @Test
    fun selectBestUpdateBlocksInAppInstallWhenSha256AssetMissing() {
        val releases = listOf(
            GitHubReleaseDto(
                tagName = "android-v1.3.0",
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/android-v1.3.0",
                assets = listOf(
                    GitHubAssetDto("app-release.apk", 9_500_000L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.3.0/app-release.apk"),
                ),
            ),
        )
        val update = AppUpdateManager.selectBestUpdate(releases, "1.2.0", isDebugBuild = false)
        assertNotNull(update)
        assertFalse(update?.canInAppInstall == true)
    }

    @Test
    fun selectBestUpdateDoesNotLoopOnSameVersionDebugFallback() {
        val debugOnlySameVersion = listOf(
            GitHubReleaseDto(
                tagName = "android-v1.2.0",
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/android-v1.2.0",
                assets = listOf(
                    GitHubAssetDto("app-debug.apk", 18_000_000L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.2.0/app-debug.apk"),
                    GitHubAssetDto("app-debug.apk.sha256", 90L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.2.0/app-debug.apk.sha256"),
                ),
            ),
        )
        assertNull(AppUpdateManager.selectBestUpdate(debugOnlySameVersion, "1.2.0-debug", isDebugBuild = true))

        val signedSameVersion = listOf(
            GitHubReleaseDto(
                tagName = "android-v1.2.0",
                htmlUrl = "https://github.com/tomaasz/agent-lb/releases/tag/android-v1.2.0",
                assets = listOf(
                    GitHubAssetDto("app-release.apk", 9_500_000L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.2.0/app-release.apk"),
                    GitHubAssetDto("app-release.apk.sha256", 90L, "https://github.com/tomaasz/agent-lb/releases/download/android-v1.2.0/app-release.apk.sha256"),
                ),
            ),
        )
        val upgradeToSigned = AppUpdateManager.selectBestUpdate(signedSameVersion, "1.2.0-debug", isDebugBuild = true)
        assertNotNull(upgradeToSigned)
        assertEquals("app-release.apk", upgradeToSigned?.apkName)
    }
}
